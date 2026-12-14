//! Exhaustive tenant-scope RPC authorization policy for `--access-scope tenant`.
//!
//! Mirrors `rpc_managed_policy.rs`: every `RpcCommand` variant (and every
//! sub-enum variant) is matched explicitly with no wildcard arm so adding a new
//! command without deciding its tenant behavior fails compilation.

use super::host_commands::{HostSettingsRpcCommand, ThemeRpcCommand, UiStateRpcCommand};
use super::{
    AiRpcCommand, ConnectionFilesRpcCommand, ConnectionRpcCommand, DatabaseObjectRpcCommand,
    DatabaseTransferRpcCommand, GenericExportRpcCommand, InvocationError, McpHostRpcCommand,
    MetadataRpcCommand, NotebookRpcCommand, OperationalRpcCommand, PersistenceRpcCommand,
    PluginRpcCommand, ProductivityRpcCommand, QueryRpcCommand, RecordRpcCommand, RpcCommand,
    TunnelRpcCommand, WriteUnlockRpcCommand,
};
use crate::application::{
    AccessGrantStore, ApplicationApi, ApplicationRequestContext, AuthenticatedPrincipal,
    ConnectionAccessTarget, DatabaseCheck,
};
use crate::models::{ConnectionParams, DatabaseSelection};
use serde_json::Value;

/// How `--access-scope tenant` classifies an RPC command.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum TenantAccess {
    /// Session-scoped read-only metadata allowed for any authenticated principal.
    AllowSession,
    /// Catalogue query filtered in `application/connections.rs` by `context.principal`.
    CatalogueFiltered,
    /// Requires a grant covering every referenced connection ID and its effective database.
    ConnectionScoped(TargetShape),
    /// Shared instance-wide store or privileged/unscoped operation: denied fail-closed in M1.
    DenyFailClosed,
}

/// How to extract `(connection_id, explicit_database, explicit_schema)` from the JSON body.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum TargetShape {
    /// Top-level `connectionId` (with optional `database` / `schema`).
    Standard,
    /// Top-level `id` (e.g. `get_connection_by_id`), connection-level grant check only.
    ConnectionIdField,
    /// `OpenSavedConnection` / `RegisterActiveConnection` / `DisconnectConnection` / `CancelQuery` / `GetAvailableDatabases`:
    /// connection-level grant check (effective database checked only if explicitly provided).
    ConnectionOnly,
    /// Nested `req.connection_id` (with optional `req.database` / `req.schema`) for clipboard/xlsx imports.
    NestedReq,
    /// Two-endpoint table transfer: `request.sourceConnectionId` + `request.targetConnectionId`.
    TableTransfer,
    /// Job-id-only cancel commands (`cancel_dump`, `cancel_import`, `cancel_export`, `cancel_table_transfer`, `cancel_table_import`, `cancel_transactional_batch`).
    /// These operate on session-owned jobs; allowed for authenticated principals.
    SessionJobOnly,
}

#[derive(Clone, Debug)]
struct RawTarget {
    connection_id: String,
    explicit_database: Option<String>,
    explicit_schema: Option<String>,
    require_effective_database: bool,
}

