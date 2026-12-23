use crate::ai_activity::{self, AiActivityEvent};
use crate::ai_approval::{self, PendingApproval, PollOutcome};
use crate::commands;
use crate::config::{
    self, AppConfig, DEFAULT_AI_AUDIT_ENABLED, DEFAULT_AI_AUDIT_MAX_ENTRIES,
    DEFAULT_AI_SESSION_GAP_MINUTES, DEFAULT_MCP_APPROVAL_TIMEOUT_SECONDS,
    DEFAULT_MCP_PREFLIGHT_EXPLAIN,
};
use crate::credential_cache;
use crate::drivers::driver_trait::{DatabaseDriver, DriverCapabilities, SqlDialect};
use crate::drivers::registry as driver_registry;
#[cfg(test)]
use crate::drivers::{mysql, sqlite};
use crate::heartbeat;
use crate::keychain_utils;
use crate::models::{ConnectionParams, K8sConnection, SshConnection};
use crate::paths;
use crate::persistence;
use crate::plugins;
use serde::Serialize;
use serde_json::{json, Value};
use std::io::{self, BufRead, Write};
use std::sync::Arc;

pub(crate) mod approval;
mod background_queries;
mod connection_access;
mod cooldown;
mod database_scope;
pub mod install;
mod keychain;
mod object_browser;
mod open_in_editor;
mod output;
pub mod preflight;
pub mod protocol;
mod result_pages;
mod termination;
use approval::{query_approval, QueryApproval};
use cooldown::{DISABLE_CHECK_COOLDOWN, RELOAD_COOLDOWN};
use database_scope::apply_database_override;
use keychain::{read_stored_secret, StoredSecret};
use output::{OutputFormatError, ToolOutputFormat};
use protocol::*;
use result_pages::Paging;

#[cfg(test)]
mod connection_access_tests;
#[cfg(test)]
mod keychain_tests;
#[cfg(test)]
mod output_tests;
#[cfg(test)]
mod read_only_tests;
#[cfg(test)]
mod tests;

const APPROVAL_POLL_INTERVAL_MS: u64 = 500;

/// Async-friendly mirror of the data we want to record on every tool call.
#[derive(Clone)]
struct CallAudit {
    tool: String,
    connection_id: Option<String>,
    connection_name: Option<String>,
    database: Option<String>,
    query: Option<String>,
    query_kind: Option<String>,
    rows: Option<usize>,
    status: String,
    error: Option<String>,
    approval_id: Option<String>,
    preview_sql: Option<String>,
    preview_stale: Option<bool>,
    /// Leave the call out of the activity log: a background query is logged
    /// when it ends, and asking how it is doing is not worth an entry.
    unlogged: bool,
}

impl CallAudit {
    fn for_tool(tool: &str) -> Self {
        Self {
            tool: tool.to_string(),
            connection_id: None,
            connection_name: None,
            database: None,
            query: None,
            query_kind: None,
            rows: None,
            status: "success".to_string(),
            error: None,
            approval_id: None,
            preview_sql: None,
            preview_stale: None,
            unlogged: false,
        }
    }

    fn set_failed(&mut self, error: &str) {
        // Inner code may have already set a more specific status (e.g.
        // blocked_readonly, denied, timeout). Only fall back to "error"
        // when nothing was set.
        if self.status == "success" {
            self.status = "error".to_string();
        }
        if self.error.is_none() {
            self.error = Some(error.to_string());
        }
    }
}

