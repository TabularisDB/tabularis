use super::{
    access_control::{
        AccessGrant, AccessGrantKey, AccessGrantStore, AccessGrantSubject, AuthenticatedPrincipal,
        GrantCommitOutcome, GrantFilter,
    },
    ai, connection_files, connections, database_objects, database_transfers, generic_exports,
    host_settings, mcp_host, metadata, notebooks, operations, persistence, plugins, productivity,
    queries, records, themes, tunnels, ui_state,
};
use crate::runtime::{state::ApplicationState, RuntimeContext};
use async_trait::async_trait;
use serde_json::Value;
use std::sync::Arc;
use std::time::Instant;
use uuid::Uuid;

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub enum AuthorizationLevel {
    Session,
    Database,
    Sensitive,
    LocalAdmin,
}

impl AuthorizationLevel {
    pub fn permits(self, required: Self) -> bool {
        self >= required
    }
}

#[derive(Clone, Debug)]
pub struct ApplicationRequestContext {
    pub request_id: String,
    pub deadline: Instant,
    pub cancellation_id: Option<String>,
    pub authorization: AuthorizationLevel,
    pub session_id: Option<Uuid>,
    pub lease: RequestLease,
    pub principal: Option<AuthenticatedPrincipal>,
    pub grant_epoch: Option<u64>,
}

/// Holds what the transport admitted a request with, such as its concurrency
/// permits. Work that can outlive the request keeps a clone, so the admission
/// lasts until that work ends.
#[derive(Clone, Default)]
pub struct RequestLease(Option<Arc<dyn Send + Sync>>);

impl RequestLease {
    pub fn new(admission: impl Send + Sync + 'static) -> Self {
        Self(Some(Arc::new(admission)))
    }
}

impl std::fmt::Debug for RequestLease {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_tuple("RequestLease")
            .field(&self.0.is_some())
            .finish()
    }
}

#[derive(Debug)]
pub struct ApplicationError {
    pub message: String,
    pub details: Option<Value>,
}

impl ApplicationError {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            details: None,
        }
    }
}

#[async_trait]
pub trait ApplicationApi: Send + Sync {
    async fn provision_connection(
        &self,
        _command: super::provisioning::ProvisionCommand,
    ) -> Result<Value, ApplicationError> {
        Err(ApplicationError::new("provisioning_unavailable"))
    }

    /// Provision a connection and return any grant subjects (user or group)
    /// whose grants were cascade-deleted (non-empty only on `DELETE` when
    /// grants existed).
    async fn provision_connection_with_affected(
        &self,
        command: super::provisioning::ProvisionCommand,
    ) -> Result<(Value, Vec<AccessGrantSubject>), ApplicationError> {
        let value = self.provision_connection(command).await?;
        Ok((value, Vec::new()))
    }

    fn access_grants(&self) -> Option<Arc<AccessGrantStore>> {
        None
    }

    /// Acquire the instance provisioning lock exclusively so grant persistence,
    /// commit, and session teardown execute atomically with respect to connection
    /// provisioning and concurrent grant mutations.
    async fn acquire_provisioning_lock(&self) -> Option<tokio::sync::OwnedRwLockWriteGuard<()>> {
        None
    }

    async fn load_and_prune_access_grants(&self) -> Result<(), ApplicationError> {
        Ok(())
    }

    async fn upsert_access_grant(
        &self,
        _grant: AccessGrant,
    ) -> Result<(AccessGrant, GrantCommitOutcome), ApplicationError> {
        Err(ApplicationError::new("provisioning_unavailable"))
    }

    async fn list_access_grants(
        &self,
        _filter: GrantFilter,
    ) -> Result<Vec<AccessGrant>, ApplicationError> {
        Err(ApplicationError::new("provisioning_unavailable"))
    }

    async fn delete_access_grant(
        &self,
        _key: AccessGrantKey,
    ) -> Result<GrantCommitOutcome, ApplicationError> {
        Err(ApplicationError::new("provisioning_unavailable"))
    }

