//! Per-user and tenant-scoped access control for Tabularis Web (`--access-scope tenant`).
//!
//! Stores administrator-managed access grants in a dedicated private file
//! (`access_grants.json`, mode `0600`) separate from `connections.json`, tracks
//! monotonic grant epochs and in-flight connection-scoped tasks, and enforces
//! fail-closed admission and post-driver result checks.

use crate::models::{DatabaseSelection, SavedConnection};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use tokio::task::AbortHandle;
use uuid::Uuid;

pub const ACCESS_GRANTS_FILE_NAME: &str = "access_grants.json";
pub const TENANT_ACCESS_DENIED: &str = "tenant_access_denied";
pub const MAX_IDENTIFIER_BYTES: usize = 256;

/// Access isolation scope for `tabularis web`.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum AccessScope {
    /// Existing instance-wide access (default).
    #[default]
    Instance,
    /// Per-user and tenant-scoped access enforced by `AccessGrantStore`.
    Tenant,
}

impl AccessScope {
    pub fn is_tenant(self) -> bool {
        matches!(self, Self::Tenant)
    }
}

/// Validated external identity asserted by the authenticating reverse proxy.
#[derive(Clone, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthenticatedPrincipal {
    pub tenant_id: String,
    pub user_id: String,
}

impl AuthenticatedPrincipal {
    pub fn new(tenant_id: &str, user_id: &str) -> Result<Self, &'static str> {
        validate_identifier(tenant_id)?;
        validate_identifier(user_id)?;
        Ok(Self {
            tenant_id: tenant_id.to_string(),
            user_id: user_id.to_string(),
        })
    }
}

/// Validate a tenant or user identifier: 1–256 bytes, trimmed non-empty, no ASCII control chars.
pub fn validate_identifier(value: &str) -> Result<(), &'static str> {
    if value.is_empty()
        || value.len() > MAX_IDENTIFIER_BYTES
        || value.trim() != value
        || value.chars().any(char::is_control)
    {
        return Err("invalid_grant");
    }
    Ok(())
}

/// Deterministic, filesystem-safe private workspace root for one authenticated principal:
/// `<base_config_dir>/tenants/<sha256_hex(tenant_id)>/users/<sha256_hex(user_id)>`.
///
/// Hashing both identifiers prevents path traversal, case-folding collisions,
/// and OS filename limits while keeping storage partitioned per `(tenant_id, user_id)`.
pub fn principal_workspace_dir(
    base_config_dir: &Path,
    principal: &AuthenticatedPrincipal,
) -> PathBuf {
    base_config_dir
        .join("tenants")
        .join(sha256_hex(&principal.tenant_id))
        .join("users")
        .join(sha256_hex(&principal.user_id))
}

fn sha256_hex(input: &str) -> String {
    use sha2::{Digest, Sha256};
    use std::fmt::Write;

    let digest = Sha256::digest(input.as_bytes());
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

/// Unique key for one grant record.
#[derive(Clone, Debug, Deserialize, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(deny_unknown_fields)]
pub struct AccessGrantKey {
    pub tenant_id: String,
    pub user_id: String,
    pub connection_id: String,
}

impl AccessGrantKey {
    pub fn validate(&self) -> Result<(), &'static str> {
        validate_identifier(&self.tenant_id)?;
        validate_identifier(&self.user_id)?;
        if self.connection_id.is_empty()
            || self.connection_id.len() > MAX_IDENTIFIER_BYTES
            || self.connection_id.trim() != self.connection_id
            || self.connection_id.chars().any(char::is_control)
        {
            return Err("invalid_grant");
        }
        Ok(())
    }
}

/// One administrator-managed grant record persisted in `access_grants.json`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct AccessGrant {
    pub tenant_id: String,
    pub user_id: String,
    pub connection_id: String,
    #[serde(default)]
    pub allowed_databases: Option<Vec<String>>,
}