/// MCP-mode equivalent of `expand_ssh_connection_params` — no AppHandle needed.
/// Loads SSH credentials from the config file and keychain directly.
async fn hydrate_ssh_profile_for_mcp(ssh: &mut SshConnection) -> Result<(), JsonRpcError> {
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
        .map_err(|e| JsonRpcError {
            code: -32000,
            message: e.to_string(),
            data: None,
        })?;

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

async fn expand_ssh_params_for_mcp(
    params: &ConnectionParams,
) -> Result<ConnectionParams, JsonRpcError> {
    let mut expanded = params.clone();

    if !params.ssh_enabled.unwrap_or(false) {
        return Ok(expanded);
    }

    let ssh_id = match &params.ssh_connection_id {
        Some(id) => id.clone(),
        None => return Ok(expanded), // legacy inline SSH fields already present
    };

    let ssh_path = paths::get_app_config_dir().join("ssh_connections.json");
    if !ssh_path.exists() {
        return Err(JsonRpcError {
            code: -32000,
            message: format!("SSH connection {} not found", ssh_id),
            data: None,
        });
    }

    let content = tokio::task::spawn_blocking({
        let p = ssh_path.clone();
        move || std::fs::read_to_string(p).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| JsonRpcError {
        code: -32000,
        message: e.to_string(),
        data: None,
    })?
    .map_err(|e| JsonRpcError {
        code: -32000,
        message: e,
        data: None,
    })?;

    let mut all_ssh = serde_json::from_str::<Vec<SshConnection>>(&content).unwrap_or_default();
    let target_index = all_ssh
        .iter()
        .position(|s| s.id == ssh_id)
        .ok_or_else(|| JsonRpcError {
            code: -32000,
            message: format!("SSH connection {} not found", ssh_id),
            data: None,
        })?;

    // Same rule as for a managed connection: a local connection tunnelling
    // through a shared SSH profile cannot get its secrets here either.
    if let Some(managed_by) = &all_ssh[target_index].managed_by {
        return Err(JsonRpcError {
            code: -32000,
            message: crate::managed::unavailable_outside_app_message(
                managed_by,
                &format!("SSH tunnel {}", all_ssh[target_index].name),
            ),
            data: None,
        });
    }

    hydrate_ssh_profile_for_mcp(&mut all_ssh[target_index]).await?;
    let jump_ids: Vec<String> = crate::application::tunnels::resolve_ssh_jump_chain(
        Some(&all_ssh[target_index].id),
        all_ssh[target_index].jump_host_id.as_deref(),
        &all_ssh,
    )
    .map_err(|message| JsonRpcError {
        code: -32000,
        message,
        data: None,
    })?
    .into_iter()
    .map(|hop| hop.id)
    .collect();

    for hop_id in &jump_ids {
        if let Some(hop_profile) = all_ssh.iter_mut().find(|s| &s.id == hop_id) {
            hydrate_ssh_profile_for_mcp(hop_profile).await?;
        }
    }

    let ssh = all_ssh[target_index].clone();
    expanded.ssh_jump_chain = crate::application::tunnels::resolve_ssh_jump_chain(
        Some(&ssh.id),
        ssh.jump_host_id.as_deref(),
        &all_ssh,
    )
    .map_err(|message| JsonRpcError {
        code: -32000,
        message,
        data: None,
    })?;
    // MCP runs headless without the desktop/web askpass UI bridge; disable UI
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

/// MCP-mode equivalent of K8s saved-connection expansion.
async fn expand_k8s_params_for_mcp(
    params: &ConnectionParams,
) -> Result<ConnectionParams, JsonRpcError> {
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
        return Err(JsonRpcError {
            code: -32000,
            message: format!("K8s connection {} not found", k8s_id),
            data: None,
        });
    }

    let content = tokio::task::spawn_blocking({
        let p = k8s_path.clone();
        move || std::fs::read_to_string(p).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| JsonRpcError {
        code: -32000,
        message: e.to_string(),
        data: None,
    })?
    .map_err(|e| JsonRpcError {
        code: -32000,
        message: e,
        data: None,
    })?;

    let k8s: K8sConnection = serde_json::from_str::<Vec<K8sConnection>>(&content)
        .unwrap_or_default()
        .into_iter()
        .find(|k| k.id == k8s_id)
        .ok_or_else(|| JsonRpcError {
            code: -32000,
            message: format!("K8s connection {} not found", k8s_id),
            data: None,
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

pub(super) fn connection_not_found_error(conn_id: &str) -> JsonRpcError {
    JsonRpcError {
        code: -32000,
        message: format!("Connection not found: {}", conn_id),
        data: None,
    }
}

fn find_connection(conn_id: &str) -> Result<crate::models::SavedConnection, JsonRpcError> {
    let config_path = paths::resolve_connections_path(&paths::get_app_config_dir());
    let connections = persistence::load_connections(&config_path).map_err(|e| JsonRpcError {
        code: -32000,
        message: e,
        data: None,
    })?;

    connections
        .into_iter()
        .find(|c| c.id == conn_id || c.name.eq_ignore_ascii_case(conn_id))
        .ok_or_else(|| connection_not_found_error(conn_id))
}

/// Process-local RDS IAM token cache for MCP requests. RDS IAM tokens expire
/// after 15 minutes; reusing them for 10 minutes avoids invoking the AWS CLI
/// on every sequential query while invalidating automatically whenever the
/// connection's host, port, username, region, or profile changes.
const MCP_IAM_TOKEN_TTL: std::time::Duration = std::time::Duration::from_secs(10 * 60);

struct CachedMcpIamToken {
    params: crate::rds_iam_auth::TokenCommandParams,
    token: String,
    issued_at: std::time::Instant,
}

fn mcp_iam_token_cache(
) -> &'static std::sync::Mutex<std::collections::HashMap<String, CachedMcpIamToken>> {
    static CACHE: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<String, CachedMcpIamToken>>,
    > = std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

async fn get_or_generate_mcp_iam_token(
    conn_id: &str,
    cmd_params: crate::rds_iam_auth::TokenCommandParams,
) -> Result<String, JsonRpcError> {
    {
        let guard = mcp_iam_token_cache()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = guard.get(conn_id) {
            if entry.params == cmd_params && entry.issued_at.elapsed() < MCP_IAM_TOKEN_TTL {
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
    .map_err(|e| JsonRpcError {
        code: -32000,
        message: e.to_string(),
        data: None,
    })?
    .map_err(|e| JsonRpcError {
        code: -32000,
        message: e,
        data: None,
    })?;
    mcp_iam_token_cache()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(
            conn_id.to_string(),
            CachedMcpIamToken {
                params: cmd_params,
                token: token.clone(),
                issued_at: std::time::Instant::now(),
            },
        );
    Ok(token)
}

/// Full connection resolution for MCP: DB password + SSH expansion + tunnel setup.
/// `conn` is the connection as [`find_connection`] returned it for `conn_id`.
async fn resolve_db_params(
    mut conn: crate::models::SavedConnection,
    conn_id: &str,
    config: &AppConfig,
) -> Result<(crate::models::SavedConnection, ConnectionParams), JsonRpcError> {
    connection_access::ensure_connection_enabled(&conn, config, conn_id)?;

    // A managed connection (the team share) has no credentials in the
    // keychain or the file: its source lives in the app, which this process is
    // not. Say so, instead of failing authentication with a misleading error.
    if let Some(managed_by) = &conn.managed_by {
        return Err(JsonRpcError {
            code: -32000,
            message: crate::managed::unavailable_outside_app_message(managed_by, &conn.name),
            data: None,
        });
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
        .map_err(|e| JsonRpcError {
            code: -32000,
            message: e.to_string(),
            data: None,
        })?
        .map_err(|e| JsonRpcError {
            code: -32000,
            message: e,
            data: None,
        })?;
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
            .map_err(|e| JsonRpcError {
                code: -32000,
                message: e.to_string(),
                data: None,
            })?;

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
            return Err(JsonRpcError {
                code: -32000,
                message: "AWS RDS IAM connection requires an interactive MFA code and cannot be opened headlessly by MCP.".to_string(),
                data: None,
            });
        }
        let cmd_params = crate::rds_iam_auth::TokenCommandParams {
            host: conn.params.host.clone().unwrap_or_default(),
            port: conn.params.port.unwrap_or(3306),
            username: conn.params.username.clone().unwrap_or_default(),
            region: conn.params.iam_aws_region.clone(),
            profile: conn.params.iam_aws_profile.clone(),
        };
        let token = get_or_generate_mcp_iam_token(&conn.id, cmd_params).await?;
        conn.params.password = Some(token);
    } else if iam_auth && conn.params.save_in_keychain.unwrap_or(false) {
        log::warn!(
            "MCP: connection {} has use_iam_auth=true; ignoring any password stored in the keychain. A fresh RDS auth token must be supplied on every connect.",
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
            .map_err(|e| JsonRpcError {
                code: -32000,
                message: e.to_string(),
                data: None,
            })?;
        let owner = format!("connection \"{}\"", conn.name);
        if let Some(value) = read_stored_secret(uri, StoredSecret::ConnectionUri, &owner, true)? {
            conn.params.connection_uri = Some(value);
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
        .map_err(|e| JsonRpcError {
            code: -32000,
            message: e.to_string(),
            data: None,
        })?;
    }

    let expanded = expand_ssh_params_for_mcp(&conn.params).await?;
    let expanded = expand_k8s_params_for_mcp(&expanded).await?;
    let db_params = commands::resolve_connection_params(&expanded).map_err(|e| JsonRpcError {
        code: -32000,
        message: e,
        data: None,
    })?;
    Ok((conn, db_params))
}

/// Populate the driver registry for the standalone MCP subprocess: the three
/// built-in drivers plus any installed plugin drivers, honoring the user's
/// `active_external_drivers` preference. Without this, MCP can only reach
/// mysql/sqlite connections — every other driver fails with "Unsupported driver".
async fn register_drivers_for_mcp() {
    if let Err(error) = crate::runtime::bootstrap::bootstrap_application(
        crate::runtime::RuntimeContext::system(),
        crate::runtime::bootstrap::BootstrapOptions::default(),
    )
    .await
    {
        log::error!("Failed to bootstrap MCP application services: {error}");
    }
}

/// Resolve the saved connection, validate its database scope, then bind the
/// driver to the actual target. Connection metadata may tighten its policy.
async fn resolve_db_driver(
    conn_id: &str,
    database: Option<&str>,
    config: &AppConfig,
) -> Result<
    (
        crate::models::SavedConnection,
        ConnectionParams,
        Arc<dyn DatabaseDriver>,
    ),
    JsonRpcError,
> {
    resolve_loaded_db_driver(find_connection(conn_id)?, conn_id, database, config).await
}

/// [`resolve_db_driver`] for a connection that is already loaded.
async fn resolve_loaded_db_driver(
    conn: crate::models::SavedConnection,
    conn_id: &str,
    database: Option<&str>,
    config: &AppConfig,
) -> Result<
    (
        crate::models::SavedConnection,
        ConnectionParams,
        Arc<dyn DatabaseDriver>,
    ),
    JsonRpcError,
> {
    let (conn, mut db_params) = resolve_db_params(conn, conn_id, config).await?;
    let driver = resolve_driver_for_params(
        &mut db_params,
        database,
        config.active_external_drivers.as_deref(),
    )
    .await?;
    Ok((conn, db_params, driver))
}

/// Refresh the registry if needed, then validate the database override before
/// discovering connection metadata. File/folder/single-database constraints
/// are static manifest fields; connection metadata cannot change them.
async fn resolve_driver_for_params(
    db_params: &mut ConnectionParams,
    database: Option<&str>,
    active_ids: Option<&[String]>,
) -> Result<Arc<dyn DatabaseDriver>, JsonRpcError> {
    // Reconcile even on a registry hit so a disabled/uninstalled driver stops
    // resolving. Keep the disable check and the rescan-on-miss throttles separate.
    if DISABLE_CHECK_COOLDOWN.elapsed() {
        driver_registry::reconcile_active_drivers(active_ids).await;
    }

    let mut driver = driver_registry::get_driver(&db_params.driver).await;
    if driver.is_none() && RELOAD_COOLDOWN.elapsed() {
        // A long-lived MCP process can be older than the installed plugins.
        plugins::manager::reload_plugins_from_disk_config().await;
        driver = driver_registry::get_driver(&db_params.driver).await;
    }
    let driver = driver.ok_or_else(|| JsonRpcError {
        code: -32000,
        message: format!("Unsupported driver: {}", db_params.driver),
        data: None,
    })?;
    apply_database_override(db_params, database, &driver.manifest().capabilities)?;

    // A failure in discovery is not a registry miss and should not be retried.
    driver
        .for_connection(db_params)
        .await
        .map(|bound| bound.unwrap_or(driver))
        .map_err(|message| JsonRpcError {
            code: -32000,
            message,
            data: None,
        })
}

/// Resolves the schema to pass to a metadata fetch, defaulting to `"public"`
/// on postgres-dialect drivers when the caller didn't supply one.
///
/// Capability-driven, not driver-id-driven (issue #614): checks the
/// resolved driver's declared `sql_dialect` rather than comparing
/// `driver == "postgres"` literally, so a postgres-compatible driver
/// registered under a different id (e.g. the standalone PostgreSQL plugin,
/// id `"postgresql"`) gets the same `"public"` default the builtin driver
/// always did. Any other dialect passes `requested_schema` through
/// unchanged.
fn resolve_default_schema<'a>(
    driver: &Arc<dyn DatabaseDriver>,
    requested_schema: Option<&'a str>,
) -> Option<&'a str> {
    if driver.manifest().capabilities.sql_dialect == Some(SqlDialect::Postgres) {
        Some(requested_schema.unwrap_or("public"))
    } else {
        requested_schema
    }
}

pub async fn run_mcp_server() {
    eprintln!("[MCP] Starting Tabularis MCP Server...");

    termination::stop_plugins_on_termination_signal();
    register_drivers_for_mcp().await;

    let stdin = io::stdin();
    let mut stdout = io::stdout();
    let mut iterator = stdin.lock().lines();

    while let Some(line_result) = iterator.next() {
        match line_result {
            Ok(line) => {
                if line.trim().is_empty() {
                    continue;
                }

                // Log input to stderr for debugging
                eprintln!("[MCP] Received: {}", line);

                match serde_json::from_str::<JsonRpcRequest>(&line) {
                    Ok(request) => {
                        let paged_tool = result_pages::paged_tool(&request);
                        let response = handle_request(request).await;
                        if let Some(resp) = response {
                            let json = serde_json::to_string(&resp)
                                .expect("serializing a JsonRpcResponse cannot fail");
                            // Log output to stderr
                            let logged = result_pages::log_text(paged_tool, &resp, &json);
                            eprintln!("[MCP] Sending: {}", logged);
                            // Stop cleanly if the client has gone away (BrokenPipe)
                            // rather than panicking the whole server.
                            if let Err(e) = stdout
                                .write_all(json.as_bytes())
                                .and_then(|_| stdout.write_all(b"\n"))
                                .and_then(|_| stdout.flush())
                            {
                                eprintln!("[MCP] Failed to write response, stopping: {}", e);
                                break;
                            }
                        }
                    }
                    Err(e) => {
                        eprintln!("[MCP] Error parsing JSON: {}", e);
                    }
                }
            }
            Err(e) => {
                eprintln!("[MCP] Error reading stdin: {}", e);
                break;
            }
        }
    }

    background_queries::stop_all().await;
    result_pages::release_all();
    eprintln!("[MCP] Shutting down, stopping tunnels");
    termination::stop_tunnels();
}

async fn handle_request(req: JsonRpcRequest) -> Option<JsonRpcResponse> {
    // Notifications (no id)
    if req.id.is_none() {
        if req.method == "notifications/initialized" {
            eprintln!("[MCP] Client initialized.");
        }
        return None;
    }

    let id = req.id.clone();
    let result = match req.method.as_str() {
        "initialize" => handle_initialize(req.params),
        "resources/list" => match config::load_trusted_config_from_disk() {
            Ok(cfg) => handle_list_resources(&cfg).await,
            Err(message) => Err(JsonRpcError {
                code: -32000,
                message,
                data: None,
            }),
        },
        "resources/read" => match config::load_trusted_config_from_disk() {
            Ok(cfg) => handle_read_resource(req.params, &cfg).await,
            Err(message) => Err(JsonRpcError {
                code: -32000,
                message,
                data: None,
            }),
        },
        "tools/list" => handle_list_tools(&config::load_config_from_disk()),
        "tools/call" => handle_call_tool(req.params).await,
        _ => Err(JsonRpcError {
            code: -32601,
            message: "Method not found".to_string(),
            data: None,
        }),
    };

    let (res, err) = match result {
        Ok(val) => (Some(val), None),
        Err(e) => (None, Some(e)),
    };

    Some(JsonRpcResponse {
        jsonrpc: "2.0".to_string(),
        id,
        result: res,
        error: err,
    })
}

fn handle_initialize(params: Option<Value>) -> Result<Value, JsonRpcError> {
    // A new session starts without the queries and handles of the one before
    // it. The queries first, so that none of them leaves a result behind.
    background_queries::forget_all();
    result_pages::release_all();

    // Capture client name for the audit log session metadata. Best-effort:
    // if parsing fails we still complete the handshake.
    if let Some(p) = &params {
        if let Some(name) = p
            .get("clientInfo")
            .and_then(|c| c.get("name"))
            .and_then(|v| v.as_str())
        {
            ai_activity::set_client_hint(Some(name.to_string()));
        }
    }

    let result = InitializeResult {
        protocol_version: "2024-11-05".to_string(),
        capabilities: ServerCapabilities {
            resources: Some(json!({ "listChanged": false })),
            tools: Some(json!({ "listChanged": false })),
            prompts: None,
        },
        server_info: ServerInfo {
            name: "tabularis-mcp".to_string(),
            version: "0.1.0".to_string(),
        },
    };
    Ok(serde_json::to_value(result).unwrap())
}

async fn handle_list_resources(config: &AppConfig) -> Result<Value, JsonRpcError> {
    let config_path = paths::resolve_connections_path(&paths::get_app_config_dir());
    let connections = persistence::load_connections(&config_path).map_err(|e| JsonRpcError {
        code: -32000,
        message: format!("Failed to load connections: {}", e),
        data: None,
    })?;

    let resources = connection_access::build_resources(&connections, config);

    Ok(json!({
        "resources": resources
    }))
}

async fn handle_read_resource(
    params: Option<Value>,
    config: &AppConfig,
) -> Result<Value, JsonRpcError> {
    let params = params.ok_or(JsonRpcError {
        code: -32602,
        message: "Missing params".to_string(),
        data: None,
    })?;

    let uri = params["uri"].as_str().ok_or(JsonRpcError {
        code: -32602,
        message: "Missing uri".to_string(),
        data: None,
    })?;

    if uri == "tabularis://connections" {
        let config_path = paths::resolve_connections_path(&paths::get_app_config_dir());
        let connections =
            persistence::load_connections(&config_path).map_err(|e| JsonRpcError {
                code: -32000,
                message: e,
                data: None,
            })?;

        return Ok(json!({
            "contents": [{
                "uri": uri,
                "mime_type": "application/json",
                "text": connection_access::connections_resource_json(&connections, config)
            }]
        }));
    }

    if uri.starts_with("tabularis://") && uri.ends_with("/schema") {
        let parts: Vec<&str> = uri.split('/').collect();
        // uri format: tabularis://{id}/schema -> ["tabularis:", "", "{id}", "schema"]
        if parts.len() < 4 {
            return Err(JsonRpcError {
                code: -32602,
                message: "Invalid URI format".to_string(),
                data: None,
            });
        }
        let conn_id = parts[2];

        // Resolve through the same path as the tools so keychain passwords and
        // SSH tunnels are applied — not just the raw saved params.
        let (_conn, params, driver) = resolve_db_driver(conn_id, None, config).await?;
        let schema = resolve_default_schema(&driver, None);
        let tables = driver
            .get_tables(&params, schema)
            .await
            .map_err(|e| JsonRpcError {
                code: -32000,
                message: e,
                data: None,
            })?;

        // Format as simplified DDL or JSON
        let schema_json = serde_json::to_string_pretty(&tables).unwrap();

        return Ok(json!({
            "contents": [{
                "uri": uri,
                "mime_type": "application/json",
                "text": schema_json
            }]
        }));
    }

    Err(JsonRpcError {
        code: -32602,
        message: "Resource not found".to_string(),
        data: None,
    })
}

fn handle_list_tools(config: &AppConfig) -> Result<Value, JsonRpcError> {
    let default_output_format = ToolOutputFormat::from_config(config).as_str();
    let mut tools = vec![
        Tool {
            name: "list_connections".to_string(),
            description: Some("List all saved database connections".to_string()),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "output_format": output_format_schema(default_output_format)
                }
            }),
        },
        Tool {
            name: "list_databases".to_string(),
            description: Some("List all databases available for a connection".to_string()),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "connection_id": { "type": "string", "description": "The ID or name of the connection" },
                    "output_format": output_format_schema(default_output_format)
                },
                "required": ["connection_id"]
            }),
        },
        Tool {
            name: "list_tables".to_string(),
            description: Some("List all tables in a database connection".to_string()),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "connection_id": { "type": "string", "description": "The ID or name of the connection" },
                    "schema": { "type": "string", "description": "Schema name (optional, defaults to 'public' for PostgreSQL)" },
                    "database": { "type": "string", "description": "Database to use on a connection with several databases selected (optional, defaults to the first one)" },
                    "output_format": output_format_schema(default_output_format)
                },
                "required": ["connection_id"]
            }),
        },
        Tool {
            name: "describe_table".to_string(),
            description: Some(
                "Get the full schema of a table: columns, indexes, and foreign keys".to_string(),
            ),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "connection_id": { "type": "string", "description": "The ID or name of the connection" },
                    "table_name": { "type": "string", "description": "The name of the table to describe" },
                    "schema": { "type": "string", "description": "Schema name (optional, defaults to 'public' for PostgreSQL)" },
                    "database": { "type": "string", "description": "Database to use on a connection with several databases selected (optional, defaults to the first one)" },
                    "output_format": output_format_schema(default_output_format)
                },
                "required": ["connection_id", "table_name"]
            }),
        },
        Tool {
            name: "run_query".to_string(),
            description: Some("Execute a SQL query on a specific connection. If the query already contains a LIMIT clause, it will be respected.".to_string()),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "connection_id": { "type": "string", "description": "The ID or name of the connection" },
                    "query": { "type": "string", "description": "The SQL query to execute" },
                    "database": { "type": "string", "description": "Database to use on a connection with several databases selected (optional, defaults to the first one)" },
                    "limit": { "type": "integer", "description": "Maximum number of rows to return (default: 100). If the query already contains a LIMIT clause smaller than this value, the query's LIMIT takes precedence." },
                    "page_size": { "type": "integer", "minimum": 1, "maximum": result_pages::MAX_PAGE_ROWS, "description": format!("Return a read result in pages of this many rows (optional). The query runs once and keeps up to 'limit' rows (at most {}); if they don't fit on one page, the reply has a handle to read the others with {}.", result_pages::MAX_SNAPSHOT_ROWS, result_pages::FETCH_TOOL) },
                    "output_format": output_format_schema(default_output_format)
                },
                "required": ["connection_id", "query"]
            }),
        },
    ];
    tools.extend(background_queries::tools(default_output_format));
    tools.extend(object_browser::tools(default_output_format));
    tools.extend(result_pages::tools(default_output_format));
    // Without the desktop app there is nothing to open the query in.
    if cfg!(feature = "desktop") {
        tools.push(open_in_editor::tool(default_output_format));
    }

    Ok(json!({
        "tools": tools
    }))
}

