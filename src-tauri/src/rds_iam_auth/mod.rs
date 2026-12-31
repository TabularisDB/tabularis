//! Automatic AWS RDS IAM auth token generation with optional MFA prompt.
//!
//! When a MySQL connection enables both `use_iam_auth` and
//! `iam_auto_generate_token`, Tabularis runs `aws rds generate-db-auth-token`
//! at connect/test time instead of requiring a manually pasted 15-minute token.
//! Tokens are held strictly in memory (never written to `connections.json` or
//! the OS keychain), tagged with their issue timestamp, and refreshed
//! proactively before the 15-minute AWS expiry so idle or long-lived pools
//! never authenticate with an expired token.
//!
//! Module layout:
//! - `runner`: argument builder and AWS CLI execution (PATH augmentation,
//!   detached controlling terminal, stdin MFA delivery, timeout handling)
//! - `prompt`: event-driven frontend MFA dialog bridge (mirrors `askpass`)

mod prompt;
mod runner;

#[cfg(test)]
mod tests;

pub use prompt::{
    request_mfa_code, respond_mfa_prompt, respond_mfa_prompt_for_session,
    DESKTOP_MFA_PROMPT_TIMEOUT, DISMISS_EVENT, MFA_CANCELLED_ERROR, REQUEST_EVENT,
    WEB_MFA_PROMPT_TIMEOUT,
};
pub use runner::{
    build_generate_token_args, classify_failure, generate_rds_auth_token, TokenCommandParams,
};

use crate::models::ConnectionParams;
use crate::runtime::RuntimeContext;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use uuid::Uuid;

/// AWS RDS IAM auth tokens expire 15 minutes after generation. Proactively
/// refresh cached tokens after 12 minutes so new physical MySQL connections
/// never authenticate with an expired token.
pub const RDS_IAM_TOKEN_TTL: Duration = Duration::from_secs(12 * 60);

/// Cooldown after a failed non-interactive (background) token refresh so
/// periodic health checks do not repeatedly invoke the AWS CLI every tick
/// while STS credentials are expired or the CLI is failing. Interactive
/// callers (`allow_mfa_prompt = true`) bypass this cooldown.
pub const SILENT_REFRESH_BACKOFF: Duration = Duration::from_secs(60);

const TOKEN_COMMAND_TIMEOUT: Duration = Duration::from_secs(30);

/// Result of inspecting the session token cache for a connection.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TokenLookup {
    /// Cached token is still within [`RDS_IAM_TOKEN_TTL`].
    Fresh(String),
    /// Cached token has passed [`RDS_IAM_TOKEN_TTL`] and should be refreshed.
    Expired(String),
    /// No active session token exists for this `(session_id, connection_id)`.
    Missing,
}

/// Outcome of an epoch-checked cache publication.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PublishOutcome {
    /// Token was stored; carries any previously cached token for this key so
    /// callers can retire pools bound to the old token digest.
    Published { displaced_token: Option<String> },
    /// A concurrent eviction bumped the epoch before publication completed.
    Rejected,
}

#[derive(Clone)]
struct CachedToken {
    token: String,
    issued_at: Instant,
    /// Previous token displaced by a rotation, kept until desktop health check
    /// verifies whether a replacement pool needs to be opened.
    rotated_from: Option<String>,
    /// Set once `close_mysql_pools_for_iam_token` has actually retired at least
    /// one active pool for `rotated_from`.
    retired_old_pool: bool,
    /// Timestamp of the last failed non-interactive silent refresh attempt.
    last_silent_refresh_failure: Option<Instant>,
}

/// Ephemeral in-memory store for auto-generated RDS IAM tokens.
///
/// Keyed by `(session_id, connection_id)` so web sessions never share tokens,
/// while desktop uses `(None, connection_id)`. Tracks per-key, per-connection,
/// and per-session eviction epochs so an in-flight connect or refresh cannot
/// publish a token after a concurrent disconnect, update, delete, or session
/// cleanup. Never persisted to disk or keychain.
#[derive(Default)]
pub struct RdsIamTokenCache {
    state: Mutex<CacheState>,
    refresh_locks: Mutex<HashMap<(Option<Uuid>, String), Arc<Mutex<()>>>>,
}

