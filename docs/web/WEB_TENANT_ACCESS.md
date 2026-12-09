# Per-user and tenant-scoped access (design)

> [!NOTE]
> **Status: Proposed design for issue #1276.** See [ADR-0007](../architecture/decisions/ADR-0007-web-tenant-access.md) for the binding architectural decisions and rejected alternatives. Until Milestone 1 lands, `--access-scope tenant` is not yet available and `managed-only` mode continues to share all instance connections across authenticated users (see [WEB_MANAGED_MODE.md](WEB_MANAGED_MODE.md)).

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

Required environment variables (same rules as [WEB_REMOTE_SECURITY.md](WEB_REMOTE_SECURITY.md) and [WEB_PROVISIONING.md](WEB_PROVISIONING.md)):

- `TABULARIS_WEB_PROXY_SECRET` (at least 32 bytes)
- `TABULARIS_PROVISIONING_TOKEN` or `TABULARIS_PROVISIONING_TOKEN_FILE` (at least 32 non-whitespace bytes)

Startup fails closed if `--access-scope tenant` is combined with:

- `--auth` other than `proxy` (or omitted);
- `--connection-mode standalone`, `--managed-allow-branding`, or `--managed-allow-organization`;
- missing provisioning token;
- `--allow-high-risk`.

Default `--access-scope instance` preserves existing standalone and managed-only behavior.

## Trusted gateway headers

On every browser HTTP request and WebSocket upgrade (`/api/v1/events`), the reverse proxy must inject:

| Header | Validation | Notes |
| --- | --- | --- |
| `x-tabularis-proxy-secret` | Constant-time SHA-256 match against `TABULARIS_WEB_PROXY_SECRET` | Existing proxy auth gate |
| `x-tabularis-user` | `1–256` bytes, no ASCII control chars (in `--access-scope tenant`, also trimmed non-empty) | External user identifier; `--access-scope instance` keeps existing `verify_proxy_request` validation unchanged |
| `x-tabularis-tenant` | `1–256` bytes, trimmed non-empty, no ASCII control chars | Required only when `--access-scope tenant` |

The reverse proxy must strip any client-supplied copies of these headers at the edge before setting its own. Tabularis strips all three headers from the incoming `Request` before handler dispatch (`transport/web/server.rs`). Missing or invalid headers return `401 Unauthorized` before cookie authentication runs.

## Machine grant API

Extends the machine-only provisioning router (`transport/web/provisioning.rs`), using the same `Authorization: Bearer <token>`, `Host`, no-`Origin`, `Cache-Control: no-store`, and 1 MiB body guards as `/api/v1/provisioning/connections`:

- `PUT /api/v1/provisioning/grants`: create or replace one grant keyed by `(tenant_id, user_id, connection_id)`.
- `GET /api/v1/provisioning/grants`: list grants, optionally filtered by query parameters `tenant_id`, `user_id`, and `connection_id`.
- `DELETE /api/v1/provisioning/grants`: revoke one grant by `(tenant_id, user_id, connection_id)`. Idempotent: returns `204 No Content` even if already absent.

### Upsert request

```json
{
  "tenant_id": "tenant-a",
  "user_id": "alice",
  "connection_id": "provisioned-cust-a-pg",
  "allowed_databases": ["app_prod"]
}
```