impl AccessGrant {
    pub fn key(&self) -> AccessGrantKey {
        AccessGrantKey {
            tenant_id: self.tenant_id.clone(),
            user_id: self.user_id.clone(),
            connection_id: self.connection_id.clone(),
        }
    }

    pub fn validate_and_normalize(mut self) -> Result<Self, &'static str> {
        self.key().validate()?;
        if let Some(databases) = self.allowed_databases.take() {
            if databases.is_empty() {
                return Err("invalid_grant");
            }
            let mut normalized = Vec::with_capacity(databases.len());
            let mut seen = HashSet::with_capacity(databases.len());
            for db in databases {
                let trimmed = db.trim();
                if trimmed.is_empty()
                    || trimmed != db
                    || db.len() > MAX_IDENTIFIER_BYTES
                    || db.chars().any(char::is_control)
                {
                    return Err("invalid_grant");
                }
                if seen.insert(db.clone()) {
                    normalized.push(db);
                }
            }
            self.allowed_databases = Some(normalized);
        }
        Ok(self)
    }
}

/// Optional query filters for `GET /api/v1/provisioning/grants`.
#[derive(Clone, Debug, Default, Deserialize)]
pub struct GrantFilter {
    pub tenant_id: Option<String>,
    pub user_id: Option<String>,
    pub connection_id: Option<String>,
}

/// Outcome of committing a grant mutation to `AccessGrantStore`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum GrantMutationKind {
    Unchanged,
    Widened,
    Narrowed,
    Revoked,
}

impl GrantMutationKind {
    pub fn is_disruptive(self) -> bool {
        matches!(self, Self::Narrowed | Self::Revoked)
    }
}

/// Result returned when a disruptive grant mutation commits.
pub struct GrantCommitOutcome {
    pub kind: GrantMutationKind,
    pub committed_epoch: u64,
    pub abort_handles: Vec<AbortHandle>,
}

#[derive(Deserialize, Serialize)]
struct PersistedGrantsFile {
    version: u32,
    grants: Vec<AccessGrant>,
}

/// Whether a connection-scoped RPC checks only connection membership or also an effective database.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum DatabaseCheck {
    /// Connection-level command (e.g. `open_saved_connection`, `get_connection_by_id`):
    /// any active grant for `connection_id` suffices.
    ConnectionOnly,
    /// Database-targeted command: if the grant restricts `allowed_databases`, the resolved
    /// effective database must be `Some(db)` and present in `allowed_databases`.
    EffectiveDatabase(Option<String>),
}

/// One authorization target extracted from an incoming connection-scoped RPC.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ConnectionAccessTarget {
    pub connection_id: String,
    pub database_check: DatabaseCheck,
}

/// In-flight connection-scoped task tracked for epoch-scoped revocation teardown.
pub struct TrackedTask {
    id: u64,
    principal: AuthenticatedPrincipal,
    /// `(connection_id, admitted_epoch)` pairs. `0` until admitted under the
    /// `AccessGrantStore` read lock; then `>= 1` (per-grant epoch for that connection).
    connection_epochs: Vec<(String, AtomicU64)>,
    cancelled: AtomicBool,
    abort_handle: AbortHandle,
}

impl TrackedTask {
    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }
}

/// RAII registration guard that deregisters a task from `AccessGrantStore` on drop.
pub struct TaskRegistration {
    store: AccessGrantStore,
    task: Arc<TrackedTask>,
}

impl TaskRegistration {
    pub fn task(&self) -> &Arc<TrackedTask> {
        &self.task
    }

    pub fn is_cancelled(&self) -> bool {
        self.task.is_cancelled()
    }
}

impl Drop for TaskRegistration {
    fn drop(&mut self) {
        self.store.deregister_task(self.task.id);
    }
}