/// Every command has an explicit entry. No catch-all `_` arms are permitted.
pub(super) fn access(command: RpcCommand) -> TenantAccess {
    match command {
        RpcCommand::IsDebugMode => TenantAccess::AllowSession,
        RpcCommand::GetConnections => TenantAccess::CatalogueFiltered,
        RpcCommand::CancelQuery => TenantAccess::ConnectionScoped(TargetShape::ConnectionOnly),
        // Host filesystem / local SQLite / server file browser commands are LocalAdmin-only
        // and never permitted in tenant mode.
        RpcCommand::ListServerDirectory
        | RpcCommand::ResolveServerSaveTarget
        | RpcCommand::CreateSqliteFile
        | RpcCommand::CreateSqliteDatabase
        | RpcCommand::OpenDataFile
        | RpcCommand::ReadSqlFile
        | RpcCommand::WriteSqlFile => TenantAccess::DenyFailClosed,
        RpcCommand::Theme(cmd) => theme_access(cmd),
        RpcCommand::HostSettings(cmd) => host_settings_access(cmd),
        RpcCommand::UiState(cmd) => ui_state_access(cmd),
        RpcCommand::Connection(cmd) => connection_access(cmd),
        RpcCommand::ConnectionFiles(cmd) => connection_files_access(cmd),
        RpcCommand::DatabaseTransfer(cmd) => database_transfer_access(cmd),
        RpcCommand::GenericExport(cmd) => generic_export_access(cmd),
        RpcCommand::Ai(cmd) => ai_access(cmd),
        RpcCommand::Metadata(cmd) => metadata_access(cmd),
        RpcCommand::DatabaseObject(cmd) => database_object_access(cmd),
        RpcCommand::Query(cmd) => query_access(cmd),
        RpcCommand::Record(cmd) => record_access(cmd),
        RpcCommand::Tunnel(cmd) => tunnel_access(cmd),
        RpcCommand::Persistence(cmd) => persistence_access(cmd),
        RpcCommand::Productivity(cmd) => productivity_access(cmd),
        RpcCommand::Notebook(cmd) => notebook_access(cmd),
        RpcCommand::Plugin(cmd) => plugin_access(cmd),
        RpcCommand::Operational(cmd) => operational_access(cmd),
        RpcCommand::McpHost(cmd) => mcp_host_access(cmd),
        RpcCommand::WriteUnlock(cmd) => write_unlock_access(cmd),
    }
}

fn theme_access(cmd: ThemeRpcCommand) -> TenantAccess {
    match cmd {
        ThemeRpcCommand::GetCatalog | ThemeRpcCommand::PreviewThemeDocument => {
            TenantAccess::AllowSession
        }
        ThemeRpcCommand::CreatePersonalTheme
        | ThemeRpcCommand::CreatePersonalSnapshot
        | ThemeRpcCommand::UpdatePersonalTheme
        | ThemeRpcCommand::UpdatePersonalSnapshot
        | ThemeRpcCommand::DuplicatePersonalTheme
        | ThemeRpcCommand::ImportTheme
        | ThemeRpcCommand::ExportTheme
        | ThemeRpcCommand::PreviewLocalPackage
        | ThemeRpcCommand::InstallLocalPackage
        | ThemeRpcCommand::FetchRegistry
        | ThemeRpcCommand::FetchPackageDetail
        | ThemeRpcCommand::InstallRegistryTheme
        | ThemeRpcCommand::CancelInstall
        | ThemeRpcCommand::SetPackageEnabled
        | ThemeRpcCommand::UninstallPackage
        | ThemeRpcCommand::RecoverPackages => TenantAccess::DenyFailClosed,
    }
}

fn host_settings_access(cmd: HostSettingsRpcCommand) -> TenantAccess {
    match cmd {
        HostSettingsRpcCommand::ProxyPasswordIsSet => TenantAccess::AllowSession,
        HostSettingsRpcCommand::SetProxyPassword
        | HostSettingsRpcCommand::DeleteProxyPassword
        | HostSettingsRpcCommand::GetStorageLocation
        | HostSettingsRpcCommand::InspectStorageLocation
        | HostSettingsRpcCommand::SetStorageLocation
        | HostSettingsRpcCommand::ResetStorageLocation
        | HostSettingsRpcCommand::GetAppDataDir => TenantAccess::DenyFailClosed,
    }
}

fn ui_state_access(cmd: UiStateRpcCommand) -> TenantAccess {
    match cmd {
        // Shared instance-wide UI state store: fail closed in Milestone 1.
        UiStateRpcCommand::Get | UiStateRpcCommand::Set | UiStateRpcCommand::Delete => {
            TenantAccess::DenyFailClosed
        }
    }
}

