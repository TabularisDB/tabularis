# ADR-0007: Opt-in per-user and tenant-scoped access in Tabularis Web

- **Status:** Proposed
- **Date:** 2026-12-09
- **Issue:** #1276

## Context

Managed mode (`--connection-mode managed-only`, #1273) and the machine provisioning API (`WEB_PROVISIONING.md`, #1274) let an operator control a Tabularis Web instance's connection set. Proxy authentication (`--auth proxy`) verifies a shared gateway secret (`x-tabularis-proxy-secret`) and a non-empty user header (`x-tabularis-user`) on each request.

Even with both enabled, `authenticate_proxy` in `src-tauri/src/transport/web/auth.rs` discards the supplied user string once the session is created, `ApplicationRequestContext` carries no external principal, and every authenticated session shares the entire instance catalogue, caches, events, and workspace files. Shared multi-customer deployments need server-enforced per-user and per-tenant connection authorization without turning Tabularis into an identity provider.

## Decision

Introduce an opt-in tenant access scope for `tabularis web` (`--access-scope tenant`, defaulting to `instance`) built on top of proxy authentication, managed-only mode, and the machine provisioning API.

### 1. Startup invariants

`--access-scope tenant` refuses to start unless:

- `--auth proxy` is set (password and local-bootstrap modes carry no external principal);
- `--connection-mode managed-only` is set without `--managed-allow-branding` or `--managed-allow-organization`;
- `TABULARIS_PROVISIONING_TOKEN` or `TABULARIS_PROVISIONING_TOKEN_FILE` is configured;
- `--allow-high-risk` is **not** set.

When `--access-scope` is omitted or set to `instance`, desktop and standalone/managed-only web behavior are unchanged.

### 2. Trusted identity and session binding

When `--access-scope tenant` is active, the authenticating reverse proxy must supply `x-tabularis-proxy-secret`, `x-tabularis-user`, and `x-tabularis-tenant` on every request, including WebSocket upgrades. All three headers are stripped before requests reach handlers.

A validated `(tenant_id, user_id)` pair forms an `AuthenticatedPrincipal` stored on `SessionRecord` and `AuthenticatedSession` (`transport/web/auth.rs`) and propagated on `ApplicationRequestContext.principal` (`application/api.rs`). Desktop and non-tenant web contexts keep `principal: None`.

If a request carries a `tabularis_session` cookie bound to a different `(tenant_id, user_id)` than the current request's gateway headers, the server immediately invalidates the old session (session store, `WebEventBus::remove_session`, and `ApplicationApi::clear_session`) before proceeding, so an existing cookie can never cross identity boundaries. Direct URLs such as `/connections/:connectionId/editor` remain navigation targets only and never grant access.

### 3. Administrator-managed grants outside `connections.json`

Access grants are stored in a dedicated private file (`access_grants.json`, mode `0600`), separate from `connections.json`, and managed solely through machine-authenticated endpoints under `/api/v1/provisioning/grants` (same `Authorization: Bearer <token>`, `Host`, and no-`Origin` guards as `/api/v1/provisioning/connections`). Every mutation to `access_grants.json` (`PUT`, narrowing, `DELETE`, connection-delete cascade, and orphan pruning) uses durable atomic private-file replacement (`0600` temp file in the same directory, `sync_all` the temp file, rename over `access_grants.json`, then sync the parent directory before reporting success) rather than truncating in place, so an interrupted write or power loss can neither corrupt the file nor restore a revoked grant. Browser sessions can never read or write grants.

Each grant binds `(tenant_id, user_id, connection_id)` with an optional `allowed_databases` allowlist:

- Omitted / `null` `allowed_databases` permits the databases configured on the connection itself.
- A non-empty `allowed_databases` list restricts the **effective database** that the driver or plugin will actually receive before dispatch—including an explicit database-override parameter when non-empty, schema-based routing on schema-less plugins with multi-database selections (where omitting `database` and setting `schema` selects that member database as `params.database`), or the saved connection's default database as resolved by `driver_and_params` when neither overrides it—to that exact set, intersected with any restrictions on the connection. Requests that omit the override remain allowed when the resolved effective database is in `allowed_databases`, and are denied when it falls outside it.
- Deleting a provisioned connection via `DELETE /api/v1/provisioning/connections/{external_ref}` runs under the existing `provisioning_lock` in a crash-safe order: it removes grants from `access_grants.json` (via atomic temp-file replacement) **before** deleting the connection from `connections.json`, so a crash between writes fails closed (connection present with no grants) instead of leaving orphaned grants. On startup and whenever `PUT /api/v1/provisioning/connections/{external_ref}` creates a new connection ID, Tabularis also prunes any grants referencing missing connection IDs under `provisioning_lock` so an orphaned grant can never reactivate if the same `provisioned-{external_ref}` is recreated.

### 4. Fail-closed authorization and uniform denials

An exhaustive policy table (`transport/web/rpc_tenant_policy.rs`, mirroring `rpc_managed_policy.rs`) classifies every `RpcCommand` variant so adding a command without choosing its tenant behavior fails compilation:

- **Connection-scoped commands** extract every referenced connection ID plus each endpoint's resolved effective database (after explicit override, schema-based plugin routing, or saved connection default), and verify the session's `AuthenticatedPrincipal` holds a matching grant before dispatch. For table transfers (`plan_table_transfer` / `start_table_transfer`), both `sourceConnectionId` (with `source_database` or its saved default) and `targetConnectionId` (with `target_database` or its saved default) are authorized independently against their respective grants. Data comparisons (`plan_data_compare` / `run_data_compare`) follow the same rule, and so does every later read of a finished comparison: its rows and its script name both endpoints again, so a grant revoked or narrowed in the meantime closes the stored result too. The databases have to be named as well, also where the comparison took the connection's default: a default that changes afterwards doesn't open rows of the old one. Where a plugin chose a database the host doesn't know, the finished comparison needs a grant for the whole connection.
- **Catalogue commands** (`get_connections`, `get_connections_with_groups`, `get_active_connections`) filter results in `application/connections.rs` to granted connections (and only groups/tags referenced by those connections).
- **Instance-wide shared workspace stores** (saved queries, query history, notebooks, shared UI state, shared AI/plugin mutation commands) are denied fail-closed in Milestone 1 until Milestone 2 partitions their storage by `(tenant_id, user_id)` and `(tenant_id, connection_id)`.
- Unauthorized and nonexistent connection IDs both return HTTP `403` with error code `tenant_access_denied` so callers cannot probe whether another tenant's connection ID exists.

### 5. Live revocation and in-flight boundaries

Revoking a grant (`DELETE /api/v1/provisioning/grants`) or **narrowing** an existing grant via `PUT /api/v1/provisioning/grants` (replacing `allowed_databases: null` with a list, or replacing a list with one that drops at least one previously allowed database) runs under `provisioning_lock`, durably persists `access_grants.json`, acquires the in-memory `AccessGrantStore` write lock to commit the change and bump a monotonic grant epoch while collecting and marking matching registered task handles as cancelled, and then tears down the affected sessions' work on that connection that was admitted under an older grant epoch (aborting those tracked query/dump/export handles, awaiting the acknowledgement of `driver.release_session` for each of those pinned tab/transaction sessions on that `(session_id, connection_id)`—matching `query_sessions::release_provisioned_connection` rather than fire-and-forget `release_connection`—and keying driver sessions by grant epoch so post-narrowing tab reuse cannot race an in-flight release, releasing routine debuggers, and clearing `web_active_connections` on full revoke) and closes active WebSocket event streams (`WebEventBus::remove_session`). Widening or identical no-op `PUT` updates persist durably without disrupting active tasks, pinned sessions, or WebSockets.

When a `PUT` narrows a grant (for example, from `["app_prod", "reporting"]` to `["app_prod"]`), connection-scoped teardown resets in-flight tasks and pinned tab/transaction sessions on that connection that were admitted before the narrowing committed (so no such session can retain state or `USE` context on the dropped database), while keeping the user's `tabularis_session` cookie valid, leaving other granted connections untouched, and keeping the retained database (`app_prod`) immediately usable for new RPCs and fresh tab sessions once the WebSocket reconnects.

**Admission point.** A connection-scoped request counts as *admitted* at exactly one point: its final authorization check, made while holding the `AccessGrantStore` read lock. Under that read lock the task confirms that its grant still covers the connection ID and effective database, confirms that its cancellation flag is unset, and records the current grant epoch on its registered handle. The task registers its abort handle and shared `AtomicBool` cancellation flag **before** this check, so the revocation sweep sees every task that can still be admitted. Revocation commits under the write lock, so each request is either admitted before the commit or sees the revoked grant (or its set flag), deregisters its handle, and fails with `403 tenant_access_denied` without starting database work.

Nothing holds a lock between admission and the driver call, because that would hold a lock across async I/O. An admitted task can therefore pause and initiate its driver call after revocation commits. The task checks its cancellation flag again just before the driver call, which narrows that window but is not part of the guarantee.

**Result check.** When the driver call returns, the task checks its grant again under the `AccessGrantStore` read lock before the RPC responds. If a revocation or narrowing that removes its connection or effective database committed in the meantime, the task discards the result and returns `403 tenant_access_denied`. The read lock orders this check against the commit, so a result reaches the caller only when its check ran before the commit. Work the driver has already done is not undone: a write that committed on the server stays committed.

**Teardown.** Teardown acts only on work admitted under a grant epoch older than the one the revocation or narrowing committed. A request on a retained database that is admitted after a narrowing commits carries the new epoch, and so does any pinned session it opens, so teardown leaves both alone. For older work, teardown aborts the task at its next await point and calls `driver.release_session` for its pinned sessions. It waits for each release to be acknowledged, not for earlier calls on that session to finish. A plugin can receive `release_session` while an earlier `execute_query` on the same key is still running, and may keep that session open until the call returns. The host has already dropped the key by then, so no tenant can reach the session again.

The operator-facing guarantee follows from these points:

- A request that is not admitted by the time a revocation or narrowing commits never reaches the driver. Every subsequent RPC for a revoked connection or dropped database fails with `403 tenant_access_denied`.
- A request admitted before the commit may still run its driver call after the commit, but its result reaches the caller only if its result check ran before the commit. Otherwise the RPC returns `403 tenant_access_denied`. Changes the call already made in the database are not rolled back.
- Teardown returns once each affected session's release is acknowledged. A plugin-side session, or a statement already sent to the database server, can stay open until the earlier call finishes or the server stops it.
- Urgent revocation still requires revoking or rotating the database account.

### 6. Event and audit boundaries

In `--access-scope tenant` mode, `WebEventBus` suppresses unscoped instance-wide broadcasts for connection-related events so one tenant never observes another tenant's active-connection, metadata-invalidation, progress, or transaction-state events. Audit log entries on `tabularis::web_audit` include `tenant=` and `user=` alongside `request_id` and `session_id`, without logging credentials or query results.

Database read/write enforcement remains the responsibility of restricted database accounts; UI flags or SQL classification are not treated as a tenant security boundary.

## Consequences

- Shared multi-tenant deployments gain server-enforced, opt-in isolation without changing desktop or standalone web defaults.
- Adding any new RPC command requires an explicit tenant-scope classification at compile time.
- Milestone 1 delivers end-to-end sign-in, assigned connection access, database-target scoping, and live revocation while failing closed on shared workspace features (saved queries, history, notebooks, UI state) until Milestone 2 adds per-tenant storage.
- Connection pools remain keyed by connection ID; sharing one provisioned connection across multiple tenants with different database credentials is discouraged, so operators should provision separate connections per tenant.
- Adversarial cross-tenant integration tests (two tenants, direct RPC bypass, database-override and schema-routing escape, two-endpoint table transfer escape, cookie identity switch, live revocation via `DELETE`, live grant narrowing via `PUT`, revocation that commits between a request's admission and its driver call, revocation that commits after a driver call returns but before its result check, and a retained-database session opened after a narrowing that must survive teardown) are required before the feature ships.

## Rejected alternatives

### Store grants inside `connections.json`

Rejected because mixing authorization policy into connection definitions couples connection updates with user membership churn, makes grant listing/revocation race against connection payloads, and risks leaking grant metadata into backup/export paths.

### Filter only `get_connections` and rely on hidden IDs

Rejected because predictable IDs (such as `provisioned-<external_ref>`) or direct URL navigation (`/connections/:id/editor`) would let any authenticated user call `open_saved_connection` or `execute_query` directly.

### Trust tenant or user headers only on initial sign-in

Rejected because a long-lived session cookie would keep working after the gateway switched accounts or revoked the user's session, violating the requirement that existing cookies cannot bypass identity changes.

### Accept tenant or user identity from browser request bodies or URLs

Rejected because browsers are untrusted clients; identity must come exclusively from verified gateway headers stripped before application dispatch.

### Allow shared saved queries, history, and notebooks in Milestone 1

Rejected because those stores are currently instance-wide files/tables; allowing them before per-tenant partitioning would leak SQL text and table names across tenants.