#[derive(Default)]
struct CacheState {
    next_epoch: u64,
    key_epochs: HashMap<(Option<Uuid>, String), u64>,
    connection_epochs: HashMap<String, u64>,
    session_epochs: HashMap<Uuid, u64>,
    tokens: HashMap<(Option<Uuid>, String), CachedToken>,
}

impl CacheState {
    fn bump(&mut self) -> u64 {
        self.next_epoch = self.next_epoch.wrapping_add(1);
        self.next_epoch
    }

    fn current_epoch(&self, session_id: Option<Uuid>, connection_id: &str) -> u64 {
        let key_epoch = self
            .key_epochs
            .get(&(session_id, connection_id.to_string()))
            .copied()
            .unwrap_or(0);
        let conn_epoch = self
            .connection_epochs
            .get(connection_id)
            .copied()
            .unwrap_or(0);
        let sess_epoch = session_id
            .and_then(|sid| self.session_epochs.get(&sid).copied())
            .unwrap_or(0);
        key_epoch.max(conn_epoch).max(sess_epoch)
    }
}

static GLOBAL_TOKEN_CACHE: OnceLock<RdsIamTokenCache> = OnceLock::new();

pub fn global_cache() -> &'static RdsIamTokenCache {
    GLOBAL_TOKEN_CACHE.get_or_init(RdsIamTokenCache::default)
}

impl RdsIamTokenCache {
    /// Returns the current eviction epoch for `(session_id, connection_id)`.
    /// Call before starting token generation and pass the value to
    /// [`Self::set_if_epoch`] to avoid publishing after a concurrent eviction.
    pub fn epoch(&self, session_id: Option<Uuid>, connection_id: &str) -> u64 {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .current_epoch(session_id, connection_id)
    }

    pub fn set(&self, session_id: Option<Uuid>, connection_id: &str, token: String) {
        self.set_at(session_id, connection_id, token, Instant::now());
    }

