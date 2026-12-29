//! Per-user and tenant-scoped access control for Tabularis Web (`--access-scope tenant`).
//!
//! Stores administrator-managed access grants in a dedicated private file
//! (`access_grants.json`, mode `0600`) separate from `connections.json`, tracks
//! monotonic grant epochs and in-flight connection-scoped tasks, and enforces
//! fail-closed admission and post-driver result checks.

use crate::models::{DatabaseSelection, SavedConnection};
use serde::{Deserialize, Serialize};
use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::future::Future;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};
use tokio::task::AbortHandle;
use uuid::Uuid;

pub const ACCESS_GRANTS_FILE_NAME: &str = "access_grants.json";
pub const TENANT_ACCESS_DENIED: &str = "tenant_access_denied";
pub const MAX_IDENTIFIER_BYTES: usize = 256;
pub const MAX_PRINCIPAL_GROUPS: usize = 64;
pub const MAX_GROUPS_HEADER_BYTES: usize = 16 * 1024;
const INVALIDATED_SESSION_RETENTION: Duration = Duration::from_secs(24 * 60 * 60);
const MAX_INVALIDATED_SESSIONS: usize = 16_384;

#[derive(Clone, Debug)]
pub(crate) struct AdmittedConnectionTarget {
    pub connection_id: String,
    pub database_scoped: bool,
    pub explicit_databases: Vec<String>,
}

#[derive(Clone)]
pub(crate) struct TenantAuthContext {
    pub session_id: Option<Uuid>,
    pub principal: AuthenticatedPrincipal,
    pub grants: Arc<AccessGrantStore>,
    pub admitted_targets: Vec<AdmittedConnectionTarget>,
}

tokio::task_local! {
    static CURRENT_TENANT_CACHE_SCOPE: Option<String>;
    static CURRENT_TENANT_AUTH: Option<TenantAuthContext>;
}

thread_local! {
    static BLOCKING_TENANT_CACHE_SCOPE: RefCell<Option<String>> = const { RefCell::new(None) };
    static BLOCKING_TENANT_AUTH: RefCell<Option<TenantAuthContext>> = const { RefCell::new(None) };
}

struct BlockingTenantScopeGuard {
    previous_scope: Option<String>,
    previous_auth: Option<TenantAuthContext>,
}

impl BlockingTenantScopeGuard {
    fn enter(scope: Option<String>, auth: Option<TenantAuthContext>) -> Self {
        let previous_scope = BLOCKING_TENANT_CACHE_SCOPE.with(|cell| cell.replace(scope));
        let previous_auth = BLOCKING_TENANT_AUTH.with(|cell| cell.replace(auth));
        Self {
            previous_scope,
            previous_auth,
        }
    }
}

impl Drop for BlockingTenantScopeGuard {
    fn drop(&mut self) {
        let previous_scope = self.previous_scope.take();
        let previous_auth = self.previous_auth.take();
        BLOCKING_TENANT_CACHE_SCOPE.with(|cell| {
            cell.replace(previous_scope);
        });
        BLOCKING_TENANT_AUTH.with(|cell| {
            cell.replace(previous_auth);
        });
    }
}

/// Bind `tenant_id` as the active tenant cache/pool partition for the duration
/// of `future`. In `--access-scope instance`, desktop, and MCP contexts, no
/// scope is bound (`None`), keeping all keys and behavior unchanged.
pub async fn scope_tenant_cache<F, T>(tenant_id: Option<String>, future: F) -> T
where
    F: Future<Output = T>,
{
    CURRENT_TENANT_CACHE_SCOPE.scope(tenant_id, future).await
}

/// Bind both the tenant cache partition and the active `(principal, grants)`
/// authorization context for the duration of a tenant-mode RPC so execution-time
/// live-selection resolution cannot redirect a user to an unauthorized database.
pub async fn scope_tenant_request<F, T>(
    principal: AuthenticatedPrincipal,
    grants: Option<Arc<AccessGrantStore>>,
    future: F,
) -> T
where
    F: Future<Output = T>,
{
    scope_tenant_request_with_targets(None, principal, grants, Vec::new(), future).await
}

pub(crate) async fn scope_tenant_request_with_targets<F, T>(
    session_id: Option<Uuid>,
    principal: AuthenticatedPrincipal,
    grants: Option<Arc<AccessGrantStore>>,
    admitted_targets: Vec<AdmittedConnectionTarget>,
    future: F,
) -> T
where
    F: Future<Output = T>,
{
    let tenant_id = principal.tenant_id.clone();
    let auth = grants.map(|grants| TenantAuthContext {
        session_id,
        principal,
        grants,
        admitted_targets,
    });
    CURRENT_TENANT_CACHE_SCOPE
        .scope(Some(tenant_id), CURRENT_TENANT_AUTH.scope(auth, future))
        .await
}