    async fn teardown_tenant_connection(
        &self,
        _tenant_id: &str,
        _session_ids: &[Uuid],
        _fully_revoked_session_ids: &[Uuid],
        _connection_id: &str,
        _committed_epoch: u64,
    ) {
    }

    fn clear_session(&self, session_id: Uuid);

    async fn is_debug_mode(
        &self,
        context: ApplicationRequestContext,
    ) -> Result<bool, ApplicationError>;

    async fn get_connections(
        &self,
        context: ApplicationRequestContext,
    ) -> Result<Vec<crate::models::SavedConnection>, ApplicationError>;

    /// Redacted saved parameters used by transport authorization; never resolves secrets or tunnels.
    async fn connection_params_for_authorization(
        &self,
        context: ApplicationRequestContext,
        connection_id: &str,
    ) -> Result<Option<crate::models::ConnectionParams>, ApplicationError> {
        Ok(self
            .get_connections(context)
            .await?
            .into_iter()
            .find(|connection| connection.id == connection_id)
            .map(|connection| connection.params))
    }

    /// Credential values the instance holds, used only to scrub text sent to
    /// browsers in managed mode. Implementations without stored credentials
    /// return none.
    async fn connection_secret_values(
        &self,
        _context: ApplicationRequestContext,
    ) -> Result<Vec<String>, ApplicationError> {
        Ok(Vec::new())
    }

    async fn cancel_query(
        &self,
        context: ApplicationRequestContext,
        connection_id: String,
        query_request_id: Option<String>,
    ) -> Result<(), ApplicationError>;

    async fn execute_query_command(
        &self,
        context: ApplicationRequestContext,
        command: queries::QueryCommand,
    ) -> Result<Value, ApplicationError>;

    async fn temporary_write(
        &self,
        _context: ApplicationRequestContext,
        _connection_id: String,
        _command: super::read_only::WriteUnlockCommand,
    ) -> Result<Value, ApplicationError> {
        Err(ApplicationError::new("temporary_writes_unavailable"))
    }

    async fn execute_connection_command(
        &self,
        context: ApplicationRequestContext,
        command: connections::ConnectionCommand,
    ) -> Result<Value, ApplicationError>;

    async fn execute_connection_files_command(
        &self,
        context: ApplicationRequestContext,
        command: connection_files::ConnectionFilesCommand,
    ) -> Result<Value, ApplicationError>;

    async fn execute_database_transfer_command(
        &self,
        context: ApplicationRequestContext,
        command: database_transfers::DatabaseTransferCommand,
    ) -> Result<Value, ApplicationError>;

    async fn execute_generic_export_command(
        &self,
        context: ApplicationRequestContext,
        command: generic_exports::GenericExportCommand,
    ) -> Result<Value, ApplicationError>;

    async fn execute_ai_command(
        &self,
        context: ApplicationRequestContext,
        command: ai::AiCommand,
    ) -> Result<Value, ApplicationError>;

    async fn execute_metadata_command(
        &self,
        context: ApplicationRequestContext,
        command: metadata::MetadataCommand,
    ) -> Result<Value, ApplicationError>;

    async fn execute_database_object_command(
        &self,
        context: ApplicationRequestContext,
        command: database_objects::DatabaseObjectCommand,
    ) -> Result<Value, ApplicationError>;

    async fn execute_record_command(
        &self,
        context: ApplicationRequestContext,
        command: records::RecordCommand,
    ) -> Result<Value, ApplicationError>;

    async fn execute_tunnel_command(
        &self,
        context: ApplicationRequestContext,
        command: tunnels::TunnelCommand,
    ) -> Result<Value, ApplicationError>;

    async fn execute_persistence_command(
        &self,
        context: ApplicationRequestContext,
        command: persistence::PersistenceCommand,
    ) -> Result<Value, ApplicationError>;

    async fn execute_productivity_command(
        &self,
        context: ApplicationRequestContext,
        command: productivity::ProductivityCommand,
    ) -> Result<Value, ApplicationError>;

    async fn execute_notebook_command(
        &self,
        context: ApplicationRequestContext,
        command: notebooks::NotebookCommand,
    ) -> Result<Value, ApplicationError>;