fn connection_access(cmd: ConnectionRpcCommand) -> TenantAccess {
    match cmd {
        ConnectionRpcCommand::GetRegisteredDrivers | ConnectionRpcCommand::GetDriverManifest => {
            TenantAccess::AllowSession
        }
        ConnectionRpcCommand::GetConnectionsWithGroups
        | ConnectionRpcCommand::GetConnectionGroups
        | ConnectionRpcCommand::ListConnectionTags
        | ConnectionRpcCommand::GetActiveConnections => TenantAccess::CatalogueFiltered,
        ConnectionRpcCommand::GetConnectionById => {
            TenantAccess::ConnectionScoped(TargetShape::ConnectionIdField)
        }
        ConnectionRpcCommand::OpenSavedConnection
        | ConnectionRpcCommand::RegisterActiveConnection
        | ConnectionRpcCommand::DisconnectConnection => {
            TenantAccess::ConnectionScoped(TargetShape::ConnectionOnly)
        }
        ConnectionRpcCommand::SetSelectedDatabases
        | ConnectionRpcCommand::SaveConnection
        | ConnectionRpcCommand::UpdateConnection
        | ConnectionRpcCommand::DeleteConnection
        | ConnectionRpcCommand::DuplicateConnection
        | ConnectionRpcCommand::TestConnection
        | ConnectionRpcCommand::ListDatabases
        | ConnectionRpcCommand::SetConnectionAppearance
        | ConnectionRpcCommand::SaveConnectionIcon
        | ConnectionRpcCommand::DeleteConnectionIcon
        | ConnectionRpcCommand::CreateConnectionGroup
        | ConnectionRpcCommand::CreateGroupPath
        | ConnectionRpcCommand::UpdateConnectionGroup
        | ConnectionRpcCommand::MoveGroupToParent
        | ConnectionRpcCommand::DeleteConnectionGroup
        | ConnectionRpcCommand::MoveConnectionToGroup
        | ConnectionRpcCommand::ReorderGroups
        | ConnectionRpcCommand::ReorderConnectionsInGroup
        | ConnectionRpcCommand::CreateConnectionTag
        | ConnectionRpcCommand::UpdateConnectionTag
        | ConnectionRpcCommand::DeleteConnectionTag
        | ConnectionRpcCommand::SetConnectionTags
        | ConnectionRpcCommand::ListCredentialProfiles
        | ConnectionRpcCommand::CreateCredentialProfile
        | ConnectionRpcCommand::UpdateCredentialProfile
        | ConnectionRpcCommand::DeleteCredentialProfile => TenantAccess::DenyFailClosed,
    }
}

fn connection_files_access(cmd: ConnectionFilesRpcCommand) -> TenantAccess {
    match cmd {
        ConnectionFilesRpcCommand::Export
        | ConnectionFilesRpcCommand::ListImportSources
        | ConnectionFilesRpcCommand::PreviewForeignImport
        | ConnectionFilesRpcCommand::ApplyForeignImport
        | ConnectionFilesRpcCommand::PreviewTabularisImport
        | ConnectionFilesRpcCommand::ApplyPreparedTabularisImport
        | ConnectionFilesRpcCommand::GetBackupStatus
        | ConnectionFilesRpcCommand::GetDatabaseBackupStatus
        | ConnectionFilesRpcCommand::RunDatabaseBackup
        | ConnectionFilesRpcCommand::CancelDatabaseBackup
        | ConnectionFilesRpcCommand::SetBackupPassword
        | ConnectionFilesRpcCommand::SetBackupTargetPassword
        | ConnectionFilesRpcCommand::RunBackup => TenantAccess::DenyFailClosed,
    }
}

fn database_transfer_access(cmd: DatabaseTransferRpcCommand) -> TenantAccess {
    match cmd {
        DatabaseTransferRpcCommand::Capabilities
        | DatabaseTransferRpcCommand::GetTableTransferCapabilities => TenantAccess::AllowSession,
        DatabaseTransferRpcCommand::Dump
        | DatabaseTransferRpcCommand::Import
        | DatabaseTransferRpcCommand::ImportTable => {
            TenantAccess::ConnectionScoped(TargetShape::Standard)
        }
        DatabaseTransferRpcCommand::PlanTableTransfer
        | DatabaseTransferRpcCommand::RunTableTransfer => {
            TenantAccess::ConnectionScoped(TargetShape::TableTransfer)
        }
        DatabaseTransferRpcCommand::CancelDump
        | DatabaseTransferRpcCommand::CancelImport
        | DatabaseTransferRpcCommand::CancelTableTransfer
        | DatabaseTransferRpcCommand::CancelTableImport
        | DatabaseTransferRpcCommand::PreviewTableImport => {
            TenantAccess::ConnectionScoped(TargetShape::SessionJobOnly)
        }
    }
}