/// Returns the active tenant ID for cache/pool partitioning, or `None` when
/// running outside `--access-scope tenant`.
pub fn current_tenant_cache_scope() -> Option<String> {
    CURRENT_TENANT_CACHE_SCOPE
        .try_with(Clone::clone)
        .ok()
        .flatten()
        .or_else(|| BLOCKING_TENANT_CACHE_SCOPE.with(|cell| cell.borrow().clone()))
}

pub(crate) fn current_tenant_auth() -> Option<TenantAuthContext> {
    CURRENT_TENANT_AUTH
        .try_with(Clone::clone)
        .ok()
        .flatten()
        .or_else(|| BLOCKING_TENANT_AUTH.with(|cell| cell.borrow().clone()))
}

/// Returns `false` when a tenant authorization scope is active and the current
/// principal is NOT authorized for `(connection_id, database)`. Returns `true`
/// outside tenant-scoped RPCs or when authorized.
pub(crate) fn is_current_tenant_database_authorized(connection_id: &str, database: &str) -> bool {
    match current_tenant_auth() {
        Some(auth) => auth
            .grants
            .authorize(&auth.principal, connection_id, Some(database)),
        None => true,
    }
}

/// Run synchronous closure `f` with the given tenant cache scope bound on the
/// current thread (restored on unwind).
pub fn with_blocking_tenant_cache_scope<T>(scope: Option<String>, f: impl FnOnce() -> T) -> T {
    let auth = current_tenant_auth();
    let _guard = BlockingTenantScopeGuard::enter(scope, auth);
    f()
}

/// Spawn an async task inheriting the caller's active tenant cache & auth scope.
pub fn spawn_in_tenant_scope<F>(future: F) -> tokio::task::JoinHandle<F::Output>
where
    F: Future + Send + 'static,
    F::Output: Send + 'static,
{
    let scope = current_tenant_cache_scope();
    let auth = current_tenant_auth();
    tokio::spawn(CURRENT_TENANT_CACHE_SCOPE.scope(scope, CURRENT_TENANT_AUTH.scope(auth, future)))
}

/// Spawn a blocking closure inheriting the caller's active tenant cache & auth scope.
pub fn spawn_blocking_in_tenant_scope<F, T>(f: F) -> tokio::task::JoinHandle<T>
where
    F: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    let scope = current_tenant_cache_scope();
    let auth = current_tenant_auth();
    tokio::task::spawn_blocking(move || {
        let _guard = BlockingTenantScopeGuard::enter(scope, auth);
        f()
    })
}

/// Deterministic, delimiter-safe tenant partition prefix (`tenant:<sha256>`).
pub fn tenant_cache_namespace(tenant_id: &str) -> String {
    format!("tenant:{}", sha256_hex(tenant_id))
}

/// Hex-encoded SHA-256 hash of a tenant ID for cache/pool key partitioning.
pub fn tenant_scope_hash(tenant_id: &str) -> String {
    sha256_hex(tenant_id)
}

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
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub groups: Vec<String>,
}

impl AuthenticatedPrincipal {
    pub fn new(tenant_id: &str, user_id: &str) -> Result<Self, &'static str> {
        Self::with_groups(tenant_id, user_id, Vec::new())
    }

    pub fn with_groups(
        tenant_id: &str,
        user_id: &str,
        groups: Vec<String>,
    ) -> Result<Self, &'static str> {
        validate_identifier(tenant_id)?;
        validate_identifier(user_id)?;
        if groups.len() > MAX_PRINCIPAL_GROUPS {
            return Err("invalid_grant");
        }
        let mut normalized = Vec::with_capacity(groups.len());
        for group in groups {
            validate_group_id(&group)?;
            normalized.push(group);
        }
        normalized.sort();
        normalized.dedup();
        Ok(Self {
            tenant_id: tenant_id.to_string(),
            user_id: user_id.to_string(),
            groups: normalized,
        })
    }

    /// True when both principals identify the same `(tenant_id, user_id)`,
    /// regardless of group membership.
    pub fn same_user(&self, other: &Self) -> bool {
        self.tenant_id == other.tenant_id && self.user_id == other.user_id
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

/// Validate a group identifier: same rules as [`validate_identifier`], plus no
/// commas (comma is the `x-tabularis-groups` header delimiter).
pub fn validate_group_id(value: &str) -> Result<(), &'static str> {
    validate_identifier(value)?;
    if value.contains(',') {
        return Err("invalid_grant");
    }
    Ok(())
}

