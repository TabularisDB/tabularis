#[path = "connection_secret_writes.rs"]
mod connection_secret_writes;
#[path = "connection_provisioning.rs"]
pub mod provisioning;
pub(crate) use connection_secret_writes::SecretWrites;

use crate::models::{
    ConnectionAppearance, ConnectionGroup, ConnectionParams, ConnectionsFile, CredentialProfile,
    DatabaseSelection, SavedConnection, TestConnectionRequest,
};
use crate::plugin_secrets::PluginSecretChanges;
use crate::runtime::{state::ApplicationState, RuntimeContext};
use serde::Serialize;
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};
use uuid::Uuid;

const ICON_UPLOAD_TTL: Duration = Duration::from_secs(5 * 60);
const MAX_PENDING_ICON_UPLOADS_PER_SESSION: usize = 16;
const DB_SECRET_SUFFIX: &str = "db";
const SSH_SECRET_SUFFIX: &str = "ssh";
const SSH_PASSPHRASE_SUFFIX: &str = "ssh_passphrase";
const CONNECTION_URI_SUFFIX: &str = "connection_uri";
pub(crate) const DUPLICATE_APPROVAL_REQUIRES_ADMIN: &str =
    "Copying a connection with an MCP query policy override requires local administrator authorization";

#[derive(Debug)]
pub enum ConnectionCommand {
    SetSelectedDatabases {
        connection_id: String,
        databases: Vec<String>,
    },
    GetConnections,
    GetConnectionById {
        id: String,
    },
    GetConnectionsWithGroups,
    SaveConnection {
        name: String,
        params: ConnectionParams,
        plugin_secret_changes: Option<PluginSecretChanges>,
        detect_json_in_text_columns: Option<bool>,
        environment: Option<String>,
    },
    UpdateConnection {
        id: String,
        expected_connection: Option<Value>,
        name: String,
        params: ConnectionParams,
        plugin_secret_changes: Option<PluginSecretChanges>,
        detect_json_in_text_columns: Option<bool>,
        environment: Option<String>,
    },
    DeleteConnection {
        id: String,
    },
    DuplicateConnection {
        id: String,
        allow_approval_override: bool,
    },
    SetConnectionAppearance {
        id: String,
        appearance: Option<ConnectionAppearance>,
    },
    SaveConnectionIcon {
        connection_id: String,
        upload_token: String,
        session_id: Uuid,
    },
    DeleteConnectionIcon {
        relative_path: String,
    },
    GetConnectionGroups,
    CreateConnectionGroup {
        name: String,
        parent_id: Option<String>,
    },
    CreateGroupPath {
        path: String,
        parent_id: Option<String>,
    },
    UpdateConnectionGroup {
        id: String,
        name: Option<String>,
        collapsed: Option<bool>,
        sort_order: Option<i32>,
    },
    MoveGroupToParent {
        id: String,
        parent_id: Option<String>,
    },
    DeleteConnectionGroup {
        id: String,
    },
    MoveConnectionToGroup {
        connection_id: String,
        group_id: Option<String>,
        sort_order: Option<i32>,
    },
    ReorderGroups {
        group_orders: Vec<(String, i32)>,
    },
    ReorderConnectionsInGroup {
        connection_orders: Vec<(String, i32)>,
    },
    ListConnectionTags,
    CreateConnectionTag {
        name: String,
        color: String,
    },
    UpdateConnectionTag {
        id: String,
        name: String,
        color: String,
    },
    DeleteConnectionTag {
        id: String,
    },
    SetConnectionTags {
        connection_id: String,
        tag_ids: Vec<String>,
    },
    ListCredentialProfiles,
    CreateCredentialProfile {
        name: String,
        username: String,
        password: String,
    },
    UpdateCredentialProfile {
        id: String,
        name: String,
        username: String,
        password: Option<String>,
    },
    DeleteCredentialProfile {
        id: String,
    },
    GetRegisteredDrivers,
    GetDriverManifest {
        driver_id: String,
    },
    GetActiveConnections,
    RegisterActiveConnection {
        connection_id: String,
    },
    DisconnectConnection {
        connection_id: String,
    },
    TestConnection {
        request: TestConnectionRequest,
    },
    ListDatabases {
        request: TestConnectionRequest,
    },
    /// Validates a saved connection by id with its stored parameters. Unlike
    /// `TestConnection` it accepts no caller-supplied parameters.
    OpenSavedConnection {
        connection_id: String,
    },
    /// Delivers the user's MFA/TOTP code (or `None` on cancel) to a pending
    /// AWS RDS IAM authentication prompt.
    RespondIamMfaPrompt {
        id: u64,
        code: Option<String>,
    },
    CreateSqliteDatabase {
        path: String,
    },
    OpenDataFile {
        source: crate::application::data_files::DataFileSource,
        /// Name for the workspace connection when this call creates it.
        workspace_name: String,
    },
}

pub async fn execute(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    command: ConnectionCommand,
) -> Result<Value, String> {
    execute_for_session(runtime, state, None, command).await
}

pub async fn execute_for_session(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    session_id: Option<Uuid>,
    command: ConnectionCommand,
) -> Result<Value, String> {
    execute_for_principal(runtime, state, session_id, None, command).await
}

pub async fn execute_for_principal(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    session_id: Option<Uuid>,
    principal: Option<&crate::application::AuthenticatedPrincipal>,
    command: ConnectionCommand,
) -> Result<Value, String> {
    match command {
        ConnectionCommand::SetSelectedDatabases {
            connection_id,
            databases,
        } => {
            set_selected_databases(runtime, state, &connection_id, databases).await?;
            Ok(Value::Null)
        }
        ConnectionCommand::GetConnections => {
            let connections = redacted_connections(load_file(runtime)?.connections);
            let connections = match principal {
                Some(p) => state.access_grants.filter_connections(p, connections),
                None => connections,
            };
            json(connections)
        }
        ConnectionCommand::GetConnectionById { id } => {
            let connection = redact_connection(find_connection(&load_file(runtime)?, &id)?);
            let connection = match principal {
                Some(p) => state
                    .access_grants
                    .filter_connections(p, vec![connection])
                    .into_iter()
                    .next()
                    .ok_or_else(|| crate::application::TENANT_ACCESS_DENIED.to_string())?,
                None => connection,
            };
            json(connection)
        }
        ConnectionCommand::GetConnectionsWithGroups => {
            let mut file = load_file(runtime)?;
            file.connections = redacted_connections(file.connections);
            if let Some(p) = principal {
                filter_connections_file_for_principal(&state.access_grants, p, &mut file);
            }
            json(file)
        }
        ConnectionCommand::SaveConnection {
            name,
            params,
            plugin_secret_changes,
            detect_json_in_text_columns,
            environment,
        } => json(save_connection(
            runtime,
            state,
            name,
            params,
            plugin_secret_changes.unwrap_or_default(),
            detect_json_in_text_columns,
            environment,
        )?),
        ConnectionCommand::UpdateConnection {
            id,
            expected_connection,
            name,
            params,
            plugin_secret_changes,
            detect_json_in_text_columns,
            environment,
        } => {
            let previous = find_connection(&load_file(runtime)?, &id)?;
            let previous_driver = previous.params.driver.clone();
            let updated = update_connection(
                runtime,
                state,
                id.clone(),
                expected_connection.as_ref(),
                name,
                params,
                plugin_secret_changes.unwrap_or_default(),
                detect_json_in_text_columns,
                environment,
            )?;
            if (crate::rds_iam_auth::is_auto_generate_enabled(&previous.params)
                || crate::rds_iam_auth::is_auto_generate_enabled(&updated.params))
                && (crate::rds_iam_auth::iam_token_inputs_changed(
                    &previous.params,
                    &updated.params,
                ) || crate::rds_iam_auth::iam_pool_build_settings_changed(
                    &previous.params,
                    &updated.params,
                ))
            {
                close_iam_pools_bounded(&previous_driver, &id).await;
                if updated.params.driver != previous_driver {
                    close_iam_pools_bounded(&updated.params.driver, &id).await;
                }
            }
            invalidate_connection_metadata(
                runtime,
                &id,
                [&previous_driver, &updated.params.driver],
            )
            .await;
            json(updated)
        }
        ConnectionCommand::DeleteConnection { id } => {
            let removed = delete_connection_returning_removed(runtime, state, &id)?;
            if let Some(previous) = removed {
                if crate::rds_iam_auth::is_auto_generate_enabled(&previous.params) {
                    close_iam_pools_bounded(&previous.params.driver, &id).await;
                }
            }
            Ok(Value::Null)
        }
        ConnectionCommand::DuplicateConnection {
            id,
            allow_approval_override,
        } => json(duplicate_connection(
            runtime,
            state,
            &id,
            allow_approval_override,
        )?),
        ConnectionCommand::SetConnectionAppearance { id, appearance } => {
            set_connection_appearance(runtime, state, &id, appearance)?;
            Ok(Value::Null)
        }
        ConnectionCommand::SaveConnectionIcon {
            connection_id,
            upload_token,
            session_id,
        } => {
            let upload = consume_icon_upload(runtime, session_id, &upload_token)?;
            let destination = runtime.paths.data_dir().join("connection-icons");
            let result =
                crate::connection_appearance::save_icon_impl(&destination, &connection_id, &upload)
                    .map_err(|error| error.to_string());
            let _ = fs::remove_file(upload);
            json(result?)
        }
        ConnectionCommand::DeleteConnectionIcon { relative_path } => {
            delete_icon(runtime.paths.data_dir(), &relative_path)?;
            Ok(Value::Null)
        }
        ConnectionCommand::GetConnectionGroups => {
            let mut file = load_file(runtime)?;
            if let Some(p) = principal {
                filter_connections_file_for_principal(&state.access_grants, p, &mut file);
            }
            json(file.groups)
        }
        ConnectionCommand::CreateConnectionGroup { name, parent_id } => {
            json(create_group(runtime, state, name, parent_id)?)
        }
        ConnectionCommand::CreateGroupPath { path, parent_id } => {
            json(create_group_path(runtime, state, &path, parent_id)?)
        }
        ConnectionCommand::UpdateConnectionGroup {
            id,
            name,
            collapsed,
            sort_order,
        } => json(update_group(
            runtime, state, &id, name, collapsed, sort_order,
        )?),
        ConnectionCommand::MoveGroupToParent { id, parent_id } => {
            json(move_group(runtime, state, &id, parent_id)?)
        }
        ConnectionCommand::DeleteConnectionGroup { id } => {
            let removed = delete_group_returning_removed(runtime, state, &id)?;
            for connection in removed {
                if crate::rds_iam_auth::is_auto_generate_enabled(&connection.params) {
                    close_iam_pools_bounded(&connection.params.driver, &connection.id).await;
                }
            }
            Ok(Value::Null)
        }
        ConnectionCommand::MoveConnectionToGroup {
            connection_id,
            group_id,
            sort_order,
        } => json(move_connection(
            runtime,
            state,
            &connection_id,
            group_id,
            sort_order,
        )?),
        ConnectionCommand::ReorderGroups { group_orders } => {
            reorder_groups(runtime, state, group_orders)?;
            Ok(Value::Null)
        }
        ConnectionCommand::ReorderConnectionsInGroup { connection_orders } => {
            reorder_connections(runtime, state, connection_orders)?;
            Ok(Value::Null)
        }
        ConnectionCommand::ListConnectionTags => {
            let mut file = load_file(runtime)?;
            if let Some(p) = principal {
                filter_connections_file_for_principal(&state.access_grants, p, &mut file);
            }
            json(file.tags)
        }
        ConnectionCommand::CreateConnectionTag { name, color } => {
            json(create_connection_tag(runtime, state, name, color)?)
        }
        ConnectionCommand::UpdateConnectionTag { id, name, color } => {
            update_connection_tag(runtime, state, &id, name, color)?;
            Ok(Value::Null)
        }
        ConnectionCommand::DeleteConnectionTag { id } => {
            delete_connection_tag(runtime, state, &id)?;
            Ok(Value::Null)
        }
        ConnectionCommand::SetConnectionTags {
            connection_id,
            tag_ids,
        } => {
            set_connection_tags(runtime, state, &connection_id, tag_ids)?;
            Ok(Value::Null)
        }
        ConnectionCommand::ListCredentialProfiles => json(load_file(runtime)?.credential_profiles),
        ConnectionCommand::CreateCredentialProfile {
            name,
            username,
            password,
        } => json(create_credential_profile(
            runtime, state, name, username, password,
        )?),
        ConnectionCommand::UpdateCredentialProfile {
            id,
            name,
            username,
            password,
        } => {
            let affected_iam_connections =
                update_credential_profile(runtime, state, id, name, username, password)?;
            for (conn_id, driver) in affected_iam_connections {
                close_iam_pools_bounded(&driver, &conn_id).await;
            }
            Ok(Value::Null)
        }
        ConnectionCommand::DeleteCredentialProfile { id } => {
            delete_credential_profile(runtime, state, id)?;
            Ok(Value::Null)
        }
        ConnectionCommand::GetRegisteredDrivers => {
            json(crate::drivers::registry::list_drivers().await)
        }
        ConnectionCommand::GetDriverManifest { driver_id } => {
            let manifest = crate::drivers::registry::get_driver(&driver_id)
                .await
                .map(
                    |driver| crate::plugins::connection_metadata::DriverManifestDetails {
                        manifest: driver.manifest().clone(),
                        connection_metadata: driver.has_connection_metadata().then_some(true),
                    },
                );
            json(manifest)
        }
        ConnectionCommand::GetActiveConnections => {
            let active = active_connections(state, session_id).await;
            let active = match principal {
                Some(p) => state.access_grants.filter_connection_ids(p, active),
                None => active,
            };
            json(active)
        }
        ConnectionCommand::RegisterActiveConnection { connection_id } => {
            register_active_connection(runtime, Some(state), session_id, connection_id).await;
            Ok(Value::Null)
        }
        ConnectionCommand::DisconnectConnection { connection_id } => {
            disconnect_connection(runtime, Some(state), session_id, &connection_id).await?;
            Ok(Value::Null)
        }
        ConnectionCommand::TestConnection { request } => {
            json(test_connection(runtime, session_id, request).await?)
        }
        ConnectionCommand::ListDatabases { request } => {
            json(list_databases(runtime, session_id, request).await?)
        }
        ConnectionCommand::OpenSavedConnection { connection_id } => {
            json(open_saved_connection(runtime, session_id, connection_id).await?)
        }
        ConnectionCommand::RespondIamMfaPrompt { id, code } => {
            crate::rds_iam_auth::respond_mfa_prompt_for_session(session_id, id, code)?;
            Ok(Value::Null)
        }
        ConnectionCommand::CreateSqliteDatabase { path } => {
            json(create_sqlite_database(runtime, state, path).await?)
        }
        ConnectionCommand::OpenDataFile {
            source,
            workspace_name,
        } => json(open_data_file(runtime, state, source, workspace_name).await?),
    }
}

