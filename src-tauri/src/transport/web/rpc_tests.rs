use super::*;
use crate::models::DatabaseSelection;
use async_trait::async_trait;
use axum::body::to_bytes;
use axum::http::header::CONTENT_TYPE;
use axum::http::HeaderValue;
use uuid::Uuid;

#[test]
fn update_connection_preserves_the_password_recovery_precondition() {
    let expected =
        serde_json::json!({"id":"saved-db", "params":{"driver":"postgresql","host":"db"}});
    let payload = serde_json::json!({
        "id":"saved-db", "name":"DB", "params":{"driver":"postgresql","database":"orders"},
        "expectedConnection": expected
    });
    let command = decode_connection_command(
        ConnectionRpcCommand::UpdateConnection,
        None,
        AuthorizationLevel::LocalAdmin,
        &serde_json::to_vec(&payload).unwrap(),
    )
    .unwrap();
    assert!(matches!(command, ConnectionCommand::UpdateConnection {
        expected_connection: Some(snapshot), ..
    } if snapshot == expected));
}

#[test]
fn connection_rpc_preserves_missing_null_and_explicit_mcp_approval() {
    use crate::models::McpApprovalMode::WritesOnly;

    let mut payload = serde_json::json!({
        "id": "saved-db",
        "name": "Database",
        "params": {"driver": "sqlite", "database": "scratch.db"}
    });
    let decode = |command, payload: &Value| {
        decode_connection_command(
            command,
            None,
            AuthorizationLevel::LocalAdmin,
            &serde_json::to_vec(payload).unwrap(),
        )
    };
    assert!(matches!(
        decode(ConnectionRpcCommand::UpdateConnection, &payload).unwrap(),
        ConnectionCommand::UpdateConnection { params, .. } if params.mcp_approval_mode.is_none()
    ));
    payload["params"]["mcp_approval_mode"] = Value::Null;
    assert!(matches!(
        decode(ConnectionRpcCommand::UpdateConnection, &payload).unwrap(),
        ConnectionCommand::UpdateConnection { params, .. } if params.mcp_approval_mode == Some(None)
    ));

    payload.as_object_mut().unwrap().remove("id");
    payload["params"]["mcp_approval_mode"] = serde_json::json!("writes_only");
    assert!(matches!(
        decode(ConnectionRpcCommand::SaveConnection, &payload).unwrap(),
        ConnectionCommand::SaveConnection { params, .. }
            if params.mcp_approval_mode == Some(Some(WritesOnly))
    ));
    payload["params"]["mcp_approval_mode"] = serde_json::json!("invalid");
    assert!(decode(ConnectionRpcCommand::SaveConnection, &payload).is_err());
}

