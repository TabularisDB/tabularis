#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
COMPOSE_FILE="$ROOT_DIR/e2e/web/docker-compose.yml"
MANAGED_DATABASES="${TABULARIS_E2E_MANAGED_DATABASES:-0}"
SERVER_TARGET_DIR="${CARGO_TARGET_DIR:+$CARGO_TARGET_DIR/web-e2e}"
SERVER_TARGET_DIR="${SERVER_TARGET_DIR:-$ROOT_DIR/src-tauri/target/web-e2e}"
if [[ "$SERVER_TARGET_DIR" != /* ]]; then
  SERVER_TARGET_DIR="$PWD/$SERVER_TARGET_DIR"
fi
SERVER_BINARY="${TABULARIS_E2E_BINARY:-}"
if [[ -n "$SERVER_BINARY" && "$SERVER_BINARY" == */* && "$SERVER_BINARY" != /* ]]; then
  SERVER_BINARY="$PWD/$SERVER_BINARY"
fi

cd "$ROOT_DIR"

cleanup() {
  if [[ "$MANAGED_DATABASES" != "1" ]]; then
    docker compose -f "$COMPOSE_FILE" down --volumes --remove-orphans
  fi
}
trap cleanup EXIT

if [[ "$MANAGED_DATABASES" != "1" ]]; then
  docker compose -f "$COMPOSE_FILE" up --detach --wait
fi

pnpm typecheck:web-e2e

if [[ "${TABULARIS_E2E_SKIP_BUILD:-0}" != "1" ]]; then
  pnpm --filter @tabularis/web-ui build
  if [[ -z "$SERVER_BINARY" ]]; then
    cargo build \
      --manifest-path src-tauri/Cargo.toml \
      --target-dir "$SERVER_TARGET_DIR" \
      --no-default-features \
      --bin tabularis
  fi
fi

export TABULARIS_E2E_BINARY="${SERVER_BINARY:-$SERVER_TARGET_DIR/debug/tabularis}"

if [[ -z "${PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH:-}" && -x /usr/bin/chromium ]]; then
  export PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium
fi

pnpm exec playwright test \
  --config e2e/web/playwright.config.ts \
  "$@"