pub fn load_connections(path: &Path) -> Result<Vec<SavedConnection>, String> {
    crate::persistence::load_connections(path)
}

fn filter_connections_file_for_principal(
    grants: &crate::application::AccessGrantStore,
    principal: &crate::application::AuthenticatedPrincipal,
    file: &mut ConnectionsFile,
) {
    let connections = std::mem::take(&mut file.connections);
    file.connections = grants.filter_connections(principal, connections);

    let mut allowed_group_ids: std::collections::HashSet<String> = file
        .connections
        .iter()
        .filter_map(|c| c.group_id.clone())
        .collect();
    // Retain ancestor groups of any referenced group.
    let parent_by_id: std::collections::HashMap<String, Option<String>> = file
        .groups
        .iter()
        .map(|g| (g.id.clone(), g.parent_id.clone()))
        .collect();
    let mut frontier: Vec<String> = allowed_group_ids.iter().cloned().collect();
    while let Some(gid) = frontier.pop() {
        if let Some(Some(parent)) = parent_by_id.get(&gid) {
            if allowed_group_ids.insert(parent.clone()) {
                frontier.push(parent.clone());
            }
        }
    }
    file.groups.retain(|g| allowed_group_ids.contains(&g.id));

    let allowed_tag_ids: std::collections::HashSet<String> = file
        .connections
        .iter()
        .flat_map(|c| c.tag_ids.iter().flatten())
        .cloned()
        .collect();
    file.tags.retain(|t| allowed_tag_ids.contains(&t.id));

    let allowed_profile_ids: std::collections::HashSet<String> = file
        .connections
        .iter()
        .filter_map(|c| c.params.credential_profile_id.clone())
        .collect();
    file.credential_profiles
        .retain(|p| allowed_profile_ids.contains(&p.id));
}

pub fn load_redacted_connections(path: &Path) -> Result<Vec<SavedConnection>, String> {
    load_connections(path).map(redacted_connections)
}

/// Driver id of a saved connection, without resolving secrets or tunnels.
pub(crate) fn saved_connection_driver(
    runtime: &RuntimeContext,
    connection_id: &str,
) -> Result<String, String> {
    Ok(saved_connection(runtime, connection_id)?.params.driver)
}

/// The saved connection record, without resolving secrets or tunnels.
pub(crate) fn saved_connection(
    runtime: &RuntimeContext,
    connection_id: &str,
) -> Result<SavedConnection, String> {
    find_connection(&load_file(runtime)?, connection_id)
}

pub(crate) fn resolve_saved_connection_params(
    runtime: &RuntimeContext,
    session_id: Option<Uuid>,
    connection_id: &str,
) -> Result<(String, ConnectionParams), String> {
    resolve_saved_connection_params_inner(runtime, session_id, connection_id, true)
}

/// Resolves credentials, credential profiles, IAM tokens, and tunnels for a
/// saved connection without running live-selection admission (used by tenant
/// pool recovery, which admits the tenant's reduced database selection first).
pub(crate) fn resolve_saved_connection_params_for_recovery(
    runtime: &RuntimeContext,
    session_id: Option<Uuid>,
    connection_id: &str,
) -> Result<(String, ConnectionParams), String> {
    resolve_saved_connection_params_inner(runtime, session_id, connection_id, false)
}

fn resolve_saved_connection_params_inner(
    runtime: &RuntimeContext,
    session_id: Option<Uuid>,
    connection_id: &str,
    apply_authorized_live_selection: bool,
) -> Result<(String, ConnectionParams), String> {
    let file = load_file(runtime)?;
    let mut saved = find_connection(&file, connection_id)?;
    let driver_id = saved.params.driver.clone();
    let plugin_secrets = load_plugin_secrets(runtime, &saved);
    // A managed connection gets its credentials from its source, never from
    // the keychain: while the source is unavailable (a locked team share) this
    // fails on purpose, since falling back to anything else would defeat it.
    let managed = saved.is_managed();
    if managed {
        crate::managed::resolve_connection_secrets(runtime, &mut saved)?;
    }
    let saved_name = saved.name.clone();
    let mut params = saved.params;
    if apply_authorized_live_selection {
        super::missing_database::apply_live_selection_authorized(
            runtime,
            connection_id,
            &mut params.database,
        )?;
    }
    super::read_only::prepare_params(&mut params);
    if !managed {
        restore_secrets_for_connect(runtime, connection_id, &mut params)?;
        apply_credential_profile(runtime, &file, &mut params)?;
    }
    crate::rds_iam_auth::apply_active_session_token(
        runtime,
        session_id,
        connection_id,
        &saved_name,
        &mut params,
        true,
    )?;
    params.extra.extend(plugin_secrets);
    params.connection_id = Some(connection_id.to_string());
    let mut params =
        crate::application::tunnels::resolve_connection_params(runtime, &params, session_id)?;
    // A blocking thread does not see the window scope. Query execution applies
    // the grant again after `spawn_blocking` returns.
    super::read_only::apply_active_unlock(runtime, connection_id, &mut params);
    Ok((driver_id, params))
}

/// Every credential value the instance holds for its saved connections and SSH
/// profiles, for scrubbing error text and events bound for a browser. Keychain
/// read failures are skipped: a secret that cannot be read cannot be leaked by
/// this process either.
pub fn collect_secret_values(runtime: &RuntimeContext) -> Result<Vec<String>, String> {
    let file = load_file(runtime)?;
    let mut values = Vec::new();
    for connection in &file.connections {
        let plugin_secrets = load_plugin_secrets(runtime, connection);
        let params = if let Some(managed_by) = connection.managed_by.as_deref() {
            let mut resolved = connection.clone();
            if crate::managed::is_available(managed_by) {
                let _ = crate::managed::resolve_connection_secrets(runtime, &mut resolved);
            }
            resolved.params
        } else {
            let mut params = connection.params.clone();
            let _ = restore_secrets(runtime, &connection.id, &mut params);
            params
        };
        values.extend(
            [
                params.password,
                params.connection_uri,
                params.ssh_password,
                params.ssh_key_passphrase,
                params.socks5_proxy_password,
                params
                    .proxy
                    .and_then(|proxy| proxy.endpoint)
                    .and_then(|endpoint| endpoint.password),
            ]
            .into_iter()
            .flatten(),
        );
        values.extend(plugin_secrets.into_values());
    }
    // Shared profile passwords are connection credentials too. A profile-linked
    // connection does not keep its own copy, so the redactor has to read them here.
    // One unreadable profile must not drop the secrets already collected.
    for profile in &file.credential_profiles {
        let password = runtime
            .secrets
            .get(&profile_db_secret_account(&profile.id))
            .ok()
            .flatten()
            .filter(|password| !password.is_empty());
        if let Some(password) = password {
            values.push(password);
        }
    }
    if let Ok(profiles) = crate::application::tunnels::get_ssh_connections(runtime, true) {
        for profile in profiles {
            values.extend(
                [profile.password, profile.key_passphrase]
                    .into_iter()
                    .flatten(),
            );
        }
    }
    values.retain(|value| !value.is_empty());
    Ok(values)
}

pub fn store_icon_upload(
    data_dir: &Path,
    session_id: Uuid,
    bytes: &[u8],
) -> Result<String, String> {
    if bytes.is_empty() {
        return Err("The uploaded icon is empty".to_string());
    }
    if bytes.len() as u64 > crate::connection_appearance::MAX_ICON_BYTES {
        return Err("The uploaded icon exceeds 512 KB".to_string());
    }
    let token = Uuid::new_v4().to_string();
    let directory = upload_directory(data_dir, session_id);
    fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
    let mut pending = 0;
    for entry in fs::read_dir(&directory).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let metadata = entry.metadata().map_err(|error| error.to_string())?;
        let age = metadata
            .modified()
            .ok()
            .and_then(|modified| SystemTime::now().duration_since(modified).ok())
            .unwrap_or(Duration::ZERO);
        if age > ICON_UPLOAD_TTL || entry.path().extension().is_some_and(|ext| ext == "tmp") {
            let _ = fs::remove_file(entry.path());
        } else if metadata.is_file() {
            pending += 1;
        }
    }
    if pending >= MAX_PENDING_ICON_UPLOADS_PER_SESSION {
        return Err("Too many pending connection icon uploads".to_string());
    }
    let destination = directory.join(&token);
    let temporary = directory.join(format!("{token}.tmp"));
    fs::write(&temporary, bytes).map_err(|error| error.to_string())?;
    fs::rename(&temporary, &destination).map_err(|error| {
        let _ = fs::remove_file(&temporary);
        error.to_string()
    })?;
    Ok(token)
}

pub fn resolve_icon_asset(data_dir: &Path, relative_path: &str) -> Result<PathBuf, String> {
    let filename = relative_path
        .strip_prefix("connection-icons/")
        .filter(|filename| {
            !filename.is_empty()
                && !filename.contains('/')
                && !filename.contains('\\')
                && *filename != "."
                && *filename != ".."
        })
        .ok_or_else(|| "Invalid connection icon path".to_string())?;
    let path = data_dir.join("connection-icons").join(filename);
    if !path.is_file() {
        return Err("Connection icon not found".to_string());
    }
    Ok(path)
}

fn load_file(runtime: &RuntimeContext) -> Result<ConnectionsFile, String> {
    let file = crate::persistence::load_connections_file(&runtime.paths.connections_file())?;
    #[cfg(test)]
    connections_file_read_hooks::fire_after_connections_read_hook();
    Ok(file)
}

/// Peek at the connections file without firing the test-only after-read hook.
fn load_connections_snapshot(runtime: &RuntimeContext) -> Result<ConnectionsFile, String> {
    crate::persistence::load_connections_file(&runtime.paths.connections_file())
}

/// Applies `modify` to `connections.json` under the same exclusive lock as
/// delete and import, then drops the cached connection list.
///
/// `modify` records its keychain changes in the [`SecretWrites`] it receives.
/// On a `modify` error, or when writing the file fails, those changes are
/// rolled back before the lock is released, so a concurrent import or delete
/// can never interleave with them. `modify` must not call [`load_file`]: the
/// lock is not reentrant.
fn modify_connections_file<T>(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    modify: impl FnOnce(&mut ConnectionsFile, &mut SecretWrites) -> Result<T, String>,
) -> Result<T, String> {
    let path = runtime.paths.connections_file();
    let value = crate::persistence::with_connections_file_exclusive(|| {
        let mut file = crate::persistence::read_connections_file(&path)?;
        #[cfg(test)]
        connections_file_read_hooks::fire_after_connections_read_hook();
        let mut writes = SecretWrites::default();
        let value = match modify(&mut file, &mut writes) {
            Ok(value) => value,
            Err(error) => {
                writes.rollback(runtime);
                return Err(error);
            }
        };
        #[cfg(test)]
        if connections_file_read_hooks::take_write_failure(&path) {
            writes.rollback(runtime);
            return Err("failed to persist connections file".to_string());
        }
        if let Err(error) = crate::persistence::write_connections_file(&path, &file) {
            writes.rollback(runtime);
            return Err(error);
        }
        Ok(value)
    })?;
    state.connection_cache.invalidate();
    Ok(value)
}

fn find_connection(file: &ConnectionsFile, id: &str) -> Result<SavedConnection, String> {
    file.connections
        .iter()
        .find(|connection| connection.id == id)
        .cloned()
        .ok_or_else(|| "Connection not found".to_string())
}

fn redacted_connections(connections: Vec<SavedConnection>) -> Vec<SavedConnection> {
    connections.into_iter().map(redact_connection).collect()
}