#[test]
fn database_sql_import_preserves_creation_and_rejects_browser_server_paths() {
    let command=decode_database_transfer_command(DatabaseTransferRpcCommand::Import,br#"{"connectionId":"source","uploadToken":"upload","database":"/server/new.fdb","createDatabase":true}"#).unwrap();
    assert!(
        matches!(command,DatabaseTransferCommand::Import{create_database:true,database:Some(database),..} if database=="/server/new.fdb")
    );
    let ordinary = decode_database_transfer_command(
        DatabaseTransferRpcCommand::Import,
        br#"{"connectionId":"source","uploadToken":"upload"}"#,
    )
    .unwrap();
    assert!(matches!(
        ordinary,
        DatabaseTransferCommand::Import {
            create_database: false,
            ..
        }
    ));
    assert!(decode_database_transfer_command(
        DatabaseTransferRpcCommand::Import,
        br#"{"connectionId":"source","uploadToken":"upload","filePath":"/etc/passwd"}"#
    )
    .is_err());
    assert!(
        matches!(decode_database_transfer_command(DatabaseTransferRpcCommand::Capabilities,br#"{"connectionId":"source"}"#).unwrap(),DatabaseTransferCommand::Capabilities{connection_id} if connection_id=="source")
    );
}

#[test]
fn routine_debug_web_command_preserves_native_identity_and_rejects_extra_fields() {
    let body = br#"{"connectionId":"oracle","version":1,"command":{"action":"step","session_id":"session","mode":"over"}}"#;
    let command =
        decode_database_object_command(DatabaseObjectRpcCommand::RoutineDebug, body).unwrap();
    assert!(
        matches!(command, DatabaseObjectCommand::RoutineDebug { version: 1, command: crate::routine_debug::DebugCommand::Step { session_id, mode: crate::routine_debug::DebugStep::Over }, .. } if session_id == "session")
    );
    let invalid = br#"{"connectionId":"oracle","version":1,"command":{"action":"start","preview_id":"p","session_id":"s","sql":"CALL other()"}}"#;
    assert!(
        decode_database_object_command(DatabaseObjectRpcCommand::RoutineDebug, invalid).is_err()
    );
    assert!(matches!(
        RpcCommand::parse("routine_debug"),
        Some(RpcCommand::DatabaseObject(
            DatabaseObjectRpcCommand::RoutineDebug
        ))
    ));
}

pub(super) struct FixtureApplication {
    delay: Duration,
    saved_params: HashMap<String, ConnectionParams>,
    contexts: Arc<Mutex<Vec<ApplicationRequestContext>>>,
    /// Makes connection commands fail with this message.
    pub(super) failure: Option<String>,
    pub(super) secrets: Vec<String>,
}

impl FixtureApplication {
    pub(super) fn new(delay: Duration) -> Self {
        Self {
            delay,
            saved_params: HashMap::new(),
            contexts: Arc::new(Mutex::new(Vec::new())),
            failure: None,
            secrets: Vec::new(),
        }
    }

    async fn record(&self, context: ApplicationRequestContext) {
        // A recorded context must not keep holding the request's admission.
        let context = ApplicationRequestContext {
            lease: Default::default(),
            ..context
        };
        self.contexts
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .push(context);
        tokio::time::sleep(self.delay).await;
    }
}

#[async_trait]
impl ApplicationApi for FixtureApplication {
    fn clear_session(&self, _session_id: uuid::Uuid) {}

    async fn is_debug_mode(
        &self,
        context: ApplicationRequestContext,
    ) -> Result<bool, ApplicationError> {
        self.record(context).await;
        Ok(true)
    }

    async fn get_connections(
        &self,
        context: ApplicationRequestContext,
    ) -> Result<Vec<crate::models::SavedConnection>, ApplicationError> {
        self.record(context).await;
        Ok(Vec::new())
    }

    async fn connection_params_for_authorization(
        &self,
        _context: ApplicationRequestContext,
        connection_id: &str,
    ) -> Result<Option<ConnectionParams>, ApplicationError> {
        Ok(self.saved_params.get(connection_id).cloned())
    }

    async fn cancel_query(
        &self,
        context: ApplicationRequestContext,
        _connection_id: String,
        query_request_id: Option<String>,
    ) -> Result<(), ApplicationError> {
        self.record(context).await;
        if query_request_id.is_some() {
            Ok(())
        } else {
            Err(ApplicationError::new("No running query found"))
        }
    }

    async fn execute_query_command(
        &self,
        context: ApplicationRequestContext,
        _command: QueryCommand,
    ) -> Result<Value, ApplicationError> {
        self.record(context).await;
        Ok(Value::Null)
    }

    async fn execute_connection_command(
        &self,
        context: ApplicationRequestContext,
        _command: ConnectionCommand,
    ) -> Result<Value, ApplicationError> {
        self.record(context).await;
        match &self.failure {
            Some(message) => Err(ApplicationError::new(message.clone())),
            None => Ok(Value::Null),
        }
    }

    async fn connection_secret_values(
        &self,
        _context: ApplicationRequestContext,
    ) -> Result<Vec<String>, ApplicationError> {
        Ok(self.secrets.clone())
    }

    async fn execute_connection_files_command(
        &self,
        context: ApplicationRequestContext,
        command: crate::application::connection_files::ConnectionFilesCommand,
    ) -> Result<Value, ApplicationError> {
        self.record(context).await;
        Ok(match command {
            crate::application::connection_files::ConnectionFilesCommand::ListImportSources => {
                serde_json::json!([])
            }
            crate::application::connection_files::ConnectionFilesCommand::GetBackupStatus => {
                serde_json::json!({
                    "passwordSet": true,
                    "targetPasswordSet": true,
                    "lastBackupAt": null,
                    "targetKind": "serverDirectory",
                    "targetDisplay": "/srv/tabularis/backups"
                })
            }
            _ => Value::Null,
        })
    }

    async fn execute_database_transfer_command(
        &self,
        context: ApplicationRequestContext,
        command: crate::application::database_transfers::DatabaseTransferCommand,
    ) -> Result<Value, ApplicationError> {
        self.record(context).await;
        Ok(match command {
            crate::application::database_transfers::DatabaseTransferCommand::Dump { .. } => {
                serde_json::json!({
                    "kind": "download",
                    "fileName": "fixture.sql",
                    "mimeType": "application/sql",
                    "token": "fixture-download-token",
                    "size": 128
                })
            }
            _ => Value::Null,
        })
    }

    async fn execute_generic_export_command(
        &self,
        context: ApplicationRequestContext,
        command: crate::application::generic_exports::GenericExportCommand,
    ) -> Result<Value, ApplicationError> {
        self.record(context).await;
        Ok(match command {
            crate::application::generic_exports::GenericExportCommand::ExportQuery { .. } => {
                serde_json::json!({
                    "kind": "download",
                    "fileName": "result.csv",
                    "mimeType": "text/csv",
                    "token": "query-export-download-token",
                    "size": 14
                })
            }
            crate::application::generic_exports::GenericExportCommand::ExportAiActivityJson => {
                serde_json::json!("{\"id\":\"activity-1\"}\n")
            }
            crate::application::generic_exports::GenericExportCommand::ExportAiActivityCsv => {
                serde_json::json!("id,status\nactivity-1,success\n")
            }
            crate::application::generic_exports::GenericExportCommand::ExportAiSessionAsNotebook { .. } => {
                serde_json::json!({"title": "AI session", "cells": []})
            }
            crate::application::generic_exports::GenericExportCommand::ExportLogs => {
                serde_json::json!({
                    "kind": "download",
                    "fileName": "tabularis-logs.log",
                    "mimeType": "text/plain",
                    "token": "logs-download-token",
                    "size": 64
                })
            }
            crate::application::generic_exports::GenericExportCommand::ExportTable { .. } => {
                serde_json::json!({
                    "rows": 2,
                    "bytes": 256,
                    "structureSource": "driver",
                    "file": {
                        "kind": "download",
                        "fileName": "users_20261030-120000.sql",
                        "mimeType": "application/sql",
                        "token": "table-export-download-token",
                        "size": 256
                    }
                })
            }
            crate::application::generic_exports::GenericExportCommand::CancelExport { .. } => {
                Value::Null
            }
            crate::application::generic_exports::GenericExportCommand::ExportRowsToXlsx {
                ..
            } => {
                serde_json::json!({
                    "kind": "download",
                    "fileName": "result.xlsx",
                    "mimeType": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                    "token": "rows-export-download-token",
                    "size": 5120
                })
            }
        })
    }

    async fn execute_ai_command(
        &self,
        context: ApplicationRequestContext,
        command: crate::application::ai::AiCommand,
    ) -> Result<Value, ApplicationError> {
        self.record(context).await;
        Ok(match command {
            crate::application::ai::AiCommand::CheckKeyStatus { .. } => {
                serde_json::json!({"configured": true, "fromEnv": false})
            }
            crate::application::ai::AiCommand::GetModels { .. } => {
                serde_json::json!({"openai": ["gpt-contract"]})
            }
            crate::application::ai::AiCommand::GenerateQuery(_) => {
                serde_json::json!("SELECT 1")
            }
            crate::application::ai::AiCommand::GetActivity { .. }
            | crate::application::ai::AiCommand::GetSessions
            | crate::application::ai::AiCommand::GetSessionEvents { .. }
            | crate::application::ai::AiCommand::ListPendingApprovals => serde_json::json!([]),
            crate::application::ai::AiCommand::GetSchemaContext { .. } => {
                serde_json::json!("table values(id integer)")
            }
            _ => Value::Null,
        })
    }

    async fn execute_metadata_command(
        &self,
        context: ApplicationRequestContext,
        _command: MetadataCommand,
    ) -> Result<Value, ApplicationError> {
        self.record(context).await;
        Ok(Value::Null)
    }

    async fn execute_database_object_command(
        &self,
        context: ApplicationRequestContext,
        _command: DatabaseObjectCommand,
    ) -> Result<Value, ApplicationError> {
        self.record(context).await;
        Ok(Value::Null)
    }

    async fn execute_record_command(
        &self,
        context: ApplicationRequestContext,
        command: RecordCommand,
    ) -> Result<Value, ApplicationError> {
        self.record(context).await;
        Ok(match command {
            RecordCommand::Insert { .. }
            | RecordCommand::Update { .. }
            | RecordCommand::Delete { .. } => serde_json::json!(1),
            RecordCommand::FetchBlob { .. } => serde_json::json!({
                "kind": "inline",
                "wireValue": "BLOB:4:application/octet-stream:AAECAw=="
            }),
            RecordCommand::DetectBlobMime { .. } => {
                serde_json::json!("BLOB:4:application/octet-stream:AAECAw==")
            }
            RecordCommand::DetectMimeType { .. } => {
                serde_json::json!("application/octet-stream")
            }
        })
    }

    async fn execute_tunnel_command(
        &self,
        context: ApplicationRequestContext,
        _command: TunnelCommand,
    ) -> Result<Value, ApplicationError> {
        self.record(context).await;
        Ok(Value::Null)
    }

    async fn execute_persistence_command(
        &self,
        context: ApplicationRequestContext,
        command: crate::application::persistence::PersistenceCommand,
    ) -> Result<Value, ApplicationError> {
        self.record(context).await;
        Ok(match command {
            crate::application::persistence::PersistenceCommand::GetConfig => {
                serde_json::json!({"theme": "tabularis-dark"})
            }
            crate::application::persistence::PersistenceCommand::GetKeybindings => {
                serde_json::json!({})
            }
            crate::application::persistence::PersistenceCommand::GetAllThemes => {
                serde_json::json!([])
            }
            crate::application::persistence::PersistenceCommand::GetPrompt(_)
            | crate::application::persistence::PersistenceCommand::ResetPrompt(_) => {
                serde_json::json!("Generate SQL only")
            }
            crate::application::persistence::PersistenceCommand::LoadEditorPreferences(_) => {
                Value::Null
            }
            crate::application::persistence::PersistenceCommand::GetLastActiveConnection => {
                Value::Null
            }
            crate::application::persistence::PersistenceCommand::GetLastOpenConnections => {
                serde_json::json!([])
            }
            _ => Value::Null,
        })
    }

    async fn execute_productivity_command(
        &self,
        context: ApplicationRequestContext,
        _command: crate::application::productivity::ProductivityCommand,
    ) -> Result<Value, ApplicationError> {
        self.record(context).await;
        Ok(Value::Null)
    }

    async fn execute_notebook_command(
        &self,
        context: ApplicationRequestContext,
        command: crate::application::notebooks::NotebookCommand,
    ) -> Result<Value, ApplicationError> {
        self.record(context).await;
        Ok(match command {
            crate::application::notebooks::NotebookCommand::Load { .. } => {
                serde_json::json!("{}")
            }
            crate::application::notebooks::NotebookCommand::List { .. } => {
                serde_json::json!([])
            }
            _ => Value::Null,
        })
    }

    async fn execute_plugin_command(
        &self,
        context: ApplicationRequestContext,
        command: crate::application::plugins::PluginCommand,
    ) -> Result<Value, ApplicationError> {
        self.record(context).await;
        Ok(match command {
            crate::application::plugins::PluginCommand::FetchRegistry => serde_json::json!([]),
            crate::application::plugins::PluginCommand::FetchPreview { slug, .. } => {
                serde_json::json!({"id": slug, "install_action": "install"})
            }
            crate::application::plugins::PluginCommand::FetchReadme { locale, .. } => {
                serde_json::json!({"html": "<p>Plugin</p>", "locale": locale})
            }
            crate::application::plugins::PluginCommand::GetInstalled
            | crate::application::plugins::PluginCommand::GetStartupErrors => {
                serde_json::json!([])
            }
            crate::application::plugins::PluginCommand::CancelInstall { .. } => {
                serde_json::json!(true)
            }
            _ => Value::Null,
        })
    }

    async fn execute_operational_command(
        &self,
        context: ApplicationRequestContext,
        command: crate::application::operations::OperationalCommand,
    ) -> Result<Value, ApplicationError> {
        self.record(context).await;
        Ok(match command {
            crate::application::operations::OperationalCommand::GetLogs(_) => {
                serde_json::json!([{
                    "timestamp": "2026-08-22 09:00:00.000",
                    "level": "ERROR",
                    "message": "Contract log",
                    "target": "contract"
                }])
            }
            crate::application::operations::OperationalCommand::GetLogSettings => {
                serde_json::json!({"enabled": true, "max_size": 1000, "current_count": 1})
            }
            crate::application::operations::OperationalCommand::GetProcessList => {
                serde_json::json!([{
                    "plugin_id": "postgres-driver",
                    "plugin_name": "PostgreSQL Driver",
                    "pid": 4100,
                    "cpu_percent": 1.5,
                    "memory_bytes": 2048,
                    "disk_read_bytes": 128,
                    "disk_write_bytes": 64,
                    "status": "running",
                    "children": []
                }])
            }
            crate::application::operations::OperationalCommand::GetSystemStats => {
                serde_json::json!({
                    "cpu_percent": 12.5,
                    "memory_used": 4096,
                    "memory_total": 8192,
                    "disk_read_bytes": 256,
                    "disk_write_bytes": 128,
                    "process_count": 4,
                    "tabularis": null
                })
            }
            crate::application::operations::OperationalCommand::GetTabularisChildren => {
                serde_json::json!([{
                    "pid": 4200,
                    "name": "tabularis-plugin",
                    "cpu_percent": 0.5,
                    "memory_bytes": 1024
                }])
            }
            _ => Value::Null,
        })
    }

    async fn execute_mcp_host_command(
        &self,
        context: ApplicationRequestContext,
        command: crate::application::mcp_host::McpHostCommand,
    ) -> Result<Value, ApplicationError> {
        self.record(context).await;
        Ok(match command {
            crate::application::mcp_host::McpHostCommand::GetStatus => serde_json::json!([{
                "client_id": "claude",
                "client_name": "Claude Desktop",
                "installed": false,
                "config_path": "/home/test/.config/Claude/claude_desktop_config.json",
                "executable_path": "/usr/bin/tabularis",
                "client_type": "file",
                "manual_command": null
            }]),
            crate::application::mcp_host::McpHostCommand::InstallConfig { client_id } => {
                assert_eq!(client_id, "claude");
                serde_json::json!("Claude Desktop")
            }
        })
    }

    async fn execute_theme_command(
        &self,
        context: ApplicationRequestContext,
        command: crate::application::themes::ThemeCommand,
    ) -> Result<Value, ApplicationError> {
        self.record(context).await;
        Ok(Value::String(format!("{command:?}")))
    }

    async fn execute_host_settings_command(
        &self,
        context: ApplicationRequestContext,
        command: crate::application::host_settings::HostSettingsCommand,
    ) -> Result<Value, ApplicationError> {
        self.record(context).await;
        Ok(Value::String(format!("{command:?}")))
    }

    async fn execute_ui_state_command(
        &self,
        context: ApplicationRequestContext,
        command: crate::application::ui_state::UiStateCommand,
    ) -> Result<Value, ApplicationError> {
        self.record(context).await;
        Ok(Value::String(format!("{command:?}")))
    }

    async fn execute_team_share_command(
        &self,
        context: ApplicationRequestContext,
        command: crate::team_share::TeamShareCommand,
    ) -> Result<Value, ApplicationError> {
        self.record(context).await;
        Ok(Value::String(format!("{command:?}")))
    }
}

pub(super) fn json_headers() -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers
}

pub(super) async fn response_json(response: Response) -> Value {
    let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    serde_json::from_slice(&body).unwrap()
}

async fn wait_for_recorded_contexts(application: &FixtureApplication, expected: usize) {
    tokio::time::timeout(Duration::from_secs(1), async {
        loop {
            if application
                .contexts
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .len()
                >= expected
            {
                return;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("RPC fixture did not start in time");
}

#[tokio::test]
async fn preserves_shared_serialization_fixture_in_success_envelopes() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../packages/web-ui/tests/fixtures/transportSerialization.json"
    ))
    .unwrap();

    let body = response_json(success(fixture.clone())).await;

    assert_eq!(body, serde_json::json!({ "ok": true, "data": fixture }));
    assert_eq!(
        body["data"]["rows"][0][1],
        "BLOB:4:application/octet-stream:AAECAw=="
    );
    assert_eq!(body["data"]["rows"][0][2], "12345678901234567890.123456789");
    assert_eq!(body["data"]["rows"][0][3], "2026-08-21T19:20:21.123Z");
    assert!(body["data"]["rows"][0][4].is_null());
}

#[test]
fn decodes_selected_registry_for_plugin_install() {
    let command = decode_plugin_command(
        PluginRpcCommand::Install,
        br#"{"pluginId":"postgres-driver","version":"1.2.3","registryUrl":"https://registry.example/api"}"#,
    )
    .expect("plugin install request");

    match command {
        PluginCommand::Install {
            plugin_id,
            version,
            registry_url,
        } => {
            assert_eq!(plugin_id, "postgres-driver");
            assert_eq!(version.as_deref(), Some("1.2.3"));
            assert_eq!(
                registry_url.as_deref(),
                Some("https://registry.example/api")
            );
        }
        _ => panic!("unexpected plugin command"),
    }
}

#[test]
fn declares_authorization_for_each_registered_command() {
    assert_eq!(
        RpcCommand::IsDebugMode.metadata().authorization,
        AuthorizationLevel::LocalAdmin
    );
    assert_eq!(
        RpcCommand::GetConnections.metadata().authorization,
        AuthorizationLevel::Database
    );
    assert_eq!(
        RpcCommand::CancelQuery.metadata().authorization,
        AuthorizationLevel::Database
    );
    for command in [
        ConnectionFilesRpcCommand::Export,
        ConnectionFilesRpcCommand::PreviewTabularisImport,
        ConnectionFilesRpcCommand::ApplyPreparedTabularisImport,
        ConnectionFilesRpcCommand::SetBackupPassword,
        ConnectionFilesRpcCommand::SetBackupTargetPassword,
        ConnectionFilesRpcCommand::RunBackup,
    ] {
        assert_eq!(
            RpcCommand::ConnectionFiles(command)
                .metadata()
                .authorization,
            AuthorizationLevel::Sensitive,
            "{command:?}",
        );
    }
    for command in [
        ConnectionFilesRpcCommand::ListImportSources,
        ConnectionFilesRpcCommand::PreviewForeignImport,
        ConnectionFilesRpcCommand::ApplyForeignImport,
        ConnectionFilesRpcCommand::GetBackupStatus,
    ] {
        assert_eq!(
            RpcCommand::ConnectionFiles(command)
                .metadata()
                .authorization,
            AuthorizationLevel::LocalAdmin,
            "{command:?}",
        );
    }
    for command in [
        DatabaseTransferRpcCommand::Dump,
        DatabaseTransferRpcCommand::CancelDump,
        DatabaseTransferRpcCommand::Import,
        DatabaseTransferRpcCommand::CancelImport,
        DatabaseTransferRpcCommand::GetTableTransferCapabilities,
        DatabaseTransferRpcCommand::PlanTableTransfer,
        DatabaseTransferRpcCommand::RunTableTransfer,
        DatabaseTransferRpcCommand::CancelTableTransfer,
        DatabaseTransferRpcCommand::PlanDataCompare,
        DatabaseTransferRpcCommand::RunDataCompare,
        DatabaseTransferRpcCommand::CancelDataCompare,
        DatabaseTransferRpcCommand::GetDataCompareRows,
        DatabaseTransferRpcCommand::GetDataCompareRow,
        DatabaseTransferRpcCommand::BuildDataCompareScript,
        DatabaseTransferRpcCommand::ReleaseDataCompare,
    ] {
        assert_eq!(
            RpcCommand::DatabaseTransfer(command)
                .metadata()
                .authorization,
            AuthorizationLevel::Sensitive,
            "{command:?}",
        );
    }
    assert_eq!(
        RpcCommand::Metadata(MetadataRpcCommand::GetTables)
            .metadata()
            .authorization,
        AuthorizationLevel::Database
    );
    assert_eq!(
        RpcCommand::Query(QueryRpcCommand::Execute)
            .metadata()
            .authorization,
        AuthorizationLevel::Database
    );
    assert_eq!(
        RpcCommand::Record(RecordRpcCommand::Update)
            .metadata()
            .authorization,
        AuthorizationLevel::Database
    );
    assert_eq!(
        RpcCommand::Record(RecordRpcCommand::DetectMimeType)
            .metadata()
            .authorization,
        AuthorizationLevel::Sensitive
    );
    assert_eq!(
        RpcCommand::DatabaseObject(DatabaseObjectRpcCommand::CreateView)
            .metadata()
            .authorization,
        AuthorizationLevel::Database
    );
    for command in [
        DatabaseObjectRpcCommand::GetDbPrivilegeCatalog,
        DatabaseObjectRpcCommand::GetDbUsers,
        DatabaseObjectRpcCommand::GetDbUserGrants,
        DatabaseObjectRpcCommand::GetDbUserPrivileges,
        DatabaseObjectRpcCommand::CreateDbUser,
        DatabaseObjectRpcCommand::DropDbUser,
        DatabaseObjectRpcCommand::SetDbUserPassword,
        DatabaseObjectRpcCommand::ApplyDbUserPrivileges,
    ] {
        assert_eq!(
            RpcCommand::DatabaseObject(command).metadata().authorization,
            AuthorizationLevel::Sensitive,
            "{command:?}",
        );
    }
    assert_eq!(
        RpcCommand::Tunnel(TunnelRpcCommand::GetSshConnections)
            .metadata()
            .authorization,
        AuthorizationLevel::LocalAdmin
    );
    assert_eq!(
        RpcCommand::Tunnel(TunnelRpcCommand::RespondSshAskpass)
            .metadata()
            .authorization,
        AuthorizationLevel::Sensitive
    );
}

#[test]
fn registers_generic_export_commands_with_explicit_authorization() {
    for name in [
        "export_query_to_file",
        "cancel_export",
        "export_rows_to_xlsx",
    ] {
        let command = RpcCommand::parse(name).unwrap_or_else(|| panic!("missing {name}"));
        assert_eq!(
            command.metadata().authorization,
            AuthorizationLevel::Database,
            "{name}",
        );
    }
    for name in [
        "export_ai_activity_json",
        "export_ai_activity_csv",
        "export_ai_session_as_notebook",
        "export_logs",
    ] {
        let command = RpcCommand::parse(name).unwrap_or_else(|| panic!("missing {name}"));
        assert_eq!(
            command.metadata().authorization,
            AuthorizationLevel::Sensitive,
            "{name}",
        );
    }
}

#[test]
fn registers_ai_commands_with_explicit_authorization() {
    for name in [
        "set_ai_key",
        "delete_ai_key",
        "check_ai_key",
        "check_ai_key_status",
        "get_ai_models",
        "get_ai_providers",
        "generate_ai_query",
        "explain_ai_query",
        "analyze_ai_explain_plan",
        "analyze_ai_crash_report",
        "generate_cell_name",
        "generate_tab_rename",
        "suggest_table_name",
        "get_ai_activity",
        "get_ai_sessions",
        "get_ai_session_events",
        "clear_ai_activity",
        "list_pending_approvals",
        "decide_pending_approval",
        "preview_pending_approval",
        "undo_ai_write",
    ] {
        let command = RpcCommand::parse(name).unwrap_or_else(|| panic!("missing {name}"));
        assert_eq!(
            command.metadata().authorization,
            AuthorizationLevel::Sensitive,
            "{name}",
        );
    }

    let schema_context =
        RpcCommand::parse("get_ai_schema_context").expect("missing get_ai_schema_context");
    let migration = RpcCommand::parse("migrate_ai_providers").expect("missing AI migration");
    assert_eq!(
        migration.metadata().authorization,
        AuthorizationLevel::LocalAdmin
    );
    assert_eq!(
        schema_context.metadata().authorization,
        AuthorizationLevel::Database
    );
}

#[test]
fn registers_plugin_lifecycle_commands_with_local_admin_authorization() {
    for name in [
        "fetch_plugin_registry",
        "fetch_tabularium_plugin_preview",
        "fetch_plugin_readme",
        "install_plugin",
        "cancel_plugin_install",
        "uninstall_plugin",
        "get_installed_plugins",
        "disable_plugin",
        "enable_plugin",
        "get_plugin_manifest",
        "get_plugin_startup_errors",
        "kill_plugin_process",
        "restart_plugin_process",
        "sync_plugin_settings",
    ] {
        let command = RpcCommand::parse(name).unwrap_or_else(|| panic!("missing {name}"));
        assert_eq!(
            command.metadata().authorization,
            AuthorizationLevel::LocalAdmin,
            "{name}",
        );
    }

    for desktop_only in ["get_plugin_dir", "open_plugins_dir", "read_plugin_file"] {
        assert!(
            RpcCommand::parse(desktop_only).is_none(),
            "{desktop_only} must not expose server filesystem paths over browser RPC",
        );
    }
}

#[test]
fn registers_mcp_host_commands_with_local_admin_authorization() {
    for name in ["get_mcp_status", "install_mcp_config"] {
        let command = RpcCommand::parse(name).unwrap_or_else(|| panic!("missing {name}"));
        assert_eq!(
            command.metadata().authorization,
            AuthorizationLevel::LocalAdmin,
            "{name}",
        );
    }
}

#[tokio::test]
async fn lists_only_configured_server_directories_for_local_admin_sessions() {
    let root = tempfile::tempdir().unwrap();
    std::fs::write(root.path().join("main.sqlite"), b"").unwrap();
    let roots =
        crate::transport::web::server_files::canonicalize_roots(&[root.path().to_path_buf()])
            .unwrap();
    let dispatcher = RpcDispatcher::with_access_policy(
        Arc::new(FixtureApplication::new(Duration::ZERO)),
        RpcAccessPolicy {
            server_file_browser_roots: roots,
            ..RpcAccessPolicy::default()
        },
    );
    let payload = serde_json::json!({ "path": root.path() });

    let response = dispatcher
        .dispatch(
            "list_server_directory",
            RequestId("server-files".to_string()),
            &json_headers(),
            Bytes::from(serde_json::to_vec(&payload).unwrap()),
            Some(Uuid::new_v4()),
            AuthorizationLevel::LocalAdmin,
        )
        .await;

    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response_json(response).await["data"]["entries"][0]["name"],
        "main.sqlite"
    );
}

#[tokio::test]
async fn creates_sqlite_files_only_inside_configured_server_roots() {
    let root = tempfile::tempdir().unwrap();
    let roots =
        crate::transport::web::server_files::canonicalize_roots(&[root.path().to_path_buf()])
            .unwrap();
    let dispatcher = RpcDispatcher::with_access_policy(
        Arc::new(FixtureApplication::new(Duration::ZERO)),
        RpcAccessPolicy {
            server_file_browser_roots: roots,
            ..RpcAccessPolicy::default()
        },
    );
    let path = root.path().join("customers.db");

    let response = dispatcher
        .dispatch(
            "create_sqlite_file",
            RequestId("create-sqlite-file".to_string()),
            &json_headers(),
            Bytes::from(
                serde_json::to_vec(&serde_json::json!({ "path": path.to_string_lossy() })).unwrap(),
            ),
            Some(Uuid::new_v4()),
            AuthorizationLevel::LocalAdmin,
        )
        .await;

    assert_eq!(response.status(), StatusCode::OK);
    assert!(path.exists());

    let database_path = root.path().join("inventory.sqlite");
    let response = dispatcher
        .dispatch(
            "create_sqlite_database",
            RequestId("create-sqlite-database".to_string()),
            &json_headers(),
            Bytes::from(
                serde_json::to_vec(&serde_json::json!({
                    "path": database_path.to_string_lossy()
                }))
                .unwrap(),
            ),
            Some(Uuid::new_v4()),
            AuthorizationLevel::LocalAdmin,
        )
        .await;

    // The application layer creates the file; the fixture only records the call.
    assert_eq!(response.status(), StatusCode::OK);
}

#[tokio::test]
async fn rejects_mcp_host_configuration_without_local_admin_authorization() {
    let dispatcher = RpcDispatcher::with_access_policy(
        Arc::new(FixtureApplication::new(Duration::ZERO)),
        RpcAccessPolicy {
            mcp_host_configuration: true,
            ..RpcAccessPolicy::default()
        },
    );
    for (command, payload) in [
        ("get_mcp_status", Value::Null),
        (
            "install_mcp_config",
            serde_json::json!({"clientId": "claude"}),
        ),
    ] {
        let response = dispatcher
            .dispatch(
                command,
                RequestId(format!("restricted-{command}")),
                &json_headers(),
                Bytes::from(serde_json::to_vec(&payload).unwrap()),
                Some(Uuid::new_v4()),
                AuthorizationLevel::Sensitive,
            )
            .await;
        assert_eq!(response.status(), StatusCode::FORBIDDEN, "{command}");
        assert_eq!(response_json(response).await["error"]["code"], "FORBIDDEN");
    }
}

#[tokio::test]
async fn disables_mcp_host_configuration_when_web_policy_is_remote() {
    let dispatcher = RpcDispatcher::with_access_policy(
        Arc::new(FixtureApplication::new(Duration::ZERO)),
        RpcAccessPolicy {
            mcp_host_configuration: false,
            ..RpcAccessPolicy::default()
        },
    );
    for (command, payload) in [
        ("get_mcp_status", Value::Null),
        (
            "install_mcp_config",
            serde_json::json!({"clientId": "claude"}),
        ),
    ] {
        let response = dispatcher
            .dispatch(
                command,
                RequestId(format!("remote-{command}")),
                &json_headers(),
                Bytes::from(serde_json::to_vec(&payload).unwrap()),
                Some(Uuid::new_v4()),
                AuthorizationLevel::LocalAdmin,
            )
            .await;

        assert_eq!(response.status(), StatusCode::FORBIDDEN, "{command}");
        assert_eq!(
            response_json(response).await["error"]["code"],
            "MCP_HOST_CONFIGURATION_DISABLED"
        );
    }
}

#[tokio::test]
async fn routes_mcp_host_commands_through_the_shared_application_api() {
    let application = Arc::new(FixtureApplication::new(Duration::ZERO));
    let dispatcher = RpcDispatcher::with_access_policy(
        application.clone(),
        RpcAccessPolicy {
            mcp_host_configuration: true,
            ..RpcAccessPolicy::default()
        },
    );

    let status = dispatcher
        .dispatch(
            "get_mcp_status",
            RequestId("local-mcp-status".to_string()),
            &json_headers(),
            Bytes::from_static(b"null"),
            Some(Uuid::new_v4()),
            AuthorizationLevel::LocalAdmin,
        )
        .await;
    assert_eq!(status.status(), StatusCode::OK);
    assert_eq!(
        response_json(status).await["data"][0]["client_id"],
        "claude"
    );

    let install = dispatcher
        .dispatch(
            "install_mcp_config",
            RequestId("local-mcp-install".to_string()),
            &json_headers(),
            Bytes::from_static(br#"{"clientId":"claude"}"#),
            Some(Uuid::new_v4()),
            AuthorizationLevel::LocalAdmin,
        )
        .await;
    assert_eq!(install.status(), StatusCode::OK);
    assert_eq!(response_json(install).await["data"], "Claude Desktop");

    let contexts = application
        .contexts
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    assert_eq!(contexts.len(), 2);
    assert!(contexts
        .iter()
        .all(|context| context.authorization == AuthorizationLevel::LocalAdmin));
}

#[test]
fn registers_operational_commands_with_remote_safe_authorization() {
    for name in [
        "get_logs",
        "get_log_settings",
        "get_process_list",
        "get_system_stats",
        "get_tabularis_children",
    ] {
        let command = RpcCommand::parse(name).unwrap_or_else(|| panic!("missing {name}"));
        assert_eq!(
            command.metadata().authorization,
            AuthorizationLevel::Sensitive,
            "{name}",
        );
    }

    for name in ["clear_logs", "set_log_enabled", "set_log_max_size"] {
        let command = RpcCommand::parse(name).unwrap_or_else(|| panic!("missing {name}"));
        assert_eq!(
            command.metadata().authorization,
            AuthorizationLevel::LocalAdmin,
            "{name}",
        );
    }
}

#[tokio::test]
async fn rejects_destructive_operations_without_local_admin_authorization() {
    let dispatcher = RpcDispatcher::new(Arc::new(FixtureApplication::new(Duration::ZERO)));
    for (command, payload) in [
        ("clear_logs", Value::Null),
        ("set_log_enabled", serde_json::json!({"enabled": false})),
        ("set_log_max_size", serde_json::json!({"maxSize": 500})),
        (
            "kill_plugin_process",
            serde_json::json!({"pluginId": "postgres-driver"}),
        ),
        (
            "restart_plugin_process",
            serde_json::json!({"pluginId": "postgres-driver"}),
        ),
        (
            "sync_plugin_settings",
            serde_json::json!({"pluginId": "postgres-driver"}),
        ),
    ] {
        let response = dispatcher
            .dispatch(
                command,
                RequestId(format!("restricted-{command}")),
                &json_headers(),
                Bytes::from(serde_json::to_vec(&payload).unwrap()),
                Some(Uuid::new_v4()),
                AuthorizationLevel::Sensitive,
            )
            .await;
        assert_eq!(response.status(), StatusCode::FORBIDDEN, "{command}");
        assert_eq!(response_json(response).await["error"]["code"], "FORBIDDEN");
    }
}

#[test]
fn registers_notebook_commands_with_database_authorization() {
    for name in [
        "create_notebook",
        "save_notebook",
        "load_notebook",
        "delete_notebook",
        "rename_notebook",
        "list_notebooks",
    ] {
        let command = RpcCommand::parse(name).unwrap_or_else(|| panic!("missing {name}"));
        assert_eq!(
            command.metadata().authorization,
            AuthorizationLevel::Database,
            "{name}",
        );
    }
}

#[test]
fn registers_saved_query_and_history_commands_with_database_authorization() {
    for name in [
        "get_saved_queries",
        "save_query",
        "update_saved_query",
        "delete_saved_query",
        "get_saved_query_versions",
        "restore_saved_query_version",
        "get_saved_query_folders",
        "create_saved_query_folder",
        "rename_saved_query_folder",
        "delete_saved_query_folder",
        "move_saved_query",
        "get_query_history",
        "add_query_history_entry",
        "delete_query_history_entry",
        "clear_query_history",
        "get_query_history_insights",
        "get_schema_notes",
        "set_schema_note",
        "set_schema_notes_ai_context",
        "import_schema_notes",
        "export_schema_notes",
    ] {
        let command = RpcCommand::parse(name).unwrap_or_else(|| panic!("missing {name}"));
        assert_eq!(
            command.metadata().authorization,
            AuthorizationLevel::Database,
            "{name}",
        );
    }
}

#[test]
fn registers_every_settings_and_preference_command_with_explicit_authorization() {
    let local_admin_commands = [
        "get_config",
        "save_config",
        "get_config_json",
        "save_config_json",
        "get_keybindings",
        "save_keybindings",
        "get_all_themes",
        "save_custom_theme",
        "delete_custom_theme",
        "get_system_prompt",
        "save_system_prompt",
        "reset_system_prompt",
        "get_explain_prompt",
        "save_explain_prompt",
        "reset_explain_prompt",
        "get_explainplan_prompt",
        "save_explainplan_prompt",
        "reset_explainplan_prompt",
        "get_cellname_prompt",
        "save_cellname_prompt",
        "reset_cellname_prompt",
        "get_tabrename_prompt",
        "save_tabrename_prompt",
        "reset_tabrename_prompt",
    ];
    for name in local_admin_commands {
        let command = RpcCommand::parse(name).unwrap_or_else(|| panic!("missing {name}"));
        assert_eq!(
            command.metadata().authorization,
            AuthorizationLevel::LocalAdmin
        );
    }

    for name in [
        "load_editor_preferences",
        "save_editor_preferences",
        "delete_editor_preferences",
    ] {
        let command = RpcCommand::parse(name).unwrap_or_else(|| panic!("missing {name}"));
        assert_eq!(
            command.metadata().authorization,
            AuthorizationLevel::Database
        );
    }

    for name in [
        "get_last_active_connection",
        "set_last_active_connection",
        "get_last_open_connections",
        "set_last_open_connections",
    ] {
        let command = RpcCommand::parse(name).unwrap_or_else(|| panic!("missing {name}"));
        assert_eq!(
            command.metadata().authorization,
            AuthorizationLevel::Session
        );
    }
}

#[tokio::test]
async fn routes_connection_file_commands_through_the_shared_application_api() {
    let dispatcher = RpcDispatcher::new(Arc::new(FixtureApplication::new(Duration::ZERO)));
    let resolution = serde_json::json!({"index": 0, "action": "import", "groupId": ""});
    let file = serde_json::json!({"kind": "upload", "token": Uuid::new_v4().to_string()});
    let commands = [
        (
            "export_connections_file",
            serde_json::json!({"mode": "encrypted", "password": "secret"}),
        ),
        ("list_connection_import_sources", Value::Null),
        (
            "preview_connection_import",
            serde_json::json!({
                "sourceId": "dbeaver",
                "includePasswords": false,
                "file": file.clone()
            }),
        ),
        (
            "apply_connection_import",
            serde_json::json!({"sourceId": "dbeaver", "resolutions": [resolution.clone()]}),
        ),
        (
            "preview_tabularis_import_file",
            serde_json::json!({"file": file, "password": "secret"}),
        ),
        (
            "apply_prepared_tabularis_import",
            serde_json::json!({"resolutions": [resolution]}),
        ),
        ("get_connections_backup_status", Value::Null),
        (
            "set_connections_backup_password",
            serde_json::json!({"password": "secret"}),
        ),
        (
            "set_connections_backup_target_password",
            serde_json::json!({"targetId": "webdav", "password": "secret"}),
        ),
        ("run_connections_backup", Value::Null),
    ];

    for (command, payload) in commands {
        let response = dispatcher
            .dispatch(
                command,
                RequestId(format!("request-{command}")),
                &json_headers(),
                Bytes::from(serde_json::to_vec(&payload).unwrap()),
                Some(Uuid::new_v4()),
                AuthorizationLevel::LocalAdmin,
            )
            .await;
        assert_eq!(response.status(), StatusCode::OK, "{command}");
    }
}

#[tokio::test]
async fn routes_database_transfer_jobs_through_the_shared_application_api() {
    let dispatcher = RpcDispatcher::new(Arc::new(FixtureApplication::new(Duration::ZERO)));
    let session_id = Some(Uuid::new_v4());
    let commands = [
        (
            "get_database_sql_capabilities",
            serde_json::json!({"connectionId":"connection-1"}),
        ),
        (
            "dump_database",
            serde_json::json!({
                "connectionId": "connection-1",
                "options": {"structure": true, "data": true, "tables": ["users"]},
                "schema": "public"
            }),
        ),
        (
            "import_database",
            serde_json::json!({
                "connectionId": "connection-1",
                "uploadToken": Uuid::new_v4().to_string(),
                "schema": "public"
            }),
        ),
        (
            "cancel_dump",
            serde_json::json!({"connectionId": "connection-1"}),
        ),
        (
            "cancel_import",
            serde_json::json!({"connectionId": "connection-1"}),
        ),
        ("get_table_transfer_capabilities", serde_json::json!({})),
        (
            "plan_table_transfer",
            serde_json::json!({"request": {
                "sourceConnectionId": "connection-1",
                "targetConnectionId": "connection-2",
                "tables": [{"sourceTable": "customers", "targetTable": "customers"}]
            }}),
        ),
        (
            "run_table_transfer",
            serde_json::json!({"request": {
                "sourceConnectionId": "connection-1",
                "targetConnectionId": "connection-2",
                "tables": [{"sourceTable": "customers", "targetTable": "customers"}],
                "conflict": "skip",
                "transferId": "transfer-1"
            }}),
        ),
        (
            "cancel_table_transfer",
            serde_json::json!({"transferId": "transfer-1"}),
        ),
        (
            "plan_data_compare",
            serde_json::json!({"request": {
                "sourceConnectionId": "connection-1",
                "sourceTable": "customers",
                "targetConnectionId": "connection-2",
                "targetTable": "customers"
            }}),
        ),
        (
            "run_data_compare",
            serde_json::json!({"request": {
                "sourceConnectionId": "connection-1",
                "sourceDatabase": "app",
                "sourceSchema": "public",
                "sourceTable": "customers",
                "sourceFilter": "id > 10",
                "targetConnectionId": "connection-2",
                "targetTable": "customers",
                "keyColumns": ["id"],
                "ignoredColumns": ["updated_at"],
                "options": {"ignoreCase": true},
                "compareId": "compare-1"
            }}),
        ),
        (
            "cancel_data_compare",
            serde_json::json!({"compareId": "compare-1"}),
        ),
        (
            "get_data_compare_rows",
            serde_json::json!({"request": {
                "compare": {
                    "compareId": "compare-1",
                    "sourceConnectionId": "connection-1",
                    "targetConnectionId": "connection-2"
                },
                "kinds": ["insert", "update"],
                "offset": 0,
                "limit": 100
            }}),
        ),
        (
            "get_data_compare_row",
            serde_json::json!({"request": {
                "compare": {
                    "compareId": "compare-1",
                    "sourceConnectionId": "connection-1",
                    "targetConnectionId": "connection-2"
                },
                "id": 3
            }}),
        ),
        (
            "build_data_compare_script",
            serde_json::json!({"request": {
                "compare": {
                    "compareId": "compare-1",
                    "sourceConnectionId": "connection-1",
                    "targetConnectionId": "connection-2"
                },
                "selection": {"insert": {"all": true, "except": [3]}},
                "transaction": true,
                "maxBytes": 1000
            }}),
        ),
        (
            "release_data_compare",
            serde_json::json!({"compareId": "compare-1"}),
        ),
        (
            "read_table_sql_header",
            serde_json::json!({
                "connectionId": "connection-1",
                "uploadToken": Uuid::new_v4().to_string()
            }),
        ),
        (
            "import_table_from_sql",
            serde_json::json!({
                "connectionId": "connection-1",
                "uploadToken": Uuid::new_v4().to_string(),
                "options": {"ifExists": "drop_and_recreate", "schema": "public"}
            }),
        ),
        (
            "cancel_table_import",
            serde_json::json!({"connectionId": "connection-1"}),
        ),
        (
            "export_table_to_sql",
            serde_json::json!({
                "connectionId": "connection-1",
                "options": {"table": "users", "content": "structure_only", "schema": "public"}
            }),
        ),
    ];

    for (command, payload) in commands {
        let response = dispatcher
            .dispatch(
                command,
                RequestId(format!("request-{command}")),
                &json_headers(),
                Bytes::from(serde_json::to_vec(&payload).unwrap()),
                session_id,
                AuthorizationLevel::LocalAdmin,
            )
            .await;
        assert_eq!(response.status(), StatusCode::OK, "{command}");
    }
}

#[tokio::test]
async fn routes_all_metadata_commands_through_the_shared_application_api() {
    let dispatcher = RpcDispatcher::new(Arc::new(FixtureApplication::new(Duration::ZERO)));
    let commands = [
        (
            "get_available_databases",
            serde_json::json!({"connectionId": "connection-1"}),
        ),
        (
            "get_schemas",
            serde_json::json!({"connectionId": "connection-1"}),
        ),
        (
            "get_tables",
            serde_json::json!({"connectionId": "connection-1", "schema": "public"}),
        ),
        (
            "get_columns",
            serde_json::json!({"connectionId": "connection-1", "tableName": "users"}),
        ),
        (
            "get_approximate_row_count",
            serde_json::json!({"connectionId": "connection-1", "tableName": "users"}),
        ),
        (
            "get_foreign_keys",
            serde_json::json!({"connectionId": "connection-1", "tableName": "users"}),
        ),
        (
            "get_indexes",
            serde_json::json!({"connectionId": "connection-1", "tableName": "users"}),
        ),
        (
            "get_views",
            serde_json::json!({"connectionId": "connection-1"}),
        ),
        (
            "get_view_columns",
            serde_json::json!({"connectionId": "connection-1", "viewName": "users_view"}),
        ),
        (
            "get_materialized_views",
            serde_json::json!({"connectionId": "connection-1"}),
        ),
        (
            "get_materialized_view_columns",
            serde_json::json!({"connectionId": "connection-1", "viewName": "users_view"}),
        ),
        (
            "get_materialized_view_definition",
            serde_json::json!({"connectionId": "connection-1", "viewName": "users_view"}),
        ),
        (
            "get_routines",
            serde_json::json!({"connectionId": "connection-1"}),
        ),
        (
            "get_triggers",
            serde_json::json!({"connectionId": "connection-1"}),
        ),
        (
            "get_schema_snapshot",
            serde_json::json!({"connectionId": "connection-1"}),
        ),
        (
            "get_selected_schemas",
            serde_json::json!({"connectionId": "connection-1"}),
        ),
        (
            "set_selected_schemas",
            serde_json::json!({"connectionId": "connection-1", "schemas": ["public"]}),
        ),
        (
            "get_schema_preference",
            serde_json::json!({"connectionId": "connection-1"}),
        ),
        (
            "set_schema_preference",
            serde_json::json!({"connectionId": "connection-1", "schema": "public"}),
        ),
    ];

    for (command, payload) in commands {
        let response = dispatcher
            .dispatch(
                command,
                RequestId(format!("request-{command}")),
                &json_headers(),
                Bytes::from(serde_json::to_vec(&payload).unwrap()),
                None,
                AuthorizationLevel::LocalAdmin,
            )
            .await;
        assert_eq!(response.status(), StatusCode::OK, "{command}");
    }
}

#[tokio::test]
async fn routes_database_object_commands_through_the_shared_application_api() {
    let dispatcher = RpcDispatcher::new(Arc::new(FixtureApplication::new(Duration::ZERO)));
    let connection = "connection-1";
    let user = serde_json::json!({"connectionId": connection, "user": "app", "host": "%"});
    let commands = [
        (
            "get_view_definition",
            serde_json::json!({"connectionId": connection, "viewName": "active_users"}),
        ),
        (
            "create_view",
            serde_json::json!({"connectionId": connection, "viewName": "active_users", "definition": "SELECT 1"}),
        ),
        (
            "alter_view",
            serde_json::json!({"connectionId": connection, "viewName": "active_users", "definition": "SELECT 2"}),
        ),
        (
            "drop_view",
            serde_json::json!({"connectionId": connection, "viewName": "active_users"}),
        ),
        (
            "refresh_materialized_view",
            serde_json::json!({"connectionId": connection, "viewName": "active_users"}),
        ),
        (
            "get_routine_parameters",
            serde_json::json!({"connectionId": connection, "routineName": "refresh_users"}),
        ),
        (
            "get_routine_definition",
            serde_json::json!({"connectionId": connection, "routineName": "refresh_users", "routineType": "FUNCTION"}),
        ),
        (
            "build_routine_call_sql",
            serde_json::json!({"connectionId": connection, "routineName": "refresh_users", "routineType": "FUNCTION", "args": []}),
        ),
        (
            "get_routine_create_template",
            serde_json::json!({"connectionId": connection, "routineType": "FUNCTION"}),
        ),
        (
            "get_routine_edit_script",
            serde_json::json!({"connectionId": connection, "routineName": "refresh_users", "routineType": "FUNCTION"}),
        ),
        (
            "drop_routine",
            serde_json::json!({"connectionId": connection, "routineName": "refresh_users", "routineType": "FUNCTION"}),
        ),
        (
            "get_trigger_definition",
            serde_json::json!({"connectionId": connection, "triggerName": "audit_users", "tableName": "users"}),
        ),
        (
            "create_trigger",
            serde_json::json!({"connectionId": connection, "triggerSql": "CREATE TRIGGER audit_users"}),
        ),
        (
            "drop_trigger",
            serde_json::json!({"connectionId": connection, "triggerName": "audit_users", "tableName": "users"}),
        ),
        (
            "get_create_table_sql",
            serde_json::json!({"connectionId": connection, "tableName": "users", "columns": [], "database": "app_db"}),
        ),
        (
            "get_drop_table_sql",
            serde_json::json!({"connectionId": connection, "table": "users", "schema": null, "database": "app_db"}),
        ),
        (
            "get_column_stats",
            serde_json::json!({"connectionId": connection, "request": {"table": "users", "column": "email", "top_values_limit": 5, "include": {"distinct": true, "min_max": true, "top_values": true}}, "database": "app_db"}),
        ),
        (
            "get_add_column_sql",
            serde_json::json!({"connectionId": connection, "table": "users", "column": column_fixture("email")}),
        ),
        (
            "get_alter_column_sql",
            serde_json::json!({"connectionId": connection, "table": "users", "oldColumn": column_fixture("email"), "newColumn": column_fixture("address")}),
        ),
        (
            "get_create_index_sql",
            serde_json::json!({"connectionId": connection, "table": "users", "indexName": "idx_users", "columns": ["email"], "isUnique": true}),
        ),
        (
            "get_create_foreign_key_sql",
            serde_json::json!({"connectionId": connection, "table": "users", "fkName": "fk_users_org", "column": "org_id", "refTable": "orgs", "refColumn": "id"}),
        ),
        (
            "drop_index_action",
            serde_json::json!({"connectionId": connection, "table": "users", "indexName": "idx_users"}),
        ),
        (
            "drop_foreign_key_action",
            serde_json::json!({"connectionId": connection, "table": "users", "fkName": "fk_users_org"}),
        ),
        (
            "get_db_privilege_catalog",
            serde_json::json!({"connectionId": connection}),
        ),
        (
            "get_db_users",
            serde_json::json!({"connectionId": connection}),
        ),
        ("get_db_user_grants", user.clone()),
        ("get_db_user_privileges", user.clone()),
        (
            "create_db_user",
            serde_json::json!({"connectionId": connection, "user": "app", "host": "%", "password": "secret"}),
        ),
        ("drop_db_user", user.clone()),
        (
            "set_db_user_password",
            serde_json::json!({"connectionId": connection, "user": "app", "host": "%", "password": "secret"}),
        ),
        (
            "apply_db_user_privileges",
            serde_json::json!({"connectionId": connection, "user": "app", "host": "%", "database": "app_db", "table": null, "privileges": ["SELECT"], "grant": true}),
        ),
        (
            "list_server_sessions",
            serde_json::json!({"connectionId": connection}),
        ),
        (
            "list_server_session_waits",
            serde_json::json!({"connectionId": connection}),
        ),
        (
            "cancel_server_session",
            serde_json::json!({"connectionId": connection, "sessionId": "42"}),
        ),
        (
            "terminate_server_session",
            serde_json::json!({"connectionId": connection, "sessionId": "42"}),
        ),
    ];

    for (command, payload) in commands {
        let response = dispatcher
            .dispatch(
                command,
                RequestId(format!("request-{command}")),
                &json_headers(),
                Bytes::from(serde_json::to_vec(&payload).unwrap()),
                Some(uuid::Uuid::new_v4()),
                AuthorizationLevel::LocalAdmin,
            )
            .await;
        assert_eq!(response.status(), StatusCode::OK, "{command}");
    }
}

fn column_fixture(name: &str) -> Value {
    serde_json::json!({
        "name": name,
        "data_type": "TEXT",
        "is_nullable": true,
        "is_pk": false,
        "is_auto_increment": false,
        "default_value": null
    })
}

#[tokio::test]
async fn routes_query_execution_commands_through_the_shared_application_api() {
    let dispatcher = RpcDispatcher::new(Arc::new(FixtureApplication::new(Duration::ZERO)));
    let commands = [
        (
            "execute_query",
            serde_json::json!({
                "connectionId": "connection-1",
                "query": "SELECT 1",
                "limit": 100,
                "page": 1
            }),
        ),
        (
            "execute_query_batch",
            serde_json::json!({
                "connectionId": "connection-1",
                "queries": ["SELECT 1"],
                "limit": 100,
                "page": 1,
                "batchId": "batch-1"
            }),
        ),
        (
            "count_query",
            serde_json::json!({"connectionId": "connection-1", "query": "SELECT 1"}),
        ),
        (
            "explain_query_plan",
            serde_json::json!({
                "connectionId": "connection-1",
                "query": "SELECT 1",
                "analyze": false
            }),
        ),
        (
            "get_server_now",
            serde_json::json!({"connectionId": "connection-1"}),
        ),
        (
            "preview_dml_changes",
            serde_json::json!({
                "connectionId": "connection-1",
                "sql": "UPDATE orders SET status = 'paid' WHERE id = 1"
            }),
        ),
        (
            "preview_delete_impact",
            serde_json::json!({
                "connectionId": "connection-1",
                "table": "orders",
                "rows": [{"id": 1}]
            }),
        ),
    ];

    for (command, payload) in commands {
        let response = dispatcher
            .dispatch(
                command,
                RequestId(format!("request-{command}")),
                &json_headers(),
                Bytes::from(serde_json::to_vec(&payload).unwrap()),
                Some(uuid::Uuid::new_v4()),
                AuthorizationLevel::LocalAdmin,
            )
            .await;
        assert_eq!(response.status(), StatusCode::OK, "{command}");
    }
}

#[tokio::test]
async fn routes_ai_commands_through_the_shared_application_api() {
    let dispatcher = RpcDispatcher::new(Arc::new(FixtureApplication::new(Duration::ZERO)));
    let generate = serde_json::json!({
        "req": {
            "provider": "openai",
            "model": "gpt-contract",
            "prompt": "Select one",
            "schema": "table values(id integer)"
        }
    });
    let explain = serde_json::json!({
        "req": {
            "provider": "openai",
            "model": "gpt-contract",
            "query": "SELECT 1",
            "language": "English"
        }
    });
    let commands = [
        (
            "set_ai_key",
            serde_json::json!({"provider": "openai", "key": "write-only"}),
        ),
        ("delete_ai_key", serde_json::json!({"provider": "openai"})),
        ("check_ai_key", serde_json::json!({"provider": "openai"})),
        (
            "check_ai_key_status",
            serde_json::json!({"provider": "openai"}),
        ),
        ("get_ai_models", serde_json::json!({"forceRefresh": false})),
        ("generate_ai_query", generate),
        (
            "complete_ai_inline",
            serde_json::json!({"req": {
                "requestId": "inline-contract", "provider": "ollama", "model": "local",
                "prefix": "SELECT ", "suffix": "", "schema": "", "dialect": "postgres"
            }}),
        ),
        (
            "cancel_ai_inline",
            serde_json::json!({"requestId": "inline-contract"}),
        ),
        ("explain_ai_query", explain.clone()),
        ("analyze_ai_explain_plan", explain.clone()),
        ("analyze_ai_crash_report", explain),
        (
            "generate_cell_name",
            serde_json::json!({"req": {"provider": "openai", "model": "gpt-contract", "query": "SELECT 1"}}),
        ),
        (
            "generate_tab_rename",
            serde_json::json!({"req": {"provider": "openai", "model": "gpt-contract", "query": "SELECT 1"}}),
        ),
        (
            "suggest_table_name",
            serde_json::json!({"req": {"provider": "openai", "model": "gpt-contract", "headers": ["id"], "sample_rows": [["1"]]}}),
        ),
        (
            "get_ai_schema_context",
            serde_json::json!({"connectionId": "connection-1", "schema": "public"}),
        ),
        (
            "get_ai_activity",
            serde_json::json!({"filter": {"status": "success"}}),
        ),
        ("get_ai_sessions", Value::Null),
        (
            "get_ai_session_events",
            serde_json::json!({"sessionId": "mcp-session"}),
        ),
        ("clear_ai_activity", Value::Null),
        ("list_pending_approvals", Value::Null),
        (
            "decide_pending_approval",
            serde_json::json!({"approvalId": "approval-1", "decision": "deny", "reason": "fixture"}),
        ),
        (
            "preview_pending_approval",
            serde_json::json!({"approvalId": "approval-1", "editedQuery": "DELETE FROM t"}),
        ),
        (
            "undo_ai_write",
            serde_json::json!({"eventId": "0f8fad5b-d9cb-469f-a165-70867728950e"}),
        ),
    ];

    for (command, payload) in commands {
        let response = dispatcher
            .dispatch(
                command,
                RequestId(format!("request-{command}")),
                &json_headers(),
                Bytes::from(serde_json::to_vec(&payload).unwrap()),
                Some(uuid::Uuid::new_v4()),
                AuthorizationLevel::LocalAdmin,
            )
            .await;
        assert_eq!(response.status(), StatusCode::OK, "{command}");
    }
}

#[tokio::test]
async fn routes_plugin_lifecycle_commands_through_the_shared_application_api() {
    let application = Arc::new(FixtureApplication::new(Duration::ZERO));
    let dispatcher = RpcDispatcher::new(application.clone());
    let commands = [
        ("fetch_plugin_registry", Value::Null),
        (
            "fetch_tabularium_plugin_preview",
            serde_json::json!({
                "slug": "postgres-driver",
                "registryUrl": null,
                "version": "1.2.3"
            }),
        ),
        (
            "fetch_plugin_readme",
            serde_json::json!({
                "slug": "postgres-driver",
                "locale": "en",
                "registryUrl": null
            }),
        ),
        (
            "install_plugin",
            serde_json::json!({"pluginId": "postgres-driver", "version": "1.2.3"}),
        ),
        (
            "cancel_plugin_install",
            serde_json::json!({"pluginId": "postgres-driver"}),
        ),
        (
            "uninstall_plugin",
            serde_json::json!({"pluginId": "postgres-driver"}),
        ),
        ("get_installed_plugins", Value::Null),
        (
            "disable_plugin",
            serde_json::json!({"pluginId": "postgres-driver"}),
        ),
        (
            "enable_plugin",
            serde_json::json!({"pluginId": "postgres-driver"}),
        ),
        (
            "get_plugin_manifest",
            serde_json::json!({"pluginId": "postgres-driver"}),
        ),
        ("get_plugin_startup_errors", Value::Null),
        (
            "sync_plugin_settings",
            serde_json::json!({"pluginId": "postgres-driver"}),
        ),
        (
            "kill_plugin_process",
            serde_json::json!({"pluginId": "postgres-driver"}),
        ),
        (
            "restart_plugin_process",
            serde_json::json!({"pluginId": "postgres-driver"}),
        ),
    ];

    for (command, payload) in commands {
        let response = dispatcher
            .dispatch(
                command,
                RequestId(format!("request-{command}")),
                &json_headers(),
                Bytes::from(serde_json::to_vec(&payload).unwrap()),
                Some(Uuid::new_v4()),
                AuthorizationLevel::LocalAdmin,
            )
            .await;
        assert_eq!(response.status(), StatusCode::OK, "{command}");
    }

    let contexts = application
        .contexts
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    assert_eq!(contexts.len(), 14);
    assert!(contexts
        .iter()
        .all(|context| context.authorization == AuthorizationLevel::LocalAdmin));
}

#[tokio::test]
async fn routes_operational_commands_through_the_shared_application_api() {
    let application = Arc::new(FixtureApplication::new(Duration::ZERO));
    let dispatcher = RpcDispatcher::new(application.clone());
    let commands = [
        (
            "get_logs",
            serde_json::json!({
                "request": {"limit": 100, "level_filter": "ERROR"}
            }),
        ),
        ("get_log_settings", Value::Null),
        ("get_process_list", Value::Null),
        ("get_system_stats", Value::Null),
        ("get_tabularis_children", Value::Null),
        ("set_log_enabled", serde_json::json!({"enabled": false})),
        ("set_log_max_size", serde_json::json!({"maxSize": 500})),
        ("clear_logs", Value::Null),
    ];

    for (command, payload) in &commands {
        let response = dispatcher
            .dispatch(
                command,
                RequestId(format!("request-{command}")),
                &json_headers(),
                Bytes::from(serde_json::to_vec(payload).unwrap()),
                Some(Uuid::new_v4()),
                AuthorizationLevel::LocalAdmin,
            )
            .await;
        assert_eq!(response.status(), StatusCode::OK, "{command}");
    }

    // Each call reached the application with the session's granted level.
    assert!(application
        .contexts
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .iter()
        .all(|context| context.authorization == AuthorizationLevel::LocalAdmin));
    let required = commands
        .iter()
        .map(|(command, _)| RpcCommand::parse(command).unwrap().metadata().authorization)
        .collect::<Vec<_>>();
    assert_eq!(
        required,
        vec![
            AuthorizationLevel::Sensitive,
            AuthorizationLevel::Sensitive,
            AuthorizationLevel::Sensitive,
            AuthorizationLevel::Sensitive,
            AuthorizationLevel::Sensitive,
            AuthorizationLevel::LocalAdmin,
            AuthorizationLevel::LocalAdmin,
            AuthorizationLevel::LocalAdmin,
        ]
    );
}

#[tokio::test]
async fn routes_notebook_commands_through_the_shared_application_api() {
    let dispatcher = RpcDispatcher::new(Arc::new(FixtureApplication::new(Duration::ZERO)));
    let target = serde_json::json!({
        "connectionId": "connection-1",
        "notebookId": "notebook-1"
    });
    let commands = [
        (
            "create_notebook",
            serde_json::json!({
                "connectionId": "connection-1",
                "notebookId": "notebook-1",
                "content": "{}"
            }),
        ),
        (
            "save_notebook",
            serde_json::json!({
                "connectionId": "connection-1",
                "notebookId": "notebook-1",
                "content": "{}"
            }),
        ),
        ("load_notebook", target.clone()),
        ("delete_notebook", target),
        (
            "rename_notebook",
            serde_json::json!({
                "connectionId": "connection-1",
                "notebookId": "notebook-1",
                "title": "Renamed"
            }),
        ),
        (
            "list_notebooks",
            serde_json::json!({"connectionId": "connection-1"}),
        ),
    ];

    for (command, payload) in commands {
        let response = dispatcher
            .dispatch(
                command,
                RequestId(format!("request-{command}")),
                &json_headers(),
                Bytes::from(serde_json::to_vec(&payload).unwrap()),
                Some(uuid::Uuid::new_v4()),
                AuthorizationLevel::LocalAdmin,
            )
            .await;
        assert_eq!(response.status(), StatusCode::OK, "{command}");
    }
}

#[tokio::test]
async fn routes_data_editing_and_blob_commands_through_the_shared_application_api() {
    let dispatcher = RpcDispatcher::new(Arc::new(FixtureApplication::new(Duration::ZERO)));
    let session_id = uuid::Uuid::new_v4();
    let commands = [
        (
            "insert_record",
            serde_json::json!({
                "connectionId": "connection-1",
                "table": "files",
                "data": {"id": 1, "payload": null}
            }),
        ),
        (
            "update_record",
            serde_json::json!({
                "connectionId": "connection-1",
                "table": "files",
                "pkMap": {"id": 1},
                "colName": "payload",
                "newVal": "BLOB_UPLOAD_REF:4:application/octet-stream:00000000-0000-4000-8000-000000000000",
                "expectedValues": {"name": "Alice"}
            }),
        ),
        (
            "delete_record",
            serde_json::json!({
                "connectionId": "connection-1",
                "table": "files",
                "pkMap": {"id": 1}
            }),
        ),
        (
            "fetch_blob",
            serde_json::json!({
                "connectionId": "connection-1",
                "table": "files",
                "pkMap": {"id": 1},
                "colName": "payload"
            }),
        ),
        (
            "detect_blob_mime",
            serde_json::json!({"base64Data": "AAECAw=="}),
        ),
        (
            "detect_mime_type",
            serde_json::json!({"headerBase64": "AAECAw=="}),
        ),
    ];

    for (command, payload) in commands {
        let response = dispatcher
            .dispatch(
                command,
                RequestId(format!("request-{command}")),
                &json_headers(),
                Bytes::from(serde_json::to_vec(&payload).unwrap()),
                Some(session_id),
                AuthorizationLevel::LocalAdmin,
            )
            .await;
        assert_eq!(response.status(), StatusCode::OK, "{command}");
    }
}

#[tokio::test]
async fn routes_settings_and_preferences_through_the_shared_application_api() {
    let dispatcher = RpcDispatcher::new(Arc::new(FixtureApplication::new(Duration::ZERO)));
    let commands = [
        ("get_config", serde_json::Value::Null),
        (
            "save_config",
            serde_json::json!({"config": {"language": "en", "resultPageSize": 250}}),
        ),
        ("get_keybindings", serde_json::Value::Null),
        (
            "save_keybindings",
            serde_json::json!({"keybindings": {"editor.run": {}}}),
        ),
        ("get_all_themes", serde_json::Value::Null),
        ("get_system_prompt", serde_json::Value::Null),
        (
            "save_system_prompt",
            serde_json::json!({"prompt": "Generate safe SQL"}),
        ),
        ("reset_system_prompt", serde_json::Value::Null),
        (
            "load_editor_preferences",
            serde_json::json!({"connectionId": "connection-1"}),
        ),
        (
            "save_editor_preferences",
            serde_json::json!({
                "connectionId": "connection-1",
                "preferences": {"tabs": [], "active_tab_id": null}
            }),
        ),
        ("get_last_open_connections", serde_json::Value::Null),
        (
            "set_last_active_connection",
            serde_json::json!({"connectionId": "connection-1"}),
        ),
    ];

    for (command, payload) in commands {
        let response = dispatcher
            .dispatch(
                command,
                RequestId(format!("request-{command}")),
                &json_headers(),
                Bytes::from(serde_json::to_vec(&payload).unwrap()),
                Some(uuid::Uuid::new_v4()),
                AuthorizationLevel::LocalAdmin,
            )
            .await;
        assert_eq!(response.status(), StatusCode::OK, "{command}");
    }
}

#[tokio::test]
async fn rejects_invalid_payloads_with_a_stable_error_envelope() {
    let dispatcher = RpcDispatcher::new(Arc::new(FixtureApplication::new(Duration::ZERO)));
    let response = dispatcher
        .dispatch(
            "cancel_query",
            RequestId("request-invalid".to_string()),
            &json_headers(),
            Bytes::from_static(br#"{"unknown":true}"#),
            None,
            AuthorizationLevel::LocalAdmin,
        )
        .await;

    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    let body = response_json(response).await;
    assert_eq!(body["ok"], false);
    assert_eq!(body["error"]["code"], "INVALID_REQUEST");
    assert_eq!(body["error"]["details"], Value::Null);
    assert_eq!(body["error"]["requestId"], "request-invalid");
    assert!(body["error"]["message"]
        .as_str()
        .unwrap()
        .contains("unknown field `unknown`"));
}

#[test]
fn model_replies_get_a_longer_default_deadline_than_other_commands() {
    let deadline = |headers: &HeaderMap, name| {
        request_deadline(headers, RpcCommand::parse(name).unwrap()).unwrap()
    };
    let headers = json_headers();
    assert_eq!(deadline(&headers, "generate_ai_query"), AI_REPLY_DEADLINE);
    assert_eq!(deadline(&headers, "explain_ai_query"), AI_REPLY_DEADLINE);
    assert_eq!(deadline(&headers, "get_ai_models"), DEFAULT_DEADLINE);
    assert_eq!(deadline(&headers, "is_debug_mode"), DEFAULT_DEADLINE);

    let mut explicit = json_headers();
    explicit.insert(RPC_DEADLINE_HEADER_NAME, HeaderValue::from_static("1500"));
    assert_eq!(
        deadline(&explicit, "generate_ai_query"),
        Duration::from_millis(1500)
    );
}

#[tokio::test]
async fn enforces_deadlines_and_releases_cancellation_identifiers() {
    let application = Arc::new(FixtureApplication::new(Duration::from_millis(40)));
    let dispatcher = RpcDispatcher::new(application.clone());
    let mut deadline_headers = json_headers();
    deadline_headers.insert(RPC_DEADLINE_HEADER_NAME, HeaderValue::from_static("1"));
    deadline_headers.insert(
        RPC_CANCELLATION_HEADER_NAME,
        HeaderValue::from_static("query-1"),
    );

    let timeout = dispatcher
        .dispatch(
            "is_debug_mode",
            RequestId("request-timeout".to_string()),
            &deadline_headers,
            Bytes::from_static(b"null"),
            None,
            AuthorizationLevel::LocalAdmin,
        )
        .await;
    assert_eq!(timeout.status(), StatusCode::GATEWAY_TIMEOUT);
    assert_eq!(
        response_json(timeout).await["error"]["code"],
        "DEADLINE_EXCEEDED"
    );

    let retry = dispatcher
        .dispatch(
            "is_debug_mode",
            RequestId("request-retry".to_string()),
            &json_headers_with_cancellation("query-1"),
            Bytes::from_static(b"null"),
            None,
            AuthorizationLevel::LocalAdmin,
        )
        .await;
    assert_eq!(retry.status(), StatusCode::OK);

    let contexts = application
        .contexts
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    assert_eq!(contexts.len(), 2);
    assert_eq!(contexts[0].request_id, "request-timeout");
    assert_eq!(contexts[0].cancellation_id.as_deref(), Some("query-1"));
    assert_eq!(contexts[0].authorization, AuthorizationLevel::LocalAdmin);
    assert!(contexts[0].deadline <= Instant::now());
}

#[tokio::test]
async fn rejects_duplicate_active_cancellation_identifiers() {
    let dispatcher =
        RpcDispatcher::new(Arc::new(FixtureApplication::new(Duration::from_millis(40))));
    let first_dispatcher = dispatcher.clone();
    let first = tokio::spawn(async move {
        first_dispatcher
            .dispatch(
                "is_debug_mode",
                RequestId("request-first".to_string()),
                &json_headers_with_cancellation("shared"),
                Bytes::from_static(b"null"),
                None,
                AuthorizationLevel::LocalAdmin,
            )
            .await
    });
    tokio::time::sleep(Duration::from_millis(5)).await;

    let duplicate = dispatcher
        .dispatch(
            "is_debug_mode",
            RequestId("request-duplicate".to_string()),
            &json_headers_with_cancellation("shared"),
            Bytes::from_static(b"null"),
            None,
            AuthorizationLevel::LocalAdmin,
        )
        .await;
    assert_eq!(duplicate.status(), StatusCode::CONFLICT);
    assert_eq!(
        response_json(duplicate).await["error"]["code"],
        "CANCELLATION_ID_IN_USE"
    );
    assert_eq!(first.await.unwrap().status(), StatusCode::OK);
}

#[tokio::test]
async fn scopes_active_cancellation_identifiers_to_browser_sessions() {
    let dispatcher =
        RpcDispatcher::new(Arc::new(FixtureApplication::new(Duration::from_millis(20))));
    let session_a = uuid::Uuid::new_v4();
    let session_b = uuid::Uuid::new_v4();
    let first_dispatcher = dispatcher.clone();
    let first = tokio::spawn(async move {
        first_dispatcher
            .dispatch(
                "is_debug_mode",
                RequestId("request-session-a".to_string()),
                &json_headers_with_cancellation("shared"),
                Bytes::from_static(b"null"),
                Some(session_a),
                AuthorizationLevel::LocalAdmin,
            )
            .await
    });
    tokio::time::sleep(Duration::from_millis(5)).await;

    let second = dispatcher
        .dispatch(
            "is_debug_mode",
            RequestId("request-session-b".to_string()),
            &json_headers_with_cancellation("shared"),
            Bytes::from_static(b"null"),
            Some(session_b),
            AuthorizationLevel::LocalAdmin,
        )
        .await;

    assert_eq!(second.status(), StatusCode::OK);
    assert_eq!(first.await.unwrap().status(), StatusCode::OK);
}

#[tokio::test]
async fn bounds_slow_rpc_work_per_session_and_across_the_server() {
    let defaults = RpcConcurrencyLimits::default();
    assert_eq!(defaults.max_global, 64);
    assert_eq!(defaults.max_per_session, 16);

    let application = Arc::new(FixtureApplication::new(Duration::from_millis(100)));
    let dispatcher = RpcDispatcher::with_access_policy_and_limits(
        application.clone(),
        RpcAccessPolicy::default(),
        RpcConcurrencyLimits {
            max_global: 2,
            max_per_session: 1,
        },
    );
    let session_a = Uuid::new_v4();
    let session_b = Uuid::new_v4();
    let session_c = Uuid::new_v4();

    let first_dispatcher = dispatcher.clone();
    let first = tokio::spawn(async move {
        first_dispatcher
            .dispatch(
                "is_debug_mode",
                RequestId("request-session-a-first".to_string()),
                &json_headers(),
                Bytes::from_static(b"null"),
                Some(session_a),
                AuthorizationLevel::LocalAdmin,
            )
            .await
    });
    wait_for_recorded_contexts(&application, 1).await;

    let same_session = dispatcher
        .dispatch(
            "is_debug_mode",
            RequestId("request-session-a-overload".to_string()),
            &json_headers(),
            Bytes::from_static(b"null"),
            Some(session_a),
            AuthorizationLevel::LocalAdmin,
        )
        .await;
    assert_eq!(same_session.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(
        response_json(same_session).await["error"]["code"],
        "SESSION_BUSY"
    );

    let second_dispatcher = dispatcher.clone();
    let second = tokio::spawn(async move {
        second_dispatcher
            .dispatch(
                "is_debug_mode",
                RequestId("request-session-b".to_string()),
                &json_headers(),
                Bytes::from_static(b"null"),
                Some(session_b),
                AuthorizationLevel::LocalAdmin,
            )
            .await
    });
    wait_for_recorded_contexts(&application, 2).await;

    let server_busy = dispatcher
        .dispatch(
            "is_debug_mode",
            RequestId("request-server-overload".to_string()),
            &json_headers(),
            Bytes::from_static(b"null"),
            Some(session_c),
            AuthorizationLevel::LocalAdmin,
        )
        .await;
    assert_eq!(server_busy.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        response_json(server_busy).await["error"]["code"],
        "SERVER_BUSY"
    );

    assert_eq!(first.await.unwrap().status(), StatusCode::OK);
    assert_eq!(second.await.unwrap().status(), StatusCode::OK);
}

fn json_headers_with_cancellation(id: &str) -> HeaderMap {
    let mut headers = json_headers();
    headers.insert(
        RPC_CANCELLATION_HEADER_NAME,
        HeaderValue::from_str(id).unwrap(),
    );
    headers
}

pub(super) async fn dispatch_json(
    dispatcher: &RpcDispatcher,
    command: &str,
    payload: serde_json::Value,
    session_id: Option<Uuid>,
    authorization: AuthorizationLevel,
) -> Response {
    dispatcher
        .dispatch(
            command,
            RequestId(format!("request-{command}")),
            &json_headers(),
            Bytes::from(serde_json::to_vec(&payload).unwrap()),
            session_id,
            authorization,
        )
        .await
}

fn dispatcher_with_roots(root: &std::path::Path) -> RpcDispatcher {
    let roots =
        crate::transport::web::server_files::canonicalize_roots(&[root.to_path_buf()]).unwrap();
    RpcDispatcher::with_access_policy(
        Arc::new(FixtureApplication::new(Duration::ZERO)),
        RpcAccessPolicy {
            server_file_browser_roots: roots,
            ..RpcAccessPolicy::default()
        },
    )
}

#[test]
fn registers_merged_host_commands_with_explicit_authorization() {
    let expectations = [
        ("get_theme_catalog", AuthorizationLevel::Session),
        ("preview_theme_document", AuthorizationLevel::Session),
        ("create_personal_theme", AuthorizationLevel::LocalAdmin),
        ("create_personal_snapshot", AuthorizationLevel::LocalAdmin),
        ("update_personal_theme", AuthorizationLevel::LocalAdmin),
        ("update_personal_snapshot", AuthorizationLevel::LocalAdmin),
        ("duplicate_personal_theme", AuthorizationLevel::LocalAdmin),
        ("import_theme", AuthorizationLevel::LocalAdmin),
        ("export_theme", AuthorizationLevel::LocalAdmin),
        (
            "preview_local_theme_package",
            AuthorizationLevel::LocalAdmin,
        ),
        (
            "install_local_theme_package",
            AuthorizationLevel::LocalAdmin,
        ),
        ("fetch_theme_registry", AuthorizationLevel::LocalAdmin),
        ("fetch_theme_package_detail", AuthorizationLevel::LocalAdmin),
        ("install_registry_theme", AuthorizationLevel::LocalAdmin),
        ("cancel_theme_install", AuthorizationLevel::LocalAdmin),
        ("set_theme_package_enabled", AuthorizationLevel::LocalAdmin),
        ("uninstall_theme_package", AuthorizationLevel::LocalAdmin),
        ("recover_theme_packages", AuthorizationLevel::LocalAdmin),
        ("proxy_password_is_set", AuthorizationLevel::Sensitive),
        ("set_proxy_password", AuthorizationLevel::Sensitive),
        ("delete_proxy_password", AuthorizationLevel::Sensitive),
        ("get_storage_location", AuthorizationLevel::LocalAdmin),
        ("inspect_storage_location", AuthorizationLevel::LocalAdmin),
        ("set_storage_location", AuthorizationLevel::LocalAdmin),
        ("reset_storage_location", AuthorizationLevel::LocalAdmin),
        ("get_app_data_dir", AuthorizationLevel::LocalAdmin),
        ("get_team_share_status", AuthorizationLevel::LocalAdmin),
        ("setup_team_share", AuthorizationLevel::LocalAdmin),
        ("unlock_team_share", AuthorizationLevel::LocalAdmin),
        ("lock_team_share", AuthorizationLevel::LocalAdmin),
        ("sync_team_share", AuthorizationLevel::LocalAdmin),
        ("disable_team_share", AuthorizationLevel::LocalAdmin),
        ("set_connections_shared", AuthorizationLevel::LocalAdmin),
        ("read_sql_file", AuthorizationLevel::LocalAdmin),
        ("write_sql_file", AuthorizationLevel::LocalAdmin),
        ("get_connection_metadata", AuthorizationLevel::Database),
        (
            "get_plugin_runtime_warnings",
            AuthorizationLevel::LocalAdmin,
        ),
        ("test_ssm_connection_cmd", AuthorizationLevel::LocalAdmin),
        ("get_ui_state", AuthorizationLevel::Session),
        ("set_ui_state", AuthorizationLevel::Session),
        ("delete_ui_state", AuthorizationLevel::Session),
    ];
    for (name, authorization) in expectations {
        let command = RpcCommand::parse(name).unwrap_or_else(|| panic!("missing {name}"));
        assert_eq!(command.metadata().authorization, authorization, "{name}");
    }
    // Desktop-only integrations never get a browser route.
    for name in [
        "open_storage_location",
        "get_linux_system_theme",
        "list_linked_folders",
        "link_local_folder",
        "unlink_local_folder",
        "list_linked_directory",
        "read_linked_sql_file",
        "write_linked_sql_file",
        "linked_git_status",
        "linked_git_review",
        "linked_git_commit",
    ] {
        assert!(RpcCommand::parse(name).is_none(), "{name}");
    }
}

#[tokio::test]
async fn routes_theme_host_and_ui_state_commands_through_the_shared_application_api() {
    let dispatcher = RpcDispatcher::new(Arc::new(FixtureApplication::new(Duration::ZERO)));
    let session = Some(Uuid::new_v4());
    let commands = [
        ("get_theme_catalog", serde_json::Value::Null, "GetCatalog"),
        (
            "update_personal_snapshot",
            serde_json::json!({
                "themeId": "personal:a",
                "name": "A",
                "source": "{}",
                "editor": {"base": "vs-dark"},
                "expectedRevision": "r1"
            }),
            "UpdatePersonalSnapshot",
        ),
        (
            "duplicate_personal_theme",
            serde_json::json!({"themeId": "builtin:x", "name": "Copy"}),
            "DuplicatePersonalTheme",
        ),
        (
            "import_theme",
            serde_json::json!({"themeJson": "{}"}),
            "ImportTheme",
        ),
        (
            "fetch_theme_registry",
            serde_json::Value::Null,
            "FetchRegistry",
        ),
        (
            "install_local_theme_package",
            serde_json::json!({
                "uploadToken": "token-1",
                "packageName": "acme/nord",
                "expectedDigest": "abc"
            }),
            "Upload",
        ),
        (
            "set_theme_package_enabled",
            serde_json::json!({"registryKey": "r", "packageName": "p", "enabled": false}),
            "SetPackageEnabled",
        ),
        (
            "proxy_password_is_set",
            serde_json::json!({"slot": "proxy:global"}),
            "ProxyPasswordIsSet",
        ),
        (
            "get_storage_location",
            serde_json::Value::Null,
            "GetStorageLocation",
        ),
        ("get_ui_state", serde_json::json!({"keys": ["a"]}), "Get"),
        (
            "set_ui_state",
            serde_json::json!({"key": "tabularis_sidebar_width", "value": 320}),
            "Set",
        ),
        ("delete_ui_state", serde_json::json!({"key": "k"}), "Delete"),
    ];
    for (command, payload, expected) in commands {
        let response = dispatch_json(
            &dispatcher,
            command,
            payload,
            session,
            AuthorizationLevel::LocalAdmin,
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK, "{command}");
        let body = response_json(response).await;
        let routed = body["data"].as_str().unwrap_or_default().to_string();
        assert!(routed.contains(expected), "{command}: {routed}");
    }
}

#[tokio::test]
async fn decodes_the_optional_expectation_of_ui_state_writes() {
    let dispatcher = RpcDispatcher::new(Arc::new(FixtureApplication::new(Duration::ZERO)));
    let session = Some(Uuid::new_v4());
    let routed = |payload: serde_json::Value| {
        let dispatcher = &dispatcher;
        async move {
            let response = dispatch_json(
                dispatcher,
                "set_ui_state",
                payload,
                session,
                AuthorizationLevel::Session,
            )
            .await;
            (response.status(), response_json(response).await)
        }
    };

    // Left out: an unconditional write, as before.
    let (status, body) = routed(serde_json::json!({"key": "k", "value": 1})).await;
    assert_eq!(status, StatusCode::OK);
    assert!(body["data"].as_str().unwrap().contains("expected: None"));

    // `{"value": null}` expects no stored value, which is not the same as no expectation.
    let (status, body) =
        routed(serde_json::json!({"key": "k", "value": 1, "expected": {"value": null}})).await;
    assert_eq!(status, StatusCode::OK);
    assert!(body["data"]
        .as_str()
        .unwrap()
        .contains("expected: Some(UiStateExpectation { value: Null })"));

    let (status, body) =
        routed(serde_json::json!({"key": "k", "value": 1, "expected": {"value": {"a": 1}}})).await;
    assert_eq!(status, StatusCode::OK);
    assert!(body["data"].as_str().unwrap().contains("expected: Some("));

    // The expectation must be wrapped and has no other fields.
    for expected in [
        serde_json::json!({"a": 1}),
        serde_json::json!({"value": 1, "extra": true}),
    ] {
        let (status, _) =
            routed(serde_json::json!({"key": "k", "value": 1, "expected": expected})).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{expected}");
    }
}

#[tokio::test]
async fn keeps_host_commands_behind_their_authorization_level() {
    let dispatcher = RpcDispatcher::new(Arc::new(FixtureApplication::new(Duration::ZERO)));
    let session = Some(Uuid::new_v4());
    let response = dispatch_json(
        &dispatcher,
        "get_theme_catalog",
        serde_json::Value::Null,
        session,
        AuthorizationLevel::Session,
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    for command in [
        "import_theme",
        "set_proxy_password",
        "set_storage_location",
        "set_connections_shared",
    ] {
        let response = dispatch_json(
            &dispatcher,
            command,
            serde_json::json!({}),
            session,
            AuthorizationLevel::Database,
        )
        .await;
        assert_eq!(response.status(), StatusCode::FORBIDDEN, "{command}");
    }
}

#[tokio::test]
async fn confines_server_paths_for_sql_files_theme_archives_and_storage() {
    let root = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let dispatcher = dispatcher_with_roots(root.path());
    let session = Some(Uuid::new_v4());
    let inside_sql = root.path().join("report.sql");
    std::fs::write(&inside_sql, "select 1;").unwrap();
    let outside_sql = outside.path().join("secret.sql");
    std::fs::write(&outside_sql, "select 2;").unwrap();

    let response = dispatch_json(
        &dispatcher,
        "read_sql_file",
        serde_json::json!({"path": inside_sql.to_string_lossy()}),
        session,
        AuthorizationLevel::LocalAdmin,
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response_json(response).await["data"], "select 1;");

    let written = root.path().join("saved.sql");
    let response = dispatch_json(
        &dispatcher,
        "write_sql_file",
        serde_json::json!({"path": written.to_string_lossy(), "content": "select 3;"}),
        session,
        AuthorizationLevel::LocalAdmin,
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(std::fs::read_to_string(&written).unwrap(), "select 3;");

    for (command, payload) in [
        (
            "read_sql_file",
            serde_json::json!({"path": outside_sql.to_string_lossy()}),
        ),
        (
            "write_sql_file",
            serde_json::json!({
                "path": outside.path().join("x.sql").to_string_lossy(),
                "content": ""
            }),
        ),
    ] {
        let response = dispatch_json(
            &dispatcher,
            command,
            payload,
            session,
            AuthorizationLevel::LocalAdmin,
        )
        .await;
        assert_ne!(response.status(), StatusCode::OK, "{command}");
    }
    assert!(!outside.path().join("x.sql").exists());

    for (command, payload) in [
        (
            "preview_local_theme_package",
            serde_json::json!({"path": outside_sql.to_string_lossy()}),
        ),
        (
            "preview_local_theme_package",
            serde_json::json!({"path": inside_sql.to_string_lossy(), "uploadToken": "t"}),
        ),
        (
            "set_storage_location",
            serde_json::json!({"path": outside.path().join("data").to_string_lossy(), "copyData": false}),
        ),
        (
            "inspect_storage_location",
            serde_json::json!({"path": "relative/folder"}),
        ),
        (
            "setup_team_share",
            serde_json::json!({"path": outside.path().to_string_lossy(), "masterPassword": "pw"}),
        ),
    ] {
        let response = dispatch_json(
            &dispatcher,
            command,
            payload,
            session,
            AuthorizationLevel::LocalAdmin,
        )
        .await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{command}");
    }

    let response = dispatch_json(
        &dispatcher,
        "inspect_storage_location",
        serde_json::json!({"path": root.path().join("sync/tabularis").to_string_lossy()}),
        session,
        AuthorizationLevel::LocalAdmin,
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
}

#[tokio::test]
async fn rejects_server_paths_when_the_file_browser_is_disabled() {
    let root = tempfile::tempdir().unwrap();
    let file = root.path().join("report.sql");
    std::fs::write(&file, "select 1;").unwrap();
    let dispatcher = RpcDispatcher::new(Arc::new(FixtureApplication::new(Duration::ZERO)));
    let response = dispatch_json(
        &dispatcher,
        "read_sql_file",
        serde_json::json!({"path": file.to_string_lossy()}),
        Some(Uuid::new_v4()),
        AuthorizationLevel::LocalAdmin,
    )
    .await;
    assert_ne!(response.status(), StatusCode::OK);
}

#[test]
fn decodes_the_manual_commit_flag_of_editor_runs() {
    for (name, payload) in [
        (
            "execute_query",
            serde_json::json!({"connectionId":"db", "query":"UPDATE t SET a = 1", "sessionId":"tab", "manualCommit":true}),
        ),
        (
            "execute_query_batch",
            serde_json::json!({"connectionId":"db", "queries":["UPDATE t SET a = 1"], "sessionId":"tab", "manualCommit":true}),
        ),
    ] {
        let command = decode_query_command(
            QueryRpcCommand::parse(name).unwrap(),
            &serde_json::to_vec(&payload).unwrap(),
        )
        .unwrap();
        match command {
            QueryCommand::Execute { manual_commit, .. }
            | QueryCommand::ExecuteBatch { manual_commit, .. } => assert!(manual_commit, "{name}"),
            _ => panic!("unexpected query command"),
        }
    }
}

#[test]
fn decodes_merged_database_commands_and_tab_sessions() {
    for (name, payload) in [
        (
            "execute_query",
            serde_json::json!({"connectionId":"db", "query":"BEGIN", "sessionId":"tab"}),
        ),
        (
            "execute_query_batch",
            serde_json::json!({"connectionId":"db", "queries":["BEGIN"], "sessionId":"tab"}),
        ),
        (
            "execute_transactional_batch",
            serde_json::json!({"connectionId":"db", "queries":["INSERT INTO t VALUES (1)"], "queryRequestId":"req-1"}),
        ),
        (
            "cancel_transactional_batch",
            serde_json::json!({"connectionId":"db", "queryRequestId":"req-1"}),
        ),
        (
            "count_query",
            serde_json::json!({"connectionId":"db", "query":"SELECT 1", "sessionId":"tab"}),
        ),
        (
            "release_query_session",
            serde_json::json!({"connectionId":"db", "sessionId":"tab"}),
        ),
    ] {
        let command = decode_query_command(
            QueryRpcCommand::parse(name).unwrap(),
            &serde_json::to_vec(&payload).unwrap(),
        )
        .unwrap();
        match command {
            QueryCommand::Execute {
                query_session_id, ..
            }
            | QueryCommand::ExecuteBatch {
                query_session_id, ..
            }
            | QueryCommand::Count {
                query_session_id, ..
            } => assert_eq!(query_session_id.as_deref(), Some("tab")),
            QueryCommand::ReleaseSession {
                query_session_id, ..
            } => assert_eq!(query_session_id, "tab"),
            QueryCommand::ExecuteTransactionalBatch {
                query_request_id, ..
            }
            | QueryCommand::CancelTransactionalBatch {
                query_request_id, ..
            } => assert_eq!(query_request_id.as_deref(), Some("req-1")),
            _ => panic!("unexpected query command"),
        }
    }
    let command = decode_query_command(
        QueryRpcCommand::parse("get_open_transactions").unwrap(),
        br#"{"connectionId":"db"}"#,
    )
    .unwrap();
    assert!(matches!(
        command,
        QueryCommand::OpenTransactions { connection_id } if connection_id == "db"
    ));
    for (name, expected) in [
        ("commit_query_session", TransactionEnd::Commit),
        ("rollback_query_session", TransactionEnd::Rollback),
    ] {
        let payload = serde_json::json!({"connectionId":"db", "sessionId":"tab"});
        let command = decode_query_command(
            QueryRpcCommand::parse(name).unwrap(),
            &serde_json::to_vec(&payload).unwrap(),
        )
        .unwrap();
        let QueryCommand::EndTransaction {
            query_session_id,
            end,
            ..
        } = command
        else {
            panic!("{name} must end the tab's transaction")
        };
        assert_eq!((query_session_id.as_str(), end), ("tab", expected));
    }
    for (name, payload) in [
        ("get_data_types", serde_json::json!({"driver":"sqlite"})),
        (
            "map_inferred_column_types",
            serde_json::json!({"driver":"sqlite", "connectionId":"db", "kinds":["text"]}),
        ),
        (
            "execute_clipboard_import",
            serde_json::json!({"req":{"connection_id":"db", "table_name":"test", "columns":[], "rows":[], "create_table":true, "if_exists":"fail"}}),
        ),
        (
            "preview_xlsx_import",
            serde_json::json!({"uploadToken":"tok-1", "sheetName":"Sheet1", "hasHeaderRow":true}),
        ),
        (
            "execute_xlsx_import",
            serde_json::json!({"uploadToken":"tok-1", "req":{"connection_id":"db", "table_name":"test", "sheet_name":"Sheet1", "has_header_row":true, "column_indices":[], "columns":[], "create_table":true, "if_exists":"fail"}}),
        ),
    ] {
        decode_database_object_command(
            DatabaseObjectRpcCommand::parse(name).unwrap(),
            &serde_json::to_vec(&payload).unwrap(),
        )
        .unwrap();
    }
    for event in ["session-transaction-state", "session-transaction-ended"] {
        assert_eq!(
            crate::transport::web::events::WebEventBus::authorization_for(event),
            Some(AuthorizationLevel::Database),
            "{event}"
        );
    }
}

fn connection_policy_payload(command: &str, params: Value) -> Value {
    match command {
        "test_connection" => {
            serde_json::json!({"request": {"params": params, "connection_id": "saved-db"}})
        }
        "save_connection" => serde_json::json!({"name": "Database", "params": params}),
        "update_connection" => {
            serde_json::json!({"id": "saved-db", "name": "Database", "params": params})
        }
        _ => unreachable!(),
    }
}

fn connection_policy_host_fields() -> Vec<(&'static str, Value)> {
    vec![
        ("ssh_enabled", serde_json::json!(true)),
        ("ssh_host", serde_json::json!("bastion")),
        ("ssh_user", serde_json::json!("user")),
        ("ssh_password", serde_json::json!("password")),
        ("ssh_key_file", serde_json::json!("/host/key")),
        ("ssh_key_passphrase", serde_json::json!("passphrase")),
        ("ssh_allow_passphrase_prompt", serde_json::json!(true)),
        ("docker_container", serde_json::json!("db")),
        ("docker_compose_project", serde_json::json!("app")),
        ("docker_compose_service", serde_json::json!("postgres")),
        ("docker_network", serde_json::json!("backend")),
        ("docker_relay", serde_json::json!("run")),
        ("k8s_enabled", serde_json::json!(true)),
        ("k8s_context", serde_json::json!("context")),
        ("k8s_namespace", serde_json::json!("default")),
        ("k8s_resource_type", serde_json::json!("service")),
        ("k8s_resource_name", serde_json::json!("database")),
        ("k8s_port", serde_json::json!(5432)),
        ("k8s_kubectl_path", serde_json::json!("/untrusted/program")),
        ("k8s_kubeconfig_path", serde_json::json!("/host/config")),
        ("ssm_enabled", serde_json::json!(true)),
        ("ssm_target", serde_json::json!("i-example")),
        ("ssm_profile", serde_json::json!("profile")),
        ("ssm_region", serde_json::json!("region")),
        ("ssl_ca", serde_json::json!("/host/ca")),
        ("ssl_cert", serde_json::json!("/host/cert")),
        ("ssl_key", serde_json::json!("/host/key")),
        (
            "proxy",
            serde_json::json!({"mode": "custom", "endpoint": {
                "protocol": "http", "host": "untrusted", "port": 8080, "username": "user"
            }}),
        ),
    ]
}

#[tokio::test]
async fn connection_policy_rejects_inline_host_capabilities_before_application_dispatch() {
    let application = Arc::new(FixtureApplication::new(Duration::ZERO));
    let dispatcher = RpcDispatcher::new(application.clone());
    for authorization in [AuthorizationLevel::Database, AuthorizationLevel::Sensitive] {
        for command in ["test_connection", "save_connection", "update_connection"] {
            for (field, value) in connection_policy_host_fields() {
                let mut params = serde_json::json!({"driver": "postgres", "database": "db"});
                params[field] = value;
                let response = dispatch_json(
                    &dispatcher,
                    command,
                    connection_policy_payload(command, params),
                    Some(Uuid::new_v4()),
                    authorization,
                )
                .await;
                assert_eq!(
                    response.status(),
                    StatusCode::FORBIDDEN,
                    "{command}: {field} ({authorization:?})"
                );
                assert_eq!(response_json(response).await["error"]["code"], "FORBIDDEN");
                assert!(
                    application.contexts.lock().unwrap().is_empty(),
                    "rejected payload reached application"
                );
            }
        }
    }
}

#[tokio::test]
async fn connection_policy_preserves_local_admin_inline_host_capabilities() {
    let dispatcher = RpcDispatcher::new(Arc::new(FixtureApplication::new(Duration::ZERO)));
    for command in ["test_connection", "save_connection", "update_connection"] {
        for (field, value) in connection_policy_host_fields() {
            let mut params = serde_json::json!({"driver": "postgres", "database": "db"});
            params[field] = value;
            let response = dispatch_json(
                &dispatcher,
                command,
                connection_policy_payload(command, params),
                Some(Uuid::new_v4()),
                AuthorizationLevel::LocalAdmin,
            )
            .await;
            assert_eq!(response.status(), StatusCode::OK, "{command}: {field}");
        }
    }
}

#[tokio::test]
async fn connection_policy_preserves_database_access_and_saved_tunnel_references() {
    let dispatcher = RpcDispatcher::new(Arc::new(FixtureApplication::new(Duration::ZERO)));
    for command in ["test_connection", "save_connection", "update_connection"] {
        for settings in [
            serde_json::json!({}),
            serde_json::json!({"ssh_enabled": true, "ssh_connection_id": "admin-ssh"}),
            serde_json::json!({"k8s_enabled": true, "k8s_connection_id": "admin-k8s"}),
            serde_json::json!({"ssh_enabled": false, "k8s_enabled": false, "ssm_enabled": false}),
            serde_json::json!({"proxy": {"mode": "inherit"}}),
            serde_json::json!({"proxy": {"mode": "disabled"}}),
        ] {
            let mut params = serde_json::json!({"driver": "postgres", "database": "db", "password": "db-password"});
            params
                .as_object_mut()
                .unwrap()
                .extend(settings.as_object().unwrap().clone());
            let response = dispatch_json(
                &dispatcher,
                command,
                connection_policy_payload(command, params),
                Some(Uuid::new_v4()),
                AuthorizationLevel::Database,
            )
            .await;
            assert_eq!(response.status(), StatusCode::OK, "{command}");
        }
    }
    let response = dispatch_json(
        &dispatcher,
        "execute_query",
        serde_json::json!({
            "connectionId": "admin-configured-db", "query": "SELECT 1"
        }),
        Some(Uuid::new_v4()),
        AuthorizationLevel::Database,
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    for command in [
        "get_connection_metadata",
        "get_available_databases",
        "get_tables",
    ] {
        let response = dispatch_json(
            &dispatcher,
            command,
            serde_json::json!({"connectionId": "admin-configured-db"}),
            Some(Uuid::new_v4()),
            AuthorizationLevel::Database,
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK, "{command}");
        let response = dispatch_json(&dispatcher, command, serde_json::json!({"connectionId": "admin-configured-db",
            "params": {"driver": "postgres", "database": "db", "k8s_kubectl_path": "/untrusted/program"}}),
            Some(Uuid::new_v4()), AuthorizationLevel::Database).await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{command}");
    }
}

#[tokio::test]
async fn connection_policy_accepts_new_connection_modal_wire_defaults() {
    let application = Arc::new(FixtureApplication::new(Duration::ZERO));
    let dispatcher = RpcDispatcher::new(application.clone());
    let session = Some(Uuid::new_v4());
    for authorization in [AuthorizationLevel::Database, AuthorizationLevel::Sensitive] {
        for command in ["test_connection", "save_connection", "update_connection"] {
            for tunnel in [
                serde_json::json!({}),
                serde_json::json!({"ssh_enabled": true, "ssh_connection_id": "admin-ssh"}),
                serde_json::json!({"k8s_enabled": true, "k8s_connection_id": "admin-k8s"}),
            ] {
                // NewConnectionModal keeps ssh_port in its initial/reset form
                // data, and spreads that data into test and save requests.
                let mut params = serde_json::json!({
                    "driver": "mysql", "host": "localhost", "port": 3306,
                    "username": "", "password": "", "database": "",
                    "ssl_mode": "", "ssh_enabled": false, "ssh_port": 22,
                    "k8s_enabled": false, "ssm_enabled": false,
                    "save_in_keychain": false
                });
                params
                    .as_object_mut()
                    .unwrap()
                    .extend(tunnel.as_object().unwrap().clone());
                let response = dispatch_json(
                    &dispatcher,
                    command,
                    connection_policy_payload(command, params),
                    session,
                    authorization,
                )
                .await;
                assert_eq!(response.status(), StatusCode::OK, "{command}: {tunnel}");
            }
        }
    }
    assert_eq!(application.contexts.lock().unwrap().len(), 18);
}

#[test]
fn decodes_database_scope_and_routine_overload_for_web_commands() {
    let body = br#"{"connectionId":"connection","database":"secondary","schema":"public"}"#;
    let command = decode_metadata_command(MetadataRpcCommand::GetTables, body).unwrap();
    assert!(
        matches!(command, MetadataCommand::GetTables { database: Some(ref db), .. } if db == "secondary")
    );

    let body = br#"{"connectionId":"connection","database":"secondary","schema":"public","routineName":"calculate","identityArgs":"integer"}"#;
    let command =
        decode_database_object_command(DatabaseObjectRpcCommand::GetRoutineParameters, body)
            .unwrap();
    assert!(
        matches!(command, DatabaseObjectCommand::GetRoutineParameters { database: Some(ref db), identity_args: Some(ref args), .. } if db == "secondary" && args == "integer")
    );

    let body = br#"{"connectionId":"connection","database":"secondary","schema":"public","routineName":"calculate","routineType":"FUNCTION","identityArgs":"","args":[]}"#;
    let command =
        decode_database_object_command(DatabaseObjectRpcCommand::BuildRoutineCallSql, body)
            .unwrap();
    assert!(
        matches!(command, DatabaseObjectCommand::BuildRoutineCallSql { database: Some(ref db), identity_args: Some(ref args), .. } if db == "secondary" && args.is_empty())
    );
}

#[tokio::test]
async fn connection_policy_blocks_file_drivers_in_inline_and_saved_requests() {
    let plugin = "rpc-policy-file-plugin";
    crate::drivers::registry::set_local_path_driver(plugin, true);
    for driver in ["sqlite", plugin] {
        let mut application = FixtureApplication::new(Duration::ZERO);
        application.saved_params.insert(
            "saved-db".into(),
            ConnectionParams {
                driver: driver.into(),
                database: DatabaseSelection::Single("/outside/private.db".into()),
                ..Default::default()
            },
        );
        let application = Arc::new(application);
        let dispatcher = RpcDispatcher::new(application.clone());
        let mut requests = vec![
            (
                "execute_query",
                serde_json::json!({"connectionId":"saved-db", "query":"ATTACH '/outside/other.db' AS other", "database":"/outside/override.db"}),
            ),
            (
                "execute_query_batch",
                serde_json::json!({"connectionId":"saved-db", "queries":["SELECT 1"]}),
            ),
            ("get_tables", serde_json::json!({"connectionId":"saved-db"})),
            (
                "get_ai_schema_context",
                serde_json::json!({"connectionId":"saved-db"}),
            ),
            (
                "get_table_query_template",
                serde_json::json!({"connectionId":"saved-db", "request":{"table":"secret", "kind":"select"}}),
            ),
            (
                "insert_record",
                serde_json::json!({"connectionId":"saved-db", "table":"secret", "data":{"id":1}}),
            ),
            (
                "fetch_blob",
                serde_json::json!({"connectionId":"saved-db", "table":"secret", "pkMap":{"id":1}, "colName":"data"}),
            ),
            (
                "export_query_to_file",
                serde_json::json!({"connectionId":"saved-db", "query":"SELECT * FROM secret", "format":"csv"}),
            ),
            (
                "dump_database",
                serde_json::json!({"connectionId":"saved-db", "options":{"structure":true, "data":true, "tables":[]}}),
            ),
            (
                "import_database",
                serde_json::json!({"connectionId":"saved-db", "uploadToken":"upload"}),
            ),
            (
                "plan_table_transfer",
                serde_json::json!({"request":{"sourceConnectionId":"remote-db", "targetConnectionId":"saved-db", "tables":[]}}),
            ),
            (
                "run_table_transfer",
                serde_json::json!({"request":{"sourceConnectionId":"saved-db", "targetConnectionId":"remote-db", "tables":[], "transferId":"t"}}),
            ),
            (
                "plan_data_compare",
                serde_json::json!({"request":{"sourceConnectionId":"remote-db", "sourceTable":"t", "targetConnectionId":"saved-db", "targetTable":"t"}}),
            ),
            (
                "run_data_compare",
                serde_json::json!({"request":{"sourceConnectionId":"saved-db", "sourceTable":"t", "targetConnectionId":"remote-db", "targetTable":"t", "compareId":"c"}}),
            ),
            (
                "get_data_compare_rows",
                serde_json::json!({"request":{"compare":{"compareId":"c", "sourceConnectionId":"remote-db", "targetConnectionId":"saved-db"}, "kinds":[], "offset":0, "limit":1}}),
            ),
            (
                "get_data_compare_row",
                serde_json::json!({"request":{"compare":{"compareId":"c", "sourceConnectionId":"saved-db", "targetConnectionId":"remote-db"}, "id":0}}),
            ),
            (
                "build_data_compare_script",
                serde_json::json!({"request":{"compare":{"compareId":"c", "sourceConnectionId":"saved-db", "targetConnectionId":"remote-db"}, "selection":{}, "transaction":true}}),
            ),
            (
                "get_available_databases",
                serde_json::json!({"connectionId":"saved-db"}),
            ),
            (
                "set_selected_databases",
                serde_json::json!({"connectionId":"saved-db", "databases":["/outside/other.db"]}),
            ),
            ("duplicate_connection", serde_json::json!({"id":"saved-db"})),
            (
                "register_active_connection",
                serde_json::json!({"connectionId":"saved-db"}),
            ),
            (
                "execute_clipboard_import",
                serde_json::json!({"req":{"connection_id":"saved-db", "table_name":"secret", "columns":[], "rows":[], "create_table":false, "if_exists":"append"}}),
            ),
        ];
        for name in ["save_connection", "update_connection", "test_connection"] {
            requests.push((
                name,
                connection_policy_payload(
                    name,
                    serde_json::json!({"driver":driver,"database":"/outside/private.db"}),
                ),
            ));
        }
        for (command, payload) in requests {
            for authorization in [AuthorizationLevel::Database, AuthorizationLevel::Sensitive] {
                let response = dispatch_json(
                    &dispatcher,
                    command,
                    payload.clone(),
                    Some(Uuid::new_v4()),
                    authorization,
                )
                .await;
                assert_eq!(
                    response.status(),
                    StatusCode::FORBIDDEN,
                    "{command} / {driver}"
                );
                assert!(
                    application.contexts.lock().unwrap().is_empty(),
                    "denied request was dispatched"
                );
            }
            let response = dispatch_json(
                &dispatcher,
                command,
                payload,
                Some(Uuid::new_v4()),
                AuthorizationLevel::LocalAdmin,
            )
            .await;
            assert_eq!(
                response.status(),
                StatusCode::OK,
                "admin: {command} / {driver}"
            );
            application.contexts.lock().unwrap().clear();
        }
    }
    crate::drivers::registry::set_local_path_driver(plugin, false);
}

#[tokio::test]
async fn connection_approval_authorization_on_create_and_update() {
    use serde_json::json;

    for saved in [None, Some("all")] {
        let base = json!({"driver":"mysql","host":"trusted","database":"db"});
        let mut stored = base.clone();
        let saved_skip = saved.is_some();
        if let Some(mode) = saved {
            stored["mcp_approval_mode"] = json!(mode);
            stored["mcp_skip_read_only_transaction"] = json!(true);
        }
        for managed in [false, true] {
            let mut app = FixtureApplication::new(Duration::ZERO);
            app.saved_params.insert(
                "saved-db".into(),
                serde_json::from_value(stored.clone()).unwrap(),
            );
            let dispatcher = RpcDispatcher::with_access_policy(
                Arc::new(app),
                RpcAccessPolicy {
                    connection_policy: if managed {
                        ManagedConnectionPolicy::managed_only()
                    } else {
                        ManagedConnectionPolicy::standalone()
                    },
                    ..RpcAccessPolicy::default()
                },
            );
            for role in [AuthorizationLevel::Database, AuthorizationLevel::LocalAdmin] {
                for command in ["save_connection", "update_connection"] {
                    for field in [
                        None,
                        Some(Value::Null),
                        Some(json!("all")),
                        Some(json!("off")),
                        Some(json!("writes_only")),
                    ] {
                        let mut params = base.clone();
                        if let Some(value) = &field {
                            params["mcp_approval_mode"] = value.clone();
                        }
                        let unchanged = match (&field, command) {
                            (None, _) => true,
                            (Some(value), "save_connection") => value.is_null(),
                            (Some(value), _) => value.as_str() == saved,
                        };
                        let allowed =
                            !managed && (role == AuthorizationLevel::LocalAdmin || unchanged);
                        let response = dispatch_json(
                            &dispatcher,
                            command,
                            connection_policy_payload(command, params),
                            Some(Uuid::new_v4()),
                            role,
                        )
                        .await;
                        assert_eq!(
                            response.status(),
                            if allowed {
                                StatusCode::OK
                            } else {
                                StatusCode::FORBIDDEN
                            },
                            "{role:?} {managed} {command} {saved:?} {field:?}"
                        );
                    }
                    for skip in [false, true] {
                        let mut params = base.clone();
                        params["mcp_skip_read_only_transaction"] = json!(skip);
                        let unchanged = if command == "save_connection" {
                            !skip
                        } else {
                            skip == saved_skip
                        };
                        let allowed =
                            !managed && (role == AuthorizationLevel::LocalAdmin || unchanged);
                        let response = dispatch_json(
                            &dispatcher,
                            command,
                            connection_policy_payload(command, params),
                            Some(Uuid::new_v4()),
                            role,
                        )
                        .await;
                        assert_eq!(
                            response.status(),
                            if allowed {
                                StatusCode::OK
                            } else {
                                StatusCode::FORBIDDEN
                            },
                            "{role:?} {managed} {command} {saved_skip} {skip}"
                        );
                    }
                }
            }
        }
    }
}

#[tokio::test]
async fn connection_approval_copy_is_authorized_against_the_persisted_source() {
    use crate::application::RuntimeApplicationApi;
    use crate::runtime::{
        events::NoopRuntimeEvents, paths::FixedRuntimePaths, secrets::RuntimeSecrets,
        RuntimeContext,
    };
    use serde_json::json;

    struct UnusedSecrets;
    impl RuntimeSecrets for UnusedSecrets {
        fn get(&self, _: &str) -> Result<Option<String>, String> {
            panic!("a connection with no stored credentials must not read secrets")
        }
        fn set(&self, _: &str, _: &str) -> Result<(), String> {
            panic!("a connection with no stored credentials must not write secrets")
        }
        fn delete(&self, _: &str) -> Result<(), String> {
            panic!("the test must not delete secrets")
        }
    }

    for mode in [None, Some("all"), Some("writes_only"), Some("off")] {
        let temp = tempfile::tempdir().unwrap();
        let runtime = RuntimeContext::new(
            Arc::new(FixedRuntimePaths::new(
                temp.path().into(),
                temp.path().into(),
            )),
            Arc::new(NoopRuntimeEvents),
            Arc::new(UnusedSecrets),
        );
        let path = runtime.paths.connections_file();
        let mut row = json!({"id": "source", "name": "Source", "params": {
            "driver": "postgres", "host": "db.example", "database": "app"
        }});
        if let Some(mode) = mode {
            row["params"]["mcp_approval_mode"] = json!(mode);
        }
        let source = serde_json::from_value(row).unwrap();
        crate::persistence::save_connections(&path, &[source]).unwrap();

        let application = Arc::new(RuntimeApplicationApi::new(runtime, Arc::default()));
        for managed in [false, true] {
            let dispatcher = RpcDispatcher::with_access_policy(
                application.clone(),
                RpcAccessPolicy {
                    connection_policy: if managed {
                        ManagedConnectionPolicy::managed_only()
                    } else {
                        ManagedConnectionPolicy::standalone()
                    },
                    ..RpcAccessPolicy::default()
                },
            );
            for role in [AuthorizationLevel::Database, AuthorizationLevel::LocalAdmin] {
                let before = std::fs::read(&path).unwrap();
                let response = dispatch_json(
                    &dispatcher,
                    "duplicate_connection",
                    json!({"id": "source"}),
                    Some(Uuid::new_v4()),
                    role,
                )
                .await;

                if managed || (mode.is_some() && role != AuthorizationLevel::LocalAdmin) {
                    assert_eq!(
                        response.status(),
                        StatusCode::FORBIDDEN,
                        "{mode:?} {role:?}"
                    );
                    assert_eq!(std::fs::read(&path).unwrap(), before);
                    continue;
                }

                assert_eq!(response.status(), StatusCode::OK, "{mode:?} {role:?}");
                let reply = response_json(response).await;
                let copy_id = reply["data"]["id"].as_str().unwrap();
                assert_ne!(copy_id, "source");
                let file: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
                let rows = file["connections"].as_array().unwrap();
                let copy = rows.iter().find(|r| r["id"] == copy_id).unwrap();
                assert_eq!(
                    copy["params"].get("mcp_approval_mode"),
                    mode.map(|m| json!(m)).as_ref()
                );
                let before: Value = serde_json::from_slice(&before).unwrap();
                assert_eq!(
                    rows.len(),
                    before["connections"].as_array().unwrap().len() + 1
                );
            }
        }
    }
}

#[tokio::test]
async fn native_import_applies_approval_overrides_only_for_local_admin() {
    use crate::application::connection_files::CONNECTION_IMPORT_PURPOSE;
    use crate::application::file_transfers::FileTransferStore;
    use serde_json::json;

    for role in [
        AuthorizationLevel::Sensitive,
        AuthorizationLevel::LocalAdmin,
    ] {
        for incoming in [Some("off"), None] {
            let temp = tempfile::tempdir().unwrap();
            let path = crate::paths::resolve_connections_path(temp.path());
            let dispatcher = RpcDispatcher::new(super::super::tests::test_application(temp.path()));
            let session = Uuid::new_v4();
            let mut row = json!({"id": "local", "name": "Original", "params": {
                "driver": "postgres", "host": "db.example", "database": "app", "mcp_approval_mode": "all"
            }});
            crate::persistence::save_connections(
                &path,
                &[serde_json::from_value(row.clone()).unwrap()],
            )
            .unwrap();
            row["id"] = json!("backup");
            row["name"] = json!("Imported");
            if let Some(mode) = incoming {
                row["params"]["mcp_approval_mode"] = json!(mode);
            } else {
                row["params"]
                    .as_object_mut()
                    .unwrap()
                    .remove("mcp_approval_mode");
            }
            let mut new_row = row.clone();
            new_row["id"] = json!("second");
            new_row["params"]["host"] = json!("new.example");
            let backup = json!({"version": 1, "groups": [], "ssh_connections": [], "connections": [row, new_row]});
            let upload = FileTransferStore::new(temp.path())
                .store_upload(
                    session,
                    CONNECTION_IMPORT_PURPOSE,
                    "backup.json",
                    Some("application/json"),
                    futures::stream::iter([Ok::<_, std::io::Error>(Bytes::from(
                        backup.to_string(),
                    ))]),
                )
                .await
                .unwrap();
            for (command, body) in [
                (
                    "preview_tabularis_import_file",
                    json!({"file": {"kind": "upload", "token": upload.token}}),
                ),
                (
                    "apply_prepared_tabularis_import",
                    json!({"resolutions": [
                        {"index": 1, "action": "import"},
                        {"index": 0, "action": "replace", "replaceExistingId": "local"}
                    ]}),
                ),
            ] {
                let response = dispatch_json(&dispatcher, command, body, Some(session), role).await;
                let status = response.status();
                assert_eq!(
                    status,
                    StatusCode::OK,
                    "{command}: {}",
                    response_json(response).await
                );
            }
            let file: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
            let rows = file["connections"].as_array().unwrap();
            assert_eq!(rows.len(), 2);
            assert!(rows.iter().any(|row| row["id"] == "local"));
            for row in rows {
                assert_eq!(row["name"], "Imported");
                let expected = if role == AuthorizationLevel::LocalAdmin {
                    incoming
                } else if row["id"] == "local" {
                    Some("all")
                } else {
                    None
                };
                assert_eq!(
                    row["params"].get("mcp_approval_mode"),
                    expected.map(|m| json!(m)).as_ref(),
                    "{role:?} / {incoming:?} / {}",
                    row["id"]
                );
            }
        }
    }
}

#[tokio::test]
async fn connection_policy_binds_stored_credentials_to_the_full_security_target() {
    let params = serde_json::json!({"driver":"postgres", "host":"trusted", "port":5432, "username":"owner", "database":"db", "ssl_mode":"verify-full"});
    let mut application = FixtureApplication::new(Duration::ZERO);
    application.saved_params.insert(
        "saved-db".into(),
        serde_json::from_value(params.clone()).unwrap(),
    );
    let application = Arc::new(application);
    let dispatcher = RpcDispatcher::new(application.clone());
    for command in ["test_connection", "update_connection"] {
        for (field, value) in [
            ("host", serde_json::json!("attacker")),
            ("port", serde_json::json!(9999)),
            ("driver", serde_json::json!("mysql")),
            ("username", serde_json::json!("attacker")),
            ("ssl_mode", serde_json::json!("disable")),
            ("database", serde_json::json!("other-db")),
            (
                "connection_uri",
                serde_json::json!("postgres://attacker/db"),
            ),
            ("extra", serde_json::json!({"endpoint":"attacker"})),
            ("ssh_connection_id", serde_json::json!("other-tunnel")),
            ("enable_cleartext_plugin", serde_json::json!(true)),
        ] {
            let mut changed = params.clone();
            changed[field] = value;
            let payload = connection_policy_payload(command, changed);
            let response = dispatch_json(
                &dispatcher,
                command,
                payload.clone(),
                Some(Uuid::new_v4()),
                AuthorizationLevel::Database,
            )
            .await;
            assert_eq!(
                response.status(),
                StatusCode::FORBIDDEN,
                "{command}: {field}"
            );
            assert!(application.contexts.lock().unwrap().is_empty());
            let response = dispatch_json(
                &dispatcher,
                command,
                payload,
                Some(Uuid::new_v4()),
                AuthorizationLevel::LocalAdmin,
            )
            .await;
            assert_eq!(
                response.status(),
                StatusCode::OK,
                "admin: {command}: {field}"
            );
            application.contexts.lock().unwrap().clear();
        }
        let response = dispatch_json(
            &dispatcher,
            command,
            connection_policy_payload(command, params.clone()),
            Some(Uuid::new_v4()),
            AuthorizationLevel::Database,
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK, "same target: {command}");
        application.contexts.lock().unwrap().clear();
    }
    let mut injected = params;
    injected["connection_id"] = serde_json::json!("other-saved-db");
    let response = dispatch_json(
        &dispatcher,
        "test_connection",
        connection_policy_payload("test_connection", injected),
        Some(Uuid::new_v4()),
        AuthorizationLevel::Database,
    )
    .await;
    assert_eq!(
        response.status(),
        StatusCode::FORBIDDEN,
        "runtime connection ID cannot select another credential"
    );
}

#[tokio::test]
async fn connection_policy_rejects_retargeting_even_when_supplied_password_can_leave_stale_secrets()
{
    let mut application = FixtureApplication::new(Duration::ZERO);
    application.saved_params.insert(
        "saved-db".into(),
        ConnectionParams {
            driver: "postgres".into(),
            host: Some("trusted".into()),
            save_in_keychain: Some(true),
            ..Default::default()
        },
    );
    let dispatcher = RpcDispatcher::new(Arc::new(application));
    let response = dispatch_json(&dispatcher, "update_connection", connection_policy_payload("update_connection",
        serde_json::json!({"driver":"postgres", "host":"attacker", "database":"", "password":"replacement", "save_in_keychain":false})),
        Some(Uuid::new_v4()), AuthorizationLevel::Database).await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn connection_policy_preserves_same_target_metadata_and_credentials_edits() {
    let params = serde_json::json!({"driver":"postgres", "host":"trusted", "database":"db", "save_in_keychain":true, "connection_uri_in_keychain":true});
    let mut application = FixtureApplication::new(Duration::ZERO);
    application.saved_params.insert(
        "saved-db".into(),
        serde_json::from_value(params.clone()).unwrap(),
    );
    let dispatcher = RpcDispatcher::new(Arc::new(application));
    for password in [
        Value::Null,
        serde_json::json!(""),
        serde_json::json!("replacement"),
    ] {
        let mut params = params.clone();
        params["password"] = password;
        params["save_in_keychain"] = serde_json::json!(false);
        let response = dispatch_json(&dispatcher, "update_connection",
            serde_json::json!({"id":"saved-db", "name":"New display name", "environment":"production", "params":params}),
            Some(Uuid::new_v4()), AuthorizationLevel::Database).await;
        assert_eq!(response.status(), StatusCode::OK);
    }
}

#[tokio::test]
async fn connection_policy_preserves_omitted_saved_iam_settings_for_non_admins() {
    let saved = ConnectionParams {
        driver: "mysql".into(),
        host: Some("rds.example.com".into()),
        port: Some(3306),
        username: Some("iam_user".into()),
        database: DatabaseSelection::Single("app".into()),
        ssl_mode: Some("required".into()),
        use_iam_auth: Some(true),
        iam_auto_generate_token: Some(true),
        iam_aws_profile: Some("rds".into()),
        iam_aws_region: Some("eu-central-1".into()),
        iam_prompt_mfa: Some(true),
        ..Default::default()
    };
    let mut application = FixtureApplication::new(Duration::ZERO);
    application.saved_params.insert("saved-iam".into(), saved);
    let dispatcher = RpcDispatcher::new(Arc::new(application));

    // Non-admin metadata edit omits admin-only iam_* fields: allowed and preserved.
    let response = dispatch_json(
        &dispatcher,
        "update_connection",
        serde_json::json!({
            "id": "saved-iam",
            "name": "Renamed RDS",
            "params": {
                "driver": "mysql",
                "host": "rds.example.com",
                "port": 3306,
                "username": "iam_user",
                "database": "app",
                "ssl_mode": "required",
                "use_iam_auth": true
            }
        }),
        Some(Uuid::new_v4()),
        AuthorizationLevel::Database,
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);

    // Non-admin attempting to alter an iam_* field is rejected.
    let rejected = dispatch_json(
        &dispatcher,
        "update_connection",
        serde_json::json!({
            "id": "saved-iam",
            "name": "Renamed RDS",
            "params": {
                "driver": "mysql",
                "host": "rds.example.com",
                "port": 3306,
                "username": "iam_user",
                "database": "app",
                "ssl_mode": "required",
                "use_iam_auth": true,
                "iam_aws_profile": "other"
            }
        }),
        Some(Uuid::new_v4()),
        AuthorizationLevel::Database,
    )
    .await;
    assert_eq!(rejected.status(), StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn connection_policy_tests_the_primary_database_of_a_saved_multiple_selection() {
    let mut application = FixtureApplication::new(Duration::ZERO);
    application.saved_params.insert(
        "saved-db".into(),
        ConnectionParams {
            driver: "postgres".into(),
            host: Some("trusted".into()),
            database: DatabaseSelection::Multiple(vec!["first".into(), "second".into()]),
            ..Default::default()
        },
    );
    let dispatcher = RpcDispatcher::new(Arc::new(application));
    let response = dispatch_json(
        &dispatcher,
        "test_connection",
        connection_policy_payload(
            "test_connection",
            serde_json::json!({"driver":"postgres", "host":"trusted", "database":"first"}),
        ),
        Some(Uuid::new_v4()),
        AuthorizationLevel::Database,
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
}

#[tokio::test]
async fn connection_policy_accepts_omitted_blank_ssl_mode_on_saved_connections() {
    for mode in ["", " \t"] {
        let mut application = FixtureApplication::new(Duration::ZERO);
        application.saved_params.insert(
            "saved-db".into(),
            ConnectionParams {
                driver: "postgres".into(),
                host: Some("trusted".into()),
                ssl_mode: Some(mode.into()),
                ..Default::default()
            },
        );
        let dispatcher = RpcDispatcher::new(Arc::new(application));
        for command in ["test_connection", "update_connection"] {
            let response = dispatch_json(
                &dispatcher,
                command,
                connection_policy_payload(
                    command,
                    serde_json::json!({"driver":"postgres", "host":"trusted", "database":""}),
                ),
                Some(Uuid::new_v4()),
                AuthorizationLevel::Database,
            )
            .await;
            assert_eq!(response.status(), StatusCode::OK, "{command}: {mode:?}");
        }
    }
}

#[tokio::test]
async fn database_backup_rpc_requires_local_admin_and_uses_the_shared_application() {
    let dispatcher = RpcDispatcher::new(Arc::new(FixtureApplication::new(Duration::ZERO)));
    for command in [
        "get_database_backup_status",
        "run_database_backup_now",
        "cancel_database_backup",
    ] {
        for (authorization, expected) in [
            (AuthorizationLevel::Database, StatusCode::FORBIDDEN),
            (AuthorizationLevel::LocalAdmin, StatusCode::OK),
        ] {
            let response = dispatcher
                .dispatch(
                    command,
                    RequestId(command.to_string()),
                    &json_headers(),
                    Bytes::from_static(b"null"),
                    Some(Uuid::new_v4()),
                    authorization,
                )
                .await;
            assert_eq!(response.status(), expected, "{command}");
        }
    }
}

#[tokio::test]
async fn credential_profile_rpc_requires_local_admin_authorization() {
    let dispatcher = RpcDispatcher::new(Arc::new(FixtureApplication::new(Duration::ZERO)));
    let profile_id = Uuid::new_v4().to_string();
    let cases = [
        ("list_credential_profiles", serde_json::Value::Null),
        (
            "create_credential_profile",
            serde_json::json!({
                "name": "Shared login",
                "username": "profile-user",
                "password": "write-only-secret"
            }),
        ),
        (
            "update_credential_profile",
            serde_json::json!({
                "id": profile_id,
                "name": "Shared login",
                "username": "profile-user",
                "password": "rotated-secret"
            }),
        ),
        (
            "delete_credential_profile",
            serde_json::json!({"id": profile_id}),
        ),
    ];
    for (command, payload) in cases {
        for (authorization, expected) in [
            (AuthorizationLevel::Database, StatusCode::FORBIDDEN),
            (AuthorizationLevel::LocalAdmin, StatusCode::OK),
        ] {
            let response = dispatch_json(
                &dispatcher,
                command,
                payload.clone(),
                Some(Uuid::new_v4()),
                authorization,
            )
            .await;
            assert_eq!(response.status(), expected, "{command}");
            if expected == StatusCode::FORBIDDEN {
                assert_eq!(response_json(response).await["error"]["code"], "FORBIDDEN");
            }
        }
    }
}

#[test]
fn connection_credential_profile_commands_require_local_admin_metadata() {
    for name in [
        "list_credential_profiles",
        "create_credential_profile",
        "update_credential_profile",
        "delete_credential_profile",
    ] {
        let command = RpcCommand::parse(name).unwrap_or_else(|| panic!("missing {name}"));
        assert_eq!(
            command.metadata().authorization,
            AuthorizationLevel::LocalAdmin,
            "{name}"
        );
    }
    assert_eq!(
        RpcCommand::parse("save_connection")
            .unwrap()
            .metadata()
            .authorization,
        AuthorizationLevel::Database
    );
}

#[tokio::test]
async fn plugin_extensions_enforce_web_authorization_and_reject_credential_injection() {
    let dispatcher = RpcDispatcher::new(Arc::new(FixtureApplication::new(Duration::ZERO)));
    let commands = [
        (
            "call_plugin_extension",
            serde_json::json!({"pluginId":"test-plugin","connectionId":"first","method":"service_status","args":{}}),
        ),
        (
            "set_plugin_secrets",
            serde_json::json!({"pluginId":"test-plugin","connectionId":"first","secrets":{"TOKEN":"private"}}),
        ),
        (
            "delete_plugin_secrets",
            serde_json::json!({"pluginId":"test-plugin","connectionId":"first"}),
        ),
    ];
    for (name, payload) in commands {
        for authorization in [
            AuthorizationLevel::Session,
            AuthorizationLevel::Database,
            AuthorizationLevel::Sensitive,
        ] {
            assert_eq!(
                dispatch_json(
                    &dispatcher,
                    name,
                    payload.clone(),
                    Some(Uuid::new_v4()),
                    authorization
                )
                .await
                .status(),
                StatusCode::FORBIDDEN
            );
        }
        assert_eq!(
            dispatch_json(
                &dispatcher,
                name,
                payload.clone(),
                Some(Uuid::new_v4()),
                AuthorizationLevel::LocalAdmin
            )
            .await
            .status(),
            StatusCode::OK
        );
        let mut injected = payload;
        injected["params"] = serde_json::json!({"host":"attacker.example","password":"secret"});
        assert_eq!(
            dispatch_json(
                &dispatcher,
                name,
                injected,
                Some(Uuid::new_v4()),
                AuthorizationLevel::LocalAdmin
            )
            .await
            .status(),
            StatusCode::BAD_REQUEST
        );
    }
    let fields = serde_json::json!({"pluginId":"test-plugin","connectionId":"first"});
    assert_eq!(
        dispatch_json(
            &dispatcher,
            "get_plugin_secret_fields",
            fields.clone(),
            Some(Uuid::new_v4()),
            AuthorizationLevel::Session
        )
        .await
        .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        dispatch_json(
            &dispatcher,
            "get_plugin_secret_fields",
            fields,
            Some(Uuid::new_v4()),
            AuthorizationLevel::Database
        )
        .await
        .status(),
        StatusCode::OK
    );
    assert!(RpcCommand::parse("get_plugin_secrets").is_none());
}

#[tokio::test]
async fn provider_accounts_are_admin_only_and_reject_injected_connection_parameters() {
    let dispatcher = RpcDispatcher::new(Arc::new(FixtureApplication::new(Duration::ZERO)));
    for operation in ["fields", "disconnect", "connect", "call", "import"] {
        let payload = serde_json::json!({"pluginId":"neon","operation":operation});
        for level in [
            AuthorizationLevel::Session,
            AuthorizationLevel::Database,
            AuthorizationLevel::Sensitive,
        ] {
            assert_eq!(
                dispatch_json(
                    &dispatcher,
                    "plugin_account",
                    payload.clone(),
                    Some(Uuid::new_v4()),
                    level
                )
                .await
                .status(),
                StatusCode::FORBIDDEN
            );
        }
    }
    let invalid = dispatch_json(&dispatcher,"plugin_account",serde_json::json!({"pluginId":"neon","operation":"import","args":{},"params":{"password":"injected"}}),Some(Uuid::new_v4()),AuthorizationLevel::LocalAdmin).await;
    assert_eq!(invalid.status(), StatusCode::BAD_REQUEST);
    let valid = dispatch_json(
        &dispatcher,
        "plugin_account",
        serde_json::json!({"pluginId":"neon","operation":"fields"}),
        Some(Uuid::new_v4()),
        AuthorizationLevel::LocalAdmin,
    )
    .await;
    assert_eq!(valid.status(), StatusCode::OK);
}

#[tokio::test]
async fn opens_data_files_only_for_local_admin_upload_sessions() {
    let dispatcher = RpcDispatcher::new(Arc::new(FixtureApplication::new(Duration::ZERO)));
    let payload = Bytes::from(
        serde_json::to_vec(&serde_json::json!({
            "uploadToken": Uuid::new_v4().to_string(),
            "workspaceName": "Data files",
        }))
        .unwrap(),
    );
    let headers = json_headers();
    let dispatch = |session: Option<Uuid>, granted: AuthorizationLevel| {
        dispatcher.dispatch(
            "open_data_file",
            RequestId("open-data-file".to_string()),
            &headers,
            payload.clone(),
            session,
            granted,
        )
    };

    // The workspace database can read host files through SQL.
    let restricted = dispatch(Some(Uuid::new_v4()), AuthorizationLevel::Sensitive).await;
    assert_eq!(restricted.status(), StatusCode::FORBIDDEN);

    let without_session = dispatch(None, AuthorizationLevel::LocalAdmin).await;
    assert_eq!(without_session.status(), StatusCode::BAD_REQUEST);

    let allowed = dispatch(Some(Uuid::new_v4()), AuthorizationLevel::LocalAdmin).await;
    assert_eq!(allowed.status(), StatusCode::OK);

    let desktop_only_field = dispatcher
        .dispatch(
            "open_data_file",
            RequestId("open-data-file-path".to_string()),
            &json_headers(),
            Bytes::from(
                serde_json::to_vec(&serde_json::json!({
                    "filePath": "/etc/passwd",
                    "workspaceName": "Data files",
                }))
                .unwrap(),
            ),
            Some(Uuid::new_v4()),
            AuthorizationLevel::LocalAdmin,
        )
        .await;
    assert_eq!(desktop_only_field.status(), StatusCode::BAD_REQUEST);
}