    async fn execute_plugin_command(
        &self,
        context: ApplicationRequestContext,
        command: plugins::PluginCommand,
    ) -> Result<Value, ApplicationError>;

    async fn execute_operational_command(
        &self,
        context: ApplicationRequestContext,
        command: operations::OperationalCommand,
    ) -> Result<Value, ApplicationError>;

    async fn execute_mcp_host_command(
        &self,
        context: ApplicationRequestContext,
        command: mcp_host::McpHostCommand,
    ) -> Result<Value, ApplicationError>;

    async fn execute_theme_command(
        &self,
        context: ApplicationRequestContext,
        command: themes::ThemeCommand,
    ) -> Result<Value, ApplicationError>;

    async fn execute_host_settings_command(
        &self,
        context: ApplicationRequestContext,
        command: host_settings::HostSettingsCommand,
    ) -> Result<Value, ApplicationError>;

    async fn execute_ui_state_command(
        &self,
        context: ApplicationRequestContext,
        command: ui_state::UiStateCommand,
    ) -> Result<Value, ApplicationError>;

    async fn execute_team_share_command(
        &self,
        context: ApplicationRequestContext,
        command: crate::team_share::TeamShareCommand,
    ) -> Result<Value, ApplicationError>;
}

pub struct RuntimeApplicationApi {
    runtime: RuntimeContext,
    state: Arc<ApplicationState>,
}

impl RuntimeApplicationApi {
    pub fn new(runtime: RuntimeContext, state: Arc<ApplicationState>) -> Self {
        Self { runtime, state }
    }
}

#[async_trait]
impl ApplicationApi for RuntimeApplicationApi {
    async fn provision_connection(
        &self,
        command: super::provisioning::ProvisionCommand,
    ) -> Result<Value, ApplicationError> {
        let (value, _) = self.provision_connection_with_affected(command).await?;
        Ok(value)
    }

    async fn provision_connection_with_affected(
        &self,
        command: super::provisioning::ProvisionCommand,
    ) -> Result<(Value, Vec<AccessGrantSubject>), ApplicationError> {
        connections::provisioning::execute_with_affected(&self.runtime, &self.state, command)
            .await
            .map_err(ApplicationError::new)
    }

    fn access_grants(&self) -> Option<Arc<AccessGrantStore>> {
        Some(self.state.access_grants.clone())
    }

    async fn acquire_provisioning_lock(&self) -> Option<tokio::sync::OwnedRwLockWriteGuard<()>> {
        Some(self.state.provisioning_lock.clone().write_owned().await)
    }

    async fn load_and_prune_access_grants(&self) -> Result<(), ApplicationError> {
        let _guard = self.state.provisioning_lock.write().await;
        let config_dir = self.runtime.paths.config_dir().to_path_buf();
        let loaded = AccessGrantStore::load_from_dir(&config_dir).map_err(ApplicationError::new)?;
        let conns = connections::load_redacted_connections(&self.runtime.paths.connections_file())
            .map_err(ApplicationError::new)?;
        let valid_ids: std::collections::HashSet<String> =
            conns.into_iter().map(|c| c.id).collect();
        let _ = loaded
            .prune_orphans(&config_dir, &valid_ids)
            .map_err(ApplicationError::new)?;
        self.state.access_grants.replace_from(loaded);
        Ok(())
    }

    async fn upsert_access_grant(
        &self,
        grant: AccessGrant,
    ) -> Result<(AccessGrant, GrantCommitOutcome), ApplicationError> {
        let grant = grant
            .validate_and_normalize()
            .map_err(ApplicationError::new)?;
        let conns = connections::load_redacted_connections(&self.runtime.paths.connections_file())
            .map_err(ApplicationError::new)?;
        if !conns.iter().any(|c| c.id == grant.connection_id) {
            return Err(ApplicationError::new("not_found"));
        }
        let config_dir = self.runtime.paths.config_dir();
        self.state
            .access_grants
            .commit_upsert(config_dir, grant)
            .map_err(ApplicationError::new)
    }

    async fn list_access_grants(
        &self,
        filter: GrantFilter,
    ) -> Result<Vec<AccessGrant>, ApplicationError> {
        Ok(self.state.access_grants.list(&filter))
    }