fn redact_connection(mut connection: SavedConnection) -> SavedConnection {
    connection.params.has_inline_password = connection
        .params
        .password
        .take()
        .is_some_and(|password| !password.is_empty());
    connection.params.connection_uri = None;
    connection.params.ssh_password = None;
    connection.params.ssh_key_passphrase = None;
    connection.params.connection_id = None;
    connection.params.socks5_proxy_username = None;
    connection.params.socks5_proxy_password = None;
    if let Some(endpoint) = connection
        .params
        .proxy
        .as_mut()
        .and_then(|proxy| proxy.endpoint.as_mut())
    {
        endpoint.password = None;
    }
    connection
}

fn validate_environment(environment: Option<String>) -> Result<Option<String>, String> {
    match environment.as_deref() {
        None | Some("") => Ok(None),
        Some("development" | "staging" | "production") => Ok(environment),
        Some(other) => Err(format!("Invalid environment: {other}")),
    }
}

/// AWS IAM auth needs a fresh RDS token in the password field.
pub(crate) fn require_iam_token(iam_auth: bool, password: Option<&str>) -> Result<(), String> {
    if iam_auth && password.unwrap_or("").is_empty() {
        return Err(
            "AWS IAM authentication is enabled but the password field is empty. \
             Paste the output of `aws rds generate-db-auth-token` into the \
             password field and try again. Tokens expire every 15 minutes."
                .to_string(),
        );
    }
    Ok(())
}

fn secret_account(connection_id: &str, suffix: &str) -> String {
    format!("{connection_id}:{suffix}")
}

/// Keychain account for a shared credential profile password. Uses a dedicated
/// namespace so a profile id cannot collide with a connection id (`{id}:db`).
pub(crate) fn profile_db_secret_account(profile_id: &str) -> String {
    format!("{profile_id}:profile:db")
}

fn validate_credential_profile_reference(
    file: &ConnectionsFile,
    connection_id: &str,
    params: &ConnectionParams,
) -> Result<(), String> {
    if let Some(profile_id) = params.credential_profile_id.as_deref() {
        if !file
            .credential_profiles
            .iter()
            .any(|profile| profile.id == profile_id)
        {
            return Err(format!("Credential profile '{profile_id}' not found"));
        }
        crate::credential_profiles::validate_connection_profile_link(connection_id, profile_id)?;
    }
    Ok(())
}

/// Profile-linked connections never keep an inline DB password in `connections.json`.
fn clear_profile_owned_inline_password(params: &mut ConnectionParams) {
    if params.credential_profile_id.is_some() {
        params.password = None;
    }
}

/// Deletes a stale per-connection DB secret unless it aliases a linked profile's account.
fn delete_connection_db_secret_if_distinct(
    runtime: &RuntimeContext,
    writes: &mut SecretWrites,
    connection_id: &str,
    profile_id: Option<&str>,
) -> Result<(), String> {
    if profile_id.is_some_and(|profile_id| {
        crate::credential_profiles::connection_db_collides_with_profile_db(
            connection_id,
            profile_id,
        )
    }) {
        return Ok(());
    }
    writes.delete(runtime, secret_account(connection_id, DB_SECRET_SUFFIX))?;
    Ok(())
}

fn skip_connection_db_keychain_delete(connection: &SavedConnection) -> bool {
    let Some(profile_id) = connection.params.credential_profile_id.as_deref() else {
        return false;
    };
    crate::credential_profiles::connection_db_collides_with_profile_db(&connection.id, profile_id)
}

fn persist_credential_profile_password(
    runtime: &RuntimeContext,
    cache: &crate::credential_cache::CredentialCache,
    file: &ConnectionsFile,
    profile_id: &str,
    password: &str,
    writes: &mut SecretWrites,
) -> Result<(), String> {
    if password.is_empty() {
        return Err("Credential profile password cannot be empty".to_string());
    }
    writes.set(runtime, profile_db_secret_account(profile_id), password)?;
    for connection_id in crate::credential_profiles::connection_ids_for_profile(file, profile_id) {
        crate::credential_cache::invalidate_db_password(cache, &connection_id);
    }
    Ok(())
}

fn create_credential_profile(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    name: String,
    username: String,
    password: String,
) -> Result<CredentialProfile, String> {
    modify_connections_file(runtime, state, |file, writes| {
        let profile = crate::credential_profiles::create_profile_impl(file, &name, &username)?;
        persist_credential_profile_password(
            runtime,
            &state.credential_cache,
            file,
            &profile.id,
            &password,
            writes,
        )?;
        Ok(profile)
    })
}

fn delete_credential_profile(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    id: String,
) -> Result<(), String> {
    modify_connections_file(runtime, state, |file, writes| {
        let dependents = crate::credential_profiles::dependent_connections_for_profile(file, &id);
        if !dependents.is_empty() {
            return Err(
                crate::credential_profiles::credential_profile_delete_blocked_error(
                    &id, dependents,
                ),
            );
        }
        if !file
            .credential_profiles
            .iter()
            .any(|profile| profile.id == id)
        {
            return Err("Credential profile not found".to_string());
        }
        crate::credential_profiles::validate_profile_keychain_namespace(file, &id)?;
        // The keychain delete belongs in the same lock window as the metadata
        // removal: a failed delete then leaves the file untouched instead of
        // publishing a removal it has to undo afterwards.
        writes.delete(runtime, profile_db_secret_account(&id))?;
        crate::credential_profiles::delete_profile_impl(file, &id)?;
        crate::credential_cache::invalidate_db_password(&state.credential_cache, &id);
        Ok(())
    })?;
    Ok(())
}

fn update_credential_profile(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    id: String,
    name: String,
    username: String,
    password: Option<String>,
) -> Result<Vec<(String, String)>, String> {
    let affected_iam_connections = modify_connections_file(runtime, state, |file, writes| {
        let Some(existing_profile) = file
            .credential_profiles
            .iter()
            .find(|profile| profile.id == id)
        else {
            return Err("Credential profile not found".to_string());
        };
        let username_changed = existing_profile.username.trim() != username.trim();
        let affected_iam = if username_changed {
            file.connections
                .iter()
                .filter(|conn| {
                    conn.params.credential_profile_id.as_deref() == Some(id.as_str())
                        && crate::rds_iam_auth::is_auto_generate_enabled(&conn.params)
                })
                .map(|conn| (conn.id.clone(), conn.params.driver.clone()))
                .collect::<Vec<_>>()
        } else {
            Vec::new()
        };
        if let Some(password) = password.as_deref() {
            persist_credential_profile_password(
                runtime,
                &state.credential_cache,
                file,
                &id,
                password,
                writes,
            )?;
        }
        crate::credential_profiles::update_profile_impl(file, &id, &name, &username)?;
        Ok(affected_iam)
    })?;
    for (conn_id, _) in &affected_iam_connections {
        crate::rds_iam_auth::global_cache().remove_all_sessions(conn_id);
    }
    Ok(affected_iam_connections)
}

fn non_empty(value: Option<&String>) -> Option<&str> {
    value.map(String::as_str).filter(|value| !value.is_empty())
}

fn non_empty_trimmed(value: Option<&String>) -> Option<&str> {
    value
        .map(String::as_str)
        .filter(|value| !value.trim().is_empty())
}

fn persist_secrets_for_create(
    runtime: &RuntimeContext,
    id: &str,
    params: &mut ConnectionParams,
    writes: &mut SecretWrites,
) -> Result<(), String> {
    if !params.ssh_enabled.unwrap_or(false) {
        params.ssh_password = None;
        params.ssh_key_passphrase = None;
    } else if non_empty_trimmed(params.ssh_key_passphrase.as_ref()).is_none() {
        params.ssh_key_passphrase = None;
    }
    if let Some(uri) = non_empty(params.connection_uri.as_ref()) {
        if !params.save_in_keychain.unwrap_or(false) {
            return Err("Connection URIs must be stored in the OS keychain".to_string());
        }
        writes.set(runtime, secret_account(id, CONNECTION_URI_SUFFIX), uri)?;
        params.connection_uri_in_keychain = Some(true);
        params.connection_uri = None;
    }
    persist_passwords(runtime, id, params, writes)
}

fn persist_passwords(
    runtime: &RuntimeContext,
    id: &str,
    params: &mut ConnectionParams,
    writes: &mut SecretWrites,
) -> Result<(), String> {
    if !params.save_in_keychain.unwrap_or(false) {
        clear_profile_owned_inline_password(params);
        return Ok(());
    }
    let mut password_writes = SecretWrites::default();
    let profile_id = params.credential_profile_id.clone();
    let result = (|| {
        if profile_id.is_some() {
            clear_profile_owned_inline_password(params);
            delete_connection_db_secret_if_distinct(
                runtime,
                &mut password_writes,
                id,
                profile_id.as_deref(),
            )?;
        }
        for (suffix, value) in [
            (DB_SECRET_SUFFIX, params.password.as_deref()),
            (SSH_SECRET_SUFFIX, params.ssh_password.as_deref()),
            (SSH_PASSPHRASE_SUFFIX, params.ssh_key_passphrase.as_deref()),
        ] {
            if suffix == DB_SECRET_SUFFIX && profile_id.is_some() {
                continue;
            }
            if let Some(value) = value {
                if value.is_empty() {
                    password_writes.delete(runtime, secret_account(id, suffix))?;
                } else {
                    password_writes.set(runtime, secret_account(id, suffix), value)?;
                }
            }
        }
        Ok::<(), String>(())
    })();
    if let Err(error) = result {
        password_writes.rollback(runtime);
        log::warn!("Keychain unavailable for connection {id}; storing passwords in the config file: {error}");
        crate::persistence::apply_secret_persistence(params, false);
    } else {
        writes.append(password_writes);
        crate::persistence::apply_secret_persistence(params, true);
    }
    Ok(())
}

fn merge_and_persist_update_secrets(
    runtime: &RuntimeContext,
    id: &str,
    existing: &ConnectionParams,
    params: &mut ConnectionParams,
    writes: &mut SecretWrites,
) -> Result<(), String> {
    let keychain = params.save_in_keychain.unwrap_or(false);
    if let Some(uri) = non_empty(params.connection_uri.as_ref()) {
        if !keychain {
            return Err("Connection URIs must be stored in the OS keychain".to_string());
        }
        writes.set(runtime, secret_account(id, CONNECTION_URI_SUFFIX), uri)?;
        params.connection_uri_in_keychain = Some(true);
    } else if keychain
        && existing.driver == params.driver
        && existing.connection_uri_in_keychain.unwrap_or(false)
        && params.connection_uri_in_keychain != Some(false)
    {
        params.connection_uri_in_keychain = Some(true);
    } else if existing.connection_uri_in_keychain.unwrap_or(false) {
        writes.delete(runtime, secret_account(id, CONNECTION_URI_SUFFIX))?;
        params.connection_uri_in_keychain = None;
    } else {
        params.connection_uri_in_keychain = None;
    }
    params.connection_uri = None;

    // An empty passphrase field means "unchanged", like an omitted one.
    if non_empty_trimmed(params.ssh_key_passphrase.as_ref()).is_none() {
        params.ssh_key_passphrase = None;
    }
    // Browser responses redact secrets; an omitted field must keep its saved value.
    for (field, previous, suffix) in [
        (&mut params.password, &existing.password, DB_SECRET_SUFFIX),
        (
            &mut params.ssh_password,
            &existing.ssh_password,
            SSH_SECRET_SUFFIX,
        ),
        (
            &mut params.ssh_key_passphrase,
            &existing.ssh_key_passphrase,
            SSH_PASSPHRASE_SUFFIX,
        ),
    ] {
        if suffix == DB_SECRET_SUFFIX && params.credential_profile_id.is_some() {
            *field = None;
            continue;
        }
        if field.is_none() {
            *field = if existing.save_in_keychain.unwrap_or(false) {
                runtime.secrets.get(&secret_account(id, suffix))?
            } else {
                previous.clone()
            };
        }
    }
    if params.credential_profile_id.is_some() {
        clear_profile_owned_inline_password(params);
        delete_connection_db_secret_if_distinct(
            runtime,
            writes,
            id,
            params.credential_profile_id.as_deref(),
        )?;
    }
    if !params.ssh_enabled.unwrap_or(false) && keychain {
        // Empty values delete the stored SSH secrets of a disabled tunnel.
        params.ssh_password = Some(String::new());
        params.ssh_key_passphrase = Some(String::new());
    }
    persist_passwords(runtime, id, params, writes)?;
    Ok(())
}

fn delete_connection_secrets(runtime: &RuntimeContext, id: &str) -> Result<(), String> {
    for suffix in [
        DB_SECRET_SUFFIX,
        SSH_SECRET_SUFFIX,
        SSH_PASSPHRASE_SUFFIX,
        CONNECTION_URI_SUFFIX,
    ] {
        runtime.secrets.delete(&secret_account(id, suffix))?;
    }
    Ok(())
}

pub(crate) fn restore_connection_secrets(
    runtime: &RuntimeContext,
    id: &str,
    params: &mut ConnectionParams,
) -> Result<(), String> {
    restore_secrets(runtime, id, params)
}

pub(crate) fn plugin_secret_account(connection_id: &str, driver: &str, key: &str) -> String {
    format!("{connection_id}:plugin:{driver}:{key}")
}

/// Stored plugin-owned secrets of `connection`. Lenient like the desktop path:
/// an unreadable key is logged and left unset so the plugin reports it.
pub(crate) fn load_plugin_secrets(
    runtime: &RuntimeContext,
    connection: &SavedConnection,
) -> std::collections::HashMap<String, String> {
    let driver = &connection.params.driver;
    crate::plugin_secrets::resolve_secret_values(
        &connection.id,
        &connection.plugin_secret_keys,
        |key| {
            runtime
                .secrets
                .get(&plugin_secret_account(&connection.id, driver, key))
        },
    )
    .values
}

