# Per-user and tenant-scoped access (design)

> [!NOTE]
> **Status: Implemented for issue #1276 (Milestones 1, 2, and 3).** Includes per-user and tenant-scoped connection authorization, principal-partitioned workspace storage, per-tenant metadata and connection caches, and group/team-based grant subjects (`subject_type: "user" | "group"` with `x-tabularis-groups`). See [ADR-0007](../architecture/decisions/ADR-0007-web-tenant-access.md) for the binding architectural decisions and rejected alternatives. Default `--access-scope instance` continues to preserve standalone and `managed-only` behavior (see [WEB_MANAGED_MODE.md](WEB_MANAGED_MODE.md)).

This document specifies how an operator enables opt-in, server-enforced per-user and tenant-scoped database access in `tabularis web`, and traces one user end to end through sign-in, opening an assigned connection, and losing access after revocation.

## Startup contract

```sh
tabularis web --no-open \
  --auth proxy \
  --public-url https://db.example.com \
  --allowed-origin https://db.example.com \
  --connection-mode managed-only \
  --access-scope tenant
```

To also evaluate group/team grants from the reverse proxy's `x-tabularis-groups` header, add `--trust-proxy-groups` once the proxy is configured to strip client-supplied copies and overwrite `x-tabularis-groups` on every request.

Required environment variables (same rules as [WEB_REMOTE_SECURITY.md](WEB_REMOTE_SECURITY.md) and [WEB_PROVISIONING.md](WEB_PROVISIONING.md)):

- `TABULARIS_WEB_PROXY_SECRET` (at least 32 bytes)
- `TABULARIS_PROVISIONING_TOKEN` or `TABULARIS_PROVISIONING_TOKEN_FILE` (at least 32 non-whitespace bytes)

Startup fails closed if `--access-scope tenant` is combined with:

- `--auth` other than `proxy` (or omitted);
- `--connection-mode standalone`, `--managed-allow-branding`, or `--managed-allow-organization`;
- missing provisioning token;
- `--allow-high-risk`.

Startup also fails closed if `--trust-proxy-groups` is passed without `--access-scope tenant`.

Default `--access-scope instance` preserves existing standalone and managed-only behavior.

## Trusted gateway headers

On every browser HTTP request and WebSocket upgrade (`/api/v1/events`), the reverse proxy must inject:

| Header | Validation | Notes |
| --- | --- | --- |
| `x-tabularis-proxy-secret` | Constant-time SHA-256 match against `TABULARIS_WEB_PROXY_SECRET` | Existing proxy auth gate |
| `x-tabularis-user` | `1–256` bytes, no ASCII control chars (in `--access-scope tenant`, also trimmed non-empty) | External user identifier; `--access-scope instance` keeps existing `verify_proxy_request` validation unchanged |
| `x-tabularis-tenant` | `1–256` bytes, trimmed non-empty, no ASCII control chars | Required only when `--access-scope tenant` |
| `x-tabularis-groups` | Opt-in via `--trust-proxy-groups`; at most `16 KiB` total, no ASCII control chars, comma-separated trimmed non-empty group IDs (`1–256` bytes each, no commas), up to `64` groups; single header only | Ignored by default in `--access-scope tenant` (resolves to `[]` even if present) so existing proxies that do not overwrite `x-tabularis-groups` cannot be spoofed by clients. When `--trust-proxy-groups` is enabled, canonicalized (sorted and deduplicated) and bound into `AuthenticatedPrincipal`; missing or blank header resolves to `[]`, and malformed or duplicate headers return `401 Unauthorized`. |

The reverse proxy must strip any client-supplied copies of these headers at the edge before setting its own. Tabularis strips all four headers from the incoming `Request` before handler dispatch (`transport/web/server.rs`). Missing or invalid headers return `401 Unauthorized` before cookie authentication runs.

## Machine grant API