    async fn delete_access_grant(
        &self,
        key: AccessGrantKey,
    ) -> Result<GrantCommitOutcome, ApplicationError> {
        let config_dir = self.runtime.paths.config_dir();
        self.state
            .access_grants
            .commit_delete(config_dir, &key)
            .map_err(ApplicationError::new)
    }

    async fn teardown_tenant_connection(
        &self,
        tenant_id: &str,
        session_ids: &[Uuid],
        fully_revoked_session_ids: &[Uuid],
        connection_id: &str,
        committed_epoch: u64,
    ) {
        for &session_id in session_ids {
            super::routine_debug::release(Some(session_id), Some(connection_id)).await;
        }
        super::query_sessions::release_tenant_connection_older_than(
            &self.runtime,
            session_ids,
            connection_id,
            committed_epoch,
        )
        .await;
        // Clean up tenant-partitioned caches and pools for `(tenant_id, connection_id)`
        // without touching any other tenant's cached metadata, selections, or pools.
        super::missing_database::clear_live_selection_for_tenant(
            &self.runtime,
            tenant_id,
            connection_id,
        );
        if let Ok(driver_id) = connections::saved_connection_driver(&self.runtime, connection_id) {
            if let Some(driver) = crate::drivers::registry::get_driver(&driver_id).await {
                driver
                    .invalidate_tenant_connection_metadata(tenant_id, Some(connection_id))
                    .await;
            }
        }
        crate::pool_manager::detach_all_pools_for_tenant_connection(tenant_id, connection_id).await;
        if !fully_revoked_session_ids.is_empty() {
            for &session_id in fully_revoked_session_ids {
                crate::rds_iam_auth::global_cache().remove(Some(session_id), connection_id);
            }
            {
                let mut active = self
                    .state
                    .web_active_connections
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                for session_id in fully_revoked_session_ids {
                    if let Some(set) = active.get_mut(session_id) {
                        set.remove(connection_id);
                    }
                }
            }
            {
                let mut owners = self
                    .state
                    .web_approval_owners
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                owners.retain(|_, owner| !fully_revoked_session_ids.contains(owner));
            }
        }
    }

    fn clear_session(&self, session_id: Uuid) {
        self.state.import_envelope_cache.clear_session(session_id);
        crate::rds_iam_auth::global_cache().remove_session(session_id);
        queries::cancel_session_queries(&self.state.query_cancellation, session_id);
        super::query_sessions::clear_owner(session_id);
        crate::async_rt::spawn(super::routine_debug::release(Some(session_id), None));
        database_transfers::cancel_session_jobs(&self.state.dump_cancellation, session_id);
        generic_exports::cancel_session_exports(&self.state.export_cancellation, session_id);
        self.state
            .web_preferences
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .remove(&session_id);
        {
            let mut active = self
                .state
                .web_active_connections
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            let mut tenants = self
                .state
                .web_session_tenants
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            let removed_connections = active.remove(&session_id).unwrap_or_default();
            let removed_tenant = tenants.remove(&session_id);
            let mut still_owned = std::collections::HashSet::new();
            if let Some(ref tenant_id) = removed_tenant {
                for (other_sid, conns) in active.iter() {
                    if tenants.get(other_sid).map(String::as_str) == Some(tenant_id.as_str()) {
                        still_owned.extend(conns.iter().cloned());
                    }
                }
            }
            let orphaned: Vec<String> = removed_connections
                .into_iter()
                .filter(|cid| !still_owned.contains(cid))
                .collect();
            super::missing_database::clear_live_selections_for_session(
                &self.runtime,
                session_id,
                removed_tenant.as_deref(),
                &orphaned,
                &still_owned,
            );
        }
        self.state
            .web_approval_owners
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .retain(|_, owner| *owner != session_id);
    }

    async fn is_debug_mode(
        &self,
        _context: ApplicationRequestContext,
    ) -> Result<bool, ApplicationError> {
        Ok(crate::runtime::bootstrap::is_debug_mode())
    }