/// Applies the modal's plugin secret changes to the keychain and returns the
/// key list to persist. Values never stay in `params.extra`.
fn persist_plugin_secrets(
    runtime: &RuntimeContext,
    id: &str,
    previous: Option<(&str, &[String])>,
    params: &mut ConnectionParams,
    changes: &PluginSecretChanges,
    writes: &mut SecretWrites,
) -> Result<Vec<String>, String> {
    let same_driver = previous.is_none_or(|(driver, _)| driver == params.driver);
    let existing = previous.map(|(_, keys)| keys).unwrap_or_default();
    let keys = crate::plugin_secrets::next_secret_keys(existing, same_driver, changes)?;
    if let Some((old_driver, old_keys)) = previous.filter(|_| !same_driver) {
        for key in old_keys {
            writes.delete(runtime, plugin_secret_account(id, old_driver, key))?;
        }
    }
    for (key, value) in changes {
        params.extra.remove(key);
        let account = plugin_secret_account(id, &params.driver, key);
        match value {
            Some(value) => writes.set(runtime, account, value)?,
            None => writes.delete(runtime, account)?,
        }
    }
    Ok(keys)
}

/// Secrets a plugin SQL builder may forward: the connection URI, the database
/// password and the plugin-owned secrets. SSH secrets are skipped because the
/// builders never open tunnels.
///
/// Credential profiles fail closed (same as connect/test): an unresolved profile
/// aborts with an error and never falls back to inline connection credentials.
/// Other keychain reads stay lenient via [`commands::apply_sql_builder_secrets`].
pub(crate) fn bind_sql_builder_secrets(
    runtime: &RuntimeContext,
    connection: &mut SavedConnection,
) -> Result<(), String> {
    let id = connection.id.clone();
    let profile_password = if connection.params.credential_profile_id.is_some() {
        let file = load_file(runtime)?;
        apply_credential_profile(runtime, &file, &mut connection.params)?;
        connection.params.password.clone()
    } else {
        None
    };
    crate::commands::apply_sql_builder_secrets(
        &mut connection.params,
        &id,
        |stored| {
            if stored {
                runtime
                    .secrets
                    .get(&secret_account(&id, CONNECTION_URI_SUFFIX))
            } else {
                Ok(None)
            }
        },
        || {
            if let Some(password) = profile_password {
                Ok(password)
            } else {
                runtime
                    .secrets
                    .get(&secret_account(&id, DB_SECRET_SUFFIX))?
                    .ok_or_else(|| "No password stored".to_string())
            }
        },
    );
    let plugin_secrets = load_plugin_secrets(runtime, connection);
    connection.params.extra.extend(plugin_secrets);
    Ok(())
}

fn delete_plugin_secrets(runtime: &RuntimeContext, connection: &SavedConnection) {
    let bundle =
        crate::plugins::extension_policy::secret_key(&connection.params.driver, &connection.id);
    if let Err(error) = runtime.secrets.delete(&bundle) {
        log::warn!("Failed to remove plugin service credentials: {error}");
    }

    for key in &connection.plugin_secret_keys {
        let account = plugin_secret_account(&connection.id, &connection.params.driver, key);
        if let Err(error) = runtime.secrets.delete(&account) {
            log::warn!("Failed to remove plugin secret '{key}': {error}");
        }
    }
}

/// Replace a connection's inline login with the shared credential profile it
/// references. The profile supplies the username and the password stored under
/// `{profile_id}:profile:db` (see [`profile_db_secret_account`]).
///
/// Fail-closed: a referenced profile that is missing, or a profile without a
/// stored password, is an error. It never falls back to the connection's own
/// password, so a stale inline credential cannot silently take over.
///
/// IAM connections keep their per-connect token: the profile only supplies the
/// username, because their password is never a stored secret.
pub(crate) fn resolve_credential_profile(
    params: &mut ConnectionParams,
    profiles: &[CredentialProfile],
    read_password: impl FnOnce(&str) -> Result<Option<String>, String>,
) -> Result<(), String> {
    let Some(profile_id) = params.credential_profile_id.clone() else {
        return Ok(());
    };
    let profile = profiles
        .iter()
        .find(|profile| profile.id == profile_id)
        .ok_or_else(|| format!("Credential profile '{profile_id}' not found"))?;
    let username = profile.username.clone();
    if params.use_iam_auth.unwrap_or(false) {
        params.username = Some(username);
        return Ok(());
    }
    let password = read_password(&profile_id)?.ok_or_else(|| {
        format!("Password for credential profile '{profile_id}' is unavailable in the OS keychain")
    })?;
    params.username = Some(username);
    params.password = Some(password);
    Ok(())
}

fn apply_credential_profile(
    runtime: &RuntimeContext,
    file: &ConnectionsFile,
    params: &mut ConnectionParams,
) -> Result<(), String> {
    resolve_credential_profile(params, &file.credential_profiles, |profile_id| {
        runtime.secrets.get(&profile_db_secret_account(profile_id))
    })
}

fn restore_secrets(
    runtime: &RuntimeContext,
    id: &str,
    params: &mut ConnectionParams,
) -> Result<(), String> {
    if params.save_in_keychain.unwrap_or(false) {
        // IAM tokens expire after 15 minutes, so a stored one is always stale.
        // A referenced credential profile owns the password instead.
        if params.credential_profile_id.is_none()
            && params.password.as_deref().is_none_or(str::is_empty)
            && !params.use_iam_auth.unwrap_or(false)
        {
            params.password = runtime.secrets.get(&secret_account(id, DB_SECRET_SUFFIX))?;
        }
        if params.ssh_password.as_deref().is_none_or(str::is_empty) {
            params.ssh_password = runtime
                .secrets
                .get(&secret_account(id, SSH_SECRET_SUFFIX))?;
        }
        if params
            .ssh_key_passphrase
            .as_deref()
            .is_none_or(str::is_empty)
        {
            params.ssh_key_passphrase = runtime
                .secrets
                .get(&secret_account(id, SSH_PASSPHRASE_SUFFIX))?;
        }
    }
    if params.connection_uri_in_keychain.unwrap_or(false)
        && params.connection_uri.as_deref().is_none_or(str::is_empty)
    {
        params.connection_uri = runtime
            .secrets
            .get(&secret_account(id, CONNECTION_URI_SUFFIX))?;
    }
    Ok(())
}

/// Like `restore_secrets`, for opening a connection: a URI the file says is in
/// the keychain must be there, or the driver fails with a confusing error.
fn restore_secrets_for_connect(
    runtime: &RuntimeContext,
    id: &str,
    params: &mut ConnectionParams,
) -> Result<(), String> {
    restore_secrets(runtime, id, params)?;
    if params.connection_uri_in_keychain.unwrap_or(false)
        && params.connection_uri.as_deref().is_none_or(str::is_empty)
    {
        return Err("Stored connection URI is unavailable in the OS keychain".to_string());
    }
    Ok(())
}

/// Provider imports must fail closed when credential storage is unavailable.
pub(super) fn save_provider_connection(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    name: String,
    mut params: ConnectionParams,
    service_secrets: Value,
) -> Result<SavedConnection, String> {
    modify_connections_file(runtime, state, |file, writes| {
        let id = Uuid::new_v4().to_string();
        params.connection_id = None;
        params.save_in_keychain = Some(true);
        validate_credential_profile_reference(file, &id, &params)?;
        if params.credential_profile_id.is_some() {
            params.password = None;
        }
        let uri = params.connection_uri.take();
        params.connection_uri_in_keychain = uri.as_ref().map(|_| true);
        for (suffix, value) in [
            (DB_SECRET_SUFFIX, params.password.take()),
            (SSH_SECRET_SUFFIX, params.ssh_password.take()),
            (SSH_PASSPHRASE_SUFFIX, params.ssh_key_passphrase.take()),
            (CONNECTION_URI_SUFFIX, uri),
        ] {
            if let Some(value) = value.filter(|value| !value.is_empty()) {
                writes.set(runtime, secret_account(&id, suffix), &value)?;
            }
        }
        if service_secrets
            .as_object()
            .is_some_and(|value| !value.is_empty())
        {
            writes.set(
                runtime,
                crate::plugins::extension_policy::secret_key(&params.driver, &id),
                &service_secrets.to_string(),
            )?;
        }
        let connection = SavedConnection {
            id,
            name,
            params,
            plugin_secret_keys: Vec::new(),
            group_id: None,
            sort_order: None,
            detect_json_in_text_columns: None,
            appearance: None,
            tag_ids: None,
            environment: None,
            managed: false,
            managed_by: None,
        };
        file.connections.push(connection.clone());
        Ok(redact_connection(connection))
    })
}

fn save_connection(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    name: String,
    mut params: ConnectionParams,
    plugin_secret_changes: PluginSecretChanges,
    detect_json_in_text_columns: Option<bool>,
    environment: Option<String>,
) -> Result<SavedConnection, String> {
    let id = Uuid::new_v4().to_string();
    params.normalize_saved_approval();
    params.normalize_saved_mcp_read_only_transaction();
    if params.iam_auto_generate_token != Some(true)
        || params.driver != "mysql"
        || params.use_iam_auth != Some(true)
    {
        params.iam_auto_generate_token = None;
        params.iam_aws_profile = None;
        params.iam_aws_region = None;
        params.iam_prompt_mfa = None;
    }
    let environment = validate_environment(environment)?;
    let connection = modify_connections_file(runtime, state, |file, writes| {
        params.connection_id = None;
        validate_credential_profile_reference(file, &id, &params)?;
        let plugin_secret_keys = persist_plugin_secrets(
            runtime,
            &id,
            None,
            &mut params,
            &plugin_secret_changes,
            writes,
        )?;
        persist_secrets_for_create(runtime, &id, &mut params, writes)?;
        clear_profile_owned_inline_password(&mut params);
        let connection = SavedConnection {
            id: id.clone(),
            name,
            params,
            plugin_secret_keys,
            group_id: None,
            sort_order: None,
            detect_json_in_text_columns,
            appearance: None,
            tag_ids: None,
            environment,
            managed: false,
            managed_by: None,
        };
        file.connections.push(connection.clone());
        Ok(connection)
    })?;
    if !connection.params.save_in_keychain.unwrap_or(false) {
        for suffix in [DB_SECRET_SUFFIX, SSH_SECRET_SUFFIX, SSH_PASSPHRASE_SUFFIX] {
            if suffix == DB_SECRET_SUFFIX && skip_connection_db_keychain_delete(&connection) {
                continue;
            }
            if let Err(error) = runtime
                .secrets
                .delete(&secret_account(&connection.id, suffix))
            {
                log::warn!("Failed to remove unused connection credential: {error}");
            }
        }
    }
    Ok(redact_connection(connection))
}

/// Creates an empty SQLite file and saves a connection to it. The file is
/// removed again when the connection cannot be saved.
async fn create_sqlite_database(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    path: String,
) -> Result<SavedConnection, String> {
    let database_path = crate::sqlite_database::create_sqlite_file(path).await?;
    let path = PathBuf::from(&database_path);
    let name = crate::sqlite_database::connection_name(&path)?;
    let params = ConnectionParams {
        driver: "sqlite".to_string(),
        database: crate::models::DatabaseSelection::Single(database_path),
        ..ConnectionParams::default()
    };
    save_connection(
        runtime,
        state,
        name,
        params,
        PluginSecretChanges::default(),
        None,
        None,
    )
    .map_err(|error| match fs::remove_file(&path) {
        Ok(()) => format!("Failed to save the SQLite connection: {error}"),
        Err(cleanup_error) => format!(
            "Failed to save the SQLite connection: {error}. The new database could not be removed: {cleanup_error}"
        ),
    })
}

/// Opens a data file as a table and returns the connection that holds it. The
/// workspace connection is saved the first time a driver opens a file and
/// reused afterwards.
async fn open_data_file(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    source: crate::application::data_files::DataFileSource,
    workspace_name: String,
) -> Result<crate::application::data_files::OpenedDataFile, String> {
    use crate::application::data_files;

    let prepared = data_files::open(runtime, source).await?;
    let driver = prepared.params.driver.clone();
    let existing = load_file(runtime)?
        .connections
        .into_iter()
        .find(|connection| data_files::is_same_workspace(&connection.params, &prepared.params));
    let connection_id = match existing {
        Some(connection) => connection.id,
        None => {
            let name = workspace_name.trim();
            if name.is_empty() {
                return Err("The data file workspace needs a name".to_string());
            }
            save_connection(
                runtime,
                state,
                name.to_string(),
                prepared.params,
                PluginSecretChanges::default(),
                None,
                None,
            )?
            .id
        }
    };
    Ok(data_files::OpenedDataFile {
        connection_id,
        driver,
        table: prepared.table,
        format: prepared.format.to_string(),
    })
}

/// Drops cached plugin connection metadata for both the old and the new driver
/// of an edited connection, and tells the frontend when any was dropped.
async fn invalidate_connection_metadata(
    runtime: &RuntimeContext,
    connection_id: &str,
    driver_ids: [&String; 2],
) {
    let mut metadata_changed = false;
    for driver_id in driver_ids {
        if let Some(driver) = crate::drivers::registry::get_driver(driver_id).await {
            if driver.has_connection_metadata() {
                driver
                    .invalidate_connection_metadata(Some(connection_id))
                    .await;
                metadata_changed = true;
            }
        }
    }
    if metadata_changed {
        let _ = runtime.events.emit(
            "connection-metadata-invalidated",
            serde_json::json!({ "connectionId": connection_id }),
        );
    }
}