Extends the machine-only provisioning router (`transport/web/provisioning.rs`), using the same `Authorization: Bearer <token>`, `Host`, no-`Origin`, `Cache-Control: no-store`, and 1 MiB body guards as `/api/v1/provisioning/connections`:

- `PUT /api/v1/provisioning/grants`: create or replace one grant keyed by `(tenant_id, subject_type, subject_id, connection_id)`.
- `GET /api/v1/provisioning/grants`: list grants, optionally filtered by query parameters `tenant_id`, `subject_type`, `subject_id`, `user_id` (filters `subject_type=user` with that ID), and `connection_id`.
- `DELETE /api/v1/provisioning/grants`: revoke one grant by `(tenant_id, subject_type, subject_id, connection_id)`. Idempotent: returns `204 No Content` even if already absent.

### Upsert request

User grant (canonical fields; omitting `subject_type` defaults to `"user"`, and legacy `"user_id"` is accepted as an alias for `"subject_id"`):

```json
{
  "tenant_id": "tenant-a",
  "subject_type": "user",
  "subject_id": "alice",
  "connection_id": "provisioned-cust-a-pg",
  "allowed_databases": ["app_prod"]
}
```

Group/team grant:

```json
{
  "tenant_id": "tenant-a",
  "subject_type": "group",
  "subject_id": "analytics",
  "connection_id": "provisioned-cust-a-pg",
  "allowed_databases": ["reporting"]
}
```