    pub(crate) fn set_at(
        &self,
        session_id: Option<Uuid>,
        connection_id: &str,
        token: String,
        issued_at: Instant,
    ) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.tokens.insert(
            (session_id, connection_id.to_string()),
            CachedToken {
                token,
                issued_at,
                rotated_from: None,
                retired_old_pool: false,
                last_silent_refresh_failure: None,
            },
        );
    }

    /// Publishes `token` only if no eviction occurred for this key, connection,
    /// or session since `expected_epoch` was read.
    pub fn set_if_epoch(
        &self,
        session_id: Option<Uuid>,
        connection_id: &str,
        expected_epoch: u64,
        token: String,
    ) -> PublishOutcome {
        self.set_if_epoch_at(
            session_id,
            connection_id,
            expected_epoch,
            token,
            Instant::now(),
        )
    }

    pub(crate) fn set_if_epoch_at(
        &self,
        session_id: Option<Uuid>,
        connection_id: &str,
        expected_epoch: u64,
        token: String,
        issued_at: Instant,
    ) -> PublishOutcome {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if guard.current_epoch(session_id, connection_id) != expected_epoch {
            return PublishOutcome::Rejected;
        }
        let key = (session_id, connection_id.to_string());
        let previous_token = guard
            .tokens
            .get(&key)
            .map(|entry| entry.token.clone())
            .filter(|old| old != &token);
        let displaced = guard.tokens.insert(
            key,
            CachedToken {
                token,
                issued_at,
                rotated_from: previous_token,
                retired_old_pool: false,
                last_silent_refresh_failure: None,
            },
        );
        PublishOutcome::Published {
            displaced_token: displaced.map(|entry| entry.token),
        }
    }

    /// Inspects the cached token against [`RDS_IAM_TOKEN_TTL`].
    pub fn lookup(&self, session_id: Option<Uuid>, connection_id: &str) -> TokenLookup {
        self.lookup_at(session_id, connection_id, Instant::now(), RDS_IAM_TOKEN_TTL)
    }

    pub(crate) fn lookup_at(
        &self,
        session_id: Option<Uuid>,
        connection_id: &str,
        now: Instant,
        ttl: Duration,
    ) -> TokenLookup {
        self.lookup_with_epoch_at(session_id, connection_id, now, ttl)
            .0
    }

    /// Atomically reads the cached token status, the current eviction epoch,
    /// and any recent non-interactive refresh failure timestamp under one lock
    /// so a concurrent disconnect cannot slip between reading the token and
    /// capturing the epoch.
    pub(crate) fn lookup_with_epoch_at(
        &self,
        session_id: Option<Uuid>,
        connection_id: &str,
        now: Instant,
        ttl: Duration,
    ) -> (TokenLookup, u64, Option<Instant>) {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let epoch = guard.current_epoch(session_id, connection_id);
        match guard.tokens.get(&(session_id, connection_id.to_string())) {
            Some(entry) if now.saturating_duration_since(entry.issued_at) < ttl => {
                (TokenLookup::Fresh(entry.token.clone()), epoch, None)
            }
            Some(entry) => (
                TokenLookup::Expired(entry.token.clone()),
                epoch,
                entry.last_silent_refresh_failure,
            ),
            None => (TokenLookup::Missing, epoch, None),
        }
    }

    pub(crate) fn record_silent_refresh_failure_at(
        &self,
        session_id: Option<Uuid>,
        connection_id: &str,
        failed_at: Instant,
    ) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = guard
            .tokens
            .get_mut(&(session_id, connection_id.to_string()))
        {
            entry.last_silent_refresh_failure = Some(failed_at);
        }
    }

    /// Returns the displaced token if the currently cached token for
    /// `(session_id, connection_id)` matches `current_token` and came from a
    /// rotation whose pool replacement has not yet been acknowledged.
    pub fn peek_rotated_from(
        &self,
        session_id: Option<Uuid>,
        connection_id: &str,
        current_token: &str,
    ) -> Option<String> {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .tokens
            .get(&(session_id, connection_id.to_string()))
            .filter(|entry| entry.token == current_token)
            .and_then(|entry| entry.rotated_from.clone())
    }

    /// Records that at least one active MySQL pool bound to `old_token` was
    /// retired for `connection_id`. Called while holding the `MYSQL_POOLS`
    /// write lock so desktop health check cannot miss a concurrent retirement.
    pub fn mark_retired_old_pool(&self, connection_id: &str, old_token: &str) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        for ((_, id), entry) in guard.tokens.iter_mut() {
            if id == connection_id && entry.rotated_from.as_deref() == Some(old_token) {
                entry.retired_old_pool = true;
            }
        }
    }

    /// Consumes the pending rotation-retirement state for `(session_id,
    /// connection_id)` if its cached token still matches `current_token`,
    /// returning whether an old pool was previously retired for this rotation.
    pub fn take_retired_old_pool(
        &self,
        session_id: Option<Uuid>,
        connection_id: &str,
        current_token: &str,
    ) -> bool {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = guard
            .tokens
            .get_mut(&(session_id, connection_id.to_string()))
            .filter(|entry| entry.token == current_token)
        {
            entry.rotated_from = None;
            let retired = entry.retired_old_pool;
            entry.retired_old_pool = false;
            retired
        } else {
            false
        }
    }

    /// Returns the cached token regardless of age, if present.
    pub fn get(&self, session_id: Option<Uuid>, connection_id: &str) -> Option<String> {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .tokens
            .get(&(session_id, connection_id.to_string()))
            .map(|entry| entry.token.clone())
    }

    /// Returns a per-key mutex used to deduplicate concurrent token refreshes
    /// for the same `(session_id, connection_id)`.
    pub(crate) fn refresh_lock(
        &self,
        session_id: Option<Uuid>,
        connection_id: &str,
    ) -> Arc<Mutex<()>> {
        self.refresh_locks
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry((session_id, connection_id.to_string()))
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    pub fn remove(&self, session_id: Option<Uuid>, connection_id: &str) {
        let key = (session_id, connection_id.to_string());
        {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            guard.tokens.remove(&key);
            let epoch = guard.bump();
            guard.key_epochs.insert(key.clone(), epoch);
        }
        self.refresh_locks
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&key);
    }

    /// Evicts cached tokens for `connection_id` across every session (e.g.
    /// when a connection's auth inputs are updated or the connection is deleted).
    pub fn remove_all_sessions(&self, connection_id: &str) {
        {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            guard.tokens.retain(|(_, id), _| id != connection_id);
            guard.key_epochs.retain(|(_, id), _| id != connection_id);
            let epoch = guard.bump();
            guard
                .connection_epochs
                .insert(connection_id.to_string(), epoch);
        }
        self.refresh_locks
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|(_, id), _| id != connection_id);
    }

    /// Evicts every cached token owned by a reclaimed web session.
    pub fn remove_session(&self, session_id: Uuid) {
        {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            guard.tokens.retain(|(sid, _), _| *sid != Some(session_id));
            guard
                .key_epochs
                .retain(|(sid, _), _| *sid != Some(session_id));
            let epoch = guard.bump();
            guard.session_epochs.insert(session_id, epoch);
        }
        self.refresh_locks
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|(sid, _), _| *sid != Some(session_id));
    }
}