fn update_connection(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    id: String,
    expected_connection: Option<&Value>,
    name: String,
    mut params: ConnectionParams,
    plugin_secret_changes: PluginSecretChanges,
    detect_json_in_text_columns: Option<bool>,
    mut environment: Option<String>,
) -> Result<SavedConnection, String> {
    let managed_by = find_connection(&load_connections_snapshot(runtime)?, &id)?.managed_by;
    crate::managed::require_available(
        runtime,
        managed_by.as_deref(),
        crate::managed::ManagedKind::Connection,
    )?;
    let typed_params = managed_by.is_some().then(|| params.clone());
    let (connection, previous_database, iam_inputs_changed) = modify_connections_file(
        runtime,
        state,
        |file, writes| {
            let index = file
                .connections
                .iter()
                .position(|connection| connection.id == id)
                .ok_or_else(|| "Connection not found".to_string())?;
            let existing = file.connections[index].clone();
            // Password recovery is based on a redacted list entry. Check it
            // under the same lock as the write, before touching any secrets.
            if let Some(expected) = expected_connection {
                if &json(redact_connection(existing.clone()))? != expected {
                    return Err("The connection changed. Close the editor and reload the connection before saving.".into());
                }
            }
            // Omitting `iam_auto_generate_token` (`None`) preserves admin-owned
            // IAM CLI settings under the exclusive lock for both managed and
            // local connections so a non-admin edit cannot clobber a concurrent
            // admin change. Sending `Some(false)` explicitly clears them.
            match params.iam_auto_generate_token {
                None if params.driver == "mysql" && params.use_iam_auth == Some(true) => {
                    params.iam_auto_generate_token = existing.params.iam_auto_generate_token;
                    if params.iam_aws_profile.is_none() {
                        params.iam_aws_profile = existing.params.iam_aws_profile.clone();
                    }
                    if params.iam_aws_region.is_none() {
                        params.iam_aws_region = existing.params.iam_aws_region.clone();
                    }
                    if params.iam_prompt_mfa.is_none() {
                        params.iam_prompt_mfa = existing.params.iam_prompt_mfa;
                    }
                }
                Some(false) => {
                    params.iam_auto_generate_token = None;
                    params.iam_aws_profile = None;
                    params.iam_aws_region = None;
                    params.iam_prompt_mfa = None;
                }
                _ => {}
            }
            let iam_inputs_changed =
                crate::rds_iam_auth::iam_token_inputs_changed(&existing.params, &params);
            if existing.is_managed() {
                return update_managed_connection(
                    file,
                    index,
                    existing,
                    name,
                    std::mem::take(&mut params),
                    &plugin_secret_changes,
                    detect_json_in_text_columns,
                    environment.take(),
                )
                .map(|connection| (connection, None, iam_inputs_changed));
            }
            params.mcp_approval_mode = params
                .mcp_approval_mode
                .or(existing.params.mcp_approval_mode)
                .flatten()
                .map(Some);
            params.mcp_skip_read_only_transaction = params
                .mcp_skip_read_only_transaction
                .or(existing.params.mcp_skip_read_only_transaction);
            params.normalize_saved_mcp_read_only_transaction();
            let environment = validate_environment(environment)?;
            params.connection_id = None;
            validate_credential_profile_reference(file, &id, &params)?;
            let old_target = serde_json::json!([
                existing.params.driver,
                existing.params.host,
                existing.params.port,
                existing.params.username,
                existing.params.database
            ]);
            let new_target = serde_json::json!([
                params.driver,
                params.host,
                params.port,
                params.username,
                params.database
            ]);
            if old_target != new_target {
                writes.delete(
                    runtime,
                    crate::plugins::extension_policy::secret_key(&existing.params.driver, &id),
                )?;
            }
            let plugin_secret_keys = persist_plugin_secrets(
                runtime,
                &id,
                Some((&existing.params.driver, &existing.plugin_secret_keys)),
                &mut params,
                &plugin_secret_changes,
                writes,
            )?;
            merge_and_persist_update_secrets(runtime, &id, &existing.params, &mut params, writes)?;
            clear_profile_owned_inline_password(&mut params);
            let connection = SavedConnection {
                id,
                name,
                params,
                plugin_secret_keys,
                group_id: existing.group_id,
                sort_order: existing.sort_order,
                detect_json_in_text_columns,
                appearance: existing.appearance,
                tag_ids: existing.tag_ids,
                environment,
                managed: existing.managed,
                managed_by: None,
            };
            let previous_database = existing.params.database;
            file.connections[index] = connection.clone();
            Ok((connection, Some(previous_database), iam_inputs_changed))
        },
    )?;
    if iam_inputs_changed {
        crate::rds_iam_auth::global_cache().remove_all_sessions(&connection.id);
    }
    if connection.is_managed() {
        // The source keeps the credentials just typed; the file never had them.
        crate::managed::notify_managed_change(
            runtime,
            connection.managed_by.as_deref(),
            crate::managed::ManagedKind::Connection,
            &connection.id,
            crate::managed::ManagedChange::Saved {
                secrets: typed_params
                    .as_ref()
                    .map(crate::managed::TypedSecrets::Connection),
            },
        );
        return Ok(redact_connection(connection));
    }
    if !connection.params.save_in_keychain.unwrap_or(false) {
        for suffix in [DB_SECRET_SUFFIX, SSH_SECRET_SUFFIX, SSH_PASSPHRASE_SUFFIX] {
            if suffix == DB_SECRET_SUFFIX && skip_connection_db_keychain_delete(&connection) {
                continue;
            }
            if let Err(error) = runtime
                .secrets
                .delete(&secret_account(&connection.id, suffix))
            {
                log::warn!("Failed to remove unused connection credential: {error}");
            }
        }
    }
    crate::credential_cache::invalidate_all_for_connection(&state.credential_cache, &connection.id);
    if let Some(database) = previous_database.and_then(|previous| {
        crate::models::single_db_before_multi_transition(&previous, &connection.params.database)
    }) {
        if let Err(error) = super::productivity::backfill_saved_queries_for_connection(
            runtime.paths.config_dir(),
            &connection.id,
            &database,
        ) {
            log::warn!("Failed to backfill saved query database: {error}");
        }
        if let Err(error) = super::productivity::backfill_query_history_for_connection(
            runtime.paths.config_dir(),
            &connection.id,
            &database,
        ) {
            log::warn!("Failed to backfill query history database: {error}");
        }
    }
    Ok(redact_connection(connection))
}

/// `update_connection` for a connection owned by a managed source.
///
/// None of the keychain reconciliation applies: the file gets the connection
/// without any secret (`write_connections_file` strips them) and the secrets
/// go to the source, which the caller notifies once the file is written.
#[allow(clippy::too_many_arguments)]
fn update_managed_connection(
    file: &mut ConnectionsFile,
    index: usize,
    existing: SavedConnection,
    name: String,
    mut params: ConnectionParams,
    plugin_secret_changes: &PluginSecretChanges,
    detect_json_in_text_columns: Option<bool>,
    environment: Option<String>,
) -> Result<SavedConnection, String> {
    if !plugin_secret_changes.is_empty() {
        return Err(
            "This connection is shared with your team, which cannot carry driver secrets."
                .to_string(),
        );
    }
    params.mcp_approval_mode = params
        .mcp_approval_mode
        .or(existing.params.mcp_approval_mode)
        .flatten()
        .map(Some);
    params.mcp_skip_read_only_transaction = params
        .mcp_skip_read_only_transaction
        .or(existing.params.mcp_skip_read_only_transaction);
    params.normalize_saved_mcp_read_only_transaction();
    params.connection_id = None;
    let connection = SavedConnection {
        id: existing.id,
        name,
        params,
        plugin_secret_keys: Vec::new(),
        group_id: existing.group_id,
        sort_order: existing.sort_order,
        detect_json_in_text_columns,
        appearance: existing.appearance,
        tag_ids: existing.tag_ids,
        environment: validate_environment(environment)?,
        managed: existing.managed,
        managed_by: existing.managed_by,
    };
    file.connections[index] = connection.clone();
    Ok(connection)
}

#[cfg_attr(not(test), allow(dead_code))]
fn delete_connection(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    id: &str,
) -> Result<(), String> {
    delete_connection_returning_removed(runtime, state, id).map(|_| ())
}

fn delete_connection_returning_removed(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    id: &str,
) -> Result<Option<SavedConnection>, String> {
    let removed = modify_connections_file(runtime, state, |file, _writes| {
        let removed = file
            .connections
            .iter()
            .find(|connection| connection.id == id)
            .cloned();
        file.connections.retain(|connection| connection.id != id);
        Ok(removed)
    })?;
    clean_up_deleted_connection(runtime, state, id, removed.as_ref());
    Ok(removed)
}

/// Removes what a deleted connection leaves outside the connections file. The
/// connection is already gone at this point, so failures are only logged.
fn clean_up_deleted_connection(
    runtime: &RuntimeContext,
    state: &ApplicationState,
    id: &str,
    removed: Option<&SavedConnection>,
) {
    if let Err(error) = delete_connection_secrets(runtime, id) {
        log::warn!("Failed to remove credentials of deleted connection {id}: {error}");
    }
    if let Some(removed) = removed {
        delete_plugin_secrets(runtime, removed);
        // Propagate the removal to the connection's source (the team share),
        // so it disappears there too instead of coming back on the next sync.
        crate::managed::notify_managed_change(
            runtime,
            removed.managed_by.as_deref(),
            crate::managed::ManagedKind::Connection,
            id,
            crate::managed::ManagedChange::Deleted,
        );
    }
    crate::credential_cache::invalidate_all_for_connection(&state.credential_cache, id);
    // A later disconnect cannot find the deleted connection to do this.
    crate::docker_relay::release_relays(id);
    crate::rds_iam_auth::global_cache().remove_all_sessions(id);
    if let Err(error) = crate::connection_appearance::cascade_delete_if_image(
        runtime.paths.data_dir(),
        removed.and_then(|connection| connection.appearance.as_ref()),
    ) {
        log::warn!("Failed to remove icon of deleted connection {id}: {error}");
    }
    if let Err(error) =
        super::productivity::remove_query_history_for_connection(runtime.paths.config_dir(), id)
    {
        log::warn!("Failed to remove query history of deleted connection {id}: {error}");
    }
    if let Err(error) = super::schema_notes::remove_for_connection(runtime.paths.config_dir(), id) {
        log::warn!("Failed to remove schema notes of deleted connection {id}: {error}");
    }
}

fn duplicate_connection(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    id: &str,
    allow_approval_override: bool,
) -> Result<SavedConnection, String> {
    let new_id = Uuid::new_v4().to_string();
    modify_connections_file(runtime, state, |file, writes| {
        let mut original = find_connection(file, id)?;
        original.params.normalize_saved_mcp_read_only_transaction();
        if !allow_approval_override
            && (original.params.mcp_approval_mode.flatten().is_some()
                || original.params.mcp_skip_read_only_transaction == Some(true))
        {
            return Err(DUPLICATE_APPROVAL_REQUIRES_ADMIN.into());
        }
        // A managed connection's credentials come from its source. The copy is
        // an ordinary local connection, so they go to its own keychain entries;
        // while the source is locked the duplicate is refused rather than
        // produced without credentials.
        let original_managed = original.is_managed();
        if original_managed {
            crate::managed::require_available(
                runtime,
                original.managed_by.as_deref(),
                crate::managed::ManagedKind::Connection,
            )?;
            crate::managed::resolve_connection_secrets(runtime, &mut original)?;
            let uri = original.params.connection_uri.take();
            original.params.connection_uri_in_keychain = uri.as_ref().map(|_| true);
            original.params.save_in_keychain = Some(true);
            for (suffix, value) in [
                (DB_SECRET_SUFFIX, original.params.password.take()),
                (SSH_SECRET_SUFFIX, original.params.ssh_password.take()),
                (
                    SSH_PASSPHRASE_SUFFIX,
                    original.params.ssh_key_passphrase.take(),
                ),
                (CONNECTION_URI_SUFFIX, uri),
            ] {
                if let Some(value) = value.filter(|value| !value.is_empty()) {
                    writes.set(runtime, secret_account(&new_id, suffix), &value)?;
                }
            }
        }
        for suffix in [
            DB_SECRET_SUFFIX,
            SSH_SECRET_SUFFIX,
            SSH_PASSPHRASE_SUFFIX,
            CONNECTION_URI_SUFFIX,
        ] {
            let should_copy = if original_managed {
                false
            } else if suffix == CONNECTION_URI_SUFFIX {
                original.params.connection_uri_in_keychain.unwrap_or(false)
            } else if suffix == DB_SECRET_SUFFIX && original.params.use_iam_auth.unwrap_or(false) {
                false
            } else {
                original.params.save_in_keychain.unwrap_or(false)
            };
            if !should_copy {
                continue;
            }
            if let Some(secret) = runtime.secrets.get(&secret_account(id, suffix))? {
                writes.set(runtime, secret_account(&new_id, suffix), &secret)?;
            } else if suffix == CONNECTION_URI_SUFFIX {
                original.params.connection_uri_in_keychain = None;
            }
        }
        // A secret that can no longer be read is not copied, and the
        // duplicate does not list it.
        let plugin_secrets = load_plugin_secrets(runtime, &original);
        for (key, value) in &plugin_secrets {
            writes.set(
                runtime,
                plugin_secret_account(&new_id, &original.params.driver, key),
                value,
            )?;
        }
        let mut plugin_secret_keys: Vec<String> = plugin_secrets.into_keys().collect();
        plugin_secret_keys.sort();
        let appearance = duplicate_appearance(runtime.paths.data_dir(), &original, &new_id);
        let duplicate = SavedConnection {
            id: new_id,
            name: format!("{} (Copy)", original.name),
            params: original.params,
            plugin_secret_keys,
            group_id: original.group_id,
            sort_order: None,
            detect_json_in_text_columns: original.detect_json_in_text_columns,
            appearance,
            tag_ids: original.tag_ids,
            environment: validate_environment(original.environment).unwrap_or(None),
            managed: false,
            managed_by: None,
        };
        file.connections.push(duplicate.clone());
        Ok(redact_connection(duplicate))
    })
}