async fn handle_call_tool(params: Option<Value>) -> Result<Value, JsonRpcError> {
    let trusted_config = config::load_trusted_config_from_disk();
    let app_config = trusted_config.as_ref().cloned().unwrap_or_default();
    let gap_minutes = app_config
        .ai_session_gap_minutes
        .unwrap_or(DEFAULT_AI_SESSION_GAP_MINUTES);

    let session_id = ai_activity::compute_or_rotate_session_id(gap_minutes);
    let activity = ActivityLog::new(&app_config, &session_id);

    let params_value = match params {
        Some(p) => p,
        None => {
            let err = JsonRpcError {
                code: -32602,
                message: "Missing params".to_string(),
                data: None,
            };
            let mut audit = CallAudit::for_tool("unknown");
            audit.set_failed(&err.message);
            activity.write(&audit);
            return Err(err);
        }
    };
    let name = params_value["name"].as_str().unwrap_or("").to_string();
    let args = params_value
        .get("arguments")
        .and_then(|v| v.as_object())
        .cloned();

    let mut audit = CallAudit::for_tool(&name);
    let result = match trusted_config {
        Ok(ref cfg) => dispatch_tool(&name, args.as_ref(), cfg, &session_id, &mut audit).await,
        Err(message) => Err(JsonRpcError {
            code: -32000,
            message,
            data: None,
        }),
    };

    if let Err(e) = &result {
        audit.set_failed(&e.message);
    }
    activity.write(&audit);

    result
}