struct GrantState {
    grants: BTreeMap<AccessGrantKey, Option<Vec<String>>>,
    /// Per-`(tenant_id, user_id, connection_id)` monotonic generation counter.
    /// Scoped per grant so revoking or narrowing one tenant's grant never
    /// perturbs another tenant's open transactions or session keys.
    epochs: BTreeMap<AccessGrantKey, u64>,
}

struct StoreInner {
    state: RwLock<GrantState>,
    tasks: Mutex<HashMap<u64, Arc<TrackedTask>>>,
    next_task_id: AtomicU64,
    #[cfg(test)]
    test_hooks: Mutex<HashMap<(String, TenantHookPoint), TestBarrier>>,
}

#[cfg(test)]
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum TenantHookPoint {
    BeforeAdmission,
    AfterAdmission,
    BeforeResultCheck,
}

#[cfg(test)]
pub struct TestBarrier {
    reached: tokio::sync::oneshot::Sender<()>,
    release: tokio::sync::oneshot::Receiver<()>,
}

#[cfg(test)]
pub struct TestHookHandle {
    pub reached: tokio::sync::oneshot::Receiver<()>,
    pub release: tokio::sync::oneshot::Sender<()>,
}

/// In-memory + durably persisted tenant access grant store.
#[derive(Clone)]
pub struct AccessGrantStore {
    inner: Arc<StoreInner>,
}

impl Default for AccessGrantStore {
    fn default() -> Self {
        Self::empty()
    }
}

impl AccessGrantStore {
    pub fn empty() -> Self {
        Self {
            inner: Arc::new(StoreInner {
                state: RwLock::new(GrantState {
                    grants: BTreeMap::new(),
                    epochs: BTreeMap::new(),
                }),
                tasks: Mutex::new(HashMap::new()),
                next_task_id: AtomicU64::new(1),
                #[cfg(test)]
                test_hooks: Mutex::new(HashMap::new()),
            }),
        }
    }