fn set_connection_appearance(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    id: &str,
    appearance: Option<ConnectionAppearance>,
) -> Result<(), String> {
    let managed_by = modify_connections_file(runtime, state, |file, _writes| {
        let connection = file
            .connections
            .iter_mut()
            .find(|connection| connection.id == id)
            .ok_or_else(|| "Connection not found".to_string())?;
        connection.appearance = appearance;
        Ok(connection.managed_by.clone())
    })?;
    // A source may share the look of a connection (the team share does), so
    // it hears about this as soon as it is saved.
    notify_metadata_change(runtime, managed_by.as_deref(), id);
    Ok(())
}

/// Tell the source of a managed connection that something other than its
/// credentials changed (look, tags, group). No-op for a local connection.
fn notify_metadata_change(runtime: &RuntimeContext, managed_by: Option<&str>, id: &str) {
    crate::managed::notify_managed_change(
        runtime,
        managed_by,
        crate::managed::ManagedKind::Connection,
        id,
        crate::managed::ManagedChange::Saved { secrets: None },
    );
}

fn create_connection_tag(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    name: String,
    color: String,
) -> Result<crate::models::ConnectionTag, String> {
    modify_connections_file(runtime, state, |file, _writes| {
        crate::connection_tags::create_tag_impl(file, &name, &color)
    })
}

fn update_connection_tag(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    id: &str,
    name: String,
    color: String,
) -> Result<(), String> {
    modify_connections_file(runtime, state, |file, _writes| {
        crate::connection_tags::update_tag_impl(file, id, &name, &color)
    })
}

fn delete_connection_tag(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    id: &str,
) -> Result<(), String> {
    modify_connections_file(runtime, state, |file, _writes| {
        crate::connection_tags::delete_tag_impl(file, id)
    })
}

fn set_connection_tags(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    connection_id: &str,
    tag_ids: Vec<String>,
) -> Result<(), String> {
    let managed_by = modify_connections_file(runtime, state, |file, _writes| {
        crate::connection_tags::set_connection_tags_impl(file, connection_id, &tag_ids)?;
        Ok(crate::managed::connection_manager(file, connection_id))
    })?;
    notify_metadata_change(runtime, managed_by.as_deref(), connection_id);
    Ok(())
}

fn duplicate_appearance(
    data_dir: &Path,
    original: &SavedConnection,
    new_id: &str,
) -> Option<ConnectionAppearance> {
    let mut appearance = original.appearance.clone()?;
    if let Some(crate::models::IconOverride::Image { path }) = appearance.icon.clone() {
        match crate::connection_appearance::copy_icon_for_duplicate(data_dir, &path, new_id) {
            Ok(path) => appearance.icon = Some(crate::models::IconOverride::Image { path }),
            Err(_) => appearance.icon = None,
        }
    }
    (appearance.icon.is_some() || appearance.accent_color.is_some()).then_some(appearance)
}

fn create_group(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    name: String,
    parent_id: Option<String>,
) -> Result<ConnectionGroup, String> {
    modify_connections_file(runtime, state, |file, _writes| {
        validate_parent(file, parent_id.as_deref())?;
        let sort_order = next_group_order(file, &parent_id);
        let group = ConnectionGroup {
            id: Uuid::new_v4().to_string(),
            name,
            collapsed: false,
            sort_order,
            parent_id,
        };
        file.groups.push(group.clone());
        Ok(group)
    })
}

fn create_group_path(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    path: &str,
    parent_id: Option<String>,
) -> Result<ConnectionGroup, String> {
    modify_connections_file(runtime, state, |file, _writes| {
        validate_parent(file, parent_id.as_deref())?;
        let segments = crate::commands::parse_group_path(path)?;
        let mut current_parent = parent_id;
        let mut last = None;
        for name in segments {
            if let Some(existing) =
                crate::commands::find_child_group(&file.groups, &name, &current_parent).cloned()
            {
                current_parent = Some(existing.id.clone());
                last = Some(existing);
                continue;
            }
            let group = ConnectionGroup {
                id: Uuid::new_v4().to_string(),
                name,
                collapsed: false,
                sort_order: next_group_order(file, &current_parent),
                parent_id: current_parent,
            };
            current_parent = Some(group.id.clone());
            last = Some(group.clone());
            file.groups.push(group);
        }
        last.ok_or_else(|| "Group path resolved to an empty hierarchy".to_string())
    })
}

fn validate_parent(file: &ConnectionsFile, parent_id: Option<&str>) -> Result<(), String> {
    if let Some(parent_id) = parent_id {
        if !file.groups.iter().any(|group| group.id == parent_id) {
            return Err(format!("Parent group with ID {parent_id} not found"));
        }
    }
    Ok(())
}

fn next_group_order(file: &ConnectionsFile, parent_id: &Option<String>) -> i32 {
    file.groups
        .iter()
        .filter(|group| group.parent_id == *parent_id)
        .map(|group| group.sort_order)
        .max()
        .unwrap_or(-1)
        + 1
}

fn update_group(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    id: &str,
    name: Option<String>,
    collapsed: Option<bool>,
    sort_order: Option<i32>,
) -> Result<ConnectionGroup, String> {
    modify_connections_file(runtime, state, |file, _writes| {
        let group = file
            .groups
            .iter_mut()
            .find(|group| group.id == id)
            .ok_or_else(|| format!("Group with ID {id} not found"))?;
        if let Some(name) = name {
            group.name = name;
        }
        if let Some(collapsed) = collapsed {
            group.collapsed = collapsed;
        }
        if let Some(sort_order) = sort_order {
            group.sort_order = sort_order;
        }
        Ok(group.clone())
    })
}

fn move_group(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    id: &str,
    parent_id: Option<String>,
) -> Result<ConnectionGroup, String> {
    modify_connections_file(runtime, state, |file, _writes| {
        if !file.groups.iter().any(|group| group.id == id) {
            return Err(format!("Group with ID {id} not found"));
        }
        validate_parent(file, parent_id.as_deref())?;
        crate::commands::reject_if_would_create_cycle(&file.groups, id, parent_id.as_deref())?;
        let group = file
            .groups
            .iter_mut()
            .find(|group| group.id == id)
            .expect("group existence checked above");
        group.parent_id = parent_id;
        Ok(group.clone())
    })
}

fn delete_group_returning_removed(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    id: &str,
) -> Result<Vec<SavedConnection>, String> {
    let removed = modify_connections_file(runtime, state, |file, _writes| {
        if !file.groups.iter().any(|group| group.id == id) {
            return Err(format!("Group with ID {id} not found"));
        }
        let deleted = crate::models::collect_group_subtree(&file.groups, id);
        file.groups.retain(|group| !deleted.contains(&group.id));
        let (removed, kept): (Vec<_>, Vec<_>) = std::mem::take(&mut file.connections)
            .into_iter()
            .partition(|connection| {
                connection
                    .group_id
                    .as_ref()
                    .is_some_and(|group_id| deleted.contains(group_id))
            });
        file.connections = kept;
        Ok(removed)
    })?;
    for connection in &removed {
        clean_up_deleted_connection(runtime, state, &connection.id, Some(connection));
    }
    Ok(removed)
}

/// Closes auto-IAM pools without blocking indefinitely on pinned transactions.
/// The pools leave the pool registry immediately and finish draining in the
/// background if any connection is still checked out.
async fn close_iam_pools_bounded(driver: &str, connection_id: &str) {
    crate::pool_manager::close_pools_for_connection_id_within(
        driver,
        connection_id,
        crate::application::connection_lifecycle::POOL_CLOSE_TIMEOUT,
    )
    .await;
}

fn move_connection(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    connection_id: &str,
    group_id: Option<String>,
    sort_order: Option<i32>,
) -> Result<SavedConnection, String> {
    modify_connections_file(runtime, state, |file, _writes| {
        validate_parent(file, group_id.as_deref())?;
        let connection = file
            .connections
            .iter_mut()
            .find(|connection| connection.id == connection_id)
            .ok_or_else(|| format!("Connection with ID {connection_id} not found"))?;
        connection.group_id = group_id;
        if let Some(sort_order) = sort_order {
            connection.sort_order = Some(sort_order);
        }
        Ok(connection.clone())
    })
    .map(|connection| {
        // Moving a managed connection can change what its source holds: the
        // team share pulls the new group in and drops the old one once empty.
        notify_metadata_change(runtime, connection.managed_by.as_deref(), connection_id);
        redact_connection(connection)
    })
}

fn reorder_groups(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    orders: Vec<(String, i32)>,
) -> Result<(), String> {
    modify_connections_file(runtime, state, |file, _writes| {
        for (id, order) in orders {
            if let Some(group) = file.groups.iter_mut().find(|group| group.id == id) {
                group.sort_order = order;
            }
        }
        Ok(())
    })
}

fn reorder_connections(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    orders: Vec<(String, i32)>,
) -> Result<(), String> {
    modify_connections_file(runtime, state, |file, _writes| {
        for (id, order) in orders {
            if let Some(connection) = file
                .connections
                .iter_mut()
                .find(|connection| connection.id == id)
            {
                connection.sort_order = Some(order);
            }
        }
        Ok(())
    })
}

async fn active_connections(state: &ApplicationState, session_id: Option<Uuid>) -> Vec<String> {
    let Some(session_id) = session_id else {
        return crate::health_check::active_connections().await;
    };
    state
        .web_active_connections
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .get(&session_id)
        .map(|connections| connections.iter().cloned().collect())
        .unwrap_or_default()
}

pub async fn register_active_connection(
    runtime: &RuntimeContext,
    state: Option<&ApplicationState>,
    session_id: Option<Uuid>,
    connection_id: String,
) {
    if let (Some(state), Some(session_id)) = (state, session_id) {
        if let Some(tenant_id) = crate::application::access_control::current_tenant_cache_scope() {
            state
                .web_session_tenants
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .insert(session_id, tenant_id);
        }
        state
            .web_active_connections
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .entry(session_id)
            .or_default()
            .insert(connection_id.clone());
    }
    crate::health_check::register_connection(connection_id).await;
    emit_active_connections(runtime, state, session_id).await;
}

async fn emit_active_connections(
    runtime: &RuntimeContext,
    state: Option<&ApplicationState>,
    session_id: Option<Uuid>,
) {
    let active = if let (Some(state), Some(session_id)) = (state, session_id) {
        active_connections(state, Some(session_id)).await
    } else {
        crate::health_check::active_connections().await
    };
    let payload = serde_json::to_value(active).unwrap_or(Value::Null);
    let _ = if let Some(session_id) = session_id {
        runtime
            .events
            .emit_to(session_id, "connections:active-changed", payload)
    } else {
        runtime.events.emit("connections:active-changed", payload)
    };
}

pub async fn disconnect_connection(
    runtime: &RuntimeContext,
    state: Option<&ApplicationState>,
    session_id: Option<Uuid>,
    connection_id: &str,
) -> Result<(), String> {
    crate::rds_iam_auth::global_cache().remove(session_id, connection_id);
    super::query_sessions::release_connection(runtime, session_id, connection_id).await;
    super::routine_debug::release(session_id, Some(connection_id)).await;
    let tenant_scope = crate::application::access_control::current_tenant_cache_scope();
    let (still_owned_anywhere, still_owned_in_tenant) =
        if let (Some(state), Some(session_id)) = (state, session_id) {
            let mut sessions = state
                .web_active_connections
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            if let Some(connections) = sessions.get_mut(&session_id) {
                connections.remove(connection_id);
                if connections.is_empty() {
                    sessions.remove(&session_id);
                }
            }
            let anywhere = sessions
                .iter()
                .any(|(_, connections)| connections.contains(connection_id));
            let in_tenant = if let Some(ref tenant_id) = tenant_scope {
                let session_tenants = state
                    .web_session_tenants
                    .lock()
                    .unwrap_or_else(|error| error.into_inner());
                sessions.iter().any(|(other_sid, connections)| {
                    connections.contains(connection_id)
                        && session_tenants.get(other_sid).map(String::as_str)
                            == Some(tenant_id.as_str())
                })
            } else {
                anywhere
            };
            (anywhere, in_tenant)
        } else {
            (false, false)
        };

    if let Some(tenant_id) = tenant_scope {
        // In `--access-scope tenant`, disconnect only tears down this tenant's
        // partitioned caches and pools so another tenant using the same
        // connection is never disrupted.
        if !still_owned_in_tenant {
            super::missing_database::clear_live_selection_for_tenant(
                runtime,
                &tenant_id,
                connection_id,
            );
            if let Ok(saved) = find_connection(&load_file(runtime)?, connection_id) {
                if let Some(driver) =
                    crate::drivers::registry::get_driver(&saved.params.driver).await
                {
                    driver
                        .invalidate_tenant_connection_metadata(&tenant_id, Some(connection_id))
                        .await;
                }
                crate::pool_manager::close_pools_for_tenant_connection(
                    &saved.params.driver,
                    &tenant_id,
                    connection_id,
                )
                .await;
            }
        }
        if !still_owned_anywhere {
            crate::health_check::unregister_connection(connection_id).await;
            crate::docker_relay::release_relays(connection_id);
        }
    } else if !still_owned_anywhere {
        super::missing_database::clear_live_selection(runtime, connection_id);
        crate::health_check::unregister_connection(connection_id).await;
        if let Ok(saved) = find_connection(&load_file(runtime)?, connection_id) {
            if let Some(driver) = crate::drivers::registry::get_driver(&saved.params.driver).await {
                driver
                    .invalidate_connection_metadata(Some(connection_id))
                    .await;
            }
        }
        let saved = find_connection(&load_file(runtime)?, connection_id)?;
        crate::pool_manager::close_pools_for_connection_id(&saved.params.driver, connection_id)
            .await;
        crate::docker_relay::release_relays(connection_id);
    }
    emit_active_connections(runtime, state, session_id).await;
    Ok(())
}