- `tenant_id`, `subject_id` (or legacy `user_id`), and `connection_id` follow the tenant-mode gateway header validation rules (`1–256` bytes, non-empty, no control characters or leading/trailing whitespace). Group IDs (`subject_type: "group"`) additionally forbid commas because `x-tabularis-groups` is comma-delimited.
- `subject_type` is optional and defaults to `"user"` when omitted in `PUT`/`DELETE` payloads or legacy `access_grants.json` files. Unknown fields are rejected (`400 invalid_grant`).
- `connection_id` must match an existing saved connection; unknown IDs return `404` (`not_found`).
- `allowed_databases` is optional (`null` or omitted means any database permitted by the connection's own configuration; a list must contain non-empty trimmed database names and restricts every effective database that the driver or plugin can target—including explicit database overrides, `schema`-based database routing on schema-less drivers such as built-in MySQL/MariaDB and schema-less plugins across both single- and multi-database connections, or the saved connection default resolved by `driver_and_params`—strictly to that set).
- **Union across user and group grants:** A principal is authorized for a connection if **any** active user grant `(tenant_id, "user", user_id, connection_id)` **or** active group grant `(tenant_id, "group", group_id, connection_id)` for a group in `principal.groups` matches. If any matching grant has `allowed_databases: null`, the effective database scope is unrestricted (bounded only by the connection's own configuration); otherwise the effective `allowed_databases` is the union of all matching grants' lists. Grants never cross tenants or subject types (a group named `"alice"` does not match user `"alice"`, and a group `"analytics"` in `tenant-a` never authorizes `tenant-b`).
- `PUT` returns `200` with the stored grant record. Errors use the existing `{"error":{"code":"..."}}` envelope: `400` (`invalid_grant`), `401` (`invalid_provisioning_token`), `403` (`machine_request_required`), `404` (`not_found`), `413` (body limit), `500` (`provisioning_failed`).

### Persistence and lifecycle

Grants are persisted in `access_grants.json` (private `0600` file) under the runtime config directory, separate from `connections.json`. Every grant mutation (`PUT`, narrowing, `DELETE`, connection-delete cascade, and orphan pruning) uses durable atomic private-file replacement (`0600` temp file in the same directory, `sync_all` the temp file, rename over `access_grants.json`, then sync the parent directory before reporting success) rather than truncating `persistence::write_private_file` in place, so an interrupted write or power loss can neither corrupt the file nor resurrect a revoked grant. All reads/writes that mutate connections or grants serialize on `ApplicationState::provisioning_lock`.

Deleting a connection via `DELETE /api/v1/provisioning/connections/{external_ref}` removes grants referencing `provisioned-{external_ref}` from `access_grants.json` (via atomic temp-file replacement) **before** removing the connection from `connections.json`, all under `provisioning_lock`. A crash between the two writes fails closed (no active grants) rather than leaving orphaned grants behind. On startup and before creating a brand-new `provisioned-{external_ref}` via `PUT`, Tabularis also prunes any grants referencing missing connection IDs under `provisioning_lock` so recreated references can never inherit stale grants.

## End-to-end walkthrough: one user from sign-in to revocation

Setup: an external platform provisions two connections via `PUT /api/v1/provisioning/connections/{external_ref}`:

- `provisioned-cust-a-pg` (PostgreSQL, database `app_prod`) for Customer A
- `provisioned-cust-b-pg` (PostgreSQL, database `billing`) for Customer B

It then grants `alice` (`tenant-a`) access to `provisioned-cust-a-pg` scoped to `["app_prod"]`, and grants `bob` (`tenant-b`) access to `provisioned-cust-b-pg`:

```http
PUT /api/v1/provisioning/grants
Authorization: Bearer <provisioning-token>
Host: db.example.com
Content-Type: application/json

{"tenant_id":"tenant-a","user_id":"alice","connection_id":"provisioned-cust-a-pg","allowed_databases":["app_prod"]}
```

### Step 1: Sign-in and principal binding

1. Alice opens `https://db.example.com/connections/provisioned-cust-a-pg/editor`.
2. The authenticating gateway verifies Alice's SSO session and forwards the request with:
   - `x-tabularis-proxy-secret: <secret>`
   - `x-tabularis-user: alice`
   - `x-tabularis-tenant: tenant-a`
3. Middleware in `transport/web/server.rs` validates all three headers via `LocalSessionSecurity::verify_proxy_request_with_tenant`.
4. Alice has no `tabularis_session` cookie yet, so `authenticate_proxy_with_principal` issues a session bound to `AuthenticatedPrincipal { tenant_id: "tenant-a", user_id: "alice" }`, sets the `HttpOnly` cookie, strips the proxy headers, and records:
   `event=authentication ... session_id=<uuid> method=proxy tenant=tenant-a user=alice outcome=success`.
5. `GET /api/v1/session` returns the CSRF token, managed connection capabilities, and `principal: { tenantId: "tenant-a", userId: "alice" }` (read-only display metadata; never accepted back from the browser as authorization).

**Identity and group change check:** If Alice's browser later sends the same cookie while the gateway asserts a different `x-tabularis-user`, `x-tabularis-tenant`, or canonical `x-tabularis-groups` set (group added or removed), middleware detects `session.principal != request_principal`, calls `security.logout(&session)`, `events.remove_session(session_id)`, `rpc.clear_session(session_id)`, and `transfers.cleanup_session(session_id)`, and issues a fresh session bound to the new principal. Reordering the same group names in `x-tabularis-groups` does not churn the session. Alice's old cookie can never be reused across identities or stale group memberships.

**Invalidation-capacity fail-closed guard:** `AccessGrantStore` retains up to `16,384` invalidated session IDs for 24 hours so rotated or logged-out sessions cannot slip through in-flight checks. On a busy instance that exceeds `16,384` invalidations within 24 hours and evicts an unexpired marker, the store enters a fail-closed window until that retention period expires, rejecting any session ID not currently tracked in `active_sessions`.

### Step 2: Listing and opening the assigned connection

1. The frontend calls `POST /api/v1/rpc/get_connections` (with valid cookie + `x-tabularis-csrf` + `Origin`).
2. `RpcDispatcher::dispatch` builds `ApplicationRequestContext` with `session_id` and `principal = Some((tenant-a, alice))`.
3. `application/connections.rs` loads redacted connections and filters them through `AccessGrantStore::filter_connections(&principal, connections)`:
   - Alice receives **only** `[provisioned-cust-a-pg]`, with its database list narrowed to `["app_prod"]`.
   - `provisioned-cust-b-pg` is never returned; groups and tags not referenced by Alice's granted connections are omitted.
4. Alice opens `provisioned-cust-a-pg` via `open_saved_connection` and runs queries via `execute_query` / `get_tables`:
   - `rpc_tenant_policy::resolve_targets` decodes the typed command, extracts `connectionId = "provisioned-cust-a-pg"`, and resolves every effective database the driver or plugin can target (explicit non-empty `database` overrides, `schema`-based database routing on schema-less drivers such as MySQL/MariaDB and schema-less plugins on both single- and multi-database connections, or the connection's saved default `app_prod` when omitted) before dispatch.
   - `AccessGrantStore::authorize(&principal, "provisioned-cust-a-pg", effective_db)` succeeds for omitted overrides (resolving to `app_prod`) and explicit `database: "app_prod"`. If the saved default were `postgres`, or a schema-less driver received `schema: "postgres"` (with or without `database: "app_prod"`), while `allowed_databases` only permitted `["app_prod"]`, the request returns `403 tenant_access_denied`.
   - `audit_event` logs `tenant=tenant-a user=alice connection_id=provisioned-cust-a-pg` (no credentials or row data).
5. **Direct bypass attempts fail closed:**
   - Alice calls `get_connection_by_id`, `open_saved_connection`, `get_tables`, or `execute_query` with `connectionId: "provisioned-cust-b-pg"` (or a guessed ID `"provisioned-nonexistent"`): `rpc_tenant_policy` returns HTTP `403` `{"error":{"code":"tenant_access_denied"}}` in both cases.
   - Alice calls `plan_table_transfer` or `start_table_transfer` with `sourceConnectionId: "provisioned-cust-a-pg"` and `targetConnectionId: "provisioned-cust-b-pg"` (or with `source_database: "postgres"` outside her source grant): each endpoint's connection ID and effective database (`source_database` / saved source default, `target_database` / saved target default) are authorized independently, so the request returns `403 tenant_access_denied`.
   - Alice calls `execute_query` on `provisioned-cust-a-pg` with `database: "postgres"` (outside `allowed_databases: ["app_prod"]`): returns `403 tenant_access_denied`.
   - Alice opens `/connections/provisioned-cust-b-pg/editor` directly in the browser: the static HTML loads, and every RPC for `provisioned-cust-b-pg` returns `403 tenant_access_denied`.

### Step 3: Live revocation while signed in

While Alice's browser tab is still open and subscribed to `/api/v1/events`, the external platform revokes her grant:

```http
DELETE /api/v1/provisioning/grants
Authorization: Bearer <provisioning-token>
Host: db.example.com
Content-Type: application/json

{"tenant_id":"tenant-a","user_id":"alice","connection_id":"provisioned-cust-a-pg"}
```

Under `ApplicationState::provisioning_lock`, Tabularis performs the following steps in order:

1. **Persist revocation and bump epoch:** Atomically replaces `access_grants.json` without `(tenant-a, alice, provisioned-cust-a-pg)`, then acquires the in-memory `AccessGrantStore` write lock to commit the removal, increment the monotonic grant epoch, and mark matching registered task handles cancelled before releasing the lock.
2. **Locate affected sessions:** Queries `LocalSessionSecurity::sessions_for_subject` for the grant subject—matching all active sessions of `(tenant-a, alice)` for a user grant, or all active sessions in `tenant-a` whose `principal.groups` contains that group ID for a group grant.
3. **Close event streams:** Calls `WebEventBus::remove_session(session_id)` for each affected session, immediately dropping all WebSocket senders so affected users stop receiving events for the revoked connection.
4. **Clear connection-owned runtime state and tenant caches:** Aborts tracked query/export/dump tasks for affected sessions on `provisioned-cust-a-pg` admitted under an older grant epoch, awaits the acknowledgement of `driver.release_session` for each of those pinned tab/transaction sessions (matching `query_sessions::release_provisioned_connection`, not fire-and-forget `release_connection`), releases routine debuggers for that connection, invalidates tenant-partitioned plugin connection metadata, closes tenant-partitioned built-in SQLx pools, clears tenant-partitioned live database selections for `(tenant-a, provisioned-cust-a-pg)`, and—for each session that holds no remaining user or group grant for that connection—removes `provisioned-cust-a-pg` from `web_active_connections`, `web_approval_owners`, and the session's RDS IAM token cache.
5. **Audit log:** Records `event=grant_revoked tenant=tenant-a subject_type=user user=alice connection_id=provisioned-cust-a-pg` (or `subject_type=group group=<group_id>` for group grants).
6. **Bob (`tenant-b`) is unaffected:** Bob's sessions, WebSocket stream, and queries on `provisioned-cust-b-pg` continue uninterrupted.
7. **Alice's next request:** Even though Alice's `tabularis_session` cookie is still valid for the gateway, her next RPC referencing `provisioned-cust-a-pg` immediately returns `403 tenant_access_denied`, and `get_connections` returns `[]`.

### Narrowing an existing grant with `PUT`

If Alice holds `allowed_databases: ["app_prod", "reporting"]` (or `null`) on `provisioned-cust-a-pg` and an operator replaces the grant via `PUT /api/v1/provisioning/grants` with `allowed_databases: ["app_prod"]`:

- **When narrowing triggers:** Any `PUT` that transitions `allowed_databases` from `null` to a list, or drops at least one database from the previous list, runs the same atomic-persist + grant-epoch bump + handle-marking path under `provisioning_lock` as `DELETE`. Widening (`Some(old) -> None`, or `old ⊆ new`) and identical no-op updates persist atomically without interrupting active work or closing WebSockets.
- **Effect on active work for the connection:** Tabularis runs connection-scoped teardown for Alice's sessions on `provisioned-cust-a-pg`—aborting tracked query/transfer/export tasks for `(session_id, provisioned-cust-a-pg)` admitted before the narrowing committed, awaiting the acknowledgement of `driver.release_session` for each pinned tab/transaction session opened before it (matching `query_sessions::release_provisioned_connection` and incorporating the grant epoch into the driver session key so subsequent queries on the same `tab_id` cannot reuse or race a releasing session), releasing routine debuggers on that connection, closing Alice's WebSocket stream (`WebEventBus::remove_session`), and logging `event=grant_narrowed tenant=tenant-a user=alice connection_id=provisioned-cust-a-pg`. Teardown covers every database on the connection rather than only the dropped one, so no pinned session from before the narrowing can survive with active `USE reporting` state or cross-database work on the dropped database. Sessions opened on `app_prod` after the narrowing commits carry the new grant epoch and are not torn down.
- **What stays usable on the retained database (`app_prod`):**
  - Alice's `tabularis_session` cookie remains valid (no re-login needed), and her browser reconnects `/api/v1/events` cleanly.
  - Any other granted connections Alice holds are completely untouched.
  - `get_connections` immediately returns `provisioned-cust-a-pg` narrowed to `["app_prod"]`, and Alice can immediately run new RPCs, queries, and fresh tab transactions against `app_prod` without re-authenticating (only in-flight queries and open pinned transactions on `provisioned-cust-a-pg` from before the narrowing were reset).
  - Every subsequent RPC targeting `reporting` (explicit `database`, schema-routed plugin target, or table-transfer endpoint) fails immediately with `403 tenant_access_denied`.

### In-flight query and transaction limits

Revocation and narrowing provide immediate API-boundary enforcement and best-effort local task cancellation, with the same database-side caveat documented in [WEB_PROVISIONING.md](WEB_PROVISIONING.md#runtime-lifecycle):

- **Admission point:** A request counts as admitted when it passes its final authorization check under the `AccessGrantStore` read lock. In that check it confirms its grant still covers the connection ID and effective database, confirms its cancellation flag is unset, and records the current grant epoch on its handle. Every query, transfer, export, or pinned session registers its abort handle and shared `AtomicBool` cancellation flag before this check, so the revocation sweep sees every task that can still be admitted.
- Requests targeting a revoked connection or dropped database that are not admitted by the time revocation or narrowing commits never reach a driver. They deregister their handle and return `403 tenant_access_denied` (retained databases on a narrowed grant remain allowed).
- A request admitted before the commit can still start its driver call after it, because no lock is held between admission and dispatch. The task rechecks its cancellation flag just before the driver call, which narrows this window without closing it.
- **Result check:** When the driver call returns, the task checks its grant again under the `AccessGrantStore` read lock before the RPC responds. If a revocation or narrowing covering its connection or effective database committed in the meantime, the result is discarded and the RPC returns `403 tenant_access_denied`. Changes the call already made in the database are not rolled back.
- **Teardown:** Teardown acts only on work admitted under an older grant epoch. It aborts those tasks at their next await point and awaits the acknowledgement of `driver.release_session` for their pinned sessions, dropping them from `query_sessions`. Work admitted after the commit on a retained database carries the new epoch and is not touched.
- Teardown waits for each release to be acknowledged, not for earlier calls on the session to finish. A plugin can receive `release_session` while an earlier `execute_query` on the same key is still running and may keep that session open until the call returns. The host has already dropped the key, so no tenant can reach it.
- Only a statement already dispatched to the database server over a pooled connection may continue executing on the database server until it finishes or the server closes/cancels it; database-side rollback or immediate kill is not guaranteed by Tabularis alone. For urgent revocation, rotate or revoke the database account as well.

## Command and event isolation matrix

`rpc_tenant_policy.rs` exhaustively classifies every `RpcCommand`:

| Category | Commands | Behavior |
| --- | --- | --- |
| Connection-scoped (database-checked) | `GetConnectionById`, `OpenSavedConnection`, `RegisterActiveConnection`, `DisconnectConnection`, `CancelQuery`, `Query`, `Metadata`, `DatabaseObject` (table/view/routine/trigger/export), `Record`, `GenericExport`, `DatabaseTransfer`, and database-aware `Productivity` (`SaveQuery`, `UpdateSavedQuery`, `AddQueryHistoryEntry`, `GetQueryHistoryInsights`) | Allowed only if `(tenant, user)` holds a grant for every referenced connection ID and each endpoint's resolved effective database (explicit override, schema-routed plugin target, or saved connection default—checked independently for source and target on transfers). |
| Connection-scoped (server-level actions) | `GetDbPrivilegeCatalog`, `GetDbUsers`, `GetDbUserGrants`, `GetDbUserPrivileges`, `CreateDbUser`, `DropDbUser`, `SetDbUserPassword`, `ListServerSessions`, `ListServerSessionWaits`, `CancelServerSession`, `TerminateServerSession` | Authorized on `ConnectionOnly` (any active grant for that connection ID; no database parameter exists on these server-level commands). Operators who restrict a user to a subset of databases via `allowed_databases` should also scope the underlying DB account's server privileges accordingly. |
| Partitioned workspace stores | `Productivity` (saved queries, folders, versions, query history, schema notes), `Notebook`, and `UiState` (`get_ui_state`, `set_ui_state`, `delete_ui_state`) | Stored under `<config_dir>/tenants/<sha256(tenant_id)>/users/<sha256(user_id)>/`. `Productivity` and `Notebook` commands also require an active grant for `connection_id` (and `database` when provided). `ui-state://changed` notifications are delivered only to the caller's session and never broadcast across tenants. |
| Catalogue-filtered | `GetConnections`, `GetConnectionsWithGroups`, `GetConnectionGroups`, `ListConnectionTags`, `GetActiveConnections` | Filtered to connections granted to `(tenant, user)` and groups/tags referenced by them. |
| Session/read-only metadata | `IsDebugMode`, `GetRegisteredDrivers`, `GetDriverManifest`, `Theme` (read-only), `HostSettings` (read-only) | Allowed. |
| Managed-mode denied | Connection CRUD/import/export, backups, tunnel CRUD/test, credential profile CRUD | Denied by `managed_policy` (`403 managed_connection_denied`). |
| Unpartitioned instance-wide stores | `Persistence` (global `config.json`, keybindings, custom themes, prompts), `Ai`, `Operational` (`get_logs`) | Denied fail-closed (`403 tenant_access_denied`). |

For `WebEventBus`: in `--access-scope tenant` mode, unscoped (`target_session: None`) broadcasts of `AuthorizationLevel::Database` events (`connections:active-changed`, `connection-metadata-invalidated`, `query-status`, `session-transaction-state`, progress events) and `ui-state://changed` are not fanned out across other tenants' sessions; database events require a targeted session, and `ui-state://changed` is delivered only to WebSocket sessions bound to the same authenticated principal (preserving live multi-browser sync for one user without leaking across tenants or users).

### Workspace data retention and mode switching

- **Per-principal storage and retention:** In `--access-scope tenant` mode, saved queries, query history, schema notes, notebooks, and UI state are stored under `<config_dir>/tenants/<sha256(tenant_id)>/<sha256(user_id)>/`, while instance-wide settings such as `query_history_max_entries` continue to be read from the root `<config_dir>/config.json`. Deleting a connection or revoking a grant denies all further access immediately, but does not automatically purge historical per-principal workspace files on disk; operators who require hard deletion of a user's workspace data can remove that principal's partition directory directly.
- **Switching from `instance` to `tenant` mode:** Moving an existing deployment from `--access-scope instance` to `--access-scope tenant` leaves the root workspace files (`saved_queries/`, `query_history/`, `schema_notes/`, `notebooks/`, `ui_state.db`) untouched on disk, but authenticated tenant sessions read and write exclusively inside their per-principal partition directories and will not see the pre-existing root workspace data.

### Per-tenant metadata and connection caches

In `--access-scope tenant`, every shared in-memory connection pool and metadata cache that two tenants could otherwise observe or reuse across the same Tabularis Web instance is partitioned by the active tenant scope (`tenant:<sha256(tenant_id)>`) and bounded against unbounded memory growth, while `--access-scope instance` and desktop behavior remain unchanged:

- **Built-in SQLx connection pools (`pool_manager.rs`):** Built-in MySQL pools, MySQL pool session IDs, and SQLite pools are partitioned by tenant scope (propagated across async query, export, dump, transfer, import, and MySQL tab-session tasks). Tenant-scoped pools are capped per built-in driver with LRU eviction so idle pools cannot grow unboundedly. Disconnecting a connection or revoking/narrowing a grant closes only that tenant's pools for the affected connection without disturbing other tenants. (External driver plugin processes manage their own internal pools.)
- **Plugin connection metadata cache (`plugins/connection_metadata.rs`):** `ConnectionMetadataCache` keys discovered capabilities, data types, and type mappings by `(tenant_scope, connection_id, params_fingerprint)` with per-tenant (64) and global (256) LRU eviction caps: tenant keys prevent cross-tenant metadata reuse and the per-tenant cap bounds single-tenant growth, while the global cap evicts the oldest entry across tenants once total capacity is reached. Grant narrowing/revocation and tenant disconnect invalidate only that tenant's entries via `DatabaseDriver::invalidate_tenant_connection_metadata`.
- **Live missing-database selections (`application/missing_database.rs`):** Per-connection live database selections are partitioned by tenant scope with bounded LRU eviction; missing-database prunes in tenant mode remain in-memory per tenant instead of rewriting shared admin-managed `connections.json`, and are cleared on tenant disconnect or grant teardown.
- **Session-scoped runtime state:** Pinned query sessions (`query_sessions.rs`), routine debuggers (`routine_debug.rs`), RDS IAM session tokens (`rds_iam_auth`), and principal-partitioned UI state SQLite pools (`ui_state.rs`, capped at 64 pools with idle TTL) remain isolated per authenticated session/principal and are released or evicted on revocation and logout.

## Rollout plan

1. **PR 1 (merged, #1792):** Architecture decision record ([ADR-0007](../architecture/decisions/ADR-0007-web-tenant-access.md)) and design specification (`WEB_TENANT_ACCESS.md`).
2. **PR 2 (Milestone 1, merged, #1858):**
   - `--access-scope tenant` CLI flag and fail-closed startup validation.
   - `AuthenticatedPrincipal` in `application/access_control.rs`, `x-tabularis-tenant` verification, cookie-to-principal binding, and mismatch invalidation in `auth.rs` / `server.rs`.
   - `AccessGrantStore` (`access_grants.json`), machine `/api/v1/provisioning/grants` routes, cascade on connection delete, and live revocation teardown.
   - Exhaustive `rpc_tenant_policy.rs`, catalogue filtering in `application/connections.rs`, event broadcast scoping in `events.rs`, and `tenant=`/`user=` audit logging.
   - Adversarial integration test suite covering two tenants, direct RPC bypass, database-override and schema-routing escape, two-endpoint table transfer escape, identity switch on an existing cookie, live revocation via `DELETE` (RPC denial + handle teardown + WebSocket close), live grant narrowing via `PUT` (two databases narrowed to one: active tasks and pinned sessions on the connection torn down, WebSocket closed, dropped database denied with `403 tenant_access_denied`, retained database immediately usable on the same cookie, and widening/no-op `PUT` non-disruptive), revocation between admission and the driver call (a test hook pauses one `execute_query` just before its admission check and another just after it; `DELETE` commits; both resume. The first returns `403 tenant_access_denied` and the fake driver records no call for it. The second is aborted by teardown, its pinned session is released, and its RPC returns `403 tenant_access_denied`), a result that arrives after revocation (a hook pauses `execute_query` after the fake driver returns and before the result check; `DELETE` commits; the RPC returns `403 tenant_access_denied` and the fake driver shows the call ran), a retained-database transaction opened after a narrowing commits that stays open through teardown, and standalone regression checks.
3. **PR 3 (Milestone 2, merged, #1969 + follow-up):**
   - Tenant-partitioned storage for saved queries, query history, schema notes, notebooks, and UI state (with same-principal `ui-state://changed` sync and root `config.json` history limit).
   - Web UI polish for revoked-connection handling (clear message instead of generic error toast when a previously open tab receives `tenant_access_denied`).
4. **Milestone 3 (Implemented):**
   - Per-tenant metadata and connection caches (partitioned SQLx pools, plugin connection metadata cache, and live missing-database selections with bounded LRU eviction and revocation/disconnect invalidation).
   - Group/team-based grant subjects (`subject_type: "user" | "group"` with backward-compatible `"user"` default and legacy `user_id` alias, gateway `x-tabularis-groups` header validation and session binding, user+group `allowed_databases` union, and live group grant narrowing/revocation teardown).

## Open design questions for review

1. **Revocation granularity when a user holds multiple grants:** Should revoking one connection grant clear only that connection's active state + close WebSockets (keeping the user's cookie and other granted connections usable), or invalidate the whole session? This design proposes closing the WebSocket stream (which reconnects cleanly) and clearing session-owned tasks/handles while keeping the session cookie valid for any other still-granted connections; a full session logout is an easy alternative if preferred.
2. **CLI flag name:** `--access-scope instance|tenant` vs a boolean `--tenant-isolation`.
3. **Milestone 1 handling of shared workspace commands (saved queries, history, notebooks):** Failing closed (`403 tenant_access_denied`) in Milestone 1 keeps Milestone 1 small and guarantees zero cross-tenant leaks before Milestone 2 partitions workspace storage. Confirm that failing closed is preferred over deferring enforcement until Milestone 2.