/// Whether `params` is configured for automatic AWS RDS IAM token generation.
pub fn is_auto_generate_enabled(params: &ConnectionParams) -> bool {
    params.driver == "mysql"
        && params.use_iam_auth.unwrap_or(false)
        && params.iam_auto_generate_token.unwrap_or(false)
}

/// Whether any parameter that determines the generated RDS IAM token changed
/// between `previous` and `next`. Non-auth metadata edits (renames, tags,
/// appearance, timeouts, database selection) return `false` so active IAM
/// sessions stay intact.
pub fn iam_token_inputs_changed(previous: &ConnectionParams, next: &ConnectionParams) -> bool {
    fn norm(value: Option<&str>) -> Option<&str> {
        value.map(str::trim).filter(|s| !s.is_empty())
    }
    previous.driver != next.driver
        || norm(previous.host.as_deref()) != norm(next.host.as_deref())
        || previous.port != next.port
        || norm(previous.username.as_deref()) != norm(next.username.as_deref())
        || previous.credential_profile_id != next.credential_profile_id
        || previous.use_iam_auth.unwrap_or(false) != next.use_iam_auth.unwrap_or(false)
        || previous.iam_auto_generate_token.unwrap_or(false)
            != next.iam_auto_generate_token.unwrap_or(false)
        || norm(previous.iam_aws_profile.as_deref()) != norm(next.iam_aws_profile.as_deref())
        || norm(previous.iam_aws_region.as_deref()) != norm(next.iam_aws_region.as_deref())
        || previous.iam_prompt_mfa.unwrap_or(false) != next.iam_prompt_mfa.unwrap_or(false)
}

/// Whether any MySQL pool-key setting outside the IAM token inputs changed
/// between `previous` and `next` (TLS options, cleartext/SQL mode flags,
/// read-only flag, connect timeout, or startup script). When this returns
/// `true` on an auto-IAM update, superseded pools are closed while the cached
/// session token stays reusable. Rename-only and tag/appearance edits return
/// `false`.
pub fn iam_pool_build_settings_changed(
    previous: &ConnectionParams,
    next: &ConnectionParams,
) -> bool {
    fn norm(value: Option<&str>) -> Option<&str> {
        value.map(str::trim).filter(|s| !s.is_empty())
    }
    norm(previous.ssl_mode.as_deref()) != norm(next.ssl_mode.as_deref())
        || previous.ssl_ca.as_deref().unwrap_or("") != next.ssl_ca.as_deref().unwrap_or("")
        || previous.ssl_cert.as_deref().unwrap_or("") != next.ssl_cert.as_deref().unwrap_or("")
        || previous.ssl_key.as_deref().unwrap_or("") != next.ssl_key.as_deref().unwrap_or("")
        || previous.enable_cleartext_plugin.unwrap_or(false)
            != next.enable_cleartext_plugin.unwrap_or(false)
        || previous.pipes_as_concat.unwrap_or(true) != next.pipes_as_concat.unwrap_or(true)
        || previous.read_only != next.read_only
        || norm(previous.startup_script.as_deref()) != norm(next.startup_script.as_deref())
        || previous.connect_timeout_secs != next.connect_timeout_secs
}