    pub fn load_from_dir(config_dir: &Path) -> Result<Self, String> {
        let path = grants_file_path(config_dir);
        let grants = match std::fs::read_to_string(&path) {
            Ok(content) => {
                let parsed: PersistedGrantsFile = serde_json::from_str(&content)
                    .map_err(|e| format!("Failed to parse {}: {e}", path.display()))?;
                let mut map = BTreeMap::new();
                for grant in parsed.grants {
                    let normalized = grant
                        .validate_and_normalize()
                        .map_err(|_| format!("Invalid grant entry in {}", path.display()))?;
                    map.insert(normalized.key(), normalized.allowed_databases);
                }
                map
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
            Err(err) => {
                return Err(format!("Failed to read {}: {err}", path.display()));
            }
        };
        Ok(Self {
            inner: Arc::new(StoreInner {
                state: RwLock::new(GrantState {
                    grants,
                    epochs: BTreeMap::new(),
                }),
                tasks: Mutex::new(HashMap::new()),
                next_task_id: AtomicU64::new(1),
                #[cfg(test)]
                test_hooks: Mutex::new(HashMap::new()),
            }),
        })
    }

    #[cfg(test)]
    pub fn install_test_hook(
        &self,
        request_id: impl Into<String>,
        point: TenantHookPoint,
    ) -> TestHookHandle {
        let (reached_tx, reached_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        self.inner
            .test_hooks
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(
                (request_id.into(), point),
                TestBarrier {
                    reached: reached_tx,
                    release: release_rx,
                },
            );
        TestHookHandle {
            reached: reached_rx,
            release: release_tx,
        }
    }

    #[cfg(test)]
    pub async fn run_test_hook(&self, request_id: &str, point: TenantHookPoint) {
        let barrier = self
            .inner
            .test_hooks
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&(request_id.to_string(), point));
        if let Some(barrier) = barrier {
            let _ = barrier.reached.send(());
            let _ = barrier.release.await;
        }
    }

    /// Current monotonic generation for `(tenant_id, user_id, connection_id)` (starts at 1).
    pub fn current_epoch_for(&self, key: &AccessGrantKey) -> u64 {
        let state = self.inner.state.read().unwrap_or_else(|e| e.into_inner());
        state.epochs.get(key).copied().unwrap_or(1)
    }

    /// Replace the in-memory grants map from a freshly loaded store (used at startup).
    pub fn replace_from(&self, loaded: AccessGrantStore) {
        let next = loaded
            .inner
            .state
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .grants
            .clone();
        let mut state = self.inner.state.write().unwrap_or_else(|e| e.into_inner());
        state.grants = next;
    }

    pub fn list(&self, filter: &GrantFilter) -> Vec<AccessGrant> {
        let state = self.inner.state.read().unwrap_or_else(|e| e.into_inner());
        state
            .grants
            .iter()
            .filter(|(k, _)| {
                filter
                    .tenant_id
                    .as_deref()
                    .map_or(true, |t| k.tenant_id == t)
                    && filter.user_id.as_deref().map_or(true, |u| k.user_id == u)
                    && filter
                        .connection_id
                        .as_deref()
                        .map_or(true, |c| k.connection_id == c)
            })
            .map(|(k, allowed)| AccessGrant {
                tenant_id: k.tenant_id.clone(),
                user_id: k.user_id.clone(),
                connection_id: k.connection_id.clone(),
                allowed_databases: allowed.clone(),
            })
            .collect()
    }

    /// Check whether `principal` holds a grant covering `connection_id` and `effective_database`.
    pub fn authorize(
        &self,
        principal: &AuthenticatedPrincipal,
        connection_id: &str,
        effective_database: Option<&str>,
    ) -> bool {
        let state = self.inner.state.read().unwrap_or_else(|e| e.into_inner());
        authorize_in_map(
            &state.grants,
            principal,
            connection_id,
            &DatabaseCheck::EffectiveDatabase(effective_database.map(str::to_string)),
        )
    }

    /// Check whether `principal` holds grants covering every target in `targets`.
    pub fn authorize_all(
        &self,
        principal: &AuthenticatedPrincipal,
        targets: &[ConnectionAccessTarget],
    ) -> bool {
        let state = self.inner.state.read().unwrap_or_else(|e| e.into_inner());
        targets.iter().all(|target| {
            authorize_in_map(
                &state.grants,
                principal,
                &target.connection_id,
                &target.database_check,
            )
        })
    }

    /// Register a connection-scoped task BEFORE its admission check so any
    /// concurrent revocation/narrowing sweep observes it.
    pub fn register_task(
        &self,
        principal: AuthenticatedPrincipal,
        connection_ids: Vec<String>,
        abort_handle: AbortHandle,
    ) -> TaskRegistration {
        let id = self.inner.next_task_id.fetch_add(1, Ordering::Relaxed);
        let connection_epochs = connection_ids
            .into_iter()
            .map(|cid| (cid, AtomicU64::new(0)))
            .collect();
        let task = Arc::new(TrackedTask {
            id,
            principal,
            connection_epochs,
            cancelled: AtomicBool::new(false),
            abort_handle,
        });
        self.inner
            .tasks
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(id, task.clone());
        TaskRegistration {
            store: self.clone(),
            task,
        }
    }

    fn deregister_task(&self, id: u64) {
        self.inner
            .tasks
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&id);
    }