/// Where a tool call is recorded: the settings and the session it started in.
struct ActivityLog {
    enabled: bool,
    max_entries: usize,
    session_id: String,
    client_hint: Option<String>,
    start: std::time::Instant,
}

impl ActivityLog {
    /// The call is timed from here.
    fn new(config: &AppConfig, session_id: &str) -> Self {
        Self {
            enabled: config.ai_audit_enabled.unwrap_or(DEFAULT_AI_AUDIT_ENABLED),
            max_entries: config
                .ai_audit_max_entries
                .unwrap_or(DEFAULT_AI_AUDIT_MAX_ENTRIES) as usize,
            session_id: session_id.to_string(),
            client_hint: ai_activity::get_client_hint(),
            start: std::time::Instant::now(),
        }
    }

    fn write(&self, audit: &CallAudit) {
        if !self.enabled || audit.unlogged {
            return;
        }
        let event = AiActivityEvent {
            id: ai_activity::new_uuid(),
            session_id: self.session_id.clone(),
            timestamp: ai_activity::now_iso8601(),
            tool: audit.tool.clone(),
            connection_id: audit.connection_id.clone(),
            connection_name: audit.connection_name.clone(),
            database: audit.database.clone(),
            query: audit.query.clone(),
            query_kind: audit.query_kind.clone(),
            duration_ms: self.start.elapsed().as_millis() as u64,
            status: audit.status.clone(),
            rows: audit.rows,
            error: audit.error.clone(),
            client_hint: self.client_hint.clone(),
            approval_id: audit.approval_id.clone(),
            preview_sql: audit.preview_sql.clone(),
            preview_stale: audit.preview_stale,
        };
        if let Err(e) = ai_activity::append_and_rotate(&event, self.max_entries) {
            eprintln!("[MCP] Failed to write audit log: {}", e);
        }
    }
}