fn generic_export_access(cmd: GenericExportRpcCommand) -> TenantAccess {
    match cmd {
        GenericExportRpcCommand::ExportQuery | GenericExportRpcCommand::ExportTable => {
            TenantAccess::ConnectionScoped(TargetShape::Standard)
        }
        GenericExportRpcCommand::CancelExport | GenericExportRpcCommand::ExportRowsToXlsx => {
            TenantAccess::ConnectionScoped(TargetShape::SessionJobOnly)
        }
        GenericExportRpcCommand::ExportAiActivityJson
        | GenericExportRpcCommand::ExportAiActivityCsv
        | GenericExportRpcCommand::ExportAiSessionAsNotebook
        | GenericExportRpcCommand::ExportLogs => TenantAccess::DenyFailClosed,
    }
}

fn ai_access(cmd: AiRpcCommand) -> TenantAccess {
    match cmd {
        AiRpcCommand::GetProviders
        | AiRpcCommand::MigrateProviders
        | AiRpcCommand::SetKey
        | AiRpcCommand::DeleteKey
        | AiRpcCommand::CheckKey
        | AiRpcCommand::CheckKeyStatus
        | AiRpcCommand::GetModels
        | AiRpcCommand::GenerateQuery
        | AiRpcCommand::CompleteInline
        | AiRpcCommand::CancelInline
        | AiRpcCommand::ExplainQuery
        | AiRpcCommand::AnalyzeExplainPlan
        | AiRpcCommand::AnalyzeCrashReport
        | AiRpcCommand::GenerateCellName
        | AiRpcCommand::GenerateTabRename
        | AiRpcCommand::SuggestTableName
        | AiRpcCommand::GetSchemaContext
        | AiRpcCommand::GetActivity
        | AiRpcCommand::GetSessions
        | AiRpcCommand::GetSessionEvents
        | AiRpcCommand::ClearActivity
        | AiRpcCommand::ListPendingApprovals
        | AiRpcCommand::DecidePendingApproval => TenantAccess::DenyFailClosed,
    }
}

fn metadata_access(cmd: MetadataRpcCommand) -> TenantAccess {
    match cmd {
        MetadataRpcCommand::GetConnectionMetadata | MetadataRpcCommand::GetAvailableDatabases => {
            TenantAccess::ConnectionScoped(TargetShape::ConnectionOnly)
        }
        MetadataRpcCommand::GetSchemas
        | MetadataRpcCommand::GetTables
        | MetadataRpcCommand::GetColumns
        | MetadataRpcCommand::GetApproximateRowCount
        | MetadataRpcCommand::GetForeignKeys
        | MetadataRpcCommand::GetIndexes
        | MetadataRpcCommand::GetViews
        | MetadataRpcCommand::GetViewColumns
        | MetadataRpcCommand::GetMaterializedViews
        | MetadataRpcCommand::GetMaterializedViewColumns
        | MetadataRpcCommand::GetMaterializedViewDefinition
        | MetadataRpcCommand::GetRoutines
        | MetadataRpcCommand::GetTriggers
        | MetadataRpcCommand::GetSchemaSnapshot => {
            TenantAccess::ConnectionScoped(TargetShape::Standard)
        }
        // Schema preferences are persisted in shared instance storage; fail closed in M1.
        MetadataRpcCommand::GetSelectedSchemas
        | MetadataRpcCommand::SetSelectedSchemas
        | MetadataRpcCommand::GetSchemaPreference
        | MetadataRpcCommand::SetSchemaPreference => TenantAccess::DenyFailClosed,
    }
}