/// Parse and validate a trusted gateway `x-tabularis-groups` header value:
/// comma-separated trimmed non-empty group IDs, bounded count/length,
/// canonicalized (sorted & deduplicated).
pub fn parse_groups_header(raw: &str) -> Result<Vec<String>, &'static str> {
    if raw.len() > MAX_GROUPS_HEADER_BYTES || raw.chars().any(char::is_control) {
        return Err("invalid_grant");
    }
    if raw.trim().is_empty() {
        return Ok(Vec::new());
    }
    let mut groups = Vec::new();
    for segment in raw.split(',') {
        if groups.len() >= MAX_PRINCIPAL_GROUPS {
            return Err("invalid_grant");
        }
        let trimmed = segment.trim();
        validate_group_id(trimmed)?;
        groups.push(trimmed.to_string());
    }
    groups.sort();
    groups.dedup();
    Ok(groups)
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

/// Subject kind for an access grant (`"user"` by default for backward compatibility).
#[derive(
    Clone, Copy, Debug, Default, Deserialize, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize,
)]
#[serde(rename_all = "lowercase")]
pub enum GrantSubjectType {
    #[default]
    User,
    Group,
}

impl GrantSubjectType {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Group => "group",
        }
    }
}

/// Subject portion of a grant (`tenant_id`, `subject_type`, `subject_id`).
#[derive(Clone, Debug, Deserialize, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(deny_unknown_fields)]
pub struct AccessGrantSubject {
    pub tenant_id: String,
    #[serde(default)]
    pub subject_type: GrantSubjectType,
    #[serde(alias = "user_id")]
    pub subject_id: String,
}

impl AccessGrantSubject {
    pub fn user(tenant_id: impl Into<String>, user_id: impl Into<String>) -> Self {
        Self {
            tenant_id: tenant_id.into(),
            subject_type: GrantSubjectType::User,
            subject_id: user_id.into(),
        }
    }

    pub fn group(tenant_id: impl Into<String>, group_id: impl Into<String>) -> Self {
        Self {
            tenant_id: tenant_id.into(),
            subject_type: GrantSubjectType::Group,
            subject_id: group_id.into(),
        }
    }

    pub fn matches_principal(&self, principal: &AuthenticatedPrincipal) -> bool {
        if self.tenant_id != principal.tenant_id {
            return false;
        }
        match self.subject_type {
            GrantSubjectType::User => self.subject_id == principal.user_id,
            GrantSubjectType::Group => principal
                .groups
                .iter()
                .any(|group| group == &self.subject_id),
        }
    }
}