    /// Single admission point: holds the `AccessGrantStore` read lock to verify
    /// that the task is not cancelled and that all targets are authorized, then
    /// stamps the current grant epoch onto the task handle before releasing the lock.
    pub fn admit_task(
        &self,
        registration: &TaskRegistration,
        principal: &AuthenticatedPrincipal,
        targets: &[ConnectionAccessTarget],
    ) -> Option<u64> {
        let state = self.inner.state.read().unwrap_or_else(|e| e.into_inner());
        if registration.task.cancelled.load(Ordering::Acquire) {
            return None;
        }
        let allowed = targets.iter().all(|target| {
            authorize_in_map(
                &state.grants,
                principal,
                &target.connection_id,
                &target.database_check,
            )
        });
        if !allowed {
            return None;
        }
        let mut primary_epoch = 1u64;
        for (idx, (cid, slot)) in registration.task.connection_epochs.iter().enumerate() {
            let key = AccessGrantKey {
                tenant_id: principal.tenant_id.clone(),
                user_id: principal.user_id.clone(),
                connection_id: cid.clone(),
            };
            let epoch = state.epochs.get(&key).copied().unwrap_or(1);
            slot.store(epoch, Ordering::Release);
            if idx == 0 {
                primary_epoch = epoch;
            }
        }
        Some(primary_epoch)
    }

    /// Post-driver result check under the `AccessGrantStore` read lock.
    pub fn check_result(
        &self,
        principal: &AuthenticatedPrincipal,
        targets: &[ConnectionAccessTarget],
    ) -> bool {
        self.authorize_all(principal, targets)
    }

    /// Filter a list of saved connections to those granted to `principal`,
    /// narrowing each connection's visible databases when `allowed_databases` is set.
    pub fn filter_connections(
        &self,
        principal: &AuthenticatedPrincipal,
        connections: Vec<SavedConnection>,
    ) -> Vec<SavedConnection> {
        let state = self.inner.state.read().unwrap_or_else(|e| e.into_inner());
        connections
            .into_iter()
            .filter_map(|mut conn| {
                let key = AccessGrantKey {
                    tenant_id: principal.tenant_id.clone(),
                    user_id: principal.user_id.clone(),
                    connection_id: conn.id.clone(),
                };
                let allowed = state.grants.get(&key)?;
                if let Some(allowed_dbs) = allowed {
                    narrow_connection_databases(&mut conn, allowed_dbs);
                }
                Some(conn)
            })
            .collect()
    }

    /// Filter active connection IDs to those granted to `principal`.
    pub fn filter_connection_ids(
        &self,
        principal: &AuthenticatedPrincipal,
        connection_ids: Vec<String>,
    ) -> Vec<String> {
        let state = self.inner.state.read().unwrap_or_else(|e| e.into_inner());
        connection_ids
            .into_iter()
            .filter(|id| {
                let key = AccessGrantKey {
                    tenant_id: principal.tenant_id.clone(),
                    user_id: principal.user_id.clone(),
                    connection_id: id.clone(),
                };
                state.grants.contains_key(&key)
            })
            .collect()
    }

    /// Return the grant's `allowed_databases` for `(principal, connection_id)` if granted.
    pub fn allowed_databases(
        &self,
        principal: &AuthenticatedPrincipal,
        connection_id: &str,
    ) -> Option<Option<Vec<String>>> {
        let state = self.inner.state.read().unwrap_or_else(|e| e.into_inner());
        let key = AccessGrantKey {
            tenant_id: principal.tenant_id.clone(),
            user_id: principal.user_id.clone(),
            connection_id: connection_id.to_string(),
        };
        state.grants.get(&key).cloned()
    }