fn database_object_access(cmd: DatabaseObjectRpcCommand) -> TenantAccess {
    match cmd {
        DatabaseObjectRpcCommand::ExecuteClipboardImport
        | DatabaseObjectRpcCommand::ExecuteXlsxImport => {
            TenantAccess::ConnectionScoped(TargetShape::NestedReq)
        }
        DatabaseObjectRpcCommand::PreviewXlsxImport => {
            TenantAccess::ConnectionScoped(TargetShape::SessionJobOnly)
        }
        DatabaseObjectRpcCommand::RoutineDebug
        | DatabaseObjectRpcCommand::GetTableQueryTemplate
        | DatabaseObjectRpcCommand::GetColumnStats
        | DatabaseObjectRpcCommand::GetDropTableSql
        | DatabaseObjectRpcCommand::GetDataTypes
        | DatabaseObjectRpcCommand::MapInferredColumnTypes
        | DatabaseObjectRpcCommand::GetViewDefinition
        | DatabaseObjectRpcCommand::CreateView
        | DatabaseObjectRpcCommand::AlterView
        | DatabaseObjectRpcCommand::DropView
        | DatabaseObjectRpcCommand::RefreshMaterializedView
        | DatabaseObjectRpcCommand::GetRoutineParameters
        | DatabaseObjectRpcCommand::GetRoutineDefinition
        | DatabaseObjectRpcCommand::BuildRoutineCallSql
        | DatabaseObjectRpcCommand::GetRoutineCreateTemplate
        | DatabaseObjectRpcCommand::GetRoutineEditScript
        | DatabaseObjectRpcCommand::DropRoutine
        | DatabaseObjectRpcCommand::GetTriggerDefinition
        | DatabaseObjectRpcCommand::CreateTrigger
        | DatabaseObjectRpcCommand::DropTrigger
        | DatabaseObjectRpcCommand::GetCreateTableSql
        | DatabaseObjectRpcCommand::GetAddColumnSql
        | DatabaseObjectRpcCommand::GetAlterColumnSql
        | DatabaseObjectRpcCommand::GetCreateIndexSql
        | DatabaseObjectRpcCommand::GetCreateForeignKeySql
        | DatabaseObjectRpcCommand::DropIndex
        | DatabaseObjectRpcCommand::DropForeignKey
        | DatabaseObjectRpcCommand::GetDbPrivilegeCatalog
        | DatabaseObjectRpcCommand::GetDbUsers
        | DatabaseObjectRpcCommand::GetDbUserGrants
        | DatabaseObjectRpcCommand::GetDbUserPrivileges
        | DatabaseObjectRpcCommand::CreateDbUser
        | DatabaseObjectRpcCommand::DropDbUser
        | DatabaseObjectRpcCommand::SetDbUserPassword
        | DatabaseObjectRpcCommand::ApplyDbUserPrivileges
        | DatabaseObjectRpcCommand::ListServerSessions
        | DatabaseObjectRpcCommand::CancelServerSession
        | DatabaseObjectRpcCommand::TerminateServerSession => {
            TenantAccess::ConnectionScoped(TargetShape::Standard)
        }
    }
}

fn query_access(cmd: QueryRpcCommand) -> TenantAccess {
    match cmd {
        QueryRpcCommand::ReleaseSession | QueryRpcCommand::PluginReadOnly => {
            TenantAccess::ConnectionScoped(TargetShape::ConnectionOnly)
        }
        QueryRpcCommand::CancelTransactionalBatch => {
            TenantAccess::ConnectionScoped(TargetShape::SessionJobOnly)
        }
        QueryRpcCommand::Execute
        | QueryRpcCommand::ExecuteBatch
        | QueryRpcCommand::ExecuteTransactionalBatch
        | QueryRpcCommand::Count
        | QueryRpcCommand::Explain
        | QueryRpcCommand::GetServerNow
        | QueryRpcCommand::PreviewDml => TenantAccess::ConnectionScoped(TargetShape::Standard),
    }
}

fn record_access(cmd: RecordRpcCommand) -> TenantAccess {
    match cmd {
        RecordRpcCommand::Delete
        | RecordRpcCommand::Update
        | RecordRpcCommand::Insert
        | RecordRpcCommand::FetchBlob => TenantAccess::ConnectionScoped(TargetShape::Standard),
        RecordRpcCommand::DetectBlobMime | RecordRpcCommand::DetectMimeType => {
            TenantAccess::AllowSession
        }
    }
}

fn tunnel_access(cmd: TunnelRpcCommand) -> TenantAccess {
    match cmd {
        TunnelRpcCommand::GetSshConnections
        | TunnelRpcCommand::SaveSshConnection
        | TunnelRpcCommand::UpdateSshConnection
        | TunnelRpcCommand::DeleteSshConnection
        | TunnelRpcCommand::TestSshConnection
        | TunnelRpcCommand::RespondSshAskpass
        | TunnelRpcCommand::GetK8sConnections
        | TunnelRpcCommand::SaveK8sConnection
        | TunnelRpcCommand::UpdateK8sConnection
        | TunnelRpcCommand::DeleteK8sConnection
        | TunnelRpcCommand::TestK8sConnection
        | TunnelRpcCommand::GetK8sContexts
        | TunnelRpcCommand::GetK8sNamespaces
        | TunnelRpcCommand::GetK8sResources
        | TunnelRpcCommand::GetK8sResourcePorts
        | TunnelRpcCommand::ValidateK8sPath
        | TunnelRpcCommand::TestSsmConnection => TenantAccess::DenyFailClosed,
    }
}

