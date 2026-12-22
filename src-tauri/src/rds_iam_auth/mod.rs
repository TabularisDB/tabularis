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
/// while desktop uses `(None, connection_id)`. Never persisted to disk or
/// keychain; entries are cleared on disconnect, update, or delete.
#[derive(Default)]
pub struct RdsIamTokenCache {
    tokens: Mutex<HashMap<(Option<Uuid>, String), String>>,
}

static GLOBAL_TOKEN_CACHE: OnceLock<RdsIamTokenCache> = OnceLock::new();

pub fn global_cache() -> &'static RdsIamTokenCache {
    GLOBAL_TOKEN_CACHE.get_or_init(RdsIamTokenCache::default)
}

impl RdsIamTokenCache {
    pub fn set(&self, session_id: Option<Uuid>, connection_id: &str, token: String) {
        self.tokens
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert((session_id, connection_id.to_string()), token);
    }

    pub fn get(&self, session_id: Option<Uuid>, connection_id: &str) -> Option<String> {
        self.tokens
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&(session_id, connection_id.to_string()))
            .cloned()
    }

    pub fn remove(&self, session_id: Option<Uuid>, connection_id: &str) {
        self.tokens
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&(session_id, connection_id.to_string()));
    }

    /// Evicts cached tokens for `connection_id` across every session (e.g.
    /// when a connection is updated or deleted).
    pub fn remove_all_sessions(&self, connection_id: &str) {
        self.tokens
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|(_, id), _| id != connection_id);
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
