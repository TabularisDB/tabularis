//! Exhaustive tenant-scope RPC authorization policy for `--access-scope tenant`.
//!
//! Mirrors `rpc_managed_policy.rs`: every `RpcCommand` variant (and every
//! sub-enum variant) is matched explicitly with no wildcard arm so adding a new
//! command without deciding its tenant behavior fails compilation.
//!
//! Connection-scoped commands are authorized directly from the decoded typed
//! application command (using the exact same decoders `rpc.rs` dispatches with),
//! so the policy always inspects the exact `connection_id`, `database`, and
//! `schema` fields the handler will pass to the driver.

use super::host_commands::{HostSettingsRpcCommand, ThemeRpcCommand, UiStateRpcCommand};
use super::{
    AiRpcCommand, CancelQueryRequest, ConnectionFilesRpcCommand, ConnectionRpcCommand,
    DatabaseObjectRpcCommand, DatabaseTransferRpcCommand, GenericExportRpcCommand, InvocationError,
    McpHostRpcCommand, MetadataRpcCommand, NotebookRpcCommand, OperationalRpcCommand,
    PersistenceRpcCommand, PluginRpcCommand, ProductivityRpcCommand, QueryRpcCommand,
    RecordRpcCommand, RpcCommand, TunnelRpcCommand, WriteUnlockRpcCommand,
};
use crate::application::{
    access_control::AdmittedConnectionTarget, connections::ConnectionCommand,
    database_objects::DatabaseObjectCommand, database_transfers::DatabaseTransferCommand,
    generic_exports::GenericExportCommand, metadata::MetadataCommand, notebooks::NotebookCommand,
    productivity::ProductivityCommand, queries::QueryCommand, records::RecordCommand,
    ApplicationApi, ApplicationRequestContext, ConnectionAccessTarget, DatabaseCheck,
};
use crate::models::ConnectionParams;
use crate::routine_debug::DebugCommand;

/// How `--access-scope tenant` classifies an RPC command.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum TenantAccess {
    /// Allowed for any authenticated principal without a connection grant:
    /// covers session-scoped read-only metadata as well as principal-partitioned
    /// UI state commands (`get_ui_state`, `set_ui_state`, `delete_ui_state`).
    AllowSession,
    /// Catalogue query filtered in `application/connections.rs` by `context.principal`.
    CatalogueFiltered,
    /// Decoded into its typed application command and authorized against `AccessGrantStore`.
    ConnectionScoped(ScopeKind),
    /// Shared instance-wide store or privileged/unscoped operation: denied fail-closed in M1.
    DenyFailClosed,
}

/// High-level scope kind for `ConnectionScoped` commands (used for documentation and tests;
/// actual target extraction always matches the decoded typed application command).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum ScopeKind {
    /// Checks connection membership + resolved effective database(s).
    DatabaseScoped,
    /// Server-level or connection-lifecycle command that checks connection membership only.
    ConnectionOnly,
    /// Session-owned job/preview command with no connection ID.
    SessionJobOnly,
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct RawTarget {
    connection_id: String,
    explicit_database: Option<String>,
    explicit_schema: Option<String>,
    require_effective_database: bool,
}

impl RawTarget {
    fn connection_only(connection_id: String) -> Self {
        Self {
            connection_id,
            explicit_database: None,
            explicit_schema: None,
            require_effective_database: false,
        }
    }

    fn database_scoped(
        connection_id: String,
        explicit_database: Option<String>,
        explicit_schema: Option<String>,
    ) -> Self {
        Self {
            connection_id,
            explicit_database,
            explicit_schema,
            require_effective_database: true,
        }
    }
}