/// Completes the connection form of the modal with what it omits: the saved
/// connection's secrets and the plugin secret changes. An id without a saved
/// connection is used as an ad-hoc connection.
fn prepare_connection_request(
    runtime: &RuntimeContext,
    request: &mut TestConnectionRequest,
) -> Result<(), String> {
    super::read_only::prepare_params(&mut request.params);
    let iam_auth = request.params.use_iam_auth.unwrap_or(false);
    let mut stored_plugin_secrets = std::collections::HashMap::new();
    let file = load_file(runtime)?;
    let saved = match request.connection_id.as_deref() {
        Some(connection_id) => find_connection(&file, connection_id).ok(),
        None => None,
    };
    if let Some(saved) = saved {
        // Stored plugin secrets apply only while the driver is unchanged, and
        // only for keys the pending modal changes do not set or clear.
        if saved.params.driver == request.params.driver {
            stored_plugin_secrets = load_plugin_secrets(runtime, &saved);
            stored_plugin_secrets.retain(|key, _| !request.plugin_secret_changes.contains_key(key));
        }
        if request.params.credential_profile_id.is_none()
            && request.params.password.as_deref().is_none_or(str::is_empty)
            && !iam_auth
        {
            request.params.password = saved.params.password;
        }
        restore_secrets_for_connect(runtime, &saved.id, &mut request.params)?;
    }
    // A profile selected in the modal (saved or not) owns the login; resolve it
    // after the saved connection's secrets so it always wins.
    apply_credential_profile(runtime, &file, &mut request.params)?;
    crate::plugin_secrets::apply_runtime_changes(
        &mut request.params,
        stored_plugin_secrets,
        &request.plugin_secret_changes,
    )?;
    // When auto-generation is enabled, the RDS token is minted asynchronously
    // after `prepare_connection_request` returns; manual IAM connections must
    // already carry a token here.
    if !crate::rds_iam_auth::is_auto_generate_enabled(&request.params) {
        require_iam_token(iam_auth, request.params.password.as_deref())?;
    }
    Ok(())
}

async fn list_databases(
    runtime: &RuntimeContext,
    session_id: Option<Uuid>,
    mut request: TestConnectionRequest,
) -> Result<Vec<String>, String> {
    prepare_connection_request(runtime, &mut request)?;
    if crate::rds_iam_auth::is_auto_generate_enabled(&request.params) {
        let display_name = connection_display_name(runtime, &request, None);
        // Reuse (or silently refresh) the active session token when listing
        // databases for a saved connection whose IAM inputs have not changed,
        // avoiding an unnecessary MFA prompt when opening/editing the modal.
        let can_reuse_active = request.connection_id.as_deref().and_then(|conn_id| {
            let saved = find_connection(&load_file(runtime).ok()?, conn_id).ok()?;
            if crate::rds_iam_auth::iam_token_inputs_changed(&saved.params, &request.params) {
                return None;
            }
            match crate::rds_iam_auth::global_cache().lookup(session_id, conn_id) {
                crate::rds_iam_auth::TokenLookup::Missing => None,
                _ => Some(conn_id.to_string()),
            }
        });
        if let Some(conn_id) = can_reuse_active {
            let runtime_for_token = runtime.clone();
            let mut params_for_token = request.params.clone();
            let name = display_name.clone();
            request.params =
                crate::application::access_control::spawn_blocking_in_tenant_scope(move || {
                    crate::rds_iam_auth::apply_active_session_token(
                        &runtime_for_token,
                        session_id,
                        &conn_id,
                        &name,
                        &mut params_for_token,
                        true,
                    )?;
                    Ok::<_, String>(params_for_token)
                })
                .await
                .map_err(|error| error.to_string())??;
        } else {
            let runtime_for_token = runtime.clone();
            let params_for_token = request.params.clone();
            let token = tokio::task::spawn_blocking(move || {
                crate::rds_iam_auth::refresh_token_with_silent_first(
                    &runtime_for_token,
                    session_id,
                    &display_name,
                    &params_for_token,
                    true,
                )
            })
            .await
            .map_err(|error| error.to_string())??;
            request.params.password = Some(token);
        }
    }
    let mut expanded =
        crate::application::tunnels::expand_connection_params(runtime, &request.params)?;
    expanded.connection_id = request.connection_id;
    let runtime_for_tunnel = runtime.clone();
    // The lease is held until the listing is done, so a Docker relay whose
    // saved connections all disconnected stops once it returns.
    let (resolved, _relay_lease) = tokio::task::spawn_blocking(move || {
        crate::application::tunnels::resolve_connection_params_with_lease(
            &runtime_for_tunnel,
            &expanded,
            session_id,
        )
    })
    .await
    .map_err(|error| error.to_string())??;
    let driver = crate::drivers::registry::get_driver(&resolved.driver)
        .await
        .ok_or_else(|| format!("Driver not found: {}", resolved.driver))?;
    driver.get_databases(&resolved).await
}

async fn open_saved_connection(
    runtime: &RuntimeContext,
    session_id: Option<Uuid>,
    connection_id: String,
) -> Result<String, String> {
    // Capture the cache eviction epoch BEFORE reading the saved settings so a
    // concurrent update/delete/disconnect during this open rejects publishing
    // a token generated from stale IAM parameters.
    let iam_cache_epoch = crate::rds_iam_auth::global_cache().epoch(session_id, &connection_id);
    let saved = find_connection(&load_file(runtime)?, &connection_id)?;
    let saved_name = saved.name.clone();
    test_connection_inner(
        runtime,
        session_id,
        TestConnectionRequest {
            params: saved.params,
            connection_id: Some(connection_id),
            plugin_secret_changes: std::collections::HashMap::new(),
            progress_id: None,
        },
        Some(&saved_name),
        Some(iam_cache_epoch),
    )
    .await
}

fn connection_display_name(
    runtime: &RuntimeContext,
    request: &TestConnectionRequest,
    explicit_name: Option<&str>,
) -> String {
    if let Some(name) = explicit_name.map(str::trim).filter(|n| !n.is_empty()) {
        return name.to_string();
    }
    if let Some(id) = request.connection_id.as_deref() {
        if let Ok(file) = load_file(runtime) {
            if let Ok(saved) = find_connection(&file, id) {
                if !saved.name.trim().is_empty() {
                    return saved.name;
                }
            }
        }
    }
    request
        .params
        .host
        .as_deref()
        .map(str::trim)
        .filter(|h| !h.is_empty())
        .unwrap_or("AWS RDS")
        .to_string()
}

async fn test_connection(
    runtime: &RuntimeContext,
    session_id: Option<Uuid>,
    request: TestConnectionRequest,
) -> Result<String, String> {
    test_connection_inner(runtime, session_id, request, None, None).await
}