    async fn get_connections(
        &self,
        context: ApplicationRequestContext,
    ) -> Result<Vec<crate::models::SavedConnection>, ApplicationError> {
        let path = self.runtime.paths.connections_file();
        let connections =
            tokio::task::spawn_blocking(move || connections::load_redacted_connections(&path))
                .await
                .map_err(|error| {
                    ApplicationError::new(format!("Failed to load connections: {error}"))
                })?
                .map_err(ApplicationError::new)?;
        if let Some(principal) = context.principal.as_ref() {
            Ok(self
                .state
                .access_grants
                .filter_connections(principal, connections))
        } else {
            Ok(connections)
        }
    }

    async fn connection_params_for_authorization(
        &self,
        context: ApplicationRequestContext,
        connection_id: &str,
    ) -> Result<Option<crate::models::ConnectionParams>, ApplicationError> {
        let runtime = self.runtime.clone();
        let path = self.runtime.paths.connections_file();
        let target_id = connection_id.to_string();
        let tenant_scope = context.principal.map(|principal| principal.tenant_id);
        tokio::task::spawn_blocking(move || {
            crate::application::access_control::with_blocking_tenant_cache_scope(
                tenant_scope,
                move || {
                    let mut params = connections::load_redacted_connections(&path)?
                        .into_iter()
                        .find(|connection| connection.id == target_id)
                        .map(|connection| connection.params);
                    if let Some(params) = params.as_mut() {
                        crate::application::missing_database::apply_live_selection_raw(
                            &runtime,
                            &target_id,
                            &mut params.database,
                        );
                    }
                    Ok::<_, String>(params)
                },
            )
        })
        .await
        .map_err(|error| ApplicationError::new(format!("Failed to load connections: {error}")))?
        .map_err(ApplicationError::new)
    }

    async fn connection_secret_values(
        &self,
        _context: ApplicationRequestContext,
    ) -> Result<Vec<String>, ApplicationError> {
        let runtime = self.runtime.clone();
        tokio::task::spawn_blocking(move || connections::collect_secret_values(&runtime))
            .await
            .map_err(|error| {
                ApplicationError::new(format!("Failed to collect connection secrets: {error}"))
            })?
            .map_err(ApplicationError::new)
    }

    async fn cancel_query(
        &self,
        context: ApplicationRequestContext,
        connection_id: String,
        query_request_id: Option<String>,
    ) -> Result<(), ApplicationError> {
        queries::cancel_query(
            &self.state.query_cancellation,
            context.session_id,
            &connection_id,
            query_request_id.as_deref(),
        )
        .map_err(ApplicationError::new)
    }

    async fn execute_query_command(
        &self,
        context: ApplicationRequestContext,
        command: queries::QueryCommand,
    ) -> Result<Value, ApplicationError> {
        queries::execute(
            &self.runtime,
            &self.state,
            context.session_id,
            &context.request_id,
            command,
            context.lease,
        )
        .await
        .map_err(ApplicationError::new)
    }

    async fn temporary_write(
        &self,
        _context: ApplicationRequestContext,
        connection_id: String,
        command: super::read_only::WriteUnlockCommand,
    ) -> Result<Value, ApplicationError> {
        let status = super::read_only::temporary_write(&self.runtime, &connection_id, command)
            .await
            .map_err(ApplicationError::new)?;
        serde_json::to_value(status).map_err(|error| ApplicationError::new(error.to_string()))
    }

    async fn execute_connection_command(
        &self,
        context: ApplicationRequestContext,
        command: connections::ConnectionCommand,
    ) -> Result<Value, ApplicationError> {
        // MFA prompt responses must bypass `provisioning_lock`: an active
        // `open_saved_connection` / `test_connection` / `list_databases` holds
        // that lock while awaiting the user's MFA response.
        if let connections::ConnectionCommand::RespondIamMfaPrompt { id, code } = command {
            crate::rds_iam_auth::respond_mfa_prompt_for_session(context.session_id, id, code)
                .map_err(ApplicationError::new)?;
            return Ok(Value::Null);
        }
        // Probes use saved configuration but do not modify it. Let probes
        // overlap without relaxing the exclusion against provisioning changes.
        let is_probe = matches!(
            &command,
            connections::ConnectionCommand::TestConnection { .. }
        );
        let request = connections::execute_for_principal(
            &self.runtime,
            &self.state,
            context.session_id,
            context.principal.as_ref(),
            command,
        );
        let result = if is_probe {
            let _guard = self.state.provisioning_lock.read().await;
            request.await
        } else {
            let _guard = self.state.provisioning_lock.write().await;
            request.await
        };
        result.map_err(ApplicationError::new)
    }