fn resolve_subject_id(
    subject_type: GrantSubjectType,
    subject_id: Option<String>,
    user_id: Option<String>,
) -> Result<String, &'static str> {
    match (subject_type, subject_id, user_id) {
        (_, Some(_), Some(_)) => Err("grant cannot specify both subject_id and user_id"),
        (GrantSubjectType::Group, _, Some(_)) => {
            Err("group grant must use subject_id, not user_id")
        }
        (_, Some(id), None) | (GrantSubjectType::User, None, Some(id)) => Ok(id),
        (_, None, None) => Err("missing field subject_id"),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawAccessGrantKey {
    tenant_id: String,
    #[serde(default)]
    subject_type: GrantSubjectType,
    #[serde(default)]
    subject_id: Option<String>,
    #[serde(default)]
    user_id: Option<String>,
    connection_id: String,
}

impl TryFrom<RawAccessGrantKey> for AccessGrantKey {
    type Error = &'static str;

    fn try_from(raw: RawAccessGrantKey) -> Result<Self, Self::Error> {
        let subject_id = resolve_subject_id(raw.subject_type, raw.subject_id, raw.user_id)?;
        Ok(Self {
            tenant_id: raw.tenant_id,
            subject_type: raw.subject_type,
            subject_id,
            connection_id: raw.connection_id,
        })
    }
}

/// Unique key for one grant record.
#[derive(Clone, Debug, Deserialize, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(try_from = "RawAccessGrantKey")]
pub struct AccessGrantKey {
    pub tenant_id: String,
    #[serde(default)]
    pub subject_type: GrantSubjectType,
    pub subject_id: String,
    pub connection_id: String,
}

impl AccessGrantKey {
    pub fn user(
        tenant_id: impl Into<String>,
        user_id: impl Into<String>,
        connection_id: impl Into<String>,
    ) -> Self {
        Self {
            tenant_id: tenant_id.into(),
            subject_type: GrantSubjectType::User,
            subject_id: user_id.into(),
            connection_id: connection_id.into(),
        }
    }

    pub fn group(
        tenant_id: impl Into<String>,
        group_id: impl Into<String>,
        connection_id: impl Into<String>,
    ) -> Self {
        Self {
            tenant_id: tenant_id.into(),
            subject_type: GrantSubjectType::Group,
            subject_id: group_id.into(),
            connection_id: connection_id.into(),
        }
    }

    pub fn subject(&self) -> AccessGrantSubject {
        AccessGrantSubject {
            tenant_id: self.tenant_id.clone(),
            subject_type: self.subject_type,
            subject_id: self.subject_id.clone(),
        }
    }

    pub fn validate(&self) -> Result<(), &'static str> {
        validate_identifier(&self.tenant_id)?;
        match self.subject_type {
            GrantSubjectType::User => validate_identifier(&self.subject_id)?,
            GrantSubjectType::Group => validate_group_id(&self.subject_id)?,
        }
        validate_identifier(&self.connection_id)?;
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawAccessGrant {
    tenant_id: String,
    #[serde(default)]
    subject_type: GrantSubjectType,
    #[serde(default)]
    subject_id: Option<String>,
    #[serde(default)]
    user_id: Option<String>,
    connection_id: String,
    #[serde(default)]
    allowed_databases: Option<Vec<String>>,
}

impl TryFrom<RawAccessGrant> for AccessGrant {
    type Error = &'static str;

    fn try_from(raw: RawAccessGrant) -> Result<Self, Self::Error> {
        let subject_id = resolve_subject_id(raw.subject_type, raw.subject_id, raw.user_id)?;
        Ok(Self {
            tenant_id: raw.tenant_id,
            subject_type: raw.subject_type,
            subject_id,
            connection_id: raw.connection_id,
            allowed_databases: raw.allowed_databases,
        })
    }
}

/// One administrator-managed grant record persisted in `access_grants.json`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(try_from = "RawAccessGrant")]
pub struct AccessGrant {
    pub tenant_id: String,
    #[serde(default)]
    pub subject_type: GrantSubjectType,
    pub subject_id: String,
    pub connection_id: String,
    #[serde(default)]
    pub allowed_databases: Option<Vec<String>>,
}

impl AccessGrant {
    pub fn key(&self) -> AccessGrantKey {
        AccessGrantKey {
            tenant_id: self.tenant_id.clone(),
            subject_type: self.subject_type,
            subject_id: self.subject_id.clone(),
            connection_id: self.connection_id.clone(),
        }
    }

    pub fn subject(&self) -> AccessGrantSubject {
        AccessGrantSubject {
            tenant_id: self.tenant_id.clone(),
            subject_type: self.subject_type,
            subject_id: self.subject_id.clone(),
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
    pub subject_type: Option<GrantSubjectType>,
    pub subject_id: Option<String>,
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
    session_id: Uuid,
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
    /// Monotonic counter allocated on every disruptive mutation so any
    /// user-grant or group-grant narrowing/revocation produces a generation
    /// strictly greater than every epoch previously admitted to any principal,
    /// while leaving unrelated grant keys' epochs undisturbed.
    next_epoch: u64,
    /// Per-grant-key generation counter (defaults to `1`).
    epochs: BTreeMap<AccessGrantKey, u64>,
    /// Active web sessions registered when issued, mapping `session_id` to
    /// its expiry instant. Atomically cleared by `cancel_tasks_for_session` so
    /// capacity eviction in `invalidated_sessions` can still fail closed for
    /// any non-active session without disrupting live sessions.
    active_sessions: HashMap<Uuid, Instant>,
    /// Sessions invalidated via logout, expiry, or principal/group rotation.
    /// Checked under the `state` lock alongside grant admission so an RPC or
    /// recovery task that registers after `cancel_tasks_for_session` swept
    /// `tasks` is denied before it can reach a driver.
    invalidated_sessions: HashMap<Uuid, Instant>,
    /// Latest retention expiry (`recorded_at + INVALIDATED_SESSION_RETENTION`)
    /// of any unexpired invalidation marker evicted due to
    /// `MAX_INVALIDATED_SESSIONS` capacity pressure. While `now < until`, any
    /// session not present (and unexpired) in `active_sessions` is treated as
    /// invalidated (fail-closed).
    evicted_invalidation_until: Option<Instant>,
}

impl GrantState {
    fn new(grants: BTreeMap<AccessGrantKey, Option<Vec<String>>>) -> Self {
        Self {
            grants,
            next_epoch: 1,
            epochs: BTreeMap::new(),
            active_sessions: HashMap::new(),
            invalidated_sessions: HashMap::new(),
            evicted_invalidation_until: None,
        }
    }

    fn register_active_session_at(&mut self, session_id: Uuid, expires_at: Instant, now: Instant) {
        self.active_sessions.retain(|_, exp| *exp > now);
        if self.invalidated_sessions.contains_key(&session_id) || expires_at <= now {
            return;
        }
        self.active_sessions.insert(session_id, expires_at);
    }

    fn record_invalidated_session(&mut self, session_id: Uuid, now: Instant) {
        self.record_invalidated_session_with_limit(session_id, now, MAX_INVALIDATED_SESSIONS);
    }

    fn record_invalidated_session_with_limit(
        &mut self,
        session_id: Uuid,
        now: Instant,
        max_entries: usize,
    ) {
        self.active_sessions.remove(&session_id);
        self.invalidated_sessions.retain(|_, recorded_at| {
            now.saturating_duration_since(*recorded_at) < INVALIDATED_SESSION_RETENTION
        });
        if self
            .evicted_invalidation_until
            .is_some_and(|until| until <= now)
        {
            self.evicted_invalidation_until = None;
        }
        if max_entries == 0 {
            let until = now + INVALIDATED_SESSION_RETENTION;
            self.evicted_invalidation_until = Some(
                self.evicted_invalidation_until
                    .map_or(until, |cur| cur.max(until)),
            );
            return;
        }
        if self.invalidated_sessions.len() >= max_entries
            && !self.invalidated_sessions.contains_key(&session_id)
        {
            if let Some((oldest_id, oldest_recorded_at)) = self
                .invalidated_sessions
                .iter()
                .min_by_key(|(_, recorded_at)| **recorded_at)
                .map(|(id, recorded_at)| (*id, *recorded_at))
            {
                self.invalidated_sessions.remove(&oldest_id);
                let evicted_until = oldest_recorded_at + INVALIDATED_SESSION_RETENTION;
                self.evicted_invalidation_until = Some(
                    self.evicted_invalidation_until
                        .map_or(evicted_until, |cur| cur.max(evicted_until)),
                );
            }
        }
        self.invalidated_sessions.insert(session_id, now);
    }

    fn is_session_invalidated(&self, session_id: Uuid) -> bool {
        self.is_session_invalidated_at(session_id, Instant::now())
    }

    fn is_session_invalidated_at(&self, session_id: Uuid, now: Instant) -> bool {
        if self.invalidated_sessions.contains_key(&session_id) {
            return true;
        }
        if self
            .evicted_invalidation_until
            .is_some_and(|until| until > now)
        {
            return !self
                .active_sessions
                .get(&session_id)
                .is_some_and(|expires_at| *expires_at > now);
        }
        false
    }

    fn bump_epoch(&mut self, key: AccessGrantKey) -> u64 {
        self.next_epoch = self.next_epoch.saturating_add(1);
        let committed = self.next_epoch;
        self.epochs.insert(key, committed);
        committed
    }

    /// Effective epoch for `(principal, connection_id)` across the user's own
    /// grant key and all of the principal's group grant keys.
    fn effective_epoch(&self, principal: &AuthenticatedPrincipal, connection_id: &str) -> u64 {
        let user_key =
            AccessGrantKey::user(&principal.tenant_id, &principal.user_id, connection_id);
        let mut epoch = self.epochs.get(&user_key).copied().unwrap_or(1);
        for group in &principal.groups {
            let group_key = AccessGrantKey::group(&principal.tenant_id, group, connection_id);
            if let Some(&group_epoch) = self.epochs.get(&group_key) {
                epoch = epoch.max(group_epoch);
            }
        }
        epoch
    }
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
    BeforeRegistration,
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
                state: RwLock::new(GrantState::new(BTreeMap::new())),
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
                state: RwLock::new(GrantState::new(grants)),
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
                    && filter.subject_type.map_or(true, |st| k.subject_type == st)
                    && filter
                        .subject_id
                        .as_deref()
                        .map_or(true, |s| k.subject_id == s)
                    && filter.user_id.as_deref().map_or(true, |u| {
                        k.subject_type == GrantSubjectType::User && k.subject_id == u
                    })
                    && filter
                        .connection_id
                        .as_deref()
                        .map_or(true, |c| k.connection_id == c)
            })
            .map(|(k, allowed)| AccessGrant {
                tenant_id: k.tenant_id.clone(),
                subject_type: k.subject_type,
                subject_id: k.subject_id.clone(),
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
    /// concurrent revocation/narrowing sweep or session rotation observes it.
    ///
    /// Checks session invalidation and inserts into the tracked task table
    /// under `self.inner.state.read()`, serializing with
    /// [`Self::cancel_tasks_for_session`] (which records the invalidated
    /// session and sweeps `tasks` under `self.inner.state.write()`). Returns
    /// `None` if `session_id` has already been invalidated.
    pub fn register_task(
        &self,
        session_id: Uuid,
        principal: AuthenticatedPrincipal,
        connection_ids: Vec<String>,
        abort_handle: AbortHandle,
    ) -> Option<TaskRegistration> {
        let state = self.inner.state.read().unwrap_or_else(|e| e.into_inner());
        if state.is_session_invalidated(session_id) {
            return None;
        }
        let id = self.inner.next_task_id.fetch_add(1, Ordering::Relaxed);
        let connection_epochs = connection_ids
            .into_iter()
            .map(|cid| (cid, AtomicU64::new(0)))
            .collect();
        let task = Arc::new(TrackedTask {
            id,
            session_id,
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
        drop(state);
        Some(TaskRegistration {
            store: self.clone(),
            task,
        })
    }

    /// Record a freshly issued web session as active until `expires_at` so
    /// capacity eviction in `invalidated_sessions` can fail closed for any
    /// unknown/evicted session without disrupting live sessions.
    pub fn register_active_session(&self, session_id: Uuid, expires_at: Instant) {
        let mut state = self.inner.state.write().unwrap_or_else(|e| e.into_inner());
        state.register_active_session_at(session_id, expires_at, Instant::now());
    }

    /// Returns `true` when `session_id` has been invalidated by logout, expiry,
    /// or proxy principal/group rotation (or when an unexpired invalidation
    /// marker was evicted at capacity and `session_id` is not proven active).
    pub fn is_session_invalidated(&self, session_id: Uuid) -> bool {
        self.inner
            .state
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .is_session_invalidated(session_id)
    }

    /// Returns `true` when any tracked in-flight task belongs to `tenant_id`
    /// and targets `connection_id`.
    pub(crate) fn has_active_task_for_tenant_connection(
        &self,
        tenant_id: &str,
        connection_id: &str,
    ) -> bool {
        let tasks = self.inner.tasks.lock().unwrap_or_else(|e| e.into_inner());
        tasks.values().any(|task| {
            !task.is_cancelled()
                && task.principal.tenant_id == tenant_id
                && task
                    .connection_epochs
                    .iter()
                    .any(|(cid, _)| cid == connection_id)
        })
    }

    #[cfg(test)]
    pub(crate) fn register_active_session_at(
        &self,
        session_id: Uuid,
        expires_at: Instant,
        now: Instant,
    ) {
        let mut state = self.inner.state.write().unwrap_or_else(|e| e.into_inner());
        state.register_active_session_at(session_id, expires_at, now);
    }

    #[cfg(test)]
    pub(crate) fn is_session_invalidated_at(&self, session_id: Uuid, now: Instant) -> bool {
        self.inner
            .state
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .is_session_invalidated_at(session_id, now)
    }

    #[cfg(test)]
    pub(crate) fn cancel_tasks_for_session_with_limit_at(
        &self,
        session_id: Uuid,
        now: Instant,
        max_entries: usize,
    ) {
        let handles: Vec<AbortHandle> = {
            let mut state = self.inner.state.write().unwrap_or_else(|e| e.into_inner());
            state.record_invalidated_session_with_limit(session_id, now, max_entries);
            let tasks = self.inner.tasks.lock().unwrap_or_else(|e| e.into_inner());
            tasks
                .values()
                .filter(|task| task.session_id == session_id)
                .map(|task| {
                    task.cancelled.store(true, Ordering::Release);
                    task.abort_handle.clone()
                })
                .collect()
        };
        for handle in handles {
            handle.abort();
        }
    }

    /// Record `session_id` as invalidated and cancel/abort every tracked RPC or
    /// recovery task owned by it (used on logout, expiry, or proxy principal /
    /// group-membership rotation).
    pub fn cancel_tasks_for_session(&self, session_id: Uuid) {
        let handles: Vec<AbortHandle> = {
            let mut state = self.inner.state.write().unwrap_or_else(|e| e.into_inner());
            state.record_invalidated_session(session_id, Instant::now());
            let tasks = self.inner.tasks.lock().unwrap_or_else(|e| e.into_inner());
            tasks
                .values()
                .filter(|task| task.session_id == session_id)
                .map(|task| {
                    task.cancelled.store(true, Ordering::Release);
                    task.abort_handle.clone()
                })
                .collect()
        };
        for handle in handles {
            handle.abort();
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
    /// that the task is not cancelled, its session is still active, and all
    /// targets are authorized, then stamps the current grant epoch onto the
    /// task handle before releasing the lock.
    pub fn admit_task(
        &self,
        registration: &TaskRegistration,
        principal: &AuthenticatedPrincipal,
        targets: &[ConnectionAccessTarget],
    ) -> Option<u64> {
        let state = self.inner.state.read().unwrap_or_else(|e| e.into_inner());
        if registration.task.cancelled.load(Ordering::Acquire)
            || state.is_session_invalidated(registration.task.session_id)
        {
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
            let epoch = state.effective_epoch(principal, cid);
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

    /// Task-scoped post-driver/publication check under the `AccessGrantStore`
    /// read lock: confirms the task was not cancelled, its session was not
    /// invalidated, and every target remains authorized.
    pub fn check_result_for_task(
        &self,
        registration: &TaskRegistration,
        principal: &AuthenticatedPrincipal,
        targets: &[ConnectionAccessTarget],
    ) -> bool {
        let state = self.inner.state.read().unwrap_or_else(|e| e.into_inner());
        if registration.task.cancelled.load(Ordering::Acquire)
            || state.is_session_invalidated(registration.task.session_id)
        {
            return false;
        }
        targets.iter().all(|target| {
            authorize_in_map(
                &state.grants,
                principal,
                &target.connection_id,
                &target.database_check,
            )
        })
    }

    /// Returns `true` when `principal` holds at least one active user or group
    /// grant covering `connection_id`.
    pub fn has_connection_grant(
        &self,
        principal: &AuthenticatedPrincipal,
        connection_id: &str,
    ) -> bool {
        let state = self.inner.state.read().unwrap_or_else(|e| e.into_inner());
        !matches!(
            effective_allowed_databases(&state.grants, principal, connection_id),
            EffectiveAllowedDatabases::Denied
        )
    }

    /// Filter a list of saved connections to those granted to `principal`,
    /// narrowing each connection's visible databases to the union of all
    /// matching user and group grants when restricted.
    pub fn filter_connections(
        &self,
        principal: &AuthenticatedPrincipal,
        connections: Vec<SavedConnection>,
    ) -> Vec<SavedConnection> {
        let state = self.inner.state.read().unwrap_or_else(|e| e.into_inner());
        connections
            .into_iter()
            .filter_map(|mut conn| {
                match effective_allowed_databases(&state.grants, principal, &conn.id) {
                    EffectiveAllowedDatabases::Denied => None,
                    EffectiveAllowedDatabases::Unrestricted => Some(conn),
                    EffectiveAllowedDatabases::Restricted(allowed_dbs) => {
                        narrow_connection_databases(&mut conn, &allowed_dbs);
                        Some(conn)
                    }
                }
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
                !matches!(
                    effective_allowed_databases(&state.grants, principal, id),
                    EffectiveAllowedDatabases::Denied
                )
            })
            .collect()
    }

    /// Return the effective `allowed_databases` for `(principal, connection_id)`
    /// across all matching user and group grants: `None` if denied, `Some(None)`
    /// if unrestricted, or `Some(Some(union))` if restricted.
    pub fn allowed_databases(
        &self,
        principal: &AuthenticatedPrincipal,
        connection_id: &str,
    ) -> Option<Option<Vec<String>>> {
        let state = self.inner.state.read().unwrap_or_else(|e| e.into_inner());
        match effective_allowed_databases(&state.grants, principal, connection_id) {
            EffectiveAllowedDatabases::Denied => None,
            EffectiveAllowedDatabases::Unrestricted => Some(None),
            EffectiveAllowedDatabases::Restricted(list) => Some(Some(list)),
        }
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
            let next_epoch = state.bump_epoch(key);
            let subject = grant.subject();
            let handles = self.mark_and_collect_tasks(&subject, &grant.connection_id, next_epoch);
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

    /// Durably revoke one grant by `(tenant_id, subject_type, subject_id, connection_id)`.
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
        let committed_epoch = state.bump_epoch(key.clone());
        let subject = key.subject();
        let abort_handles =
            self.mark_and_collect_tasks(&subject, &key.connection_id, committed_epoch);
        drop(state);

        Ok(GrantCommitOutcome {
            kind: GrantMutationKind::Revoked,
            committed_epoch,
            abort_handles,
        })
    }

    /// Remove all grants (user and group) referencing `connection_id` before deleting the connection.
    /// Returns affected subjects + abort handles + committed epoch.
    /// Caller must hold `ApplicationState::provisioning_lock`.
    pub fn commit_delete_for_connection(
        &self,
        config_dir: &Path,
        connection_id: &str,
    ) -> Result<(Vec<AccessGrantSubject>, GrantCommitOutcome), String> {
        let (next_grants, affected_keys) = {
            let state = self.inner.state.read().unwrap_or_else(|e| e.into_inner());
            let mut next = state.grants.clone();
            let mut keys = Vec::new();
            next.retain(|k, _| {
                if k.connection_id == connection_id {
                    keys.push(k.clone());
                    false
                } else {
                    true
                }
            });
            (next, keys)
        };

        if affected_keys.is_empty() {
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
        let mut affected_subjects = Vec::with_capacity(affected_keys.len());
        for key in affected_keys {
            let subject = key.subject();
            let next_epoch = state.bump_epoch(key);
            max_epoch = max_epoch.max(next_epoch);
            abort_handles.extend(self.mark_and_collect_tasks(&subject, connection_id, next_epoch));
            affected_subjects.push(subject);
        }
        drop(state);

        Ok((
            affected_subjects,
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
        let removed_count = pruned_keys.len();
        for key in pruned_keys {
            state.bump_epoch(key);
        }
        Ok(removed_count)
    }

    /// Must be called while holding `self.inner.state.write()`.
    fn mark_and_collect_tasks(
        &self,
        subject: &AccessGrantSubject,
        connection_id: &str,
        committed_epoch: u64,
    ) -> Vec<AbortHandle> {
        let tasks = self.inner.tasks.lock().unwrap_or_else(|e| e.into_inner());
        let mut handles = Vec::new();
        for task in tasks.values() {
            if !subject.matches_principal(&task.principal) {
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

#[derive(Clone, Debug, Eq, PartialEq)]
enum EffectiveAllowedDatabases {
    Denied,
    Unrestricted,
    Restricted(Vec<String>),
}

/// Union of `allowed_databases` across all active user and group grants for
/// `(principal, connection_id)`. Any matching grant with `None` yields
/// `Unrestricted`; otherwise all matching `Some(list)` sets are unioned in
/// deterministic order (user grant first, then groups in canonical order).
fn effective_allowed_databases(
    grants: &BTreeMap<AccessGrantKey, Option<Vec<String>>>,
    principal: &AuthenticatedPrincipal,
    connection_id: &str,
) -> EffectiveAllowedDatabases {
    let mut matched = false;
    let mut union = Vec::new();
    let mut seen = HashSet::new();

    let user_key = AccessGrantKey::user(&principal.tenant_id, &principal.user_id, connection_id);
    if let Some(allowed) = grants.get(&user_key) {
        matched = true;
        match allowed {
            None => return EffectiveAllowedDatabases::Unrestricted,
            Some(list) => {
                for db in list {
                    if seen.insert(db.as_str()) {
                        union.push(db.clone());
                    }
                }
            }
        }
    }

    for group in &principal.groups {
        let group_key = AccessGrantKey::group(&principal.tenant_id, group, connection_id);
        if let Some(allowed) = grants.get(&group_key) {
            matched = true;
            match allowed {
                None => return EffectiveAllowedDatabases::Unrestricted,
                Some(list) => {
                    for db in list {
                        if seen.insert(db.as_str()) {
                            union.push(db.clone());
                        }
                    }
                }
            }
        }
    }

    if !matched {
        EffectiveAllowedDatabases::Denied
    } else {
        EffectiveAllowedDatabases::Restricted(union)
    }
}

fn authorize_in_map(
    grants: &BTreeMap<AccessGrantKey, Option<Vec<String>>>,
    principal: &AuthenticatedPrincipal,
    connection_id: &str,
    check: &DatabaseCheck,
) -> bool {
    match (
        effective_allowed_databases(grants, principal, connection_id),
        check,
    ) {
        (EffectiveAllowedDatabases::Denied, _) => false,
        (EffectiveAllowedDatabases::Unrestricted, _)
        | (EffectiveAllowedDatabases::Restricted(_), DatabaseCheck::ConnectionOnly) => true,
        (
            EffectiveAllowedDatabases::Restricted(list),
            DatabaseCheck::EffectiveDatabase(effective_database),
        ) => effective_database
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
                subject_type: k.subject_type,
                subject_id: k.subject_id.clone(),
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
