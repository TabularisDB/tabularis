---
name: tabularis-plugin-development
description: >-
  Use when creating, updating, debugging, or validating a standalone Tabularis
  database driver plugin in an external repository (including .tabularium
  manifests, JSON-RPC stdio handlers, capability flags, SQL dialects or non-SQL
  DSLs, logging, credentials, and local testing).
---

# Tabularis plugin development

Use this skill when building or maintaining a Tabularis database driver plugin
in its own standalone repository without checking out the Tabularis app.
Contributors modifying Tabularis core or host plugin contracts inside
`TabularisDB/tabularis` should use that repository's internal
`tabularis-plugin-driver` skill and
[`.rules/plugins.md`](https://github.com/TabularisDB/tabularis/blob/main/.rules/plugins.md)
instead.

## Scaffold a standalone driver

Start with the official scaffolder (requires Node 18.17+; Rust stable for the
default Rust template):

```bash
npm create @tabularis/plugin@latest my-driver -- --db-type=network
# Also works with pnpm create @tabularis/plugin@latest or:
npx @tabularis/create-plugin --db-type=api my-driver
```

Key options:

- `--db-type`: `network` (default), `file`, `folder`, or `api` (shapes the
  connection form and starter capabilities)
- `--quote`: `"` (default), `` ` `` or `[` (closes with `]`)
- `--with-ui`: adds a `ui/` extension workspace using `@tabularis/plugin-api`
- `--dir <path>`, `--no-git`
- Existing `manifest.json` plugins: run
  `npx @tabularis/create-plugin migrate [path] [--ci]` to convert to
  `.tabularium`

The scaffolder generates Rust, but Tabularis runs any executable that speaks
newline-delimited JSON-RPC 2.0 over `stdin`/`stdout`. For scripted drivers
(such as Python or Node), set `interpreter` in `.tabularium`.

## Author and validate `.tabularium`

`.tabularium` at the plugin root is the canonical manifest (`manifest.json` is
a deprecated host-side fallback). Point `$schema` at the live driver schema:

```json
"$schema": "https://registry.tabularis.dev/manifest.schema.json?kind=driver"
```

Required and core fields:

- `id`: stable lowercase identifier matching `^[a-z][a-z0-9-]*$` (1–64 chars).
  Never collide with built-in IDs (`mysql`, `sqlite`).
- `name`: human-readable display name (1–120 chars). If `id` is omitted for
  legacy compatibility, `name` must remain a lowercase slug (1–64 chars).
- `version`: semver with **no leading `v`** (must match the release tag
  stripped of `v`).
- `description`: concise summary, max 280 characters.
- `kind`: `"driver"`, plus `engine` and `paradigms` (e.g. `["relational"]`).
- `executable`: binary filename or relative path inside the **installed plugin
  folder** (for example `"my-driver-plugin"`, never `target/release/...`),
  without `.exe` (Windows appends `.exe` automatically).
- `default_port`: TCP port integer for network drivers; for `file`, `folder`,
  and `api` drivers, the scaffold writes `"default_port": null` — **remove**
  the field so `.tabularium` passes the live registry schema.
- `capabilities` (including connection-mode flags such as `file_based`,
  `folder_based`, or `no_connection_required` matching `--db-type`) and
  `data_types` (with `name`, `category`, `requires_length`,
  `requires_precision`).

Validate `.tabularium` locally against
`https://registry.tabularis.dev/manifest.schema.json?kind=driver` (omit the
editor-only `$schema` key if your validator enforces strict top-level
`additionalProperties`; check host-only runtime fields against the
[host runtime schema](https://github.com/TabularisDB/tabularis/blob/main/plugins/manifest.schema.json),
which excludes registry metadata like `kind`, `engine`, and `paradigms`). The
registry rejects invalid manifests with HTTP 422 on submission.

## Make capabilities, dialect, and write support explicit

Advertise **only** capabilities backed by working handlers. Always include the
required capability keys (`schemas`, `views`, `routines`, `file_based`,
`identifier_quote`, and `alter_primary_key`) — set unsupported boolean flags to
`false` rather than omitting them, because `schemas`, `views`, `routines`, and
`file_based` have no host default and a missing key stops the plugin from
loading. Never set `views`, `materialized_views`, `routines`,
`routine_management`, `triggers`, `explain`, `manage_tables`,
`alter_primary_key`, `alter_column`, `create_foreign_keys`, `manual_commit`,
`query_timeout`, `optimistic_concurrency`, `socks5_proxy`, `supports_ssl`, or
`server_sessions` to `true` until their RPC contract is implemented.

Watch flags that default to `true` when omitted: `manage_tables`,
`alter_primary_key`, `connection_string`, `server_session_cancel` (when
`server_sessions` is enabled), `table_export`, and `table_import`. Set them to
`false` explicitly when unsupported.

### Write support

- **Read-only driver:** set `readonly: true`, `manage_tables: false`,
  `alter_primary_key: false`, `alter_column: false`,
  `create_foreign_keys: false`, and `table_import: false`. Reject writes and
  return `-32601` for CRUD and DDL RPCs.
- **Writable driver:** set `readonly: false`, implement `insert_record`,
  `update_record`, and `delete_record`, and enable only the DDL flags backed by
  handlers.
- **Per-connection read-only mode (`read_only_queries: true`):** opt in only on
  a writable driver that implements `execute_read_only_query` with
  database- or session-enforced write protection. Fail closed: never fall back
  to `execute_query` on error, timeout, or unsupported mode, and restore or
  discard the physical connection afterward. Honor `params.read_only` across
  connection setup, `test_connection`, and metadata calls as well (`initialize`
  carries only `params.settings`).

### Dialect and non-SQL query languages

- **SQL drivers:** always declare `capabilities.identifier_quote` (`"`,
  `` ` `` or `[`) and `capabilities.sql_dialect` (`postgres`, `mysql`, `mssql`,
  `sqlite`, `oracle`, or `generic`) inside `capabilities`. Without
  `capabilities.sql_dialect`, the host lexes queries under every preset for
  AI/MCP read-only checks (rejecting reads whenever dialects disagree), falls
  back to generic escaping and numeric booleans, and disables typed notebook
  parameters (enabled only for `postgres`, `mysql`, and `sqlite`). If no preset
  fits the engine, pick the closest `capabilities.sql_dialect` fallback and
  declare `capabilities.sql_syntax`.
- **Non-SQL drivers:** set `capabilities.table_export: false` and
  `capabilities.table_import: false`, declare
  `capabilities.query_classification: true`, and implement `classify_query`
  using the **same parser** as `execute_query`. Return
  `{ "kind": "select" | "write" | "ddl" | "unknown" }`, defaulting
  conservatively to `"unknown"`. A `"select"` verdict is only trusted by the
  host when `capabilities.readonly: true` or
  `capabilities.read_only_queries: true` is also declared.

## Implement JSON-RPC 2.0 over stdio and schema discovery

1. Read one newline-delimited JSON-RPC 2.0 request per line from `stdin`, write
   one single-line JSON-RPC response to `stdout`, and flush immediately.
2. Exit cleanly when `stdin` reaches EOF (MCP or host teardown may close
   `stdin` without another signal).
3. Handle `cancel` notifications (requests with no `id` field) silently: never
   write a response line to `stdout` for a notification, and ignore unknown
   request IDs. Note that the fresh scaffold's `rpc.rs` responds to every input
   line (turning a missing `id` into `null` and replying `-32601`), so update
   `main.rs` / `rpc.rs` to skip writing responses for notifications before
   running the `cancel` smoke test.
4. Read saved connection settings from `params.params` (`ConnectionParams`) and
   plugin settings from `initialize` (`params.settings`, returning `null`).
5. Replace placeholder handlers in priority order using Tabularis's wire
   shapes:
   - `test_connection` → `{ "success": true }` after a real check (`ping` is
     optional and returns `null`).
   - `get_databases` → `["db_name"]`; `get_schemas` → `[]` when
     `capabilities.schemas` is `false`.
   - `get_tables` → `[{ "name": "orders", "comment": null }]`.
   - `get_columns` →
     `[{ "name": "id", "data_type": "INTEGER", "is_pk": true, "is_nullable": false, "is_auto_increment": false, "default_value": null }]`
     (use `is_pk` and `default_value`, not `is_primary_key` or
     `column_default`).
   - `get_indexes` and `get_foreign_keys` → return `[]` when the data source
     has none.
   - `execute_query` →
     `{ "columns": ["id"], "rows": [[1]], "affected_rows": 0, "truncated": false, "pagination": { "page": 1, "page_size": 100, "total_rows": 1, "has_more": false } }`
     (use `affected_rows`, `truncated`, and `pagination`, not `total_count`).
6. For every unsupported optional, CRUD, or DDL method, return JSON-RPC error
   code `-32601` with `"Method not found"` in the message (for example,
   `"Method not found: insert_record"`). Never return fake empty success for
   mutating or unsupported operations.

## Keep diagnostics off `stdout` and protect credentials

- **Separate diagnostics from protocol traffic:** `stdout` is strictly for
  JSON-RPC responses. Write all logs, debug output, and warnings to `stderr`
  (Tabularis inherits the plugin's `stderr` into the app's own `stderr` — not
  the in-app log viewer — keeping diagnostics off the JSON-RPC `stdout`
  stream). Silence or redirect third-party driver logging or startup banners
  away from `stdout`, and catch runtime errors so they return structured
  JSON-RPC errors (`-32602` / `-32603`) instead of raw panic text.
- **Never expose secrets:** never log, echo, embed in JSON-RPC errors, hardcode
  in `.tabularium`, or commit in tests/examples any credential — including
  `password`, `connection_uri`, `socks5_proxy_password`, `ssl_key`, SSH
  secrets, `params.extra` secrets, and tokens from `initialize`. Redact
  credentials from upstream database or HTTP errors before logging or returning
  them.
- **Store custom connection secrets in the OS keychain:** if a UI extension
  collects credentials in `connection-modal.extra_fields`, persist them via
  `setSecretField(key, value)` rather than plain `extra` or `connections.json`.
  The host resolves them into `params.extra[key]` at runtime; if the keychain
  is locked or synced without an entry, `params.extra[key]` is unset — detect
  that and return a clear error asking the user to re-enter the credential
  without printing any value.

## Test locally before publishing

Use synthetic or disposable data and keep release publication outside the test
flow:

1. **Unit tests:** cover pure utilities (identifier quoting, query parsing or
   generation, pagination, type normalization, secret redaction, and
   unsupported-method errors).
2. **Real stdio JSON-RPC smoke tests:** pipe real JSON-RPC lines into the
   compiled driver binary (note that the scaffold's `test_plugin` binary only
   echoes requests). Verify `initialize`, `test_connection`, `get_databases`,
   `get_tables`, `get_columns`, a first `execute_query`, an unsupported
   write/DDL method returning `-32601`, a `cancel` notification producing zero
   `stdout` output, diagnostics staying on `stderr`, and clean exit on `stdin`
   EOF.
3. **Local install in Tabularis:** run `just dev-install` (requires `just`
   1.44+) or copy `.tabularium`, the executable, and any `ui/dist/` or
   `locales/` files into the kind-scoped plugins folder:
   - Linux: `~/.local/share/tabularis/plugins/drivers/<id>/`
   - macOS: `~/Library/Application Support/tabularis/plugins/drivers/<id>/`
   - Windows: `%APPDATA%\tabularis\plugins\drivers\<id>\`
4. **Publishing (separate from testing):** tag `v<version>` matching
   `.tabularium` `version`, attach platform `.zip` archives and standalone
   `.tabularium` to the GitHub Release, and submit at
   `https://registry.tabularis.dev/submit`.

## Maintained documentation

- Protocol, capabilities, and RPC reference:
  [tabularis.dev/wiki/plugins](https://tabularis.dev/wiki/plugins) and
  [plugins/PLUGIN_GUIDE.md](https://github.com/TabularisDB/tabularis/blob/main/plugins/PLUGIN_GUIDE.md)
- Step-by-step tutorial:
  [tabularis.dev/wiki/building-plugins](https://tabularis.dev/wiki/building-plugins)
  and
  [plugins/PLUGIN_TUTORIAL.md](https://github.com/TabularisDB/tabularis/blob/main/plugins/PLUGIN_TUTORIAL.md)
- Scaffolder (`@tabularis/create-plugin`):
  [packages/create-plugin/README.md](https://github.com/TabularisDB/tabularis/blob/main/packages/create-plugin/README.md)
- Manifest schema and publishing:
  [live driver schema](https://registry.tabularis.dev/manifest.schema.json?kind=driver),
  [docs.tabularium.wiki/manifest](https://docs.tabularium.wiki/manifest/), and
  [docs.tabularium.wiki/publishing](https://docs.tabularium.wiki/publishing/)
- Host runtime schema and UI SDK:
  [plugins/manifest.schema.json](https://github.com/TabularisDB/tabularis/blob/main/plugins/manifest.schema.json)
  and [`@tabularis/plugin-api`](https://www.npmjs.com/package/@tabularis/plugin-api)