async fn dispatch_tool(
    name: &str,
    args: Option<&serde_json::Map<String, Value>>,
    config: &AppConfig,
    session_id: &str,
    audit: &mut CallAudit,
) -> Result<Value, JsonRpcError> {
    match name {
        "list_connections" => {
            let format = requested_output_format(args, config)?;
            tool_list_connections(config, audit, format).await
        }
        "list_databases" => {
            let args = require_args(args)?;
            let format = requested_output_format(Some(args), config)?;
            tool_list_databases(args, config, audit, format).await
        }
        "list_tables" => {
            let args = require_args(args)?;
            let format = requested_output_format(Some(args), config)?;
            tool_list_tables(args, config, audit, format).await
        }
        object_browser::SCHEMAS_TOOL => {
            let args = require_args(args)?;
            let format = requested_output_format(Some(args), config)?;
            object_browser::tool_list_schemas(args, config, audit, format).await
        }
        object_browser::OBJECTS_TOOL => {
            let args = require_args(args)?;
            let format = requested_output_format(Some(args), config)?;
            object_browser::tool_list_objects(args, config, audit, format).await
        }
        "describe_table" => {
            let args = require_args(args)?;
            let format = requested_output_format(Some(args), config)?;
            tool_describe_table(args, config, audit, format).await
        }
        "run_query" => {
            let args = require_args(args)?;
            let format = requested_output_format(Some(args), config)?;
            tool_run_query(args, config, session_id, audit, format).await
        }
        background_queries::START_TOOL => {
            let args = require_args(args)?;
            let format = requested_output_format(Some(args), config)?;
            background_queries::tool_start_query(args, config, session_id, audit, format).await
        }
        background_queries::STATUS_TOOL => {
            let args = require_args(args)?;
            let format = requested_output_format(Some(args), config)?;
            background_queries::tool_query_status(args, config, audit, format)
        }
        background_queries::CANCEL_TOOL => {
            let args = require_args(args)?;
            let format = requested_output_format(Some(args), config)?;
            background_queries::tool_cancel_query(args, config, audit, format).await
        }
        open_in_editor::TOOL => {
            let args = require_args(args)?;
            let format = requested_output_format(Some(args), config)?;
            open_in_editor::tool_open_in_editor(args, config, audit, format).await
        }
        result_pages::FETCH_TOOL => {
            let args = require_args(args)?;
            let format = requested_output_format(Some(args), config)?;
            result_pages::tool_fetch_result_page(args, config, audit, format)
        }
        result_pages::CLOSE_TOOL => {
            let args = require_args(args)?;
            let format = requested_output_format(Some(args), config)?;
            result_pages::tool_close_result(args, audit, format)
        }
        _ => Err(JsonRpcError {
            code: -32601,
            message: "Tool not found".to_string(),
            data: None,
        }),
    }
}

fn require_args(
    args: Option<&serde_json::Map<String, Value>>,
) -> Result<&serde_json::Map<String, Value>, JsonRpcError> {
    args.ok_or(JsonRpcError {
        code: -32602,
        message: "Missing arguments".to_string(),
        data: None,
    })
}

