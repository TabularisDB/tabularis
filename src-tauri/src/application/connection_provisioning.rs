use super::*;
use crate::application::provisioning::{connection_id, ProvisionCommand, ProvisionedConnection};

fn metadata(connection: SavedConnection) -> ProvisionedConnection {
    ProvisionedConnection {
        external_ref: connection
            .id
            .strip_prefix("provisioned-")
            .expect("provisioned id")
            .to_string(),
        id: connection.id,
        name: connection.name,
        driver: connection.params.driver,
        managed: connection.managed,
    }
}

pub async fn execute(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    command: ProvisionCommand,
) -> Result<Value, String> {
    let (value, _) = execute_with_affected(runtime, state, command).await?;
    Ok(value)
}

pub async fn execute_with_affected(
    runtime: &RuntimeContext,
    state: &Arc<ApplicationState>,
    command: ProvisionCommand,
) -> Result<(Value, Vec<crate::application::AccessGrantSubject>), String> {
    // All machine writes are serialized, including their runtime cleanup.
    // Deterministic IDs also make retries after process restarts idempotent.
    let _guard = state.provisioning_lock.write().await;
    let file = load_file(runtime)?;
    let reference = match &command {
        ProvisionCommand::List => {
            return Ok((
                json(
                    file.connections
                        .into_iter()
                        .filter(|c| c.managed && c.id.starts_with("provisioned-"))
                        .map(metadata)
                        .collect::<Vec<_>>(),
                )?,
                Vec::new(),
            ))
        }
        ProvisionCommand::Get(r) | ProvisionCommand::Put(r, _) | ProvisionCommand::Delete(r) => r,
    };
    let id = connection_id(reference)?;
    let existing = file.connections.iter().find(|c| c.id == id).cloned();
    match command {
        ProvisionCommand::List => unreachable!(),
        ProvisionCommand::Get(_) => Ok((json(metadata(existing.ok_or("not_found")?))?, Vec::new())),
        ProvisionCommand::Delete(_) => {
            // Crash-safe order: remove grants from access_grants.json BEFORE
            // deleting the connection from connections.json so a crash between
            // writes fails closed (connection present with no grants).
            let (affected_principals, outcome) = state
                .access_grants
                .commit_delete_for_connection(runtime.paths.config_dir(), &id)?;
            for handle in outcome.abort_handles {
                handle.abort();
            }
            if let Some(existing) = existing {
                delete_connection(runtime, state, &id)?;
                invalidate(runtime, state, &existing).await;
            }
            Ok((Value::Null, affected_principals))
        }
        ProvisionCommand::Put(_, mut input) => {
            if input.name.trim().is_empty() || input.name.len() > 256 {
                return Err("invalid_name".into());
            }
            // Classify caller mistakes before any secret/file writes. Storage
            // failures below remain server errors, without exposing their text.
            if non_empty(input.params.connection_uri.as_ref()).is_some()
                && !input.params.save_in_keychain.unwrap_or(false)
            {
                return Err("invalid_connection".into());
            }
            crate::plugin_secrets::validate_secret_changes(&input.plugin_secret_changes)
                .map_err(|_| "invalid_connection")?;
            let driver = crate::drivers::registry::get_driver(&input.params.driver)
                .await
                .ok_or("unknown_driver")?;
            crate::application::read_only::validate_support(
                &input.params,
                &driver.manifest().capabilities,
            )
            .map_err(|_| "unsupported_read_only")?;
            input.params.connection_id = None;
            let connection = if let Some(previous) = &existing {
                // The update re-checks the profile under the connections-file lock.
                // This call only classifies a profile that is already missing.
                validate_credential_profile_reference(&file, &id, &input.params)
                    .map_err(|_| "invalid_connection".to_string())?;
                // Preserve proxy credentials too: shared DB/SSH/URI/plugin secret
                // merging is performed by update_connection below.
                if input.params.socks5_proxy_password.is_none() {
                    input.params.socks5_proxy_password =
                        previous.params.socks5_proxy_password.clone();
                }
                update_connection(
                    runtime,
                    state,
                    id.clone(),
                    None,
                    input.name,
                    input.params,
                    input.plugin_secret_changes,
                    previous.detect_json_in_text_columns,
                    previous.environment.clone(),
                )?
            } else {
                // Prune any orphaned grants referencing missing connection IDs
                // before creating a brand-new connection ID, so an orphaned
                // grant for the same `provisioned-{external_ref}` can never
                // reactivate.
                let valid_ids: std::collections::HashSet<String> =
                    file.connections.iter().map(|c| c.id.clone()).collect();
                let _ = state
                    .access_grants
                    .prune_orphans(runtime.paths.config_dir(), &valid_ids)?;
                // Read, profile check, secret writes, and the file save share one
                // lock, so a profile delete cannot land between them.
                modify_connections_file(runtime, state, |file, writes| {
                    validate_credential_profile_reference(file, &id, &input.params)
                        .map_err(|_| "invalid_connection".to_string())?;
                    let keys = persist_plugin_secrets(
                        runtime,
                        &id,
                        None,
                        &mut input.params,
                        &input.plugin_secret_changes,
                        writes,
                    )?;
                    persist_secrets_for_create(runtime, &id, &mut input.params, writes)?;
                    input.params.normalize_saved_approval();
                    let connection = SavedConnection {
                        id: id.clone(),
                        name: input.name,
                        params: input.params,
                        plugin_secret_keys: keys,
                        managed: true,
                        managed_by: None,
                        group_id: None,
                        sort_order: None,
                        detect_json_in_text_columns: None,
                        appearance: None,
                        tag_ids: None,
                        environment: None,
                    };
                    file.connections.push(connection.clone());
                    Ok(connection)
                })?
            };
            if let Some(previous) = existing {
                invalidate(runtime, state, &previous).await;
            }
            invalidate_connection_metadata(
                runtime,
                &id,
                [&connection.params.driver, &connection.params.driver],
            )
            .await;
            Ok((json(metadata(connection))?, Vec::new()))
        }
    }
}

async fn invalidate(
    runtime: &RuntimeContext,
    state: &ApplicationState,
    previous: &SavedConnection,
) {
    let id = &previous.id;
    crate::credential_cache::invalidate_all_for_connection(&state.credential_cache, id);
    state.connection_cache.invalidate();
    super::super::missing_database::clear_all_live_selections_for_connection(runtime, id);
    let owners: Vec<_> = state
        .web_active_connections
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .keys()
        .copied()
        .collect();
    for owner in owners {
        super::super::routine_debug::release(Some(owner), Some(id)).await;
    }
    super::super::query_sessions::release_provisioned_connection(runtime, id).await;
    crate::pool_manager::close_pools_for_connection_id(&previous.params.driver, id).await;
    invalidate_connection_metadata(
        runtime,
        id,
        [&previous.params.driver, &previous.params.driver],
    )
    .await;
    crate::health_check::unregister_connection(id).await;
    for connections in state
        .web_active_connections
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .values_mut()
    {
        connections.remove(id);
    }
}