fn persistence_access(cmd: PersistenceRpcCommand) -> TenantAccess {
    match cmd {
        PersistenceRpcCommand::GetConfig
        | PersistenceRpcCommand::SaveConfig
        | PersistenceRpcCommand::GetConfigJson
        | PersistenceRpcCommand::SaveConfigJson
        | PersistenceRpcCommand::GetKeybindings
        | PersistenceRpcCommand::SaveKeybindings
        | PersistenceRpcCommand::GetAllThemes
        | PersistenceRpcCommand::SaveCustomTheme
        | PersistenceRpcCommand::DeleteCustomTheme
        | PersistenceRpcCommand::GetPrompt(_)
        | PersistenceRpcCommand::SavePrompt(_)
        | PersistenceRpcCommand::ResetPrompt(_)
        | PersistenceRpcCommand::LoadEditorPreferences
        | PersistenceRpcCommand::SaveEditorPreferences
        | PersistenceRpcCommand::DeleteEditorPreferences
        | PersistenceRpcCommand::GetLastActiveConnection
        | PersistenceRpcCommand::SetLastActiveConnection
        | PersistenceRpcCommand::GetLastOpenConnections
        | PersistenceRpcCommand::SetLastOpenConnections => TenantAccess::DenyFailClosed,
    }
}

fn productivity_access(cmd: ProductivityRpcCommand) -> TenantAccess {
    match cmd {
        ProductivityRpcCommand::GetSavedQueries
        | ProductivityRpcCommand::SaveQuery
        | ProductivityRpcCommand::UpdateSavedQuery
        | ProductivityRpcCommand::DeleteSavedQuery
        | ProductivityRpcCommand::GetSavedQueryVersions
        | ProductivityRpcCommand::RestoreSavedQueryVersion
        | ProductivityRpcCommand::GetSavedQueryFolders
        | ProductivityRpcCommand::CreateSavedQueryFolder
        | ProductivityRpcCommand::RenameSavedQueryFolder
        | ProductivityRpcCommand::DeleteSavedQueryFolder
        | ProductivityRpcCommand::MoveSavedQuery
        | ProductivityRpcCommand::GetQueryHistory
        | ProductivityRpcCommand::AddQueryHistoryEntry
        | ProductivityRpcCommand::DeleteQueryHistoryEntry
        | ProductivityRpcCommand::ClearQueryHistory
        | ProductivityRpcCommand::GetQueryHistoryInsights
        | ProductivityRpcCommand::GetSchemaNotes
        | ProductivityRpcCommand::SetSchemaNote
        | ProductivityRpcCommand::SetSchemaNotesAiContext
        | ProductivityRpcCommand::ImportSchemaNotes
        | ProductivityRpcCommand::ExportSchemaNotes => TenantAccess::DenyFailClosed,
    }
}

fn notebook_access(cmd: NotebookRpcCommand) -> TenantAccess {
    match cmd {
        NotebookRpcCommand::Create
        | NotebookRpcCommand::Save
        | NotebookRpcCommand::Load
        | NotebookRpcCommand::Delete
        | NotebookRpcCommand::Rename
        | NotebookRpcCommand::List => TenantAccess::DenyFailClosed,
    }
}

fn plugin_access(cmd: PluginRpcCommand) -> TenantAccess {
    match cmd {
        PluginRpcCommand::GetManifest => TenantAccess::AllowSession,
        PluginRpcCommand::Account
        | PluginRpcCommand::CallExtension
        | PluginRpcCommand::SetSecrets
        | PluginRpcCommand::SecretFields
        | PluginRpcCommand::DeleteSecrets
        | PluginRpcCommand::GetRuntimeWarnings
        | PluginRpcCommand::FetchRegistry
        | PluginRpcCommand::FetchPreview
        | PluginRpcCommand::FetchReadme
        | PluginRpcCommand::Install
        | PluginRpcCommand::CancelInstall
        | PluginRpcCommand::Uninstall
        | PluginRpcCommand::GetInstalled
        | PluginRpcCommand::Disable
        | PluginRpcCommand::Enable
        | PluginRpcCommand::GetStartupErrors
        | PluginRpcCommand::KillProcess
        | PluginRpcCommand::RestartProcess
        | PluginRpcCommand::SyncSettings => TenantAccess::DenyFailClosed,
    }
}