    /// Durably upsert a grant and commit it under the write lock.
    /// Caller must hold `ApplicationState::provisioning_lock`.
    pub fn commit_upsert(
        &self,
        config_dir: &Path,
        grant: AccessGrant,
    ) -> Result<(AccessGrant, GrantCommitOutcome), String> {
        let grant = grant.validate_and_normalize().map_err(str::to_string)?;
        let key = grant.key();

        let (next_grants, kind) = {
            let state = self.inner.state.read().unwrap_or_else(|e| e.into_inner());
            let mut next = state.grants.clone();
            let previous = next.insert(key.clone(), grant.allowed_databases.clone());
            let kind = classify_upsert(previous.as_ref(), &grant.allowed_databases);
            (next, kind)
        };

        persist_grants_atomically(config_dir, &next_grants)?;

        let mut state = self.inner.state.write().unwrap_or_else(|e| e.into_inner());
        state.grants = next_grants;
        let (committed_epoch, abort_handles) = if kind.is_disruptive() {
            let next_epoch = state.epochs.get(&key).copied().unwrap_or(1) + 1;
            state.epochs.insert(key.clone(), next_epoch);
            let principal = AuthenticatedPrincipal {
                tenant_id: grant.tenant_id.clone(),
                user_id: grant.user_id.clone(),
            };
            let handles = self.mark_and_collect_tasks(&principal, &grant.connection_id, next_epoch);
            (next_epoch, handles)
        } else {
            let epoch = state.epochs.get(&key).copied().unwrap_or(1);
            (epoch, Vec::new())
        };
        drop(state);

        Ok((
            grant,
            GrantCommitOutcome {
                kind,
                committed_epoch,
                abort_handles,
            },
        ))
    }

    /// Durably revoke one grant by `(tenant_id, user_id, connection_id)`.
    /// Idempotent when already absent. Caller must hold `ApplicationState::provisioning_lock`.
    pub fn commit_delete(
        &self,
        config_dir: &Path,
        key: &AccessGrantKey,
    ) -> Result<GrantCommitOutcome, String> {
        key.validate().map_err(str::to_string)?;
        let (next_grants, existed) = {
            let state = self.inner.state.read().unwrap_or_else(|e| e.into_inner());
            let mut next = state.grants.clone();
            let existed = next.remove(key).is_some();
            (next, existed)
        };

        if !existed {
            return Ok(GrantCommitOutcome {
                kind: GrantMutationKind::Unchanged,
                committed_epoch: self.current_epoch_for(key),
                abort_handles: Vec::new(),
            });
        }

        persist_grants_atomically(config_dir, &next_grants)?;

        let mut state = self.inner.state.write().unwrap_or_else(|e| e.into_inner());
        state.grants = next_grants;
        let committed_epoch = state.epochs.get(key).copied().unwrap_or(1) + 1;
        state.epochs.insert(key.clone(), committed_epoch);
        let principal = AuthenticatedPrincipal {
            tenant_id: key.tenant_id.clone(),
            user_id: key.user_id.clone(),
        };
        let abort_handles =
            self.mark_and_collect_tasks(&principal, &key.connection_id, committed_epoch);
        drop(state);

        Ok(GrantCommitOutcome {
            kind: GrantMutationKind::Revoked,
            committed_epoch,
            abort_handles,
        })
    }

    /// Remove all grants referencing `connection_id` before deleting the connection.
    /// Returns affected principals + abort handles + committed epoch.
    /// Caller must hold `ApplicationState::provisioning_lock`.
    pub fn commit_delete_for_connection(
        &self,
        config_dir: &Path,
        connection_id: &str,
    ) -> Result<(Vec<AuthenticatedPrincipal>, GrantCommitOutcome), String> {
        let (next_grants, affected_principals) = {
            let state = self.inner.state.read().unwrap_or_else(|e| e.into_inner());
            let mut next = state.grants.clone();
            let mut principals = Vec::new();
            next.retain(|k, _| {
                if k.connection_id == connection_id {
                    principals.push(AuthenticatedPrincipal {
                        tenant_id: k.tenant_id.clone(),
                        user_id: k.user_id.clone(),
                    });
                    false
                } else {
                    true
                }
            });
            (next, principals)
        };

        if affected_principals.is_empty() {
            return Ok((
                Vec::new(),
                GrantCommitOutcome {
                    kind: GrantMutationKind::Unchanged,
                    committed_epoch: 1,
                    abort_handles: Vec::new(),
                },
            ));
        }

        persist_grants_atomically(config_dir, &next_grants)?;

        let mut state = self.inner.state.write().unwrap_or_else(|e| e.into_inner());
        state.grants = next_grants;
        let mut abort_handles = Vec::new();
        let mut max_epoch = 1u64;
        for principal in &affected_principals {
            let key = AccessGrantKey {
                tenant_id: principal.tenant_id.clone(),
                user_id: principal.user_id.clone(),
                connection_id: connection_id.to_string(),
            };
            let next_epoch = state.epochs.get(&key).copied().unwrap_or(1) + 1;
            state.epochs.insert(key, next_epoch);
            max_epoch = max_epoch.max(next_epoch);
            abort_handles.extend(self.mark_and_collect_tasks(principal, connection_id, next_epoch));
        }
        drop(state);

        Ok((
            affected_principals,
            GrantCommitOutcome {
                kind: GrantMutationKind::Revoked,
                committed_epoch: max_epoch,
                abort_handles,
            },
        ))
    }

