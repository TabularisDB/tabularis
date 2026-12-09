use super::{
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
        connections::provisioning::execute(&self.runtime, &self.state, command)
            .await
            .map_err(ApplicationError::new)
    }

    fn clear_session(&self, session_id: Uuid) {
        self.state.import_envelope_cache.clear_session(session_id);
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
        self.state
            .web_active_connections
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .remove(&session_id);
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
        _context: ApplicationRequestContext,
    ) -> Result<Vec<crate::models::SavedConnection>, ApplicationError> {
        let path = self.runtime.paths.connections_file();
        tokio::task::spawn_blocking(move || connections::load_redacted_connections(&path))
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
        let _guard = self.state.provisioning_lock.lock().await;
        connections::execute_for_session(&self.runtime, &self.state, context.session_id, command)
            .await
            .map_err(ApplicationError::new)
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
        let connection_id = command.connection_id().to_string();
        let database = command.database_hint().map(str::to_string);
        let result = metadata::execute(&self.runtime, context.session_id, command).await;
        if let Err(error) = &result {
            super::missing_database::note_driver_failure(
                &self.runtime,
                &self.state,
                context.session_id,
                &connection_id,
                database.as_deref(),
                error,
            )
            .await;
        }
        result.map_err(ApplicationError::new)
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
        _context: ApplicationRequestContext,
        command: productivity::ProductivityCommand,
    ) -> Result<Value, ApplicationError> {
        productivity::execute(self.runtime.paths.config_dir(), command)
            .await
            .map_err(ApplicationError::new)
    }

    async fn execute_notebook_command(
        &self,
        _context: ApplicationRequestContext,
        command: notebooks::NotebookCommand,
    ) -> Result<Value, ApplicationError> {
        notebooks::execute(self.runtime.paths.config_dir(), command).map_err(ApplicationError::new)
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
        _context: ApplicationRequestContext,
        command: ui_state::UiStateCommand,
    ) -> Result<Value, ApplicationError> {
        ui_state::execute(&self.runtime, command)
            .await
            .map_err(ApplicationError::new)
    }
}