fn command_params(params: &ConnectionParams) -> TokenCommandParams {
    TokenCommandParams {
        host: params.host.clone().unwrap_or_default(),
        port: params.port.unwrap_or(3306),
        username: params.username.clone().unwrap_or_default(),
        region: params.iam_aws_region.clone(),
        profile: params.iam_aws_profile.clone(),
    }
}

/// Generates a fresh RDS IAM auth token for `params`, optionally prompting the
/// frontend for an MFA/TOTP code first. Must be called before tunnel resolution
/// rewrites `host`/`port` to `127.0.0.1:<local_port>`, because the SigV4 token
/// is bound to the real RDS endpoint.
pub async fn resolve_fresh_token(
    runtime: &RuntimeContext,
    session_id: Option<Uuid>,
    connection_name: &str,
    params: &ConnectionParams,
) -> Result<String, String> {
    let prompt_mfa = params.iam_prompt_mfa.unwrap_or(false);
    let mfa_code = if prompt_mfa {
        let timeout = if session_id.is_some() {
            WEB_MFA_PROMPT_TIMEOUT
        } else {
            DESKTOP_MFA_PROMPT_TIMEOUT
        };
        let prompt_runtime = runtime.clone();
        let name = connection_name.to_string();
        let profile = params.iam_aws_profile.clone();
        let code = tokio::task::spawn_blocking(move || {
            request_mfa_code(
                prompt_runtime.events,
                session_id,
                &name,
                profile.as_deref(),
                timeout,
            )
        })
        .await
        .map_err(|error| error.to_string())??;
        Some(code)
    } else {
        None
    };

    let cmd_params = command_params(params);
    tokio::task::spawn_blocking(move || {
        generate_rds_auth_token(&cmd_params, mfa_code.as_deref(), TOKEN_COMMAND_TIMEOUT)
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Generates a token by trying AWS CLI silently first (succeeding with zero UI
/// prompt when STS credentials are already cached by AWS CLI), falling back to
/// an MFA prompt only when the silent call fails and `iam_prompt_mfa` is on.
pub(crate) fn refresh_token_with_silent_first(
    runtime: &RuntimeContext,
    session_id: Option<Uuid>,
    connection_name: &str,
    params: &ConnectionParams,
    allow_mfa_prompt: bool,
) -> Result<String, String> {
    let cmd_params = command_params(params);
    match generate_rds_auth_token(&cmd_params, None, TOKEN_COMMAND_TIMEOUT) {
        Ok(token) => Ok(token),
        Err(_) if allow_mfa_prompt && params.iam_prompt_mfa.unwrap_or(false) => {
            let timeout = if session_id.is_some() {
                WEB_MFA_PROMPT_TIMEOUT
            } else {
                DESKTOP_MFA_PROMPT_TIMEOUT
            };
            let code = request_mfa_code(
                runtime.events.clone(),
                session_id,
                connection_name,
                params.iam_aws_profile.as_deref(),
                timeout,
            )?;
            generate_rds_auth_token(&cmd_params, Some(&code), TOKEN_COMMAND_TIMEOUT)
        }
        Err(err) => Err(err),
    }
}

/// Populates `params.password` from the active session's cached RDS IAM token,
/// refreshing it proactively when it has passed [`RDS_IAM_TOKEN_TTL`].
///
/// Must be called before tunnel resolution rewrites `host`/`port` to
/// `127.0.0.1:<local_port>`. Concurrent callers hitting an expired token
/// coalesce behind a per-`(session_id, connection_id)` lock so AWS CLI runs
/// once. When a new token replaces an expired one, pools bound to the old
/// token digest are closed asynchronously without affecting other sessions.
///
/// Set `allow_mfa_prompt = false` for non-interactive callers (such as
/// background health checks) so they still benefit from silent STS-cached
/// refreshes without popping up an unsolicited MFA dialog.
pub fn apply_active_session_token(
    runtime: &RuntimeContext,
    session_id: Option<Uuid>,
    connection_id: &str,
    connection_name: &str,
    params: &mut ConnectionParams,
    allow_mfa_prompt: bool,
) -> Result<(), String> {
    if !is_auto_generate_enabled(params) {
        return Ok(());
    }

    let token = resolve_or_refresh_cached_token(
        global_cache(),
        session_id,
        connection_id,
        allow_mfa_prompt,
        || {
            refresh_token_with_silent_first(
                runtime,
                session_id,
                connection_name,
                params,
                allow_mfa_prompt,
            )
        },
        |old_token| {
            let conn_id = connection_id.to_string();
            let tenant_hash = crate::application::access_control::current_tenant_cache_scope()
                .map(|tenant_id| crate::application::access_control::tenant_scope_hash(&tenant_id));
            crate::async_rt::spawn(async move {
                crate::pool_manager::close_mysql_pools_for_iam_token(
                    &conn_id,
                    &old_token,
                    tenant_hash.as_deref(),
                )
                .await;
            });
        },
    )?;
    params.password = Some(token);
    Ok(())
}

/// Core singleflight cache-lookup + refresh routine, parameterized by cache,
/// token producer, and displaced-pool retirement hook for direct unit testing.
pub(crate) fn resolve_or_refresh_cached_token(
    cache: &RdsIamTokenCache,
    session_id: Option<Uuid>,
    connection_id: &str,
    allow_mfa_prompt: bool,
    produce_token: impl FnOnce() -> Result<String, String>,
    retire_old_token: impl FnOnce(String),
) -> Result<String, String> {
    resolve_or_refresh_cached_token_at(
        cache,
        session_id,
        connection_id,
        allow_mfa_prompt,
        Instant::now(),
        RDS_IAM_TOKEN_TTL,
        SILENT_REFRESH_BACKOFF,
        produce_token,
        retire_old_token,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn resolve_or_refresh_cached_token_at(
    cache: &RdsIamTokenCache,
    session_id: Option<Uuid>,
    connection_id: &str,
    allow_mfa_prompt: bool,
    now: Instant,
    ttl: Duration,
    silent_backoff: Duration,
    produce_token: impl FnOnce() -> Result<String, String>,
    retire_old_token: impl FnOnce(String),
) -> Result<String, String> {
    match cache.lookup_at(session_id, connection_id, now, ttl) {
        TokenLookup::Fresh(token) => return Ok(token),
        TokenLookup::Missing => {
            return Err(
                "AWS RDS IAM session token is not active. Reconnect to authenticate.".to_string(),
            );
        }
        TokenLookup::Expired(_) => {}
    }

    let key_lock = cache.refresh_lock(session_id, connection_id);
    let _guard = key_lock.lock().unwrap_or_else(|e| e.into_inner());

    // Capture the lookup result and eviction epoch atomically under one lock
    // so a concurrent disconnect cannot slip between inspecting the token and
    // recording the epoch for `set_if_epoch`.
    let (lookup, epoch, last_silent_failure) =
        cache.lookup_with_epoch_at(session_id, connection_id, now, ttl);
    let stale_token = match lookup {
        TokenLookup::Fresh(token) => return Ok(token),
        TokenLookup::Missing => {
            return Err(
                "AWS RDS IAM session token is not active. Reconnect to authenticate.".to_string(),
            );
        }
        TokenLookup::Expired(token) => token,
    };

    if !allow_mfa_prompt
        && last_silent_failure
            .is_some_and(|failed_at| now.saturating_duration_since(failed_at) < silent_backoff)
    {
        return Ok(stale_token);
    }

    let new_token = match produce_token() {
        Ok(token) => token,
        Err(err) => {
            if !allow_mfa_prompt {
                cache.record_silent_refresh_failure_at(session_id, connection_id, now);
                log::warn!(
                    "RDS IAM silent token refresh skipped/failed for {connection_id}: {err}"
                );
                return Ok(stale_token);
            }
            return Err(err);
        }
    };

    match cache.set_if_epoch_at(session_id, connection_id, epoch, new_token.clone(), now) {
        PublishOutcome::Published { displaced_token } => {
            if let Some(old_token) = displaced_token.filter(|old| old != &new_token) {
                retire_old_token(old_token);
            }
            Ok(new_token)
        }
        PublishOutcome::Rejected => Err(
            "Connection changed or disconnected while refreshing the AWS RDS IAM token. Reconnect to try again."
                .to_string(),
        ),
    }
}