fn operational_access(cmd: OperationalRpcCommand) -> TenantAccess {
    match cmd {
        OperationalRpcCommand::LogFrontendEvent
        | OperationalRpcCommand::GetLogs
        | OperationalRpcCommand::ClearLogs
        | OperationalRpcCommand::GetLogSettings
        | OperationalRpcCommand::SetLogEnabled
        | OperationalRpcCommand::SetLogMaxSize
        | OperationalRpcCommand::GetProcessList
        | OperationalRpcCommand::GetSystemStats
        | OperationalRpcCommand::GetTabularisChildren => TenantAccess::DenyFailClosed,
    }
}

fn mcp_host_access(cmd: McpHostRpcCommand) -> TenantAccess {
    match cmd {
        McpHostRpcCommand::GetStatus | McpHostRpcCommand::InstallConfig => {
            TenantAccess::DenyFailClosed
        }
    }
}

fn write_unlock_access(cmd: WriteUnlockRpcCommand) -> TenantAccess {
    match cmd {
        WriteUnlockRpcCommand::Grant
        | WriteUnlockRpcCommand::Lock
        | WriteUnlockRpcCommand::Status => TenantAccess::DenyFailClosed,
    }
}

/// Resolve all connection-scoped authorization targets for an incoming RPC.
/// Returns `Ok(None)` when the command is allowed without connection-level targets
/// (`AllowSession`, `CatalogueFiltered`, or `SessionJobOnly`), `Ok(Some(targets))`
/// when connection-scoped admission/result checks must run, or `Err(TenantAccessDenied)`.
pub(super) async fn resolve_targets(
    application: &dyn ApplicationApi,
    command: RpcCommand,
    context: &ApplicationRequestContext,
    body: &[u8],
) -> Result<Option<Vec<ConnectionAccessTarget>>, InvocationError> {
    let shape = match access(command) {
        TenantAccess::AllowSession | TenantAccess::CatalogueFiltered => return Ok(None),
        TenantAccess::DenyFailClosed => return Err(InvocationError::TenantAccessDenied),
        TenantAccess::ConnectionScoped(TargetShape::SessionJobOnly) => return Ok(None),
        TenantAccess::ConnectionScoped(shape) => shape,
    };

    if body.is_empty() {
        return Err(InvocationError::TenantAccessDenied);
    }
    let payload: Value = super::decode_payload(body).map_err(InvocationError::InvalidPayload)?;
    let raw_targets = extract_raw_targets(shape, &payload)?;
    if raw_targets.is_empty() {
        return Err(InvocationError::TenantAccessDenied);
    }

    let mut resolved = Vec::with_capacity(raw_targets.len());
    for raw in raw_targets {
        let params = application
            .connection_params_for_authorization(context.clone(), &raw.connection_id)
            .await
            .map_err(InvocationError::Application)?;
        // Nonexistent and unauthorized connection IDs both return 403 tenant_access_denied
        // so callers cannot probe whether another tenant's connection ID exists.
        let Some(params) = params else {
            return Err(InvocationError::TenantAccessDenied);
        };
        let database_check = if raw.require_effective_database || raw.explicit_database.is_some() {
            DatabaseCheck::EffectiveDatabase(
                resolve_effective_database(
                    &params,
                    raw.explicit_database.as_deref(),
                    raw.explicit_schema.as_deref(),
                )
                .await,
            )
        } else {
            DatabaseCheck::ConnectionOnly
        };
        resolved.push(ConnectionAccessTarget {
            connection_id: raw.connection_id,
            database_check,
        });
    }

    Ok(Some(resolved))
}

/// Fast synchronous pre-check used only when no `AccessGrantStore` task admission is active
/// (e.g. unit tests); full dispatch uses `AccessGrantStore::admit_task` + `check_result`.
#[cfg(test)]
pub(super) fn authorize_targets(
    grants: &AccessGrantStore,
    principal: &AuthenticatedPrincipal,
    targets: &[ConnectionAccessTarget],
) -> Result<(), InvocationError> {
    if grants.authorize_all(principal, targets) {
        Ok(())
    } else {
        Err(InvocationError::TenantAccessDenied)
    }
}