    /// Prune any grants referencing connection IDs not present in `valid_connection_ids`.
    /// Caller must hold `ApplicationState::provisioning_lock` (or run at startup).
    pub fn prune_orphans(
        &self,
        config_dir: &Path,
        valid_connection_ids: &HashSet<String>,
    ) -> Result<usize, String> {
        let (next_grants, pruned_keys) = {
            let state = self.inner.state.read().unwrap_or_else(|e| e.into_inner());
            let mut next = state.grants.clone();
            let mut pruned = Vec::new();
            next.retain(|k, _| {
                if valid_connection_ids.contains(&k.connection_id) {
                    true
                } else {
                    pruned.push(k.clone());
                    false
                }
            });
            (next, pruned)
        };

        if pruned_keys.is_empty() {
            return Ok(0);
        }

        persist_grants_atomically(config_dir, &next_grants)?;
        let mut state = self.inner.state.write().unwrap_or_else(|e| e.into_inner());
        state.grants = next_grants;
        // Keep monotonic epochs intact (and advance them for pruned keys) so a
        // recreated connection ID can never reset its epoch back to 1.
        for key in &pruned_keys {
            let entry = state.epochs.entry(key.clone()).or_insert(1);
            *entry = entry.saturating_add(1);
        }
        Ok(pruned_keys.len())
    }

    /// Must be called while holding `self.inner.state.write()`.
    fn mark_and_collect_tasks(
        &self,
        principal: &AuthenticatedPrincipal,
        connection_id: &str,
        committed_epoch: u64,
    ) -> Vec<AbortHandle> {
        let tasks = self.inner.tasks.lock().unwrap_or_else(|e| e.into_inner());
        let mut handles = Vec::new();
        for task in tasks.values() {
            if &task.principal != principal {
                continue;
            }
            let Some((_, slot)) = task
                .connection_epochs
                .iter()
                .find(|(cid, _)| cid == connection_id)
            else {
                continue;
            };
            let admitted = slot.load(Ordering::Acquire);
            if admitted == 0 || admitted < committed_epoch {
                task.cancelled.store(true, Ordering::Release);
                handles.push(task.abort_handle.clone());
            }
        }
        handles
    }
}

fn grants_file_path(config_dir: &Path) -> PathBuf {
    config_dir.join(ACCESS_GRANTS_FILE_NAME)
}

fn authorize_in_map(
    grants: &BTreeMap<AccessGrantKey, Option<Vec<String>>>,
    principal: &AuthenticatedPrincipal,
    connection_id: &str,
    check: &DatabaseCheck,
) -> bool {
    let key = AccessGrantKey {
        tenant_id: principal.tenant_id.clone(),
        user_id: principal.user_id.clone(),
        connection_id: connection_id.to_string(),
    };
    let Some(allowed) = grants.get(&key) else {
        return false;
    };
    match (allowed, check) {
        (None, _) | (_, DatabaseCheck::ConnectionOnly) => true,
        (Some(list), DatabaseCheck::EffectiveDatabase(effective_database)) => effective_database
            .as_deref()
            .map(str::trim)
            .filter(|db| !db.is_empty())
            .is_some_and(|db| list.iter().any(|item| item == db)),
    }
}