fn output_format_schema(default: &str) -> Value {
    json!({
        "type": "string",
        "enum": ["json", "toon"],
        "default": default,
        "description": "Text output encoding. JSON is the backward-compatible default; TOON is optimized for LLM token usage."
    })
}

fn requested_output_format(
    args: Option<&serde_json::Map<String, Value>>,
    config: &AppConfig,
) -> Result<ToolOutputFormat, JsonRpcError> {
    ToolOutputFormat::from_arguments(args, ToolOutputFormat::from_config(config)).map_err(|_| {
        JsonRpcError {
            code: -32602,
            message: "Invalid output_format: expected 'json' or 'toon'".to_string(),
            data: None,
        }
    })
}

fn tool_result<T: Serialize>(value: &T, format: ToolOutputFormat) -> Result<Value, JsonRpcError> {
    let text = format.encode(value).map_err(|error| JsonRpcError {
        code: -32603,
        message: match error {
            OutputFormatError::Encoding(message) => {
                format!("Failed to encode MCP tool output: {message}")
            }
            OutputFormatError::InvalidArgument => "Failed to encode MCP tool output".to_string(),
        },
        data: None,
    })?;

    Ok(json!({
        "content": [{
            "type": "text",
            "text": text
        }]
    }))
}

async fn tool_list_connections(
    config: &AppConfig,
    _audit: &mut CallAudit,
    format: ToolOutputFormat,
) -> Result<Value, JsonRpcError> {
    let config_path = paths::resolve_connections_path(&paths::get_app_config_dir());
    let connections = persistence::load_connections(&config_path).map_err(|e| JsonRpcError {
        code: -32000,
        message: e,
        data: None,
    })?;

    connection_access::connections_tool_result(&connections, config, format)
}

/// The `database` argument of a tool call, if the caller named one.
fn database_arg(args: &serde_json::Map<String, Value>) -> Option<&str> {
    args.get("database")
        .and_then(|v| v.as_str())
        .filter(|d| !d.is_empty())
}

async fn tool_list_tables(
    args: &serde_json::Map<String, Value>,
    config: &AppConfig,
    audit: &mut CallAudit,
    format: ToolOutputFormat,
) -> Result<Value, JsonRpcError> {
    let conn_id = args
        .get("connection_id")
        .and_then(|v| v.as_str())
        .ok_or(JsonRpcError {
            code: -32602,
            message: "Missing connection_id".to_string(),
            data: None,
        })?;
    let schema = args.get("schema").and_then(|v| v.as_str());

    audit.connection_id = Some(conn_id.to_string());

    let database = database_arg(args);
    audit.database = database.map(str::to_string);
    let (conn, db_params, driver) = resolve_db_driver(conn_id, database, config).await?;
    audit.connection_name = Some(conn.name.clone());

    let effective_schema = resolve_default_schema(&driver, schema);
    let tables = driver
        .get_tables(&db_params, effective_schema)
        .await
        .map_err(|e| JsonRpcError {
            code: -32000,
            message: e,
            data: None,
        })?;

    let names: Vec<&str> = tables.iter().map(|t| t.name.as_str()).collect();
    audit.rows = Some(names.len());
    tool_result(&json!(names), format)
}

async fn tool_list_databases(
    args: &serde_json::Map<String, Value>,
    config: &AppConfig,
    audit: &mut CallAudit,
    format: ToolOutputFormat,
) -> Result<Value, JsonRpcError> {
    let conn_id = args
        .get("connection_id")
        .and_then(|v| v.as_str())
        .ok_or(JsonRpcError {
            code: -32602,
            message: "Missing connection_id".to_string(),
            data: None,
        })?;

    audit.connection_id = Some(conn_id.to_string());

    let (conn, db_params, driver) = resolve_db_driver(conn_id, None, config).await?;
    audit.connection_name = Some(conn.name.clone());

    let databases = driver
        .get_databases(&db_params)
        .await
        .map_err(|e| JsonRpcError {
            code: -32000,
            message: e,
            data: None,
        })?;

    audit.rows = Some(databases.len());
    tool_result(&json!(databases), format)
}

async fn tool_describe_table(
    args: &serde_json::Map<String, Value>,
    config: &AppConfig,
    audit: &mut CallAudit,
    format: ToolOutputFormat,
) -> Result<Value, JsonRpcError> {
    let conn_id = args
        .get("connection_id")
        .and_then(|v| v.as_str())
        .ok_or(JsonRpcError {
            code: -32602,
            message: "Missing connection_id".to_string(),
            data: None,
        })?;
    let table_name = args
        .get("table_name")
        .and_then(|v| v.as_str())
        .ok_or(JsonRpcError {
            code: -32602,
            message: "Missing table_name".to_string(),
            data: None,
        })?;
    let schema = args.get("schema").and_then(|v| v.as_str());

    audit.connection_id = Some(conn_id.to_string());

    let database = database_arg(args);
    audit.database = database.map(str::to_string);
    let (conn, db_params, driver) = resolve_db_driver(conn_id, database, config).await?;
    audit.connection_name = Some(conn.name.clone());

    let effective_schema = resolve_default_schema(&driver, schema);
    // Run the three metadata fetches concurrently so a slow driver costs one
    // round-trip's worth of latency, not three (and at most one call timeout
    // rather than three sequential ones blocking the MCP request loop).
    let (columns, foreign_keys, indexes) = tokio::join!(
        driver.get_columns(&db_params, table_name, effective_schema),
        driver.get_foreign_keys(&db_params, table_name, effective_schema),
        driver.get_indexes(&db_params, table_name, effective_schema),
    );

    let result = json!({
        "table": table_name,
        "columns": columns.map_err(|e| JsonRpcError { code: -32000, message: e, data: None })?,
        "foreign_keys": foreign_keys.map_err(|e| JsonRpcError { code: -32000, message: e, data: None })?,
        "indexes": indexes.map_err(|e| JsonRpcError { code: -32000, message: e, data: None })?
    });

    tool_result(&result, format)
}

async fn tool_run_query(
    args: &serde_json::Map<String, Value>,
    config: &AppConfig,
    session_id: &str,
    audit: &mut CallAudit,
    format: ToolOutputFormat,
) -> Result<Value, JsonRpcError> {
    let call = QueryCall::from_arguments(args)?;
    let paging = Paging::from_arguments(args)?;
    let max_rows = match &paging {
        Some(paging) => paging.rows_to_read(),
        None => args.get("limit").and_then(|v| v.as_u64()).unwrap_or(100) as u32,
    };
    let reads_only = paging.as_ref().map(|_| result_pages::READS_ONLY);

    let mut query = prepare_query(call, reads_only, config, audit).await?;
    approve_query(&mut query, config, session_id, audit).await?;
    query.ensure_allowed(audit)?;

    let result = if query.runs_read_only(config) {
        query
            .driver
            .execute_read_only_query(&query.db_params, &query.text, Some(max_rows), 1, None)
            .await
    } else {
        query
            .driver
            .execute_query(&query.db_params, &query.text, Some(max_rows), 1, None)
            .await
    }
    .map_err(|e| JsonRpcError {
        code: -32000,
        message: e,
        data: None,
    })?;

    if let Some(paging) = paging {
        return paging.first_page(query.source, result, audit, format);
    }
    audit.rows = Some(result.rows.len());

    tool_result(&result, format)
}