    async fn execute_connection_files_command(
        &self,
        context: ApplicationRequestContext,
        command: connection_files::ConnectionFilesCommand,
    ) -> Result<Value, ApplicationError> {
        connection_files::execute(&self.runtime, &self.state, context.session_id, command)
            .await
            .map_err(ApplicationError::new)
    }

    async fn execute_database_transfer_command(
        &self,
        context: ApplicationRequestContext,
        command: database_transfers::DatabaseTransferCommand,
    ) -> Result<Value, ApplicationError> {
        database_transfers::execute(
            &self.runtime,
            &self.state.dump_cancellation,
            context.session_id,
            command,
        )
        .await
        .map_err(ApplicationError::new)
    }

    async fn execute_generic_export_command(
        &self,
        context: ApplicationRequestContext,
        command: generic_exports::GenericExportCommand,
    ) -> Result<Value, ApplicationError> {
        generic_exports::execute(
            &self.runtime,
            &self.state.export_cancellation,
            context.session_id,
            context.lease,
            command,
        )
        .await
        .map_err(ApplicationError::new)
    }

    async fn execute_ai_command(
        &self,
        context: ApplicationRequestContext,
        command: ai::AiCommand,
    ) -> Result<Value, ApplicationError> {
        ai::execute(&self.runtime, &self.state, context.session_id, command)
            .await
            .map_err(ApplicationError::new)
    }

    async fn execute_metadata_command(
        &self,
        context: ApplicationRequestContext,
        command: metadata::MetadataCommand,
    ) -> Result<Value, ApplicationError> {
        let allowed_dbs = match (&command, context.principal.as_ref()) {
            (metadata::MetadataCommand::GetAvailableDatabases { connection_id }, Some(p)) => self
                .state
                .access_grants
                .allowed_databases(p, connection_id)
                .flatten(),
            _ => None,
        };
        let value = metadata::execute(&self.runtime, &self.state, context.session_id, command)
            .await
            .map_err(ApplicationError::new)?;
        if let Some(allowed) = allowed_dbs {
            if let Value::Array(items) = value {
                let filtered = items
                    .into_iter()
                    .filter(|item| {
                        item.as_str()
                            .is_some_and(|name| allowed.iter().any(|db| db == name))
                    })
                    .collect();
                return Ok(Value::Array(filtered));
            }
        }
        Ok(value)
    }

    async fn execute_database_object_command(
        &self,
        context: ApplicationRequestContext,
        command: database_objects::DatabaseObjectCommand,
    ) -> Result<Value, ApplicationError> {
        database_objects::execute(&self.runtime, context.session_id, command)
            .await
            .map_err(ApplicationError::new)
    }

    async fn execute_record_command(
        &self,
        context: ApplicationRequestContext,
        command: records::RecordCommand,
    ) -> Result<Value, ApplicationError> {
        records::execute(&self.runtime, context.session_id, command)
            .await
            .map_err(ApplicationError::new)
    }

    async fn execute_tunnel_command(
        &self,
        context: ApplicationRequestContext,
        command: tunnels::TunnelCommand,
    ) -> Result<Value, ApplicationError> {
        tunnels::execute(&self.runtime, context.session_id, command)
            .await
            .map_err(ApplicationError::new)
    }

    async fn execute_persistence_command(
        &self,
        context: ApplicationRequestContext,
        command: persistence::PersistenceCommand,
    ) -> Result<Value, ApplicationError> {
        persistence::execute(&self.runtime, &self.state, context.session_id, command)
            .await
            .map_err(ApplicationError::new)
    }

