//! Shared credential, IAM and tunnel parameter resolution for the MCP server
//! and the local CLI. Transport-specific access checks stay with each caller.

mod keychain;
#[cfg(test)]
mod keychain_tests;

use crate::commands;
use crate::credential_cache;
use crate::keychain_utils;
use crate::models::{ConnectionParams, K8sConnection, SshConnection};
use crate::paths;
use crate::persistence;
use keychain::{read_stored_secret, StoredSecret};

/// A transport-neutral failure while resolving a saved connection.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConnectionResolutionError {
    message: String,
}

impl ConnectionResolutionError {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

impl std::fmt::Display for ConnectionResolutionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ConnectionResolutionError {}

/// Load an SSH profile's credentials from the config file and keychain.
async fn hydrate_ssh_profile(ssh: &mut SshConnection) -> Result<(), ConnectionResolutionError> {
    if ssh.auth_type.is_none() {
        ssh.auth_type = Some(
            if ssh
                .key_file
                .as_ref()
                .map_or(false, |k| !k.trim().is_empty())
            {
                "ssh_key".to_string()
            } else {
                "password".to_string()
            },
        );
    }

    if ssh.save_in_keychain.unwrap_or(false) {
        let id = ssh.id.clone();
        let (pwd_r, pass_r) = tokio::task::spawn_blocking(move || {
            let pwd = keychain_utils::find_ssh_password(&id);
            let pass = keychain_utils::find_ssh_key_passphrase(&id);
            (pwd, pass)
        })
        .await
        .map_err(|e| ConnectionResolutionError::new(e.to_string()))?;

        // Only password auth can't do without its secret. A key may not be
        // encrypted, so a failed passphrase read is left to the SSH layer.
        let owner = format!("SSH connection \"{}\"", ssh.name);
        let password_auth = ssh.auth_type.as_deref() == Some("password");
        if let Some(v) =
            read_stored_secret(pwd_r, StoredSecret::SshPassword, &owner, password_auth)?
        {
            if !v.trim().is_empty() {
                ssh.password = Some(v);
            }
        }
        if let Some(v) = read_stored_secret(pass_r, StoredSecret::SshKeyPassphrase, &owner, false)?
        {
            if !v.trim().is_empty() {
                ssh.key_passphrase = Some(v);
            }
        }
    }
    Ok(())
}

pub(crate) async fn expand_ssh_params(
    params: &ConnectionParams,
) -> Result<ConnectionParams, ConnectionResolutionError> {
    let mut expanded = params.clone();

    if !crate::application::tunnels::uses_ssh_login(params) {
        return Ok(expanded);
    }

    let ssh_id = match &params.ssh_connection_id {
        Some(id) => id.clone(),
        None => {
            // Legacy inline SSH fields are already on `expanded`; headless
            // callers also cannot use the desktop/web askpass bridge.
            expanded.ssh_allow_passphrase_prompt = Some(false);
            return Ok(expanded);
        }
    };

    let ssh_path = paths::get_app_config_dir().join("ssh_connections.json");
    if !ssh_path.exists() {
        return Err(ConnectionResolutionError::new(format!(
            "SSH connection {} not found",
            ssh_id
        )));
    }

    let content = tokio::task::spawn_blocking({
        let p = ssh_path.clone();
        move || std::fs::read_to_string(p).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| ConnectionResolutionError::new(e.to_string()))?
    .map_err(|e| ConnectionResolutionError::new(e))?;

    let mut all_ssh = serde_json::from_str::<Vec<SshConnection>>(&content).unwrap_or_default();
    let target_index = all_ssh.iter().position(|s| s.id == ssh_id).ok_or_else(|| {
        ConnectionResolutionError::new(format!("SSH connection {} not found", ssh_id))
    })?;

    // Same rule as for a managed connection: a local connection tunnelling
    // through a shared SSH profile cannot get its secrets here either.
    if let Some(managed_by) = &all_ssh[target_index].managed_by {
        return Err(ConnectionResolutionError::new(
            crate::managed::unavailable_outside_app_message(
                managed_by,
                &format!("SSH tunnel {}", all_ssh[target_index].name),
            ),
        ));
    }

    hydrate_ssh_profile(&mut all_ssh[target_index]).await?;
    let jump_ids: Vec<String> = crate::application::tunnels::resolve_ssh_jump_chain(
        Some(&all_ssh[target_index].id),
        all_ssh[target_index].jump_host_id.as_deref(),
        &all_ssh,
    )
    .map_err(|message| ConnectionResolutionError::new(message))?
    .into_iter()
    .map(|hop| hop.id)
    .collect();

    for hop_id in &jump_ids {
        if let Some(hop_profile) = all_ssh.iter_mut().find(|s| &s.id == hop_id) {
            hydrate_ssh_profile(hop_profile).await?;
        }
    }

    let ssh = all_ssh[target_index].clone();
    expanded.ssh_jump_chain = crate::application::tunnels::resolve_ssh_jump_chain(
        Some(&ssh.id),
        ssh.jump_host_id.as_deref(),
        &all_ssh,
    )
    .map_err(|message| ConnectionResolutionError::new(message))?;
    // Headless transports have no desktop/web askpass UI bridge; disable UI
    // prompting so agent/unencrypted-key/saved-secret auth still proceeds.
    for hop in &mut expanded.ssh_jump_chain {
        hop.allow_passphrase_prompt = Some(false);
    }

    expanded.ssh_host = Some(ssh.host);
    expanded.ssh_port = Some(ssh.port);
    expanded.ssh_user = Some(crate::application::tunnels::resolve_ssh_user(
        expanded.ssh_user.as_deref(),
        &ssh.user,
    ));
    expanded.ssh_password = ssh.password;
    expanded.ssh_key_file = ssh.key_file;
    expanded.ssh_key_passphrase = ssh.key_passphrase;
    expanded.ssh_allow_passphrase_prompt = Some(false);

    Ok(expanded)
}

/// Expand a saved K8s connection reference into connection parameters.
pub(crate) async fn expand_k8s_params(
    params: &ConnectionParams,
) -> Result<ConnectionParams, ConnectionResolutionError> {
    let mut expanded = params.clone();

    if !params.k8s_enabled.unwrap_or(false) {
        return Ok(expanded);
    }

    let k8s_id = match &params.k8s_connection_id {
        Some(id) => id.clone(),
        None => return Ok(expanded),
    };

    let k8s_path = paths::get_app_config_dir().join("k8s_connections.json");
    if !k8s_path.exists() {
        return Err(ConnectionResolutionError::new(format!(
            "K8s connection {} not found",
            k8s_id
        )));
    }

    let content = tokio::task::spawn_blocking({
        let p = k8s_path.clone();
        move || std::fs::read_to_string(p).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| ConnectionResolutionError::new(e.to_string()))?
    .map_err(|e| ConnectionResolutionError::new(e))?;

    let k8s: K8sConnection = serde_json::from_str::<Vec<K8sConnection>>(&content)
        .unwrap_or_default()
        .into_iter()
        .find(|k| k.id == k8s_id)
        .ok_or_else(|| {
            ConnectionResolutionError::new(format!("K8s connection {} not found", k8s_id))
        })?;

    expanded.k8s_context = Some(k8s.context);
    expanded.k8s_namespace = Some(k8s.namespace);
    expanded.k8s_resource_type = Some(k8s.resource_type);
    expanded.k8s_resource_name = Some(k8s.resource_name);
    expanded.k8s_port = Some(k8s.port);
    expanded.k8s_kubectl_path = k8s.kubectl_path;
    expanded.k8s_kubeconfig_path = k8s.kubeconfig_path;

    Ok(expanded)
}

/// Process-local RDS IAM token cache for headless connection resolution. RDS IAM tokens expire
/// after 15 minutes; reusing them for 10 minutes avoids invoking the AWS CLI
/// on every sequential query while invalidating automatically whenever the
/// connection's host, port, username, region, or profile changes.
const IAM_TOKEN_TTL: std::time::Duration = std::time::Duration::from_secs(10 * 60);

struct CachedIamToken {
    params: crate::rds_iam_auth::TokenCommandParams,
    token: String,
    issued_at: std::time::Instant,
}

fn iam_token_cache() -> &'static std::sync::Mutex<std::collections::HashMap<String, CachedIamToken>>
{
    static CACHE: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<String, CachedIamToken>>,
    > = std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

async fn get_or_generate_iam_token(
    conn_id: &str,
    cmd_params: crate::rds_iam_auth::TokenCommandParams,
) -> Result<String, ConnectionResolutionError> {
    {
        let guard = iam_token_cache().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = guard.get(conn_id) {
            if entry.params == cmd_params && entry.issued_at.elapsed() < IAM_TOKEN_TTL {
                return Ok(entry.token.clone());
            }
        }
    }
    let params_for_cli = cmd_params.clone();
    let token = tokio::task::spawn_blocking(move || {
        crate::rds_iam_auth::generate_rds_auth_token(
            &params_for_cli,
            None,
            std::time::Duration::from_secs(30),
        )
    })
    .await
    .map_err(|e| ConnectionResolutionError::new(e.to_string()))?
    .map_err(|e| ConnectionResolutionError::new(e))?;
    iam_token_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(
            conn_id.to_string(),
            CachedIamToken {
                params: cmd_params,
                token: token.clone(),
                issued_at: std::time::Instant::now(),
            },
        );
    Ok(token)
}

pub(crate) async fn resolve_connection(
    mut conn: crate::models::SavedConnection,
    conn_id: &str,
) -> Result<(crate::models::SavedConnection, ConnectionParams), ConnectionResolutionError> {
    // A managed connection (the team share) has no credentials in the
    // keychain or the file: its source lives in the app, which this process is
    // not. Say so, instead of failing authentication with a misleading error.
    if let Some(managed_by) = &conn.managed_by {
        return Err(ConnectionResolutionError::new(
            crate::managed::unavailable_outside_app_message(managed_by, &conn.name),
        ));
    }
    crate::application::read_only::prepare_params(&mut conn.params);

    // A shared credential profile owns the login. Resolve it before the
    // connection's own keychain entry so a missing profile or password fails
    // here instead of silently using the connection password.
    if conn.params.credential_profile_id.is_some() {
        let mut params = conn.params.clone();
        conn.params = tokio::task::spawn_blocking(move || {
            let config_path = paths::resolve_connections_path(&paths::get_app_config_dir());
            let file = persistence::load_connections_file(&config_path)?;
            crate::application::connections::resolve_credential_profile(
                &mut params,
                &file.credential_profiles,
                keychain_utils::find_credential_profile_db_password,
            )?;
            Ok::<_, String>(params)
        })
        .await
        .map_err(|e| ConnectionResolutionError::new(e.to_string()))?
        .map_err(|e| ConnectionResolutionError::new(e))?;
    }

    // Load DB password from keychain unless the connection uses IAM auth,
    // whose 15-min tokens must come from the `password` field on every
    // connect — never from the keychain, where a stale token would survive.
    let iam_auth = conn.params.use_iam_auth.unwrap_or(false);
    if !iam_auth
        && conn.params.save_in_keychain.unwrap_or(false)
        && conn.params.credential_profile_id.is_none()
    {
        let id = conn.id.clone();
        let pwd = tokio::task::spawn_blocking(move || keychain_utils::find_db_password(&id))
            .await
            .map_err(|e| ConnectionResolutionError::new(e.to_string()))?;

        // A missing entry keeps the password unset as before, but a keychain
        // failure must not reach the driver as an empty password.
        let owner = format!("connection \"{}\"", conn.name);
        if let Some(p) = read_stored_secret(pwd, StoredSecret::Password, &owner, true)? {
            if !p.trim().is_empty() {
                conn.params.password = Some(p);
            }
        }
    } else if iam_auth && crate::rds_iam_auth::is_auto_generate_enabled(&conn.params) {
        if conn.params.iam_prompt_mfa.unwrap_or(false) {
            return Err(ConnectionResolutionError::new("AWS RDS IAM connection requires an interactive MFA code and cannot be opened in a headless CLI or MCP session.".to_string()));
        }
        let cmd_params = crate::rds_iam_auth::TokenCommandParams {
            host: conn.params.host.clone().unwrap_or_default(),
            port: conn.params.port.unwrap_or(3306),
            username: conn.params.username.clone().unwrap_or_default(),
            region: conn.params.iam_aws_region.clone(),
            profile: conn.params.iam_aws_profile.clone(),
        };
        let token = get_or_generate_iam_token(&conn.id, cmd_params).await?;
        conn.params.password = Some(token);
    } else if iam_auth && conn.params.save_in_keychain.unwrap_or(false) {
        log::warn!(
            "Connection {} has use_iam_auth=true; ignoring any password stored in the keychain. A fresh RDS auth token must be supplied on every connect.",
            conn_id
        );
        conn.params.password = None;
    }

    // connections.json never holds the URI, so a passthrough connection that
    // works in the app would reach the driver without its endpoint and
    // credentials here unless it is restored the same way. Kept out of the
    // password branches above: the URI has its own keychain entry and its own
    // marker, so it must not depend on how the password happens to be stored.
    if conn.params.connection_uri_in_keychain.unwrap_or(false) {
        let id = conn.id.clone();
        let uri = tokio::task::spawn_blocking(move || keychain_utils::find_connection_uri(&id))
            .await
            .map_err(|e| ConnectionResolutionError::new(e.to_string()))?;
        let owner = format!("connection \"{}\"", conn.name);
        if let Some(value) = read_stored_secret(uri, StoredSecret::ConnectionUri, &owner, true)? {
            conn.params.connection_uri = Some(value);
        } else if conn.params.connection_uri.is_none() {
            // A marker that promises a keychain URI is a required credential.
            // Do not continue to a report that makes the
            // connection look usable while its endpoint is missing.
            return Err(ConnectionResolutionError::new(format!(
                    "The connection URI for {owner} is marked as saved in the OS keychain, but no URI was found there. Re-enter the URI in the desktop app."
                )));
        }
    }

    // Plugin-owned secrets live only in the keychain and must reach the
    // plugin driver through `params.extra`, exactly as in the app.
    if !conn.plugin_secret_keys.is_empty() {
        conn = tokio::task::spawn_blocking(move || {
            let cache = credential_cache::CredentialCache::default();
            crate::plugin_secrets::hydrate_connection(&cache, &mut conn);
            conn
        })
        .await
        .map_err(|e| ConnectionResolutionError::new(e.to_string()))?;
    }

    let expanded = expand_ssh_params(&conn.params).await?;
    let expanded = expand_k8s_params(&expanded).await?;
    let db_params = commands::resolve_connection_params(&expanded)
        .map_err(|e| ConnectionResolutionError::new(e))?;
    Ok((conn, db_params))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn legacy_inline_ssh_disables_the_passphrase_prompt() {
        let params = ConnectionParams {
            ssh_enabled: Some(true),
            ssh_allow_passphrase_prompt: Some(true),
            ..ConnectionParams::default()
        };
        let expanded = expand_ssh_params(&params).await.unwrap();
        assert_eq!(expanded.ssh_allow_passphrase_prompt, Some(false));
    }

    #[tokio::test]
    async fn k8s_over_ssh_attempts_to_expand_the_ssh_profile() {
        let params = ConnectionParams {
            k8s_enabled: Some(true),
            k8s_ssh_mode: Some("remote".to_string()),
            ssh_enabled: Some(false),
            ssh_connection_id: Some("definitely-missing-profile".to_string()),
            ..ConnectionParams::default()
        };
        let error = expand_ssh_params(&params).await.unwrap_err();
        assert!(error.to_string().contains("definitely-missing-profile"));
    }
}