/// Every command has an explicit entry. No catch-all `_` arms are permitted.
pub(super) fn access(command: RpcCommand) -> TenantAccess {
    match command {
        RpcCommand::IsDebugMode => TenantAccess::AllowSession,
        RpcCommand::GetConnections => TenantAccess::CatalogueFiltered,
        RpcCommand::CancelQuery => TenantAccess::ConnectionScoped(ScopeKind::ConnectionOnly),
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
        // The team share works on the host's files and keychain: never for a
        // tenant.
        RpcCommand::TeamShare(_) => TenantAccess::DenyFailClosed,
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
        // Partitioned per (tenant_id, user_id) under principal_workspace_dir,
        // with ui-state://changed notifications delivered only to sessions of the same principal.
        UiStateRpcCommand::Get | UiStateRpcCommand::Set | UiStateRpcCommand::Delete => {
            TenantAccess::AllowSession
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
        ConnectionRpcCommand::GetConnectionById
        | ConnectionRpcCommand::OpenSavedConnection
        | ConnectionRpcCommand::RegisterActiveConnection
        | ConnectionRpcCommand::DisconnectConnection => {
            TenantAccess::ConnectionScoped(ScopeKind::ConnectionOnly)
        }
        ConnectionRpcCommand::RespondIamMfaPrompt => {
            TenantAccess::ConnectionScoped(ScopeKind::SessionJobOnly)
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
        DatabaseTransferRpcCommand::GetTableTransferCapabilities => TenantAccess::AllowSession,
        DatabaseTransferRpcCommand::Capabilities
        | DatabaseTransferRpcCommand::PreviewTableImport
        | DatabaseTransferRpcCommand::CancelDump
        | DatabaseTransferRpcCommand::CancelImport
        | DatabaseTransferRpcCommand::CancelTableImport => {
            TenantAccess::ConnectionScoped(ScopeKind::ConnectionOnly)
        }
        DatabaseTransferRpcCommand::Dump
        | DatabaseTransferRpcCommand::Import
        | DatabaseTransferRpcCommand::ImportTable
        | DatabaseTransferRpcCommand::PlanTableTransfer
        | DatabaseTransferRpcCommand::RunTableTransfer => {
            TenantAccess::ConnectionScoped(ScopeKind::DatabaseScoped)
        }
        DatabaseTransferRpcCommand::CancelTableTransfer => {
            TenantAccess::ConnectionScoped(ScopeKind::SessionJobOnly)
        }
    }
}

fn generic_export_access(cmd: GenericExportRpcCommand) -> TenantAccess {
    match cmd {
        GenericExportRpcCommand::ExportQuery | GenericExportRpcCommand::ExportTable => {
            TenantAccess::ConnectionScoped(ScopeKind::DatabaseScoped)
        }
        GenericExportRpcCommand::CancelExport => {
            TenantAccess::ConnectionScoped(ScopeKind::ConnectionOnly)
        }
        GenericExportRpcCommand::ExportRowsToXlsx => {
            TenantAccess::ConnectionScoped(ScopeKind::SessionJobOnly)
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
        | AiRpcCommand::CancelGeneration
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
        | AiRpcCommand::DecidePendingApproval
        | AiRpcCommand::PreviewPendingApproval
        | AiRpcCommand::UndoWrite => TenantAccess::DenyFailClosed,
    }
}

fn metadata_access(cmd: MetadataRpcCommand) -> TenantAccess {
    match cmd {
        MetadataRpcCommand::GetConnectionMetadata | MetadataRpcCommand::GetAvailableDatabases => {
            TenantAccess::ConnectionScoped(ScopeKind::ConnectionOnly)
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
            TenantAccess::ConnectionScoped(ScopeKind::DatabaseScoped)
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
        DatabaseObjectRpcCommand::GetDataTypes => TenantAccess::AllowSession,
        DatabaseObjectRpcCommand::PreviewXlsxImport => {
            TenantAccess::ConnectionScoped(ScopeKind::SessionJobOnly)
        }
        // Server-level reads/actions that take only a connection ID (no database override).
        DatabaseObjectRpcCommand::MapInferredColumnTypes
        | DatabaseObjectRpcCommand::GetDbPrivilegeCatalog
        | DatabaseObjectRpcCommand::GetDbUsers
        | DatabaseObjectRpcCommand::GetDbUserGrants
        | DatabaseObjectRpcCommand::GetDbUserPrivileges
        | DatabaseObjectRpcCommand::CreateDbUser
        | DatabaseObjectRpcCommand::DropDbUser
        | DatabaseObjectRpcCommand::SetDbUserPassword
        | DatabaseObjectRpcCommand::ListServerSessions
        | DatabaseObjectRpcCommand::ListServerSessionWaits
        | DatabaseObjectRpcCommand::CancelServerSession
        | DatabaseObjectRpcCommand::TerminateServerSession => {
            TenantAccess::ConnectionScoped(ScopeKind::ConnectionOnly)
        }
        DatabaseObjectRpcCommand::RoutineDebug
        | DatabaseObjectRpcCommand::GetTableQueryTemplate
        | DatabaseObjectRpcCommand::GetColumnStats
        | DatabaseObjectRpcCommand::GetDropTableSql
        | DatabaseObjectRpcCommand::ExecuteClipboardImport
        | DatabaseObjectRpcCommand::ExecuteXlsxImport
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
        | DatabaseObjectRpcCommand::ApplyDbUserPrivileges => {
            TenantAccess::ConnectionScoped(ScopeKind::DatabaseScoped)
        }
    }
}

fn query_access(cmd: QueryRpcCommand) -> TenantAccess {
    match cmd {
        QueryRpcCommand::ReleaseSession
        | QueryRpcCommand::CommitSession
        | QueryRpcCommand::RollbackSession
        | QueryRpcCommand::OpenTransactions
        | QueryRpcCommand::GetServerNow
        | QueryRpcCommand::CancelTransactionalBatch => {
            TenantAccess::ConnectionScoped(ScopeKind::ConnectionOnly)
        }
        QueryRpcCommand::Execute
        | QueryRpcCommand::PluginReadOnly
        | QueryRpcCommand::ExecuteBatch
        | QueryRpcCommand::ExecuteTransactionalBatch
        | QueryRpcCommand::Count
        | QueryRpcCommand::Explain
        | QueryRpcCommand::PreviewDml
        | QueryRpcCommand::DeleteImpact => {
            TenantAccess::ConnectionScoped(ScopeKind::DatabaseScoped)
        }
    }
}

fn record_access(cmd: RecordRpcCommand) -> TenantAccess {
    match cmd {
        RecordRpcCommand::Delete
        | RecordRpcCommand::Update
        | RecordRpcCommand::Insert
        | RecordRpcCommand::FetchBlob => TenantAccess::ConnectionScoped(ScopeKind::DatabaseScoped),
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
        | TunnelRpcCommand::ListDockerContainers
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
        | PersistenceRpcCommand::SetCliConnectionAccess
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
        ProductivityRpcCommand::SaveQuery
        | ProductivityRpcCommand::UpdateSavedQuery
        | ProductivityRpcCommand::AddQueryHistoryEntry
        | ProductivityRpcCommand::GetQueryHistoryInsights => {
            TenantAccess::ConnectionScoped(ScopeKind::DatabaseScoped)
        }
        ProductivityRpcCommand::GetSavedQueries
        | ProductivityRpcCommand::DeleteSavedQuery
        | ProductivityRpcCommand::GetSavedQueryVersions
        | ProductivityRpcCommand::RestoreSavedQueryVersion
        | ProductivityRpcCommand::GetSavedQueryFolders
        | ProductivityRpcCommand::CreateSavedQueryFolder
        | ProductivityRpcCommand::RenameSavedQueryFolder
        | ProductivityRpcCommand::DeleteSavedQueryFolder
        | ProductivityRpcCommand::MoveSavedQuery
        | ProductivityRpcCommand::GetQueryHistory
        | ProductivityRpcCommand::DeleteQueryHistoryEntry
        | ProductivityRpcCommand::ClearQueryHistory
        | ProductivityRpcCommand::GetSchemaNotes
        | ProductivityRpcCommand::SetSchemaNote
        | ProductivityRpcCommand::SetSchemaNotesAiContext
        | ProductivityRpcCommand::ImportSchemaNotes
        | ProductivityRpcCommand::ExportSchemaNotes => {
            TenantAccess::ConnectionScoped(ScopeKind::ConnectionOnly)
        }
    }
}

fn notebook_access(cmd: NotebookRpcCommand) -> TenantAccess {
    match cmd {
        NotebookRpcCommand::Create
        | NotebookRpcCommand::Save
        | NotebookRpcCommand::Load
        | NotebookRpcCommand::Delete
        | NotebookRpcCommand::Rename
        | NotebookRpcCommand::List => TenantAccess::ConnectionScoped(ScopeKind::ConnectionOnly),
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

/// Resolve all connection-scoped authorization targets by decoding the exact
/// typed application command that `rpc.rs` will execute.
///
/// Returns `Ok(None)` when the command is allowed without connection-level targets
/// (`AllowSession`, `CatalogueFiltered`, `SessionJobOnly`, or an optional connection
/// ID that was omitted), `Ok(Some(targets))` when admission/result checks must run,
/// or `Err(TenantAccessDenied)` / `Err(InvalidPayload)`.
pub(super) struct ResolvedTenantTargets {
    pub checks: Vec<ConnectionAccessTarget>,
    pub admitted: Vec<AdmittedConnectionTarget>,
}

pub(super) async fn resolve_targets(
    application: &dyn ApplicationApi,
    command: RpcCommand,
    context: &ApplicationRequestContext,
    body: &[u8],
) -> Result<Option<ResolvedTenantTargets>, InvocationError> {
    match access(command) {
        TenantAccess::AllowSession | TenantAccess::CatalogueFiltered => return Ok(None),
        TenantAccess::DenyFailClosed => return Err(InvocationError::TenantAccessDenied),
        TenantAccess::ConnectionScoped(ScopeKind::SessionJobOnly) => return Ok(None),
        TenantAccess::ConnectionScoped(ScopeKind::DatabaseScoped | ScopeKind::ConnectionOnly) => {}
    }

    let raw_targets = decode_raw_targets(command, context, body)?;
    if raw_targets.is_empty() {
        return Ok(None);
    }

    let mut resolved = Vec::with_capacity(raw_targets.len());
    let mut admitted = Vec::with_capacity(raw_targets.len());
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
        if raw.require_effective_database {
            let (effective_dbs, explicit_databases) = resolve_effective_databases_detailed(
                &params,
                raw.explicit_database.as_deref(),
                raw.explicit_schema.as_deref(),
            )
            .await;
            admitted.push(AdmittedConnectionTarget {
                connection_id: raw.connection_id.clone(),
                database_scoped: true,
                explicit_databases,
            });
            for effective_db in effective_dbs {
                resolved.push(ConnectionAccessTarget {
                    connection_id: raw.connection_id.clone(),
                    database_check: DatabaseCheck::EffectiveDatabase(effective_db),
                });
            }
        } else {
            admitted.push(AdmittedConnectionTarget {
                connection_id: raw.connection_id.clone(),
                database_scoped: false,
                explicit_databases: Vec::new(),
            });
            resolved.push(ConnectionAccessTarget {
                connection_id: raw.connection_id,
                database_check: DatabaseCheck::ConnectionOnly,
            });
        }
    }

    Ok(Some(ResolvedTenantTargets {
        checks: resolved,
        admitted,
    }))
}

fn decode_raw_targets(
    command: RpcCommand,
    context: &ApplicationRequestContext,
    body: &[u8],
) -> Result<Vec<RawTarget>, InvocationError> {
    match command {
        RpcCommand::CancelQuery => {
            let req: CancelQueryRequest =
                super::decode_payload(body).map_err(InvocationError::InvalidPayload)?;
            Ok(vec![RawTarget::connection_only(req.connection_id)])
        }
        RpcCommand::Connection(cmd) => {
            let decoded = super::decode_connection_command(
                cmd,
                context.session_id,
                context.authorization,
                body,
            )
            .map_err(InvocationError::InvalidPayload)?;
            match decoded {
                ConnectionCommand::GetConnectionById { id } => {
                    Ok(vec![RawTarget::connection_only(id)])
                }
                ConnectionCommand::OpenSavedConnection { connection_id }
                | ConnectionCommand::RegisterActiveConnection { connection_id }
                | ConnectionCommand::DisconnectConnection { connection_id } => {
                    Ok(vec![RawTarget::connection_only(connection_id)])
                }
                _ => Err(InvocationError::TenantAccessDenied),
            }
        }
        RpcCommand::Query(cmd) => {
            let decoded =
                super::decode_query_command(cmd, body).map_err(InvocationError::InvalidPayload)?;
            Ok(match decoded {
                QueryCommand::ReleaseSession { connection_id, .. }
                | QueryCommand::EndTransaction { connection_id, .. }
                | QueryCommand::OpenTransactions { connection_id }
                | QueryCommand::GetServerNow { connection_id }
                | QueryCommand::CancelTransactionalBatch { connection_id, .. } => {
                    vec![RawTarget::connection_only(connection_id)]
                }
                // `PluginReadOnly` does not accept a database override in its handler
                // (`queries.rs` calls `driver_and_params(runtime, None, &id, None)`),
                // so `explicit_database` is always `None`.
                QueryCommand::PluginReadOnly {
                    connection_id,
                    schema,
                    ..
                } => vec![RawTarget::database_scoped(connection_id, None, schema)],
                QueryCommand::Execute {
                    connection_id,
                    database,
                    schema,
                    ..
                }
                | QueryCommand::ExecuteBatch {
                    connection_id,
                    database,
                    schema,
                    ..
                }
                | QueryCommand::ExecuteTransactionalBatch {
                    connection_id,
                    database,
                    schema,
                    ..
                }
                | QueryCommand::Count {
                    connection_id,
                    database,
                    schema,
                    ..
                }
                | QueryCommand::Explain {
                    connection_id,
                    database,
                    schema,
                    ..
                }
                | QueryCommand::PreviewDml {
                    connection_id,
                    database,
                    schema,
                    ..
                } => vec![RawTarget::database_scoped(connection_id, database, schema)],
                QueryCommand::DeleteImpact { request } => vec![RawTarget::database_scoped(
                    request.connection_id,
                    request.database,
                    request.schema,
                )],
            })
        }
        RpcCommand::Metadata(cmd) => {
            let decoded = super::decode_metadata_command(cmd, body)
                .map_err(InvocationError::InvalidPayload)?;
            Ok(match decoded {
                MetadataCommand::GetConnectionMetadata { connection_id }
                | MetadataCommand::GetAvailableDatabases { connection_id } => {
                    vec![RawTarget::connection_only(connection_id)]
                }
                MetadataCommand::GetSchemas {
                    connection_id,
                    database,
                } => vec![RawTarget::database_scoped(connection_id, database, None)],
                MetadataCommand::GetTables {
                    connection_id,
                    schema,
                    database,
                }
                | MetadataCommand::GetColumns {
                    connection_id,
                    schema,
                    database,
                    ..
                }
                | MetadataCommand::GetApproximateRowCount {
                    connection_id,
                    schema,
                    database,
                    ..
                }
                | MetadataCommand::GetForeignKeys {
                    connection_id,
                    schema,
                    database,
                    ..
                }
                | MetadataCommand::GetIndexes {
                    connection_id,
                    schema,
                    database,
                    ..
                }
                | MetadataCommand::GetViews {
                    connection_id,
                    schema,
                    database,
                }
                | MetadataCommand::GetViewColumns {
                    connection_id,
                    schema,
                    database,
                    ..
                }
                | MetadataCommand::GetMaterializedViews {
                    connection_id,
                    schema,
                    database,
                }
                | MetadataCommand::GetMaterializedViewColumns {
                    connection_id,
                    schema,
                    database,
                    ..
                }
                | MetadataCommand::GetMaterializedViewDefinition {
                    connection_id,
                    schema,
                    database,
                    ..
                }
                | MetadataCommand::GetRoutines {
                    connection_id,
                    schema,
                    database,
                }
                | MetadataCommand::GetTriggers {
                    connection_id,
                    schema,
                    database,
                }
                | MetadataCommand::GetSchemaSnapshot {
                    connection_id,
                    schema,
                    database,
                } => vec![RawTarget::database_scoped(connection_id, database, schema)],
                MetadataCommand::GetSelectedSchemas { .. }
                | MetadataCommand::SetSelectedSchemas { .. }
                | MetadataCommand::GetSchemaPreference { .. }
                | MetadataCommand::SetSchemaPreference { .. } => {
                    return Err(InvocationError::TenantAccessDenied)
                }
            })
        }
        RpcCommand::Record(cmd) => {
            let decoded =
                super::decode_record_command(cmd, body).map_err(InvocationError::InvalidPayload)?;
            Ok(match decoded {
                RecordCommand::Delete {
                    connection_id,
                    schema,
                    database,
                    ..
                }
                | RecordCommand::Update {
                    connection_id,
                    schema,
                    database,
                    ..
                }
                | RecordCommand::Insert {
                    connection_id,
                    schema,
                    database,
                    ..
                }
                | RecordCommand::FetchBlob {
                    connection_id,
                    schema,
                    database,
                    ..
                } => vec![RawTarget::database_scoped(connection_id, database, schema)],
                RecordCommand::DetectBlobMime { .. } | RecordCommand::DetectMimeType { .. } => {
                    Vec::new()
                }
            })
        }
        RpcCommand::DatabaseObject(cmd) => {
            let decoded = super::decode_database_object_command(cmd, body)
                .map_err(InvocationError::InvalidPayload)?;
            Ok(match decoded {
                DatabaseObjectCommand::GetDataTypes { .. }
                | DatabaseObjectCommand::PreviewXlsxImport { .. } => Vec::new(),
                DatabaseObjectCommand::MapInferredColumnTypes { connection_id, .. } => {
                    connection_id
                        .into_iter()
                        .map(RawTarget::connection_only)
                        .collect()
                }
                DatabaseObjectCommand::RoutineDebug {
                    connection_id,
                    command: debug_cmd,
                    ..
                } => match debug_cmd {
                    DebugCommand::Preview { target, .. } => vec![RawTarget::database_scoped(
                        connection_id,
                        Some(target.database),
                        Some(target.schema),
                    )],
                    _ => vec![RawTarget::connection_only(connection_id)],
                },
                DatabaseObjectCommand::GetTableQueryTemplate {
                    connection_id,
                    request,
                    database,
                } => vec![RawTarget::database_scoped(
                    connection_id,
                    database,
                    request.schema,
                )],
                DatabaseObjectCommand::GetColumnStats {
                    connection_id,
                    request,
                    database,
                } => vec![RawTarget::database_scoped(
                    connection_id,
                    database,
                    request.schema,
                )],
                DatabaseObjectCommand::ExecuteClipboardImport { req } => {
                    vec![RawTarget::database_scoped(
                        req.connection_id,
                        None,
                        req.schema,
                    )]
                }
                DatabaseObjectCommand::ExecuteXlsxImport { req, .. } => {
                    vec![RawTarget::database_scoped(
                        req.connection_id,
                        None,
                        req.schema,
                    )]
                }
                DatabaseObjectCommand::BuildRoutineCallSql {
                    connection_id,
                    schema,
                    ..
                } => vec![RawTarget::database_scoped(connection_id, None, schema)],
                DatabaseObjectCommand::GetDbPrivilegeCatalog { connection_id }
                | DatabaseObjectCommand::GetDbUsers { connection_id }
                | DatabaseObjectCommand::GetDbUserGrants { connection_id, .. }
                | DatabaseObjectCommand::GetDbUserPrivileges { connection_id, .. }
                | DatabaseObjectCommand::CreateDbUser { connection_id, .. }
                | DatabaseObjectCommand::DropDbUser { connection_id, .. }
                | DatabaseObjectCommand::SetDbUserPassword { connection_id, .. }
                | DatabaseObjectCommand::ListServerSessions { connection_id }
                | DatabaseObjectCommand::ListServerSessionWaits { connection_id }
                | DatabaseObjectCommand::CancelServerSession { connection_id, .. }
                | DatabaseObjectCommand::TerminateServerSession { connection_id, .. } => {
                    vec![RawTarget::connection_only(connection_id)]
                }
                DatabaseObjectCommand::GetDropTableSql {
                    connection_id,
                    schema,
                    database,
                    ..
                }
                | DatabaseObjectCommand::GetViewDefinition {
                    connection_id,
                    schema,
                    database,
                    ..
                }
                | DatabaseObjectCommand::CreateView {
                    connection_id,
                    schema,
                    database,
                    ..
                }
                | DatabaseObjectCommand::AlterView {
                    connection_id,
                    schema,
                    database,
                    ..
                }
                | DatabaseObjectCommand::DropView {
                    connection_id,
                    schema,
                    database,
                    ..
                }
                | DatabaseObjectCommand::RefreshMaterializedView {
                    connection_id,
                    schema,
                    database,
                    ..
                }
                | DatabaseObjectCommand::GetRoutineParameters {
                    connection_id,
                    schema,
                    database,
                    ..
                }
                | DatabaseObjectCommand::GetRoutineDefinition {
                    connection_id,
                    schema,
                    database,
                    ..
                }
                | DatabaseObjectCommand::GetRoutineCreateTemplate {
                    connection_id,
                    schema,
                    database,
                    ..
                }
                | DatabaseObjectCommand::GetRoutineEditScript {
                    connection_id,
                    schema,
                    database,
                    ..
                }
                | DatabaseObjectCommand::DropRoutine {
                    connection_id,
                    schema,
                    database,
                    ..
                }
                | DatabaseObjectCommand::GetTriggerDefinition {
                    connection_id,
                    schema,
                    database,
                    ..
                }
                | DatabaseObjectCommand::CreateTrigger {
                    connection_id,
                    schema,
                    database,
                    ..
                }
                | DatabaseObjectCommand::DropTrigger {
                    connection_id,
                    schema,
                    database,
                    ..
                }
                | DatabaseObjectCommand::GetCreateTableSql {
                    connection_id,
                    schema,
                    database,
                    ..
                }
                | DatabaseObjectCommand::GetAddColumnSql {
                    connection_id,
                    schema,
                    database,
                    ..
                }
                | DatabaseObjectCommand::GetAlterColumnSql {
                    connection_id,
                    schema,
                    database,
                    ..
                }
                | DatabaseObjectCommand::GetCreateIndexSql {
                    connection_id,
                    schema,
                    database,
                    ..
                }
                | DatabaseObjectCommand::GetCreateForeignKeySql {
                    connection_id,
                    schema,
                    database,
                    ..
                }
                | DatabaseObjectCommand::DropIndex {
                    connection_id,
                    schema,
                    database,
                    ..
                }
                | DatabaseObjectCommand::DropForeignKey {
                    connection_id,
                    schema,
                    database,
                    ..
                }
                | DatabaseObjectCommand::ApplyDbUserPrivileges {
                    connection_id,
                    schema,
                    database,
                    ..
                } => vec![RawTarget::database_scoped(connection_id, database, schema)],
            })
        }
        RpcCommand::GenericExport(cmd) => {
            let decoded = super::decode_generic_export_command(cmd, body)
                .map_err(InvocationError::InvalidPayload)?;
            Ok(match decoded {
                GenericExportCommand::ExportQuery {
                    connection_id,
                    database,
                    ..
                } => vec![RawTarget::database_scoped(connection_id, database, None)],
                GenericExportCommand::ExportTable {
                    connection_id,
                    options,
                } => vec![RawTarget::database_scoped(
                    connection_id,
                    options.database,
                    options.schema,
                )],
                GenericExportCommand::CancelExport { connection_id } => {
                    vec![RawTarget::connection_only(connection_id)]
                }
                GenericExportCommand::ExportRowsToXlsx { .. } => Vec::new(),
                GenericExportCommand::ExportAiActivityJson
                | GenericExportCommand::ExportAiActivityCsv
                | GenericExportCommand::ExportAiSessionAsNotebook { .. }
                | GenericExportCommand::ExportLogs => {
                    return Err(InvocationError::TenantAccessDenied)
                }
            })
        }
        RpcCommand::DatabaseTransfer(cmd) => {
            let decoded = super::decode_database_transfer_command(cmd, body)
                .map_err(InvocationError::InvalidPayload)?;
            Ok(match decoded {
                DatabaseTransferCommand::Capabilities { connection_id }
                | DatabaseTransferCommand::PreviewTableImport { connection_id, .. }
                | DatabaseTransferCommand::CancelDump { connection_id }
                | DatabaseTransferCommand::CancelImport { connection_id }
                | DatabaseTransferCommand::CancelTableImport { connection_id } => {
                    vec![RawTarget::connection_only(connection_id)]
                }
                DatabaseTransferCommand::Dump {
                    connection_id,
                    database,
                    schema,
                    ..
                }
                | DatabaseTransferCommand::Import {
                    connection_id,
                    database,
                    schema,
                    ..
                } => vec![RawTarget::database_scoped(connection_id, database, schema)],
                DatabaseTransferCommand::ImportTable {
                    connection_id,
                    options,
                    ..
                } => vec![RawTarget::database_scoped(
                    connection_id,
                    options.database,
                    options.schema,
                )],
                DatabaseTransferCommand::PlanTableTransfer { request }
                | DatabaseTransferCommand::RunTableTransfer { request } => vec![
                    RawTarget::database_scoped(
                        request.source_connection_id,
                        request.source_database,
                        request.source_schema,
                    ),
                    RawTarget::database_scoped(
                        request.target_connection_id,
                        request.target_database,
                        request.target_schema,
                    ),
                ],
                DatabaseTransferCommand::GetTableTransferCapabilities
                | DatabaseTransferCommand::CancelTableTransfer { .. } => Vec::new(),
            })
        }
        RpcCommand::Notebook(cmd) => {
            let decoded = super::decode_notebook_command(cmd, body)
                .map_err(InvocationError::InvalidPayload)?;
            let connection_id = match decoded {
                NotebookCommand::Create { connection_id, .. }
                | NotebookCommand::Save { connection_id, .. }
                | NotebookCommand::Load { connection_id, .. }
                | NotebookCommand::Delete { connection_id, .. }
                | NotebookCommand::Rename { connection_id, .. }
                | NotebookCommand::List { connection_id } => connection_id,
            };
            Ok(vec![RawTarget::connection_only(connection_id)])
        }
        RpcCommand::Productivity(cmd) => {
            let decoded = super::decode_productivity_command(cmd, body)
                .map_err(InvocationError::InvalidPayload)?;
            match decoded {
                ProductivityCommand::SaveQuery {
                    connection_id,
                    database,
                    ..
                }
                | ProductivityCommand::AddQueryHistoryEntry {
                    connection_id,
                    database,
                    ..
                } => Ok(vec![match database {
                    Some(db) => RawTarget::database_scoped(connection_id, Some(db), None),
                    None => RawTarget::connection_only(connection_id),
                }]),
                ProductivityCommand::GetQueryHistoryInsights { request } => Ok(vec![match request
                    .database
                {
                    Some(db) => RawTarget::database_scoped(request.connection_id, Some(db), None),
                    None => RawTarget::connection_only(request.connection_id),
                }]),
                ProductivityCommand::UpdateSavedQuery {
                    connection_id,
                    database,
                    ..
                } => {
                    let connection_id = connection_id.ok_or(InvocationError::TenantAccessDenied)?;
                    Ok(vec![match database {
                        Some(db) => RawTarget::database_scoped(connection_id, Some(db), None),
                        None => RawTarget::connection_only(connection_id),
                    }])
                }
                ProductivityCommand::DeleteSavedQuery { connection_id, .. }
                | ProductivityCommand::GetSavedQueryVersions { connection_id, .. }
                | ProductivityCommand::RestoreSavedQueryVersion { connection_id, .. }
                | ProductivityCommand::RenameSavedQueryFolder { connection_id, .. }
                | ProductivityCommand::DeleteSavedQueryFolder { connection_id, .. }
                | ProductivityCommand::MoveSavedQuery { connection_id, .. } => {
                    let connection_id = connection_id.ok_or(InvocationError::TenantAccessDenied)?;
                    Ok(vec![RawTarget::connection_only(connection_id)])
                }
                ProductivityCommand::GetSavedQueries { connection_id }
                | ProductivityCommand::GetSavedQueryFolders { connection_id }
                | ProductivityCommand::CreateSavedQueryFolder { connection_id, .. }
                | ProductivityCommand::GetQueryHistory { connection_id }
                | ProductivityCommand::DeleteQueryHistoryEntry { connection_id, .. }
                | ProductivityCommand::ClearQueryHistory { connection_id }
                | ProductivityCommand::GetSchemaNotes { connection_id }
                | ProductivityCommand::SetSchemaNote { connection_id, .. }
                | ProductivityCommand::SetSchemaNotesAiContext { connection_id, .. }
                | ProductivityCommand::ImportSchemaNotes { connection_id, .. }
                | ProductivityCommand::ExportSchemaNotes { connection_id } => {
                    Ok(vec![RawTarget::connection_only(connection_id)])
                }
            }
        }
        _ => Err(InvocationError::TenantAccessDenied),
    }
}

/// Resolve every effective database that the driver or plugin could target:
/// - On schema-less drivers (`!capabilities.schemas`, e.g. built-in MySQL/MariaDB or
///   schema-less multi-database plugins), `schema` switches the database even on
///   single-database connections and even when `database` is also supplied. Therefore,
///   when both `explicit_database` and `explicit_schema` are non-empty, BOTH must be
///   authorized.
/// - On schema-ful drivers (`capabilities.schemas`), `schema` is a schema within the
///   target database, so only `explicit_database` (or the saved connection default) is checked.
pub(super) async fn resolve_effective_databases(
    params: &ConnectionParams,
    explicit_database: Option<&str>,
    explicit_schema: Option<&str>,
) -> Vec<Option<String>> {
    resolve_effective_databases_detailed(params, explicit_database, explicit_schema)
        .await
        .0
}

/// Returns `(effective_databases, explicit_database_overrides)`:
/// - `effective_databases`: every effective database that must be authorized at
///   admission (either the explicit overrides, or the saved/live primary).
/// - `explicit_database_overrides`: non-empty when the caller explicitly picked
///   the target database(s) via `database` and/or (on schema-less drivers)
///   `schema`, so execution-time `apply_live_selection_authorized` can accept
///   the request even when the saved primary database is outside the grant.
async fn resolve_effective_databases_detailed(
    params: &ConnectionParams,
    explicit_database: Option<&str>,
    explicit_schema: Option<&str>,
) -> (Vec<Option<String>>, Vec<String>) {
    // Preserve non-empty raw overrides (including whitespace-only strings) so
    // authorization checks the exact value forwarded to handlers such as
    // `application::metadata` (`database.filter(|db| !db.is_empty())`).
    let db = explicit_database
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let schema = explicit_schema
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let is_schemaless = crate::drivers::registry::get_driver(&params.driver)
        .await
        .is_some_and(|driver| !driver.manifest().capabilities.schemas);

    if is_schemaless {
        let mut overrides = Vec::new();
        if let Some(d) = db {
            overrides.push(d);
        }
        if let Some(s) = schema {
            if !overrides.iter().any(|existing| existing == &s) {
                overrides.push(s);
            }
        }
        if !overrides.is_empty() {
            let effective = overrides.iter().cloned().map(Some).collect();
            return (effective, overrides);
        }
    } else if let Some(d) = db {
        return (vec![Some(d.clone())], vec![d]);
    }

    let primary = params.database.primary().trim();
    let effective = if primary.is_empty() {
        vec![None]
    } else {
        vec![Some(primary.to_string())]
    };
    (effective, Vec::new())
}

#[cfg(test)]
#[path = "rpc_tenant_policy_tests.rs"]
mod tests;