fn extract_raw_targets(
    shape: TargetShape,
    payload: &Value,
) -> Result<Vec<RawTarget>, InvocationError> {
    match shape {
        TargetShape::Standard => {
            let Some(connection_id) = string_field(payload, &["connectionId", "connection_id"])
            else {
                return Err(InvocationError::TenantAccessDenied);
            };
            let explicit_database =
                string_field(payload, &["database", "databaseName", "database_name"]);
            let explicit_schema = string_field(payload, &["schema"]);
            Ok(vec![RawTarget {
                connection_id,
                explicit_database,
                explicit_schema,
                require_effective_database: true,
            }])
        }
        TargetShape::ConnectionIdField => {
            let Some(connection_id) =
                string_field(payload, &["id", "connectionId", "connection_id"])
            else {
                return Err(InvocationError::TenantAccessDenied);
            };
            Ok(vec![RawTarget {
                connection_id,
                explicit_database: None,
                explicit_schema: None,
                require_effective_database: false,
            }])
        }
        TargetShape::ConnectionOnly => {
            let Some(connection_id) = string_field(payload, &["connectionId", "connection_id"])
            else {
                return Err(InvocationError::TenantAccessDenied);
            };
            let explicit_database =
                string_field(payload, &["database", "databaseName", "database_name"]);
            Ok(vec![RawTarget {
                connection_id,
                explicit_database,
                explicit_schema: None,
                require_effective_database: false,
            }])
        }
        TargetShape::NestedReq => {
            let req = &payload["req"];
            let Some(connection_id) = string_field(req, &["connection_id", "connectionId"]) else {
                return Err(InvocationError::TenantAccessDenied);
            };
            let explicit_database =
                string_field(req, &["database", "databaseName", "database_name"]);
            let explicit_schema = string_field(req, &["schema"]);
            Ok(vec![RawTarget {
                connection_id,
                explicit_database,
                explicit_schema,
                require_effective_database: true,
            }])
        }
        TargetShape::TableTransfer => {
            let req = &payload["request"];
            let Some(source_id) =
                string_field(req, &["sourceConnectionId", "source_connection_id"])
            else {
                return Err(InvocationError::TenantAccessDenied);
            };
            let Some(target_id) =
                string_field(req, &["targetConnectionId", "target_connection_id"])
            else {
                return Err(InvocationError::TenantAccessDenied);
            };
            Ok(vec![
                RawTarget {
                    connection_id: source_id,
                    explicit_database: string_field(req, &["sourceDatabase", "source_database"]),
                    explicit_schema: string_field(req, &["sourceSchema", "source_schema"]),
                    require_effective_database: true,
                },
                RawTarget {
                    connection_id: target_id,
                    explicit_database: string_field(req, &["targetDatabase", "target_database"]),
                    explicit_schema: string_field(req, &["targetSchema", "target_schema"]),
                    require_effective_database: true,
                },
            ])
        }
        TargetShape::SessionJobOnly => Ok(Vec::new()),
    }
}

fn string_field(value: &Value, names: &[&str]) -> Option<String> {
    for name in names {
        if let Some(text) = value.get(*name).and_then(Value::as_str) {
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

/// Resolve the effective database that the driver or plugin will actually receive:
/// 1. Explicit non-empty `database` override,
/// 2. Schema-based routing on schema-less plugins with multi-database selections
///    (omitting `database` and setting `schema` selects that member database),
/// 3. The saved connection's primary/default database.
pub(super) async fn resolve_effective_database(
    params: &ConnectionParams,
    explicit_database: Option<&str>,
    explicit_schema: Option<&str>,
) -> Option<String> {
    if let Some(db) = explicit_database.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(db.to_string());
    }
    if let Some(schema) = explicit_schema.map(str::trim).filter(|s| !s.is_empty()) {
        if matches!(params.database, DatabaseSelection::Multiple(_)) {
            let is_schemaless = crate::drivers::registry::get_driver(&params.driver)
                .await
                .is_some_and(|driver| !driver.manifest().capabilities.schemas);
            if is_schemaless {
                return Some(schema.to_string());
            }
        }
    }
    let primary = params.database.primary().trim();
    if primary.is_empty() {
        None
    } else {
        Some(primary.to_string())
    }
}

#[cfg(test)]
#[path = "rpc_tenant_policy_tests.rs"]
mod tests;
