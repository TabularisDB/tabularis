#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
RUNTIME_DIR="${TABULARIS_E2E_RUNTIME_DIR:-$ROOT_DIR/e2e/web/.runtime}"
RUNTIME_DIR="$(python3 -c 'import os, sys; print(os.path.abspath(sys.argv[1]))' "$RUNTIME_DIR")"
if [[ "$RUNTIME_DIR" == "/" || "$RUNTIME_DIR" == "$ROOT_DIR" || "$RUNTIME_DIR" == "$HOME" ]]; then
  echo "Refusing to clear unsafe E2E runtime directory: $RUNTIME_DIR" >&2
  exit 1
fi
PORT="${TABULARIS_E2E_PORT:-18080}"
CONFIG_HOME="$RUNTIME_DIR/config"
DATA_HOME="$RUNTIME_DIR/data"
APP_CONFIG_DIR="$CONFIG_HOME/tabularis"
APP_DATA_DIR="$DATA_HOME/tabularis"
LAUNCH_URL_FILE="${TABULARIS_E2E_LAUNCH_URL_FILE:-$RUNTIME_DIR/launch-url}"
SQLITE_PATH="${TABULARIS_E2E_SQLITE_PATH:-$RUNTIME_DIR/tabularis-e2e.sqlite}"
FIXTURE_PLUGINS="$ROOT_DIR/e2e/web/fixtures/plugins"
SERVER_TARGET_DIR="${CARGO_TARGET_DIR:+$CARGO_TARGET_DIR/web-e2e}"
SERVER_TARGET_DIR="${SERVER_TARGET_DIR:-$ROOT_DIR/src-tauri/target/web-e2e}"
if [[ "$SERVER_TARGET_DIR" != /* ]]; then
  SERVER_TARGET_DIR="$PWD/$SERVER_TARGET_DIR"
fi
SERVER_BINARY="${TABULARIS_E2E_BINARY:-$SERVER_TARGET_DIR/debug/tabularis}"
if [[ "$SERVER_BINARY" == */* && "$SERVER_BINARY" != /* ]]; then
  SERVER_BINARY="$PWD/$SERVER_BINARY"
fi
if [[ "$SERVER_BINARY" == */* ]]; then
  if [[ ! -f "$SERVER_BINARY" || ! -x "$SERVER_BINARY" ]]; then
    echo "Web E2E server binary not found or not executable: $SERVER_BINARY" >&2
    exit 1
  fi
  RESOLVED_SERVER_BINARY="$SERVER_BINARY"
else
  if ! RESOLVED_SERVER_BINARY="$(command -v "$SERVER_BINARY" 2>/dev/null)"; then
    echo "Web E2E server binary not found in PATH: $SERVER_BINARY" >&2
    exit 1
  fi
fi

if python3 - "$RUNTIME_DIR" "$RESOLVED_SERVER_BINARY" <<'PY'
import os
import sys

runtime_dir = sys.argv[1]
binary_path = sys.argv[2]

def is_within(parent: str, child: str) -> bool:
    try:
        return os.path.commonpath([parent, child]) == parent
    except ValueError:
        return False

if is_within(os.path.abspath(runtime_dir), os.path.abspath(binary_path)) or is_within(
    os.path.realpath(runtime_dir), os.path.realpath(binary_path)
):
    sys.exit(0)
sys.exit(1)
PY
then
  echo "Refusing to use Web E2E server binary inside E2E runtime directory ($RUNTIME_DIR): $RESOLVED_SERVER_BINARY" >&2
  exit 1
fi

rm -rf "$RUNTIME_DIR"
mkdir -p "$APP_CONFIG_DIR" "$APP_DATA_DIR/plugins" "$RUNTIME_DIR/home" "$RUNTIME_DIR/bin"
cp -R "$FIXTURE_PLUGINS"/. "$APP_DATA_DIR/plugins/"

# Keep the specs off the live plugin registry. On CI runners it answered after
# about 20 s, which held back the connection picker, and once it listed a newer
# PostgreSQL plugin the update toast wrote `notifiedPluginVersions` to this
# config in the middle of whichever spec was running. A `.json` URL is the only
# registry source, and the closed loopback port makes it fail at once.
cat >"$APP_CONFIG_DIR/config.json" <<'JSON'
{
  "showWelcome": false,
  "autoConnectLastConnection": false,
  "checkForUpdates": false,
  "autoCheckUpdatesOnStartup": false,
  "pingInterval": 0,
  "tabulariumRegistryUrl": "http://127.0.0.1:9/registry.json"
}
JSON

python3 - "$SQLITE_PATH" <<'PY'
import sqlite3
import sys

connection = sqlite3.connect(sys.argv[1])
connection.execute(
    "CREATE TABLE IF NOT EXISTS tabularis_web_e2e "
    "(id INTEGER PRIMARY KEY, value VARCHAR(64))"
)
connection.commit()
connection.close()
PY

cat >"$RUNTIME_DIR/bin/xdg-open" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$1" >"$TABULARIS_E2E_LAUNCH_URL_FILE"
SH
chmod +x "$RUNTIME_DIR/bin/xdg-open"
rm -f "$LAUNCH_URL_FILE"

export HOME="$RUNTIME_DIR/home"
export XDG_CONFIG_HOME="$CONFIG_HOME"
export XDG_DATA_HOME="$DATA_HOME"
export TABULARIS_E2E_LAUNCH_URL_FILE="$LAUNCH_URL_FILE"
# Headless runners have no desktop keychain; keep test secrets encrypted and isolated.
export TABULARIS_SECRET_STORE="file"
export TABULARIS_SECRET_STORE_PATH="$RUNTIME_DIR/secrets.json"
export TABULARIS_SECRET_KEY="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
export BROWSER="$RUNTIME_DIR/bin/xdg-open"
export PATH="$RUNTIME_DIR/bin:$PATH"

exec "$RESOLVED_SERVER_BINARY" \
  web \
  --host 127.0.0.1 \
  --port "$PORT" \
  --web-root "$ROOT_DIR/packages/web-ui/dist"