- `tenant_id` and `user_id` follow the tenant-mode gateway header validation rules (`1–256` bytes, non-empty, no control characters or leading/trailing whitespace).
- `connection_id` must match an existing saved connection; unknown IDs return `404` (`not_found`).
- `allowed_databases` is optional (`null` or omitted means any database permitted by the connection's own configuration; a list must contain non-empty trimmed database names and restricts the effective target database—explicit override or saved connection default resolved by `driver_and_params`—strictly to that set).
- `PUT` returns `200` with the stored grant record. Errors use the existing `{"error":{"code":"..."}}` envelope: `400` (`invalid_grant`), `401` (`invalid_provisioning_token`), `403` (`machine_request_required`), `404` (`not_found`), `413` (body limit), `500` (`provisioning_failed`).

### Persistence and lifecycle

Grants are persisted in `access_grants.json` (private `0600` file via `persistence::write_private_file`) under the runtime config directory, separate from `connections.json`. All reads/writes that mutate connections or grants serialize on `ApplicationState::provisioning_lock`.

Deleting a connection via `DELETE /api/v1/provisioning/connections/{external_ref}` removes grants referencing `provisioned-{external_ref}` from `access_grants.json` (atomic write-and-rename) **before** removing the connection from `connections.json`, all under `provisioning_lock`. A crash between the two writes fails closed (no active grants) rather than leaving orphaned grants behind. On startup and before creating a brand-new `provisioned-{external_ref}` via `PUT`, Tabularis also prunes any grants referencing missing connection IDs under `provisioning_lock` so recreated references can never inherit stale grants.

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

**Identity switch check:** If Alice's browser later sends the same cookie while the gateway now asserts `x-tabularis-user: bob` / `x-tabularis-tenant: tenant-b`, middleware detects `session.principal != request_principal`, calls `security.logout(&session)`, `events.remove_session(session_id)`, and `rpc.clear_session(session_id)`, and issues a fresh session bound to `(tenant-b, bob)`. Alice's old cookie cannot be reused across identities.

### Step 2: Listing and opening the assigned connection

1. The frontend calls `POST /api/v1/rpc/get_connections` (with valid cookie + `x-tabularis-csrf` + `Origin`).
2. `RpcDispatcher::dispatch` builds `ApplicationRequestContext` with `session_id` and `principal = Some((tenant-a, alice))`.
3. `application/connections.rs` loads redacted connections and filters them through `AccessGrantStore::filter_connections(&principal, connections)`:
   - Alice receives **only** `[provisioned-cust-a-pg]`, with its database list narrowed to `["app_prod"]`.
   - `provisioned-cust-b-pg` is never returned; groups and tags not referenced by Alice's granted connections are omitted.
4. Alice opens `provisioned-cust-a-pg` via `open_saved_connection` and runs queries via `execute_query` / `get_tables`:
   - `rpc_tenant_policy::authorize` extracts `connectionId = "provisioned-cust-a-pg"` and resolves the effective target database (an explicit non-empty `database` override, or the connection's saved default `app_prod` when omitted) before dispatch.
   - `AccessGrantStore::authorize(&principal, "provisioned-cust-a-pg", effective_db)` succeeds for omitted overrides (resolving to `app_prod`) and explicit `database: "app_prod"`. If the saved default were `postgres` while `allowed_databases` only permitted `["app_prod"]`, omitting the override would return `403 tenant_access_denied`.
   - `audit_event` logs `tenant=tenant-a user=alice connection_id=provisioned-cust-a-pg` (no credentials or row data).
5. **Direct bypass attempts fail closed:**
   - Alice calls `get_connection_by_id`, `open_saved_connection`, `get_tables`, or `execute_query` with `connectionId: "provisioned-cust-b-pg"` (or a guessed ID `"provisioned-nonexistent"`): `rpc_tenant_policy` returns HTTP `403` `{"error":{"code":"tenant_access_denied"}}` in both cases.
   - Alice calls `plan_table_transfer` with `sourceConnectionId: "provisioned-cust-a-pg"` and `targetConnectionId: "provisioned-cust-b-pg"`: every referenced connection ID is checked, so the request returns `403 tenant_access_denied`.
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

1. **Persist revocation and bump epoch:** Removes `(tenant-a, alice, provisioned-cust-a-pg)` from `access_grants.json`, updates the in-memory grant store, and increments the monotonic grant epoch **before** sweeping active handles.
2. **Locate affected sessions:** Queries `LocalSessionSecurity::session_ids_for_principal("tenant-a", "alice")`.
3. **Close event streams:** Calls `WebEventBus::remove_session(session_id)` for each affected session, immediately dropping all WebSocket senders so Alice stops receiving events for the revoked connection.
4. **Clear session-owned runtime state:** Calls `ApplicationApi::clear_session(session_id)` (or connection-scoped cleanup for that session), which:
   - aborts tracked query/export/dump tasks (`queries::cancel_session_queries`, `database_transfers::cancel_session_jobs`, `generic_exports::cancel_session_exports`);
   - releases pinned tab/transaction sessions (`query_sessions::clear_owner`) and routine debuggers (`routine_debug::release`);
   - removes `web_active_connections` and `web_approval_owners` entries for that session.
5. **Audit log:** Records `event=grant_revoked tenant=tenant-a user=alice connection_id=provisioned-cust-a-pg`.
6. **Bob (`tenant-b`) is unaffected:** Bob's sessions, WebSocket stream, and queries on `provisioned-cust-b-pg` continue uninterrupted.
7. **Alice's next request:** Even though Alice's `tabularis_session` cookie is still valid for the gateway, her next RPC referencing `provisioned-cust-a-pg` immediately returns `403 tenant_access_denied`, and `get_connections` returns `[]`.

### In-flight query and transaction limits

Revocation provides immediate API-boundary enforcement and best-effort local task cancellation, with the same database-side caveat documented in [WEB_PROVISIONING.md](WEB_PROVISIONING.md#runtime-lifecycle):

- Requests admitted **after** revocation are always blocked before reaching any driver.
- Requests authorized just before revocation cannot slip past the handle sweep: every query, transfer, export, or pinned session registers its abort handle before invoking the driver and immediately rechecks authorization against the current grant store (or grant epoch) after registration. If revoked in the gap, it deregisters its handle and returns `403 tenant_access_denied` without starting database work.
- Tracked in-flight Rust tasks for the revoked session are aborted and pinned query/transaction sessions are dropped from `query_sessions`, closing the session handle.
- Only a statement already dispatched to the database server over a pooled connection may continue executing on the database server until it finishes or the server closes/cancels it; database-side rollback or immediate kill is not guaranteed by Tabularis alone. For urgent revocation, rotate or revoke the database account as well.

## Command and event isolation matrix

`rpc_tenant_policy.rs` exhaustively classifies every `RpcCommand`:

| Category | Commands | Milestone 1 behavior | Milestone 2 target |
| --- | --- | --- | --- |
| Connection-scoped | `GetConnectionById`, `OpenSavedConnection`, `RegisterActiveConnection`, `DisconnectConnection`, `CancelQuery`, all `Query`, `Metadata`, `DatabaseObject`, `Record`, `GenericExport`, `DatabaseTransfer` commands | Allowed only if `(tenant, user)` holds a grant for every referenced connection ID and the resolved effective target database (explicit override or saved connection default) | Unchanged (plus per-tenant cache keys where metadata caches exist) |
| Catalogue-filtered | `GetConnections`, `GetConnectionsWithGroups`, `GetConnectionGroups`, `ListConnectionTags`, `GetActiveConnections` | Filtered to connections granted to `(tenant, user)` and groups/tags referenced by them | Unchanged |
| Session/read-only metadata | `IsDebugMode`, `GetRegisteredDrivers`, `GetDriverManifest`, `Theme` (read-only), `HostSettings` (read-only) | Allowed | Unchanged |
| Managed-mode denied | Connection CRUD/import/export, backups, tunnel CRUD/test, credential profile CRUD | Already denied by `managed_policy` (`403 managed_connection_denied`) | Unchanged |
| Shared workspace stores | `Persistence` (saved queries, query history), `Notebook`, `UiState` writes, `Ai`, `Operational` (`get_logs`) | Denied fail-closed (`403 tenant_access_denied`) in Milestone 1 so shared instance files never leak across tenants | Partitioned storage per `(tenant_id, user_id)` / `(tenant_id, connection_id)` |

For `WebEventBus`: in `--access-scope tenant` mode, unscoped (`target_session: None`) broadcasts of `AuthorizationLevel::Database` events (`connections:active-changed`, `connection-metadata-invalidated`, `query-status`, `session-transaction-state`, progress events) are not fanned out across other tenants' sessions; only session-targeted (`target_session: Some(session_id)`) events are delivered.

## Rollout plan

1. **PR 1 (this PR):** Architecture decision record ([ADR-0007](../architecture/decisions/ADR-0007-web-tenant-access.md)) and design specification (`WEB_TENANT_ACCESS.md`).
2. **PR 2 (Milestone 1):**
   - `--access-scope tenant` CLI flag and fail-closed startup validation.
   - `AuthenticatedPrincipal` in `application/access_control.rs`, `x-tabularis-tenant` verification, cookie-to-principal binding, and mismatch invalidation in `auth.rs` / `server.rs`.
   - `AccessGrantStore` (`access_grants.json`), machine `/api/v1/provisioning/grants` routes, cascade on connection delete, and live revocation teardown.
   - Exhaustive `rpc_tenant_policy.rs`, catalogue filtering in `application/connections.rs`, event broadcast scoping in `events.rs`, and `tenant=`/`user=` audit logging.
   - Adversarial integration test suite covering two tenants, direct RPC bypass, database-override escape, identity switch on an existing cookie, live revocation (RPC denial + WebSocket close), and standalone regression checks.
3. **PR 3 (Milestone 2):**
   - Tenant-partitioned storage for saved queries, query history, notebooks, UI state, and per-tenant metadata/connection caches.
   - Group/team-based grant subjects (`subject_type: "user" | "group"` with gateway `x-tabularis-groups`) if needed by operators.
   - Optional Web UI polish for revoked-connection handling (clear message instead of generic error toast when a previously open tab receives `tenant_access_denied`).

## Open design questions for review

1. **Revocation granularity when a user holds multiple grants:** Should revoking one connection grant clear only that connection's active state + close WebSockets (keeping the user's cookie and other granted connections usable), or invalidate the whole session? This design proposes closing the WebSocket stream (which reconnects cleanly) and clearing session-owned tasks/handles while keeping the session cookie valid for any other still-granted connections; a full session logout is an easy alternative if preferred.
2. **CLI flag name:** `--access-scope instance|tenant` vs a boolean `--tenant-isolation`.
3. **Milestone 1 handling of shared workspace commands (saved queries, history, notebooks):** Failing closed (`403 tenant_access_denied`) in Milestone 1 keeps Milestone 1 small and guarantees zero cross-tenant leaks before Milestone 2 partitions workspace storage. Confirm that failing closed is preferred over deferring enforcement until Milestone 2.