    async fn execute_productivity_command(
        &self,
        context: ApplicationRequestContext,
        command: productivity::ProductivityCommand,
    ) -> Result<Value, ApplicationError> {
        let dir = self.workspace_dir(&context);
        productivity::execute_with_settings_dir(&dir, self.runtime.paths.config_dir(), command)
            .await
            .map_err(ApplicationError::new)
    }

    async fn execute_notebook_command(
        &self,
        context: ApplicationRequestContext,
        command: notebooks::NotebookCommand,
    ) -> Result<Value, ApplicationError> {
        let dir = self.workspace_dir(&context);
        notebooks::execute(&dir, command).map_err(ApplicationError::new)
    }

    async fn execute_plugin_command(
        &self,
        context: ApplicationRequestContext,
        command: plugins::PluginCommand,
    ) -> Result<Value, ApplicationError> {
        if let plugins::PluginCommand::Account(request) = command {
            return super::plugin_accounts::execute(
                &self.runtime,
                &self.state,
                context.authorization,
                request,
            )
            .await
            .map_err(ApplicationError::new);
        }
        if let plugins::PluginCommand::Extension(command) = command {
            return super::plugin_extensions::execute(
                &self.runtime,
                context.session_id,
                context.authorization,
                command,
            )
            .await
            .map_err(ApplicationError::new);
        }
        plugins::execute(&self.runtime, command)
            .await
            .map_err(ApplicationError::new)
    }

    async fn execute_operational_command(
        &self,
        _context: ApplicationRequestContext,
        command: operations::OperationalCommand,
    ) -> Result<Value, ApplicationError> {
        operations::execute(command)
            .await
            .map_err(ApplicationError::new)
    }

    async fn execute_mcp_host_command(
        &self,
        _context: ApplicationRequestContext,
        command: mcp_host::McpHostCommand,
    ) -> Result<Value, ApplicationError> {
        mcp_host::execute(command)
            .await
            .map_err(ApplicationError::new)
    }

    async fn execute_theme_command(
        &self,
        _context: ApplicationRequestContext,
        command: themes::ThemeCommand,
    ) -> Result<Value, ApplicationError> {
        themes::execute(&self.runtime, command)
            .await
            .map_err(ApplicationError::new)
    }

    async fn execute_host_settings_command(
        &self,
        _context: ApplicationRequestContext,
        command: host_settings::HostSettingsCommand,
    ) -> Result<Value, ApplicationError> {
        tokio::task::spawn_blocking(move || host_settings::execute(command))
            .await
            .map_err(|error| ApplicationError::new(error.to_string()))?
            .map_err(ApplicationError::new)
    }

    async fn execute_ui_state_command(
        &self,
        context: ApplicationRequestContext,
        command: ui_state::UiStateCommand,
    ) -> Result<Value, ApplicationError> {
        let dir = self.workspace_dir(&context);
        // In tenant mode, deliver ui-state://changed only to sessions bound to
        // the same authenticated principal so multi-browser live sync keeps
        // working without leaking across tenants or users.
        ui_state::execute_in(&self.runtime, &dir, context.principal, command)
            .await
            .map_err(ApplicationError::new)
    }

    async fn execute_team_share_command(
        &self,
        _context: ApplicationRequestContext,
        command: crate::team_share::TeamShareCommand,
    ) -> Result<Value, ApplicationError> {
        let runtime = self.runtime.clone();
        let state = self.state.clone();
        // May wait on a slow shared folder or derive the master key.
        tokio::task::spawn_blocking(move || {
            crate::team_share::execute(&runtime, &state.credential_cache, command)
        })
        .await
        .map_err(|error| ApplicationError::new(error.to_string()))?
        .map_err(ApplicationError::new)
    }
}

impl RuntimeApplicationApi {
    fn workspace_dir(&self, context: &ApplicationRequestContext) -> std::path::PathBuf {
        match context.principal.as_ref() {
            Some(principal) => super::access_control::principal_workspace_dir(
                self.runtime.paths.config_dir(),
                principal,
            ),
            None => self.runtime.paths.config_dir().to_path_buf(),
        }
    }
}