/// What a query tool was asked to run.
struct QueryCall<'a> {
    conn_id: &'a str,
    query: &'a str,
    database: Option<&'a str>,
}

impl<'a> QueryCall<'a> {
    fn from_arguments(args: &'a serde_json::Map<String, Value>) -> Result<Self, JsonRpcError> {
        let required = |name: &str| {
            args.get(name)
                .and_then(|v| v.as_str())
                .ok_or_else(|| JsonRpcError {
                    code: -32602,
                    message: format!("Missing {name}"),
                    data: None,
                })
        };
        Ok(Self {
            conn_id: required("connection_id")?,
            query: required("query")?,
            database: database_arg(args),
        })
    }
}

/// A query that passed the checks made before anyone is asked to approve it.
struct PreparedQuery {
    /// The connection id or name the caller used.
    requested_id: String,
    database: Option<String>,
    conn: crate::models::SavedConnection,
    db_params: ConnectionParams,
    driver: Arc<dyn DatabaseDriver>,
    capabilities: DriverCapabilities,
    /// The settings the query runs on, to check access again later.
    source: result_pages::Source,
    /// What will run, and what it was classified as. An edit made during
    /// approval replaces both, so the two never describe different texts.
    text: String,
    kind: &'static str,
    approval: QueryApproval,
    /// Set when the tool runs reads only: the message that refuses a write.
    reads_only: Option<&'static str>,
    /// Tracks whether a freshly loaded on-disk config adds read-only restrictions
    /// after a blocking approval wait. Never weakens the starting config.
    reloaded_readonly: bool,
}

impl PreparedQuery {
    fn ensure_read(&self) -> Result<(), JsonRpcError> {
        match self.reads_only {
            Some(message) if self.kind != "select" => Err(JsonRpcError {
                code: -32602,
                message: message.to_string(),
                data: None,
            }),
            _ => Ok(()),
        }
    }

    /// Enforce the connection policy against the final text, including approval edits.
    fn ensure_allowed(&self, audit: &mut CallAudit) -> Result<(), JsonRpcError> {
        crate::application::read_only::validate_kind(
            &self.db_params,
            &self.capabilities,
            self.kind,
        )
        .map_err(|message| {
            audit.status = "blocked_readonly".to_string();
            JsonRpcError {
                code: -32000,
                message,
                data: None,
            }
        })?;
        self.ensure_read()
    }

    /// Whether the database itself has to refuse writes for this query.
    fn runs_read_only(&self, config: &AppConfig) -> bool {
        let skip_read_only_transaction = self.conn.params.driver == "mysql"
            && self
                .conn
                .params
                .mcp_skip_read_only_transaction
                .unwrap_or(false)
            && self.kind == "select";
        crate::application::read_only::connection_is_read_only(&self.db_params, &self.capabilities)
            || config::is_connection_readonly(config, &self.conn.id)
            || self.reloaded_readonly
            || (self.approval == QueryApproval::ProtectedRead && !skip_read_only_transaction)
    }
}

/// Resolves the connection, classifies the query and enforces the read-only
/// policies. Nothing has run and nobody was asked yet when this returns.
async fn prepare_query(
    call: QueryCall<'_>,
    reads_only: Option<&'static str>,
    config: &AppConfig,
    audit: &mut CallAudit,
) -> Result<PreparedQuery, JsonRpcError> {
    let QueryCall {
        conn_id,
        query,
        database,
    } = call;
    audit.connection_id = Some(conn_id.to_string());
    audit.query = Some(query.to_string());
    // Dialect-agnostic first, so the audit entry has a kind even when the
    // connection cannot be resolved; refined below once the driver is known.
    audit.query_kind = Some(ai_activity::classify_query_kind(query).to_string());

    audit.database = database.map(str::to_string);
    let conn = find_connection(conn_id)?;
    // Copied before resolving, which adds secrets to the saved settings, and
    // from the same load, so the pages are tied to the connection the query
    // runs on. An edit made from here on is noticed on the next fetch.
    let source = result_pages::Source::new(&conn, database, config);
    let (conn, db_params, driver) =
        resolve_loaded_db_driver(conn, conn_id, database, config).await?;
    audit.connection_name = Some(conn.name.clone());
    let capabilities = driver.manifest().capabilities.clone();

    // Classified after the database override so a driver that classifies its
    // own language sees the same connection the query will run against. SQL
    // drivers are read here as before; see `application::read_only` for the
    // rest. The same verdict feeds the saved connection's read-only policy
    // below, the MCP read-only mode and the approval gate.
    let kind =
        crate::application::read_only::classify_query(driver.as_ref(), &db_params, query).await;
    audit.query_kind = Some(kind.to_string());

    // Read-only enforcement (fail-closed: unknown counts as write).
    // A temporary write grant belongs to one UI window. This tool never enters
    // that scope, so MCP and in-app AI tool calls stay on the saved policy.
    crate::application::read_only::validate_kind(&db_params, &capabilities, kind).map_err(
        |message| {
            audit.status = "blocked_readonly".to_string();
            audit.error = Some(message.clone());
            JsonRpcError {
                code: -32000,
                message,
                data: None,
            }
        },
    )?;
    if config::is_connection_readonly(config, &conn.id) && kind != "select" {
        audit.status = "blocked_readonly".to_string();
        let msg = "Query blocked by Tabularis read-only mode. Enable writes for this connection in Settings → MCP → Read-only mode.".to_string();
        audit.error = Some(msg.clone());
        return Err(JsonRpcError {
            code: -32000,
            message: msg,
            data: None,
        });
    }

    let approval = query_approval(
        config.mcp_approval_mode.as_deref(),
        conn.params.mcp_approval_mode.flatten(),
        kind,
    );
    let query = PreparedQuery {
        requested_id: conn_id.to_string(),
        database: database.map(str::to_string),
        conn,
        db_params,
        driver,
        capabilities,
        source,
        text: query.to_string(),
        kind,
        approval,
        reads_only,
        reloaded_readonly: false,
    };
    query.ensure_read()?;
    Ok(query)
}