async fn test_connection_inner(
    runtime: &RuntimeContext,
    session_id: Option<Uuid>,
    mut request: TestConnectionRequest,
    explicit_name: Option<&str>,
    iam_cache_epoch: Option<u64>,
) -> Result<String, String> {
    let progress_id = request.progress_id.clone();
    prepare_connection_request(runtime, &mut request).map_err(|error| {
        emit_test_failure(
            runtime,
            session_id,
            progress_id.as_deref(),
            "resolve",
            error,
        )
    })?;

    let generated_iam_token = if crate::rds_iam_auth::is_auto_generate_enabled(&request.params) {
        let display_name = connection_display_name(runtime, &request, explicit_name);
        emit_test_progress(
            runtime,
            session_id,
            progress_id.as_deref(),
            "iamToken",
            "start",
            request.params.iam_aws_profile.clone(),
        );
        let token = crate::rds_iam_auth::resolve_fresh_token(
            runtime,
            session_id,
            &display_name,
            &request.params,
        )
        .await
        .map_err(|error| {
            emit_test_failure(
                runtime,
                session_id,
                progress_id.as_deref(),
                "iamToken",
                error,
            )
        })?;
        request.params.password = Some(token.clone());
        emit_test_progress(
            runtime,
            session_id,
            progress_id.as_deref(),
            "iamToken",
            "ok",
            None,
        );
        Some(token)
    } else {
        None
    };

    let expanded = crate::application::tunnels::expand_connection_params(runtime, &request.params)
        .map_err(|error| {
            emit_test_failure(
                runtime,
                session_id,
                progress_id.as_deref(),
                "resolve",
                error,
            )
        })?;
    let tunnel_step = if expanded.ssh_enabled.unwrap_or(false) {
        Some("sshTunnel")
    } else if expanded.k8s_enabled.unwrap_or(false) {
        Some("k8sForward")
    } else if expanded.ssm_enabled.unwrap_or(false) {
        Some("ssmForward")
    } else {
        None
    };
    if let Some(step) = tunnel_step {
        emit_test_progress(
            runtime,
            session_id,
            progress_id.as_deref(),
            step,
            "start",
            if step == "sshTunnel" {
                Some(format!(
                    "{}@{}:{}",
                    expanded.ssh_user.as_deref().unwrap_or("?"),
                    expanded.ssh_host.as_deref().unwrap_or("?"),
                    expanded.ssh_port.unwrap_or(22),
                ))
            } else if step == "ssmForward" {
                expanded.ssm_target.clone()
            } else {
                expanded.k8s_resource_name.clone()
            },
        );
    }

    let runtime_for_tunnel = runtime.clone();
    let mut expanded_for_tunnel = expanded.clone();
    // Per-connection proxy overrides are keyed by id, so set it before resolving.
    if let Some(connection_id) = request.connection_id.as_deref() {
        expanded_for_tunnel.connection_id = Some(connection_id.to_string());
    }
    // The lease is held to the end, so disconnecting a saved connection that
    // shares the Docker relay does not stop it under the test.
    let (mut resolved, _relay_lease) = tokio::task::spawn_blocking(move || {
        crate::application::tunnels::resolve_connection_params_with_lease(
            &runtime_for_tunnel,
            &expanded_for_tunnel,
            session_id,
        )
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| {
        emit_test_failure(
            runtime,
            session_id,
            progress_id.as_deref(),
            tunnel_step.unwrap_or("resolve"),
            error,
        )
    })?;
    if let Some(step) = tunnel_step {
        emit_test_progress(
            runtime,
            session_id,
            progress_id.as_deref(),
            step,
            "ok",
            tunnel_endpoint_detail(&resolved),
        );
    }

    let driver = crate::drivers::registry::get_driver(&resolved.driver)
        .await
        .ok_or_else(|| {
            emit_test_failure(
                runtime,
                session_id,
                progress_id.as_deref(),
                "resolve",
                format!("Driver not found: {}", resolved.driver),
            )
        })?;
    let db_target = match (expanded.host.as_deref(), expanded.port) {
        (Some(host), Some(port)) => display_host_port(host, port),
        (Some(host), None) => host.to_string(),
        _ => expanded.database.to_string(),
    };
    emit_test_progress(
        runtime,
        session_id,
        progress_id.as_deref(),
        "dbConnect",
        "start",
        Some(db_target),
    );
    let capabilities = &driver.manifest().capabilities;
    super::read_only::validate_support(&resolved, capabilities)?;
    if capabilities.file_based
        && crate::fs_path::requires_existing_database_file(
            capabilities.in_memory,
            resolved.database.primary(),
        )
    {
        let path = if resolved.driver == "sqlite" {
            crate::sqlite_database::expand_sqlite_filename(resolved.database.primary())
        } else {
            PathBuf::from(resolved.database.primary())
        };
        if !path.exists() {
            return Err(emit_test_failure(
                runtime,
                session_id,
                progress_id.as_deref(),
                "dbConnect",
                format!("Database file not found: {}", resolved.database),
            ));
        }
    }
    // With no password the PostgreSQL client reports "invalid configuration"
    // when challenged. An empty password lets the server report authentication
    // failure while trust connections still succeed. Never persist this probe.
    if resolved.password.is_none()
        && resolved.unix_socket_path.is_none()
        && resolved.connection_uri.is_none()
        && capabilities.sql_dialect == Some(crate::drivers::driver_trait::SqlDialect::Postgres)
    {
        resolved.password = Some(String::new());
    }
    // A reused tunnel may hold the failure of an earlier attempt; snapshot the
    // current sequence so only a failure recorded during this probe explains it
    // without erasing a pending error for a concurrent dial.
    let forward_error_cursor = resolved
        .port
        .filter(|_| tunnel_step.is_some() && resolved.socks5_proxy_port.is_none())
        .map(|port| (port, crate::ssh_tunnel::current_forward_error_seq(port)));
    driver.test_connection(&resolved).await.map_err(|error| {
        // Through an SSH tunnel the client only sees its socket close; the
        // tunnel knows why. A SOCKS5 tunnel reports it to the client itself.
        let error = match forward_error_cursor.and_then(|(port, after_seq)| {
            crate::ssh_tunnel::read_forward_error_since(port, after_seq)
        }) {
            Some(reason) => format!("{reason}\n{error}"),
            None => error,
        };
        emit_test_failure(
            runtime,
            session_id,
            progress_id.as_deref(),
            "dbConnect",
            error,
        )
    })?;
    if let (Some(conn_id), Some(token), Some(epoch)) = (
        resolved.connection_id.as_deref(),
        generated_iam_token,
        iam_cache_epoch,
    ) {
        match crate::rds_iam_auth::global_cache().set_if_epoch(
            session_id,
            conn_id,
            epoch,
            token.clone(),
        ) {
            crate::rds_iam_auth::PublishOutcome::Published { displaced_token } => {
                if let Some(old_token) = displaced_token.filter(|old| old != &token) {
                    let conn_id = conn_id.to_string();
                    let tenant_hash =
                        crate::application::access_control::current_tenant_cache_scope().map(
                            |tenant_id| {
                                crate::application::access_control::tenant_scope_hash(&tenant_id)
                            },
                        );
                    crate::async_rt::spawn(async move {
                        crate::pool_manager::close_mysql_pools_for_iam_token(
                            &conn_id,
                            &old_token,
                            tenant_hash.as_deref(),
                        )
                        .await;
                    });
                }
            }
            crate::rds_iam_auth::PublishOutcome::Rejected => {
                return Err(
                    "Connection changed or disconnected while authenticating. Reconnect to try again."
                        .to_string(),
                );
            }
        }
    }
    if let Some(tenant_id) = crate::application::access_control::current_tenant_cache_scope() {
        driver
            .invalidate_tenant_connection_metadata(&tenant_id, resolved.connection_id.as_deref())
            .await;
    } else {
        driver
            .invalidate_connection_metadata(resolved.connection_id.as_deref())
            .await;
    }
    emit_test_progress(
        runtime,
        session_id,
        progress_id.as_deref(),
        "dbConnect",
        "ok",
        None,
    );
    Ok("Connection successful!".to_string())
}

/// Local endpoint the test log reports once a tunnel is up. A SOCKS5 tunnel
/// leaves `host`/`port` on the database, so it reports the proxy listener.
fn tunnel_endpoint_detail(resolved: &ConnectionParams) -> Option<String> {
    match (&resolved.socks5_proxy_host, resolved.socks5_proxy_port) {
        (Some(host), Some(port)) => Some(format!("SOCKS5 {host}:{port}")),
        _ => resolved.port.map(|port| format!("127.0.0.1:{port}")),
    }
}

/// `host:port` for the connection test log. A host that is a URL
/// (`ws://127.0.0.1:8010`) or already names a port (`db:5433`, `[::1]:5433`)
/// is shown as typed, and a bare IPv6 address is bracketed so its colons stay
/// apart from the port. Matches `formatHostPort` in the web UI.
fn display_host_port(host: &str, port: u16) -> String {
    if has_url_scheme(host) || names_port(host) {
        host.to_string()
    } else if !host.starts_with('[') && host.matches(':').count() > 1 {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

fn has_url_scheme(host: &str) -> bool {
    host.split_once("://").is_some_and(|(scheme, _)| {
        let mut chars = scheme.chars();
        chars.next().is_some_and(|c| c.is_ascii_alphabetic())
            && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
    })
}

/// `name:port` or `[ipv6]:port`.
fn names_port(host: &str) -> bool {
    let Some((name, port)) = host.rsplit_once(':') else {
        return false;
    };
    let is_port = !port.is_empty() && port.bytes().all(|byte| byte.is_ascii_digit());
    let is_name = match name.strip_prefix('[') {
        Some(bracketed) => bracketed
            .strip_suffix(']')
            .is_some_and(|address| !address.contains(']')),
        None => !name.is_empty() && !name.contains([':', '[', ']']),
    };
    is_port && is_name
}

fn emit_test_progress(
    runtime: &RuntimeContext,
    session_id: Option<Uuid>,
    progress_id: Option<&str>,
    step: &str,
    status: &str,
    detail: Option<String>,
) {
    let Some(id) = progress_id else {
        return;
    };
    let payload = serde_json::json!({
        "id": id,
        "step": step,
        "status": status,
        "detail": detail,
    });
    let _ = match session_id {
        Some(session_id) => runtime
            .events
            .emit_to(session_id, "connection-test-progress", payload),
        None => runtime.events.emit("connection-test-progress", payload),
    };
}

fn emit_test_failure(
    runtime: &RuntimeContext,
    session_id: Option<Uuid>,
    progress_id: Option<&str>,
    step: &str,
    error: String,
) -> String {
    emit_test_progress(
        runtime,
        session_id,
        progress_id,
        step,
        "error",
        Some(error.clone()),
    );
    error
}

fn upload_directory(data_dir: &Path, session_id: Uuid) -> PathBuf {
    data_dir
        .join("web-uploads")
        .join("connection-icons")
        .join(session_id.to_string())
}

fn consume_icon_upload(
    runtime: &RuntimeContext,
    session_id: Uuid,
    token: &str,
) -> Result<PathBuf, String> {
    let token = Uuid::parse_str(token).map_err(|_| "Invalid icon upload token".to_string())?;
    let path = upload_directory(runtime.paths.data_dir(), session_id).join(token.to_string());
    let metadata = fs::metadata(&path).map_err(|_| "Icon upload token not found".to_string())?;
    let modified = metadata.modified().map_err(|error| error.to_string())?;
    let age = SystemTime::now()
        .duration_since(modified)
        .unwrap_or(Duration::ZERO);
    if age > ICON_UPLOAD_TTL {
        let _ = fs::remove_file(&path);
        return Err("Icon upload token expired".to_string());
    }
    if !metadata.is_file() {
        return Err("Icon upload token is invalid".to_string());
    }
    Ok(path)
}

fn delete_icon(data_dir: &Path, relative_path: &str) -> Result<(), String> {
    let path = match resolve_icon_asset(data_dir, relative_path) {
        Ok(path) => path,
        Err(error) if error == "Connection icon not found" => return Ok(()),
        Err(error) => return Err(error),
    };
    fs::remove_file(path).map_err(|error| error.to_string())
}

fn json(value: impl Serialize) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|error| error.to_string())
}

#[cfg(test)]
pub(crate) mod connections_file_read_hooks {
    use std::cell::RefCell;
    use std::path::{Path, PathBuf};

    thread_local! {
        static AFTER_READ_HOOK: RefCell<Option<Box<dyn FnOnce() + Send>>> = const { RefCell::new(None) };
    }
    pub fn arm_after_connections_read_hook(hook: Box<dyn FnOnce() + Send>) {
        AFTER_READ_HOOK.with(|slot| {
            *slot.borrow_mut() = Some(hook);
        });
    }

    pub(crate) fn fire_after_connections_read_hook() {
        AFTER_READ_HOOK.with(|slot| {
            if let Some(hook) = slot.borrow_mut().take() {
                hook();
            }
        });
    }

    static FAIL_WRITES: std::sync::Mutex<Vec<PathBuf>> = std::sync::Mutex::new(Vec::new());

    pub fn fail_next_write(path: &Path) {
        FAIL_WRITES
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .push(path.to_path_buf());
    }

    pub(crate) fn take_write_failure(path: &Path) -> bool {
        let mut pending = FAIL_WRITES
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if let Some(index) = pending.iter().position(|item| item == path) {
            pending.remove(index);
            true
        } else {
            false
        }
    }
}

#[cfg(test)]
#[path = "connections_tests.rs"]
mod tests;

pub(super) fn database_selection_from_names(
    mut databases: Vec<String>,
    is_schema_based: bool,
) -> DatabaseSelection {
    if databases.len() == 1 && !is_schema_based {
        DatabaseSelection::Single(databases.remove(0))
    } else {
        DatabaseSelection::Multiple(databases)
    }
}

pub(super) async fn schema_based_driver(
    runtime: &RuntimeContext,
    connection_id: &str,
) -> Result<bool, String> {
    let driver = find_connection(&load_connections_snapshot(runtime)?, connection_id)?
        .params
        .driver;
    Ok(crate::drivers::registry::get_driver(&driver)
        .await
        .map(|driver| driver.manifest().capabilities.schemas)
        .unwrap_or(false))
}

/// Result of removing one database from the selection stored in the file.
#[derive(Debug)]
pub(crate) enum RemovedDatabase {
    /// The name was removed from the selection that was stored at write time.
    Applied {
        removed_was_primary: bool,
        persisted: bool,
        error: Option<String>,
    },
    /// The stored selection no longer contains the name.
    AlreadyAbsent,
    /// Removing it left nothing. The saved record was not rewritten.
    Emptied,
}

const SELECTION_UNCHANGED: &str = "selected database was not changed";

/// Remove `missing` from the selection inside the connections-file lock.
///
/// The name is taken off the list read under that lock, not off a list
/// computed earlier. Two concurrent drops therefore cannot write back a
/// snapshot that still contains the other dropped database. When a previous
/// prune failed to persist, that list is the reduced selection kept for the
/// live session; the file still contains the database that was already
/// dropped, and starting from the file would put it back. The reduced
/// selection is remembered before the write, so a failed write still leaves
/// recovery and health checks on the databases that remain.
pub(crate) async fn remove_selected_database(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    connection_id: &str,
    missing: &str,
) -> Result<RemovedDatabase, String> {
    let missing = missing.trim().to_string();
    if missing.is_empty() {
        return Ok(RemovedDatabase::AlreadyAbsent);
    }
    let is_schema_based = schema_based_driver(runtime, connection_id).await?;
    let mut outcome = None;
    let write = modify_connections_file(runtime, state, |file, _writes| {
        let connection = file
            .connections
            .iter_mut()
            .find(|connection| connection.id == connection_id)
            .ok_or_else(|| "Connection not found".to_string())?;
        let mut current = connection.params.database.clone();
        super::missing_database::apply_live_selection(runtime, connection_id, &mut current);
        let selected = current.as_vec();
        if !selected.iter().any(|name| name == &missing) {
            outcome = Some(RemovedDatabase::AlreadyAbsent);
            return Err(SELECTION_UNCHANGED.to_string());
        }
        let removed_was_primary = current.primary() == missing;
        let remaining: Vec<String> = selected
            .into_iter()
            .filter(|name| name != &missing)
            .collect();
        if remaining.is_empty() {
            outcome = Some(RemovedDatabase::Emptied);
            return Err(SELECTION_UNCHANGED.to_string());
        }
        let selection = database_selection_from_names(remaining, is_schema_based);
        connection.params.database = selection.clone();
        super::missing_database::remember_live_selection(runtime, connection_id, selection);
        outcome = Some(RemovedDatabase::Applied {
            removed_was_primary,
            persisted: true,
            error: None,
        });
        Ok(())
    });
    match write {
        Ok(()) => Ok(outcome.unwrap_or(RemovedDatabase::AlreadyAbsent)),
        Err(error) if error == SELECTION_UNCHANGED => {
            Ok(outcome.unwrap_or(RemovedDatabase::AlreadyAbsent))
        }
        Err(error) => match outcome {
            Some(RemovedDatabase::Applied {
                removed_was_primary,
                ..
            }) => Ok(RemovedDatabase::Applied {
                removed_was_primary,
                persisted: false,
                error: Some(error),
            }),
            _ => Err(error),
        },
    }
}

pub async fn set_selected_databases(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    connection_id: &str,
    databases: Vec<String>,
) -> Result<(), String> {
    if databases.is_empty() {
        return Err("Database selection cannot be empty".to_string());
    }
    if databases.iter().any(|db| db.trim().is_empty()) {
        return Err("Database names cannot be empty".to_string());
    }
    let is_schema_based = schema_based_driver(runtime, connection_id).await?;
    let selection = database_selection_from_names(databases, is_schema_based);
    let mut displaced = None;
    let written = modify_connections_file(runtime, state, |file, _writes| {
        let connection = file
            .connections
            .iter_mut()
            .find(|connection| connection.id == connection_id)
            .ok_or_else(|| "Connection not found".to_string())?;
        // A failed prune keeps a reduced selection in memory. The user's list
        // replaces it only once this write lands.
        displaced = super::missing_database::take_live_selection(runtime, connection_id);
        connection.params.database = selection;
        Ok(())
    });
    if written.is_err() {
        if let Some(previous) = displaced {
            super::missing_database::restore_live_selection_if_absent(
                runtime,
                connection_id,
                previous,
            );
        }
    }
    written
}