fn classify_upsert(
    previous: Option<&Option<Vec<String>>>,
    next: &Option<Vec<String>>,
) -> GrantMutationKind {
    let Some(prev) = previous else {
        return GrantMutationKind::Widened;
    };
    match (prev, next) {
        (None, None) => GrantMutationKind::Unchanged,
        (None, Some(_)) => GrantMutationKind::Narrowed,
        (Some(_), None) => GrantMutationKind::Widened,
        (Some(old_list), Some(new_list)) => {
            let old_set: HashSet<&str> = old_list.iter().map(String::as_str).collect();
            let new_set: HashSet<&str> = new_list.iter().map(String::as_str).collect();
            if old_set == new_set {
                GrantMutationKind::Unchanged
            } else if old_set.is_subset(&new_set) {
                GrantMutationKind::Widened
            } else {
                GrantMutationKind::Narrowed
            }
        }
    }
}

fn narrow_connection_databases(conn: &mut SavedConnection, allowed_databases: &[String]) {
    let existing = conn.params.database.as_vec();
    let filtered: Vec<String> = existing
        .iter()
        .filter(|db| allowed_databases.iter().any(|allowed| allowed == *db))
        .cloned()
        .collect();
    let effective = if !filtered.is_empty() {
        filtered
    } else {
        allowed_databases.to_vec()
    };
    conn.params.database = if effective.len() == 1 {
        DatabaseSelection::Single(effective.into_iter().next().unwrap_or_default())
    } else {
        DatabaseSelection::Multiple(effective)
    };
}

/// Durable atomic private-file replacement (`0600` temp file in same dir,
/// `sync_all`, rename over `access_grants.json`, then sync parent dir).
fn persist_grants_atomically(
    config_dir: &Path,
    grants: &BTreeMap<AccessGrantKey, Option<Vec<String>>>,
) -> Result<(), String> {
    std::fs::create_dir_all(config_dir)
        .map_err(|e| format!("Failed to create config directory: {e}"))?;
    let payload = PersistedGrantsFile {
        version: 1,
        grants: grants
            .iter()
            .map(|(k, allowed)| AccessGrant {
                tenant_id: k.tenant_id.clone(),
                user_id: k.user_id.clone(),
                connection_id: k.connection_id.clone(),
                allowed_databases: allowed.clone(),
            })
            .collect(),
    };
    let bytes = serde_json::to_vec_pretty(&payload)
        .map_err(|e| format!("Failed to serialize access grants: {e}"))?;

    let target_path = grants_file_path(config_dir);
    let tmp_path = config_dir.join(format!("{ACCESS_GRANTS_FILE_NAME}.tmp.{}", Uuid::new_v4()));

    let write_result = (|| -> Result<(), String> {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options
            .open(&tmp_path)
            .map_err(|e| format!("Failed to create temporary grants file: {e}"))?;
        file.write_all(&bytes)
            .map_err(|e| format!("Failed to write temporary grants file: {e}"))?;
        file.sync_all()
            .map_err(|e| format!("Failed to sync temporary grants file: {e}"))?;
        drop(file);

        std::fs::rename(&tmp_path, &target_path)
            .map_err(|e| format!("Failed to replace access grants file: {e}"))?;

        #[cfg(unix)]
        {
            let dir = std::fs::File::open(config_dir)
                .map_err(|e| format!("Failed to open config directory for sync: {e}"))?;
            dir.sync_all()
                .map_err(|e| format!("Failed to sync config directory: {e}"))?;
        }
        Ok(())
    })();

    if write_result.is_err() {
        let _ = std::fs::remove_file(&tmp_path);
    }
    write_result
}

#[cfg(test)]
#[path = "access_control_tests.rs"]
mod tests;
