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

Access grants are stored in a dedicated private file (`access_grants.json`, mode `0600`), separate from `connections.json`, and managed solely through machine-authenticated endpoints under `/api/v1/provisioning/grants` (same `Authorization: Bearer <token>`, `Host`, and no-`Origin` guards as `/api/v1/provisioning/connections`). Browser sessions can never read or write grants.

Each grant binds `(tenant_id, user_id, connection_id)` with an optional `allowed_databases` allowlist:

- Omitted / `null` `allowed_databases` permits the databases configured on the connection itself.
- A non-empty `allowed_databases` list restricts the **effective database** resolved before dispatch (an explicit database-override parameter when non-empty, or the saved connection's default database as resolved by `driver_and_params` when the override is omitted) to that exact set, intersected with any restrictions on the connection. Requests that omit the override remain allowed when the connection's effective default database is in `allowed_databases`, and are denied when the saved default is outside it.
- Deleting a provisioned connection via `DELETE /api/v1/provisioning/connections/{external_ref}` runs under the existing `provisioning_lock` in a crash-safe order: it removes and atomically renames `access_grants.json` **before** deleting the connection from `connections.json`, so a crash between writes fails closed (connection present with no grants) instead of leaving orphaned grants. On startup and whenever `PUT /api/v1/provisioning/connections/{external_ref}` creates a new connection ID, Tabularis also prunes any grants referencing missing connection IDs under `provisioning_lock` so an orphaned grant can never reactivate if the same `provisioned-{external_ref}` is recreated.

### 4. Fail-closed authorization and uniform denials

An exhaustive policy table (`transport/web/rpc_tenant_policy.rs`, mirroring `rpc_managed_policy.rs`) classifies every `RpcCommand` variant so adding a command without choosing its tenant behavior fails compilation:

- **Connection-scoped commands** extract every referenced connection ID (including both `sourceConnectionId` and `targetConnectionId` on table transfers) plus the effective target database (explicit override or saved connection default), and verify the session's `AuthenticatedPrincipal` holds a matching grant before dispatch.
- **Catalogue commands** (`get_connections`, `get_connections_with_groups`, `get_active_connections`) filter results in `application/connections.rs` to granted connections (and only groups/tags referenced by those connections).
- **Instance-wide shared workspace stores** (saved queries, query history, notebooks, shared UI state, shared AI/plugin mutation commands) are denied fail-closed in Milestone 1 until Milestone 2 partitions their storage by `(tenant_id, user_id)` and `(tenant_id, connection_id)`.
- Unauthorized and nonexistent connection IDs both return HTTP `403` with error code `tenant_access_denied` so callers cannot probe whether another tenant's connection ID exists.

### 5. Live revocation and in-flight boundaries

Revoking a grant (`DELETE /api/v1/provisioning/grants`) runs under `provisioning_lock`, removes the grant from `access_grants.json`, commits the removal to the in-memory grant store while bumping a monotonic grant epoch, and **then** tears down affected sessions' active runtime ownership (`clear_session` / connection-scoped cleanup: aborting tracked query/dump/export handles, releasing pinned tab/transaction sessions in `query_sessions`, clearing `web_active_connections`) and active WebSocket event streams (`WebEventBus::remove_session`).

To close the race between initial RPC authorization and task handle registration, every connection-scoped task registers its abort handle (or `query_sessions` entry) **before** invoking the driver and immediately rechecks grant authorization against the current grant store (or verifies the grant epoch unchanged) after registration. If the grant was revoked in the meantime, the task deregisters its handle and fails with `403 tenant_access_denied` without starting database work.

Every subsequent RPC for the revoked connection fails immediately with `403 tenant_access_denied`. Only operations already dispatched to the database server before revocation are outside this guarantee and may continue running server-side; urgent revocation still requires revoking the database account.

### 6. Event and audit boundaries

In `--access-scope tenant` mode, `WebEventBus` suppresses unscoped instance-wide broadcasts for connection-related events so one tenant never observes another tenant's active-connection, metadata-invalidation, progress, or transaction-state events. Audit log entries on `tabularis::web_audit` include `tenant=` and `user=` alongside `request_id` and `session_id`, without logging credentials or query results.

Database read/write enforcement remains the responsibility of restricted database accounts; UI flags or SQL classification are not treated as a tenant security boundary.

## Consequences

- Shared multi-tenant deployments gain server-enforced, opt-in isolation without changing desktop or standalone web defaults.
- Adding any new RPC command requires an explicit tenant-scope classification at compile time.
- Milestone 1 delivers end-to-end sign-in, assigned connection access, database-target scoping, and live revocation while failing closed on shared workspace features (saved queries, history, notebooks, UI state) until Milestone 2 adds per-tenant storage.
- Connection pools remain keyed by connection ID; sharing one provisioned connection across multiple tenants with different database credentials is discouraged, so operators should provision separate connections per tenant.
- Adversarial cross-tenant integration tests (two tenants, direct RPC bypass, database-override escape, cookie identity switch, and live revocation) are required before the feature ships.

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