/// Waits for the user's decision when the approval mode asks for one, and
/// applies an edit they made to the query.
async fn approve_query(
    prepared: &mut PreparedQuery,
    config: &AppConfig,
    session_id: &str,
    audit: &mut CallAudit,
) -> Result<(), JsonRpcError> {
    if prepared.approval == QueryApproval::Required {
        // Fail fast if the GUI is not running — otherwise we'd queue a
        // pending approval that nobody can approve and wait the full
        // `mcp_approval_timeout_seconds` (default 120s) for nothing.
        if !heartbeat::is_alive() {
            audit.status = "host_unavailable".to_string();
            let msg = "Tabularis app is not running — open it to approve writes".to_string();
            audit.error = Some(msg.clone());
            return Err(JsonRpcError {
                code: -32000,
                message: msg,
                data: None,
            });
        }

        let timeout_secs = config
            .mcp_approval_timeout_seconds
            .unwrap_or(DEFAULT_MCP_APPROVAL_TIMEOUT_SECONDS) as u64;
        let want_explain = config
            .mcp_preflight_explain
            .unwrap_or(DEFAULT_MCP_PREFLIGHT_EXPLAIN);

        // Pre-flight EXPLAIN — best effort, never blocks. It runs before the
        // user decides, so only a single explainable statement may reach the
        // driver: anything else could execute through the EXPLAIN prefix.
        let (explain_plan, explain_error) = if want_explain {
            match preflight::preflight_skip_reason(
                prepared.kind,
                &prepared.text,
                &prepared.capabilities,
            ) {
                Some(reason) => (None, Some(reason)),
                None => {
                    let outcome = preflight::preflight_explain(
                        prepared.driver.as_ref(),
                        &prepared.db_params,
                        &prepared.text,
                        None,
                    )
                    .await;
                    (outcome.plan, outcome.error)
                }
            }
        } else {
            (None, None)
        };

        let approval_id = ai_approval::new_approval_id();
        audit.approval_id = Some(approval_id.clone());
        // A background query can be cancelled while it waits here.
        let _withdraw = ai_approval::WithdrawOnDrop::new(&approval_id);

        let pending = PendingApproval {
            id: approval_id.clone(),
            created_at: ai_activity::now_iso8601(),
            session_id: session_id.to_string(),
            connection_id: prepared.conn.id.clone(),
            connection_name: prepared.conn.name.clone(),
            database: prepared.database.clone(),
            query: prepared.text.clone(),
            query_kind: prepared.kind.to_string(),
            client_hint: ai_activity::get_client_hint(),
            explain_plan,
            explain_error,
        };

        if let Err(e) = ai_approval::write_pending(&pending) {
            audit.status = "error".to_string();
            let msg = format!("Failed to enqueue approval request: {}", e);
            audit.error = Some(msg.clone());
            return Err(JsonRpcError {
                code: -32000,
                message: msg,
                data: None,
            });
        }

        match ai_approval::poll_decision_with_liveness(
            &approval_id,
            timeout_secs,
            APPROVAL_POLL_INTERVAL_MS,
            heartbeat::is_alive,
        )
        .await
        {
            Ok(PollOutcome::Decided(decision)) => {
                audit.preview_sql = decision.preview_sql;
                audit.preview_stale = decision.preview_stale;
                if decision.decision == "approve" {
                    // Re-verify policy from disk in case the connection was disabled
                    // or flipped read-only while the approval prompt was waiting.
                    // Keep the original `config` as well so re-checking can only
                    // add restrictions and cannot drop in-memory settings.
                    let reloaded_config =
                        config::load_trusted_config_from_disk().map_err(|message| {
                            audit.status = "error".to_string();
                            audit.error = Some(message.clone());
                            JsonRpcError {
                                code: -32000,
                                message,
                                data: None,
                            }
                        })?;
                    connection_access::ensure_connection_enabled(
                        &prepared.conn,
                        &reloaded_config,
                        &prepared.requested_id,
                    )
                    .map_err(|err| {
                        audit.status = "error".to_string();
                        audit.error = Some(err.message.clone());
                        err
                    })?;
                    prepared.reloaded_readonly =
                        config::is_connection_readonly(&reloaded_config, &prepared.conn.id);
                    let is_readonly_after_approval =
                        config::is_connection_readonly(config, &prepared.conn.id)
                            || prepared.reloaded_readonly;

                    if let Some(edited) = decision
                        .edited_query
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        // Re-classify and re-enforce read-only on the edited
                        // query. Without this, an approver can flip a benign
                        // SELECT into a DELETE/DROP (or a multi-statement
                        // payload) and slip past the gate that runs against
                        // the *original* query above.
                        prepared.text = edited.to_string();
                        let new_kind = crate::application::read_only::classify_query(
                            prepared.driver.as_ref(),
                            &prepared.db_params,
                            &prepared.text,
                        )
                        .await;
                        prepared.kind = new_kind;
                        audit.query = Some(prepared.text.clone());
                        audit.query_kind = Some(new_kind.to_string());

                        if is_readonly_after_approval && new_kind != "select" {
                            audit.status = "blocked_readonly".to_string();
                            let msg = "Edited query blocked by Tabularis read-only mode. Enable writes for this connection in Settings → MCP → Read-only mode.".to_string();
                            audit.error = Some(msg.clone());
                            return Err(JsonRpcError {
                                code: -32000,
                                message: msg,
                                data: None,
                            });
                        }
                    } else if is_readonly_after_approval && prepared.kind != "select" {
                        audit.status = "blocked_readonly".to_string();
                        let msg = "Query blocked by Tabularis read-only mode. Enable writes for this connection in Settings → MCP → Read-only mode.".to_string();
                        audit.error = Some(msg.clone());
                        return Err(JsonRpcError {
                            code: -32000,
                            message: msg,
                            data: None,
                        });
                    }
                } else {
                    let reason = decision
                        .reason
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(|r| format!(": {}", r))
                        .unwrap_or_default();
                    audit.status = "denied".to_string();
                    let msg = format!("Query denied by user{}", reason);
                    audit.error = Some(msg.clone());
                    return Err(JsonRpcError {
                        code: -32000,
                        message: msg,
                        data: None,
                    });
                }
            }
            Ok(PollOutcome::TimedOut) => {
                audit.status = "timeout".to_string();
                let msg = format!(
                    "Approval timed out after {}s — open Tabularis to approve writes",
                    timeout_secs
                );
                audit.error = Some(msg.clone());
                return Err(JsonRpcError {
                    code: -32000,
                    message: msg,
                    data: None,
                });
            }
            Ok(PollOutcome::HostUnavailable) => {
                audit.status = "host_unavailable".to_string();
                let msg =
                    "Tabularis app closed during approval — open it to approve writes".to_string();
                audit.error = Some(msg.clone());
                return Err(JsonRpcError {
                    code: -32000,
                    message: msg,
                    data: None,
                });
            }
            Err(e) => {
                audit.status = "error".to_string();
                audit.error = Some(e.clone());
                return Err(JsonRpcError {
                    code: -32000,
                    message: e,
                    data: None,
                });
            }
        }
    }
    Ok(())
}
