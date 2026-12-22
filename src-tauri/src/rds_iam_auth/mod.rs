//! Automatic AWS RDS IAM auth token generation with optional MFA prompt.
//!
//! When a MySQL connection enables both `use_iam_auth` and
//! `iam_auto_generate_token`, Tabularis runs `aws rds generate-db-auth-token`
//! at connect/test time instead of requiring a manually pasted 15-minute token.
//! Tokens are held strictly in memory (never written to `connections.json` or
//! the OS keychain) so subsequent queries and health checks reuse the active
//! session token without re-prompting for MFA.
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
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use uuid::Uuid;

/// Ephemeral in-memory store for auto-generated RDS IAM tokens.
///
/// Keyed by `(session_id, connection_id)` so web sessions never share tokens,
/// while desktop uses `(None, connection_id)`. Tracks per-key, per-connection,
/// and per-session eviction epochs so an in-flight connect cannot publish a
/// token after a concurrent disconnect, update, delete, or session cleanup.
/// Never persisted to disk or keychain.
#[derive(Default)]
pub struct RdsIamTokenCache {
    state: Mutex<CacheState>,
}

#[derive(Default)]
struct CacheState {
    next_epoch: u64,
    key_epochs: HashMap<(Option<Uuid>, String), u64>,
    connection_epochs: HashMap<String, u64>,
    session_epochs: HashMap<Uuid, u64>,
    tokens: HashMap<(Option<Uuid>, String), String>,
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
    /// Call before starting async token generation and pass the value to
    /// [`Self::set_if_epoch`] to avoid publishing after a concurrent eviction.
    pub fn epoch(&self, session_id: Option<Uuid>, connection_id: &str) -> u64 {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .current_epoch(session_id, connection_id)
    }

    pub fn set(&self, session_id: Option<Uuid>, connection_id: &str, token: String) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .tokens
            .insert((session_id, connection_id.to_string()), token);
    }

    /// Publishes `token` only if no eviction occurred for this key, connection,
    /// or session since `expected_epoch` was read. Returns `true` if stored.
    pub fn set_if_epoch(
        &self,
        session_id: Option<Uuid>,
        connection_id: &str,
        expected_epoch: u64,
        token: String,
    ) -> bool {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if guard.current_epoch(session_id, connection_id) != expected_epoch {
            return false;
        }
        guard
            .tokens
            .insert((session_id, connection_id.to_string()), token);
        true
    }

    pub fn get(&self, session_id: Option<Uuid>, connection_id: &str) -> Option<String> {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .tokens
            .get(&(session_id, connection_id.to_string()))
            .cloned()
    }

    pub fn remove(&self, session_id: Option<Uuid>, connection_id: &str) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let key = (session_id, connection_id.to_string());
        guard.tokens.remove(&key);
        let epoch = guard.bump();
        guard.key_epochs.insert(key, epoch);
    }

    /// Evicts cached tokens for `connection_id` across every session (e.g.
    /// when a connection is updated or deleted).
    pub fn remove_all_sessions(&self, connection_id: &str) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.tokens.retain(|(_, id), _| id != connection_id);
        guard.key_epochs.retain(|(_, id), _| id != connection_id);
        let epoch = guard.bump();
        guard
            .connection_epochs
            .insert(connection_id.to_string(), epoch);
    }

    /// Evicts every cached token owned by a reclaimed web session.
    pub fn remove_session(&self, session_id: Uuid) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.tokens.retain(|(sid, _), _| *sid != Some(session_id));
        guard
            .key_epochs
            .retain(|(sid, _), _| *sid != Some(session_id));
        let epoch = guard.bump();
        guard.session_epochs.insert(session_id, epoch);
    }
}

/// Whether `params` is configured for automatic AWS RDS IAM token generation.
pub fn is_auto_generate_enabled(params: &ConnectionParams) -> bool {
    params.driver == "mysql"
        && params.use_iam_auth.unwrap_or(false)
        && params.iam_auto_generate_token.unwrap_or(false)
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
            request_mfa_code(prompt_runtime.events, session_id, &name, profile.as_deref(), timeout)
        })
        .await
        .map_err(|error| error.to_string())??;
        Some(code)
    } else {
        None
    };

    let cmd_params = TokenCommandParams {
        host: params.host.clone().unwrap_or_default(),
        port: params.port.unwrap_or(3306),
        username: params.username.clone().unwrap_or_default(),
        region: params.iam_aws_region.clone(),
        profile: params.iam_aws_profile.clone(),
    };

    tokio::task::spawn_blocking(move || {
        generate_rds_auth_token(&cmd_params, mfa_code.as_deref(), Duration::from_secs(30))
    })
    .await
    .map_err(|error| error.to_string())?
}
