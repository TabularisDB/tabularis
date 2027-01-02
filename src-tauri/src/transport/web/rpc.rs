use crate::application::{
    ai::AiCommand,
    connection_files::{ConnectionExportMode, ConnectionFilesCommand, ConnectionImportFile},
    connections::ConnectionCommand,
    database_objects::DatabaseObjectCommand,
    database_transfers::{DatabaseTransferCommand, DumpOptions},
    generic_exports::GenericExportCommand,
    mcp_host::McpHostCommand,
    metadata::MetadataCommand,
    notebooks::NotebookCommand,
    operations::{GetLogsRequest, OperationalCommand},
    persistence::PersistenceCommand,
    plugins::PluginCommand,
    productivity::ProductivityCommand,
    queries::QueryCommand,
    query_sessions::TransactionEnd,
    records::RecordCommand,
    secret_redaction::SecretRedactor,
    tunnels::TunnelCommand,
    AccessScope, ApplicationApi, ApplicationError, ApplicationRequestContext,
    AuthenticatedPrincipal, AuthorizationLevel, ManagedConnectionPolicy, PolicyDenial,
    RequestLease, TENANT_ACCESS_DENIED,
};
use crate::models::{
    ColumnDefinition, ConnectionAppearance, ConnectionParams, K8sConnectionInput, RoutineCallArg,
    SshConnectionInput, SshTestParams, TestConnectionRequest,
};
use axum::body::Bytes;
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

#[path = "rpc_connection_policy.rs"]
mod connection_policy;

#[path = "rpc_managed_policy.rs"]
mod managed_policy;

#[path = "rpc_tenant_policy.rs"]
mod tenant_policy;

#[path = "rpc_host_commands.rs"]
mod host_commands;
use host_commands::{
    decode_host_settings_command, decode_team_share_command, decode_theme_command,
    decode_ui_state_command, HostSettingsRpcCommand, ReadSqlFileRequest, TeamShareRpcCommand,
    ThemeRpcCommand, UiStateRpcCommand, WriteSqlFileRequest,
};

pub const RPC_DEADLINE_HEADER_NAME: &str = "x-tabularis-deadline-ms";
pub const RPC_CANCELLATION_HEADER_NAME: &str = "x-tabularis-cancellation-id";
pub const RPC_WINDOW_HEADER_NAME: &str = "x-tabularis-window-id";

const DEFAULT_DEADLINE: Duration = Duration::from_secs(30);
/// Room for a model to answer. The configurable AI call timeout ends it earlier.
const AI_REPLY_DEADLINE: Duration = Duration::from_secs(10 * 60);
const MAX_DEADLINE: Duration = Duration::from_secs(6 * 60 * 60);
const MAX_CANCELLATION_ID_LENGTH: usize = 128;
const DEFAULT_MAX_CONCURRENT_RPC_REQUESTS: usize = 64;
const DEFAULT_MAX_CONCURRENT_RPC_REQUESTS_PER_SESSION: usize = 16;

#[derive(Clone)]
pub struct RpcDispatcher {
    application: Arc<dyn ApplicationApi>,
    active_cancellations: Arc<Mutex<HashSet<String>>>,
    access_policy: RpcAccessPolicy,
    concurrency: RpcConcurrency,
}

#[derive(Clone, Copy, Debug)]
struct RpcConcurrencyLimits {
    max_global: usize,
    max_per_session: usize,
}

impl Default for RpcConcurrencyLimits {
    fn default() -> Self {
        Self {
            max_global: DEFAULT_MAX_CONCURRENT_RPC_REQUESTS,
            max_per_session: DEFAULT_MAX_CONCURRENT_RPC_REQUESTS_PER_SESSION,
        }
    }
}

#[derive(Clone)]
struct RpcConcurrency {
    global: Arc<Semaphore>,
    sessions: Arc<Mutex<HashMap<uuid::Uuid, Weak<Semaphore>>>>,
    max_per_session: usize,
}

struct RpcConcurrencyPermit {
    _global: OwnedSemaphorePermit,
    _session: Option<OwnedSemaphorePermit>,
}

enum RpcAdmissionError {
    SessionBusy,
    ServerBusy,
}

impl RpcConcurrency {
    fn new(limits: RpcConcurrencyLimits) -> Self {
        assert!(limits.max_global > 0);
        assert!(limits.max_per_session > 0);
        Self {
            global: Arc::new(Semaphore::new(limits.max_global)),
            sessions: Arc::new(Mutex::new(HashMap::new())),
            max_per_session: limits.max_per_session,
        }
    }

    fn try_acquire(
        &self,
        session_id: Option<uuid::Uuid>,
    ) -> Result<RpcConcurrencyPermit, RpcAdmissionError> {
        let session = session_id.map(|session_id| {
            let mut sessions = self
                .sessions
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            sessions.retain(|_, semaphore| semaphore.strong_count() > 0);
            if let Some(semaphore) = sessions.get(&session_id).and_then(Weak::upgrade) {
                semaphore
            } else {
                let semaphore = Arc::new(Semaphore::new(self.max_per_session));
                sessions.insert(session_id, Arc::downgrade(&semaphore));
                semaphore
            }
        });
        let session_permit = session
            .map(|semaphore| {
                semaphore
                    .try_acquire_owned()
                    .map_err(|_| RpcAdmissionError::SessionBusy)
            })
            .transpose()?;
        let global_permit = self
            .global
            .clone()
            .try_acquire_owned()
            .map_err(|_| RpcAdmissionError::ServerBusy)?;
        Ok(RpcConcurrencyPermit {
            _global: global_permit,
            _session: session_permit,
        })
    }
}

#[derive(Clone, Debug)]
pub(crate) struct RpcAccessPolicy {
    pub mcp_host_configuration: bool,
    pub server_file_browser_roots: Arc<[PathBuf]>,
    pub connection_policy: ManagedConnectionPolicy,
    pub access_scope: AccessScope,
    /// Scrubs credentials from error text in managed mode.
    pub secret_redactor: SecretRedactor,
}

impl Default for RpcAccessPolicy {
    fn default() -> Self {
        Self {
            mcp_host_configuration: false,
            server_file_browser_roots: Arc::default(),
            connection_policy: ManagedConnectionPolicy::standalone(),
            access_scope: AccessScope::Instance,
            secret_redactor: SecretRedactor::default(),
        }
    }
}

#[derive(Clone, Debug)]
pub struct RequestId(pub String);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum RpcCommand {
    IsDebugMode,
    GetConnections,
    CancelQuery,
    ListServerDirectory,
    ResolveServerSaveTarget,
    CreateSqliteFile,
    CreateSqliteDatabase,
    OpenDataFile,
    ReadSqlFile,
    WriteSqlFile,
    Theme(ThemeRpcCommand),
    HostSettings(HostSettingsRpcCommand),
    TeamShare(TeamShareRpcCommand),
    UiState(UiStateRpcCommand),
    Connection(ConnectionRpcCommand),
    ConnectionFiles(ConnectionFilesRpcCommand),
    DatabaseTransfer(DatabaseTransferRpcCommand),
    GenericExport(GenericExportRpcCommand),
    Ai(AiRpcCommand),
    Metadata(MetadataRpcCommand),
    DatabaseObject(DatabaseObjectRpcCommand),
    Query(QueryRpcCommand),
    Record(RecordRpcCommand),
    Tunnel(TunnelRpcCommand),
    Persistence(PersistenceRpcCommand),
    Productivity(ProductivityRpcCommand),
    Notebook(NotebookRpcCommand),
    Plugin(PluginRpcCommand),
    Operational(OperationalRpcCommand),
    McpHost(McpHostRpcCommand),
    WriteUnlock(WriteUnlockRpcCommand),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum WriteUnlockRpcCommand {
    Grant,
    Lock,
    Status,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum McpHostRpcCommand {
    GetStatus,
    InstallConfig,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum OperationalRpcCommand {
    LogFrontendEvent,

    GetLogs,
    ClearLogs,
    GetLogSettings,
    SetLogEnabled,
    SetLogMaxSize,
    GetProcessList,
    GetSystemStats,
    GetTabularisChildren,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum PluginRpcCommand {
    Account,
    CallExtension,
    SetSecrets,
    SecretFields,
    DeleteSecrets,
    GetRuntimeWarnings,
    FetchRegistry,
    FetchPreview,
    FetchReadme,
    Install,
    CancelInstall,
    Uninstall,
    GetInstalled,
    Disable,
    Enable,
    GetManifest,
    GetStartupErrors,
    KillProcess,
    RestartProcess,
    SyncSettings,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum AiRpcCommand {
    GetProviders,
    MigrateProviders,
    SetKey,
    DeleteKey,
    CheckKey,
    CheckKeyStatus,
    GetModels,
    GenerateQuery,
    CancelGeneration,
    CompleteInline,
    CancelInline,
    ExplainQuery,
    AnalyzeExplainPlan,
    AnalyzeCrashReport,
    GenerateCellName,
    GenerateTabRename,
    SuggestTableName,
    GetSchemaContext,
    GetActivity,
    GetSessions,
    GetSessionEvents,
    ClearActivity,
    ListPendingApprovals,
    DecidePendingApproval,
    PreviewPendingApproval,
    UndoWrite,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum DatabaseTransferRpcCommand {
    Capabilities,
    Dump,
    CancelDump,
    Import,
    CancelImport,
    GetTableTransferCapabilities,
    PlanTableTransfer,
    RunTableTransfer,
    CancelTableTransfer,
    PreviewTableImport,
    ImportTable,
    CancelTableImport,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum GenericExportRpcCommand {
    ExportQuery,
    ExportTable,
    CancelExport,
    ExportRowsToXlsx,
    ExportAiActivityJson,
    ExportAiActivityCsv,
    ExportAiSessionAsNotebook,
    ExportLogs,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ConnectionFilesRpcCommand {
    Export,
    ListImportSources,
    PreviewForeignImport,
    ApplyForeignImport,
    PreviewTabularisImport,
    ApplyPreparedTabularisImport,
    GetBackupStatus,
    GetDatabaseBackupStatus,
    RunDatabaseBackup,
    CancelDatabaseBackup,
    SetBackupPassword,
    SetBackupTargetPassword,
    RunBackup,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum NotebookRpcCommand {
    Create,
    Save,
    Load,
    Delete,
    Rename,
    List,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ProductivityRpcCommand {
    GetSavedQueries,
    SaveQuery,
    UpdateSavedQuery,
    DeleteSavedQuery,
    GetSavedQueryVersions,
    RestoreSavedQueryVersion,
    GetSavedQueryFolders,
    CreateSavedQueryFolder,
    RenameSavedQueryFolder,
    DeleteSavedQueryFolder,
    MoveSavedQuery,
    GetQueryHistory,
    AddQueryHistoryEntry,
    DeleteQueryHistoryEntry,
    ClearQueryHistory,
    GetQueryHistoryInsights,
    GetSchemaNotes,
    SetSchemaNote,
    SetSchemaNotesAiContext,
    ImportSchemaNotes,
    ExportSchemaNotes,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum PersistenceRpcCommand {
    GetConfig,
    SaveConfig,
    SetCliConnectionAccess,
    GetConfigJson,
    SaveConfigJson,
    GetKeybindings,
    SaveKeybindings,
    GetAllThemes,
    SaveCustomTheme,
    DeleteCustomTheme,
    GetPrompt(crate::application::persistence::PromptKind),
    SavePrompt(crate::application::persistence::PromptKind),
    ResetPrompt(crate::application::persistence::PromptKind),
    LoadEditorPreferences,
    SaveEditorPreferences,
    DeleteEditorPreferences,
    GetLastActiveConnection,
    SetLastActiveConnection,
    GetLastOpenConnections,
    SetLastOpenConnections,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum QueryRpcCommand {
    ReleaseSession,
    CommitSession,
    RollbackSession,
    OpenTransactions,
    Execute,
    PluginReadOnly,
    ExecuteBatch,
    ExecuteTransactionalBatch,
    CancelTransactionalBatch,
    Count,
    Explain,
    GetServerNow,
    PreviewDml,
    DeleteImpact,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum RecordRpcCommand {
    Delete,
    Update,
    Insert,
    FetchBlob,
    DetectBlobMime,
    DetectMimeType,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum DatabaseObjectRpcCommand {
    RoutineDebug,
    GetTableQueryTemplate,
    GetColumnStats,
    GetDropTableSql,
    GetDataTypes,
    MapInferredColumnTypes,
    ExecuteClipboardImport,
    PreviewXlsxImport,
    ExecuteXlsxImport,

    GetViewDefinition,
    CreateView,
    AlterView,
    DropView,
    RefreshMaterializedView,
    GetRoutineParameters,
    GetRoutineDefinition,
    BuildRoutineCallSql,
    GetRoutineCreateTemplate,
    GetRoutineEditScript,
    DropRoutine,
    GetTriggerDefinition,
    CreateTrigger,
    DropTrigger,
    GetCreateTableSql,
    GetAddColumnSql,
    GetAlterColumnSql,
    GetCreateIndexSql,
    GetCreateForeignKeySql,
    DropIndex,
    DropForeignKey,
    GetDbPrivilegeCatalog,
    GetDbUsers,
    GetDbUserGrants,
    GetDbUserPrivileges,
    CreateDbUser,
    DropDbUser,
    SetDbUserPassword,
    ApplyDbUserPrivileges,
    ListServerSessions,
    ListServerSessionWaits,
    CancelServerSession,
    TerminateServerSession,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum MetadataRpcCommand {
    GetConnectionMetadata,
    GetAvailableDatabases,
    GetSchemas,
    GetTables,
    GetColumns,
    GetApproximateRowCount,
    GetForeignKeys,
    GetIndexes,
    GetViews,
    GetViewColumns,
    GetMaterializedViews,
    GetMaterializedViewColumns,
    GetMaterializedViewDefinition,
    GetRoutines,
    GetTriggers,
    GetSchemaSnapshot,
    GetSelectedSchemas,
    SetSelectedSchemas,
    GetSchemaPreference,
    SetSchemaPreference,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum TunnelRpcCommand {
    GetSshConnections,
    SaveSshConnection,
    UpdateSshConnection,
    DeleteSshConnection,
    TestSshConnection,
    ListDockerContainers,
    RespondSshAskpass,
    GetK8sConnections,
    SaveK8sConnection,
    UpdateK8sConnection,
    DeleteK8sConnection,
    TestK8sConnection,
    GetK8sContexts,
    GetK8sNamespaces,
    GetK8sResources,
    GetK8sResourcePorts,
    ValidateK8sPath,
    TestSsmConnection,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ConnectionRpcCommand {
    SetSelectedDatabases,

    GetConnectionById,
    GetConnectionsWithGroups,
    SaveConnection,
    UpdateConnection,
    DeleteConnection,
    DuplicateConnection,
    SetConnectionAppearance,
    SaveConnectionIcon,
    DeleteConnectionIcon,
    GetConnectionGroups,
    CreateConnectionGroup,
    CreateGroupPath,
    UpdateConnectionGroup,
    MoveGroupToParent,
    DeleteConnectionGroup,
    MoveConnectionToGroup,
    ReorderGroups,
    ReorderConnectionsInGroup,
    ListConnectionTags,
    CreateConnectionTag,
    UpdateConnectionTag,
    DeleteConnectionTag,
    SetConnectionTags,
    ListCredentialProfiles,
    CreateCredentialProfile,
    UpdateCredentialProfile,
    DeleteCredentialProfile,
    GetRegisteredDrivers,
    GetDriverManifest,
    GetActiveConnections,
    RegisterActiveConnection,
    DisconnectConnection,
    TestConnection,
    ListDatabases,
    OpenSavedConnection,
    RespondIamMfaPrompt,
}

#[derive(Clone, Copy)]
struct CommandMetadata {
    authorization: AuthorizationLevel,
    application_error_code: &'static str,
    application_error_status: StatusCode,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CancelQueryRequest {
    connection_id: String,
    query_request_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ListServerDirectoryRequest {
    path: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ResolveServerSaveTargetRequest {
    directory: String,
    file_name: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SqlitePathRequest {
    path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OpenDataFileRequest {
    upload_token: String,
    workspace_name: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct GetLogsRpcRequest {
    request: GetLogsRequest,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SetLogEnabledRequest {
    enabled: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetLogMaxSizeRequest {
    max_size: usize,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct AiProviderRequest {
    provider: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SetAiKeyRequest {
    provider: String,
    key: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AiModelsRequest {
    #[serde(default)]
    force_refresh: bool,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct AiRequest<T> {
    req: T,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AiSchemaContextRequest {
    connection_id: String,
    schema: Option<String>,
    database: Option<String>,
    #[serde(default)]
    references: Vec<crate::ai_schema_context::SchemaReference>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct AiActivityRequest {
    filter: Option<crate::ai_activity::EventFilter>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AiSessionRequest {
    session_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AiApprovalDecisionRequest {
    approval_id: String,
    decision: String,
    reason: Option<String>,
    edited_query: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AiApprovalPreviewRequest {
    approval_id: String,
    edited_query: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AiUndoWriteRequest {
    event_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ExportConnectionsFileRequest {
    mode: ConnectionExportMode,
    password: Option<String>,
    connection_ids: Option<Vec<String>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PreviewConnectionImportRequest {
    source_id: String,
    include_passwords: bool,
    file: Option<ConnectionImportFile>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ApplyConnectionImportRequest {
    source_id: String,
    resolutions: Vec<crate::connection_import::convert::ImportResolution>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct PreviewTabularisImportRequest {
    file: ConnectionImportFile,
    password: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ApplyPreparedImportRequest {
    resolutions: Vec<crate::connection_import::convert::ImportResolution>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SetBackupPasswordRequest {
    password: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetBackupTargetPasswordRequest {
    target_id: String,
    password: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DumpDatabaseRequest {
    connection_id: String,
    options: DumpOptions,
    schema: Option<String>,
    database: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct TableTransferRpcRequest {
    request: crate::table_transfer::TableTransferRequest,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CancelTableTransferRequest {
    transfer_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ImportDatabaseRequest {
    #[serde(default)]
    create_database: bool,
    connection_id: String,
    upload_token: String,
    schema: Option<String>,
    database: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ExportTableRequest {
    connection_id: String,
    options: crate::application::table_transfers::TableExportOptions,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReadTableSqlHeaderRequest {
    connection_id: String,
    upload_token: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ImportTableRequest {
    connection_id: String,
    upload_token: String,
    options: crate::application::table_transfers::TableImportOptions,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SaveConfigRequest {
    config: crate::config::AppConfig,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetCliConnectionAccessRequest {
    connection_id: String,
    allowed: bool,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SaveConfigJsonRequest {
    json: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SaveKeybindingsRequest {
    keybindings: Value,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SaveThemeRequest {
    theme: Value,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TestSsmConnectionRequest {
    target: String,
    #[serde(default)]
    profile: Option<String>,
    #[serde(default)]
    region: Option<String>,
    host: String,
    port: u16,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ThemeIdRequest {
    theme_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SavePromptRequest {
    prompt: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SaveEditorPreferencesRequest {
    connection_id: String,
    preferences: crate::preferences::EditorPreferences,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetLastActiveConnectionRequest {
    connection_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetLastOpenConnectionsRequest {
    connection_ids: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct IdRequest {
    id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PluginIdRequest {
    plugin_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct McpClientRequest {
    client_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct InstallPluginRequest {
    plugin_id: String,
    version: Option<String>,
    registry_url: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PluginPreviewRequest {
    slug: String,
    registry_url: Option<String>,
    version: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PluginReadmeRequest {
    slug: String,
    locale: Option<String>,
    registry_url: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConnectionIdRequest {
    connection_id: String,
    database: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SaveQueryRequest {
    connection_id: String,
    name: String,
    sql: String,
    database: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetSchemaNoteRequest {
    connection_id: String,
    target: Option<crate::schema_notes::SchemaNoteTarget>,
    domain: Option<String>,
    note: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetSchemaNotesAiContextRequest {
    connection_id: String,
    enabled: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ImportSchemaNotesRequest {
    connection_id: String,
    contents: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateSavedQueryRequest {
    connection_id: String,
    id: String,
    name: String,
    sql: String,
    database: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConnectionItemRequest {
    connection_id: String,
    id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NotebookTargetRequest {
    connection_id: String,
    notebook_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NotebookContentRequest {
    connection_id: String,
    notebook_id: String,
    content: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RenameNotebookRequest {
    connection_id: String,
    notebook_id: String,
    title: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AddQueryHistoryEntryRequest {
    connection_id: String,
    sql: String,
    executed_at: String,
    execution_time_ms: Option<f64>,
    status: QueryHistoryStatus,
    rows_affected: Option<i64>,
    error: Option<String>,
    database: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct GetQueryHistoryInsightsRpcRequest {
    connection_id: String,
    #[serde(default)]
    database: Option<String>,
    #[serde(default)]
    window_hours: Option<u32>,
    #[serde(default)]
    dialect: Option<String>,
    #[serde(default)]
    now: Option<String>,
    #[serde(default)]
    max_groups: Option<usize>,
    #[serde(default)]
    max_executions_per_group: Option<usize>,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
enum QueryHistoryStatus {
    Success,
    Error,
}

impl QueryHistoryStatus {
    fn into_string(self) -> String {
        match self {
            Self::Success => "success",
            Self::Error => "error",
        }
        .to_string()
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MetadataRequest {
    connection_id: String,
    schema: Option<String>,
    database: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TableMetadataRequest {
    connection_id: String,
    table_name: String,
    schema: Option<String>,
    database: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ViewMetadataRequest {
    connection_id: String,
    view_name: String,
    schema: Option<String>,
    database: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ViewDefinitionRequest {
    connection_id: String,
    view_name: String,
    definition: String,
    schema: Option<String>,
    database: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RoutineNameRequest {
    connection_id: String,
    routine_name: String,
    schema: Option<String>,
    database: Option<String>,
    identity_args: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RoutineTargetRequest {
    connection_id: String,
    routine_name: String,
    routine_type: String,
    schema: Option<String>,
    database: Option<String>,
    identity_args: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RoutineCallRequest {
    connection_id: String,
    routine_name: String,
    routine_type: String,
    args: Vec<RoutineCallArg>,
    schema: Option<String>,
    database: Option<String>,
    identity_args: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RoutineTemplateRequest {
    connection_id: String,
    routine_type: String,
    schema: Option<String>,
    database: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TriggerTargetRequest {
    connection_id: String,
    trigger_name: String,
    table_name: String,
    schema: Option<String>,
    database: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateTriggerRequest {
    connection_id: String,
    trigger_sql: String,
    schema: Option<String>,
    database: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateTableSqlRequest {
    connection_id: String,
    table_name: String,
    columns: Vec<ColumnDefinition>,
    schema: Option<String>,
    database: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AddColumnSqlRequest {
    connection_id: String,
    table: String,
    column: ColumnDefinition,
    schema: Option<String>,
    database: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AlterColumnSqlRequest {
    connection_id: String,
    table: String,
    old_column: ColumnDefinition,
    new_column: ColumnDefinition,
    schema: Option<String>,
    database: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateIndexSqlRequest {
    connection_id: String,
    table: String,
    index_name: String,
    columns: Vec<String>,
    is_unique: bool,
    schema: Option<String>,
    database: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateForeignKeySqlRequest {
    connection_id: String,
    table: String,
    fk_name: String,
    column: String,
    ref_table: String,
    ref_column: String,
    on_delete: Option<String>,
    on_update: Option<String>,
    schema: Option<String>,
    database: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DropIndexRequest {
    connection_id: String,
    table: String,
    index_name: String,
    schema: Option<String>,
    database: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DropForeignKeyRequest {
    connection_id: String,
    table: String,
    fk_name: String,
    schema: Option<String>,
    database: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DbUserTargetRequest {
    connection_id: String,
    user: String,
    host: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateDbUserRequest {
    connection_id: String,
    user: String,
    host: String,
    password: String,
    #[serde(default)]
    login: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ServerSessionTargetRequest {
    connection_id: String,
    session_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DbUserPasswordRequest {
    connection_id: String,
    user: String,
    host: String,
    password: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ApplyDbUserPrivilegesRequest {
    connection_id: String,
    user: String,
    host: String,
    database: Option<String>,
    #[serde(default)]
    schema: Option<String>,
    table: Option<String>,
    privileges: Vec<String>,
    grant: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetSelectedSchemasRequest {
    connection_id: String,
    schemas: Vec<String>,
    database: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetSchemaPreferenceRequest {
    connection_id: String,
    schema: String,
    database: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReleaseQuerySessionRequest {
    connection_id: String,
    session_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ExecuteQueryRequest {
    connection_id: String,
    query: String,
    limit: Option<u32>,
    page: Option<u32>,
    schema: Option<String>,
    session_id: Option<String>,
    #[serde(default)]
    manual_commit: bool,
    #[serde(default)]
    read_only: bool,
    database: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PreviewDmlChangesRequest {
    connection_id: String,
    sql: String,
    schema: Option<String>,
    database: Option<String>,
    limit: Option<u32>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PreviewDeleteImpactRequest {
    connection_id: String,
    table: String,
    schema: Option<String>,
    database: Option<String>,
    rows: Vec<crate::application::delete_impact::RowIdentity>,
    force: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ExecuteQueryBatchRequest {
    connection_id: String,
    queries: Vec<String>,
    limit: Option<u32>,
    page: Option<u32>,
    schema: Option<String>,
    batch_id: Option<String>,
    session_id: Option<String>,
    #[serde(default)]
    manual_commit: bool,
    database: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ExecuteTransactionalBatchRequest {
    connection_id: String,
    queries: Vec<String>,
    schema: Option<String>,
    batch_id: Option<String>,
    query_request_id: Option<String>,
    database: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CountQueryRequest {
    connection_id: String,
    query: String,
    schema: Option<String>,
    session_id: Option<String>,
    database: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ExplainQueryRequest {
    connection_id: String,
    query: String,
    analyze: bool,
    schema: Option<String>,
    database: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct QueryExportRequest {
    connection_id: String,
    query: String,
    format: String,
    csv_delimiter: Option<String>,
    database: Option<String>,
    session_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RowsXlsxExportRequest {
    columns: Vec<String>,
    rows: Vec<Vec<serde_json::Value>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AiSessionExportRequest {
    session_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RecordIdentityRequest {
    connection_id: String,
    table: String,
    pk_map: std::collections::HashMap<String, Value>,
    schema: Option<String>,
    database: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateRecordRequest {
    connection_id: String,
    table: String,
    pk_map: std::collections::HashMap<String, Value>,
    col_name: String,
    new_val: Value,
    #[serde(default)]
    expected_values: Option<std::collections::HashMap<String, Value>>,
    schema: Option<String>,
    database: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct InsertRecordRequest {
    connection_id: String,
    table: String,
    data: std::collections::HashMap<String, Value>,
    schema: Option<String>,
    database: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BlobColumnRequest {
    connection_id: String,
    table: String,
    col_name: String,
    pk_map: std::collections::HashMap<String, Value>,
    schema: Option<String>,
    database: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DetectBlobMimeRequest {
    base64_data: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DetectMimeTypeRequest {
    header_base64: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SaveConnectionRequest {
    name: String,
    params: ConnectionParams,
    plugin_secret_changes: Option<crate::plugin_secrets::PluginSecretChanges>,
    detect_json_in_text_columns: Option<bool>,
    environment: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateConnectionRequest {
    id: String,
    expected_connection: Option<Value>,
    name: String,
    params: ConnectionParams,
    plugin_secret_changes: Option<crate::plugin_secrets::PluginSecretChanges>,
    detect_json_in_text_columns: Option<bool>,
    environment: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AppearanceRequest {
    id: String,
    appearance: Option<ConnectionAppearance>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SaveIconRequest {
    connection_id: String,
    upload_token: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DeleteIconRequest {
    relative_path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateGroupRequest {
    name: String,
    parent_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateGroupPathRequest {
    path: String,
    parent_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateGroupRequest {
    id: String,
    name: Option<String>,
    collapsed: Option<bool>,
    sort_order: Option<i32>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MoveGroupRequest {
    id: String,
    parent_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MoveConnectionRequest {
    connection_id: String,
    group_id: Option<String>,
    sort_order: Option<i32>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReorderGroupsRequest {
    group_orders: Vec<(String, i32)>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReorderConnectionsRequest {
    connection_orders: Vec<(String, i32)>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TagMutationRequest {
    id: String,
    name: String,
    color: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateTagRequest {
    name: String,
    color: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateCredentialProfileRequest {
    name: String,
    username: String,
    password: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateCredentialProfileRequest {
    id: String,
    name: String,
    username: String,
    password: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetTagsRequest {
    connection_id: String,
    tag_ids: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DriverManifestRequest {
    driver_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct TestRequest {
    request: TestConnectionRequest,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SaveSshRequest {
    name: String,
    ssh: SshConnectionInput,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct UpdateSshRequest {
    id: String,
    name: String,
    ssh: SshConnectionInput,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct TestSshRequest {
    ssh: SshTestParams,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ListDockerContainersRequest {
    #[serde(default)]
    ssh: Option<SshTestParams>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct AskpassResponseRequest {
    id: u64,
    response: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct IamMfaResponseRequest {
    id: u64,
    code: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct SaveK8sRequest {
    k8s: K8sConnectionInput,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct UpdateK8sRequest {
    id: String,
    k8s: K8sConnectionInput,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct K8sOptionsRequest {
    kubectl_path: Option<String>,
    kubeconfig_path: Option<String>,
    #[serde(default)]
    ssh: Option<crate::application::tunnels::K8sSshRoute>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TestK8sRequest {
    context: String,
    namespace: String,
    kubectl_path: Option<String>,
    kubeconfig_path: Option<String>,
    #[serde(default)]
    ssh: Option<crate::application::tunnels::K8sSshRoute>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct K8sContextRequest {
    context: String,
    kubectl_path: Option<String>,
    kubeconfig_path: Option<String>,
    #[serde(default)]
    ssh: Option<crate::application::tunnels::K8sSshRoute>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct K8sResourcesRequest {
    context: String,
    namespace: String,
    resource_type: String,
    kubectl_path: Option<String>,
    kubeconfig_path: Option<String>,
    #[serde(default)]
    ssh: Option<crate::application::tunnels::K8sSshRoute>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct K8sPortsRequest {
    context: String,
    namespace: String,
    resource_type: String,
    resource_name: String,
    kubectl_path: Option<String>,
    kubeconfig_path: Option<String>,
    #[serde(default)]
    ssh: Option<crate::application::tunnels::K8sSshRoute>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ValidateK8sPathRequest {
    path: String,
    kind: String,
}

#[derive(Serialize)]
struct RpcSuccess {
    ok: bool,
    data: Value,
}

#[derive(Serialize)]
struct RpcFailure {
    ok: bool,
    error: RpcError,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RpcError {
    code: &'static str,
    message: String,
    details: Option<Value>,
    request_id: String,
}

#[derive(Debug)]
enum InvocationError {
    Forbidden(&'static str),
    TenantAccessDenied,
    InvalidPayload(String),
    Application(ApplicationError),
}

struct CancellationRegistration {
    id: String,
    active: Arc<Mutex<HashSet<String>>>,
}

impl RpcDispatcher {
    pub fn new(application: Arc<dyn ApplicationApi>) -> Self {
        Self::with_access_policy(application, RpcAccessPolicy::default())
    }

    pub(crate) fn with_access_policy(
        application: Arc<dyn ApplicationApi>,
        access_policy: RpcAccessPolicy,
    ) -> Self {
        Self::with_access_policy_and_limits(
            application,
            access_policy,
            RpcConcurrencyLimits::default(),
        )
    }

    fn with_access_policy_and_limits(
        application: Arc<dyn ApplicationApi>,
        access_policy: RpcAccessPolicy,
        concurrency_limits: RpcConcurrencyLimits,
    ) -> Self {
        Self {
            application,
            active_cancellations: Arc::new(Mutex::new(HashSet::new())),
            access_policy,
            concurrency: RpcConcurrency::new(concurrency_limits),
        }
    }

    pub(crate) fn access_grants(&self) -> Option<Arc<crate::application::AccessGrantStore>> {
        self.application.access_grants()
    }

    pub fn clear_session(&self, session_id: uuid::Uuid) {
        if let Some(grant_store) = self.application.access_grants() {
            grant_store.cancel_tasks_for_session(session_id);
        }
        self.application.clear_session(session_id);
    }

    /// Runs one RPC for a session holding `granted_authorization`.
    #[cfg(test)]
    pub(crate) async fn dispatch(
        &self,
        command_name: &str,
        request_id: RequestId,
        headers: &HeaderMap,
        body: Bytes,
        session_id: Option<uuid::Uuid>,
        granted_authorization: AuthorizationLevel,
    ) -> Response {
        self.dispatch_with_principal(
            command_name,
            request_id,
            headers,
            body,
            session_id,
            granted_authorization,
            None,
        )
        .await
    }

    /// Runs one RPC for a session holding `granted_authorization` and optional tenant `principal`.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn dispatch_with_principal(
        &self,
        command_name: &str,
        request_id: RequestId,
        headers: &HeaderMap,
        body: Bytes,
        session_id: Option<uuid::Uuid>,
        granted_authorization: AuthorizationLevel,
        principal: Option<AuthenticatedPrincipal>,
    ) -> Response {
        let Some(command) = RpcCommand::parse(command_name) else {
            return failure(
                StatusCode::NOT_FOUND,
                "COMMAND_NOT_FOUND",
                format!("Unknown RPC command: {command_name}"),
                None,
                request_id.0,
            );
        };
        if matches!(command, RpcCommand::McpHost(_)) && !self.access_policy.mcp_host_configuration {
            return failure(
                StatusCode::FORBIDDEN,
                "MCP_HOST_CONFIGURATION_DISABLED",
                "MCP host configuration is disabled for this Web UI mode".to_string(),
                None,
                request_id.0,
            );
        }
        let metadata = command.metadata();
        if !granted_authorization.permits(metadata.authorization) {
            return failure(
                StatusCode::FORBIDDEN,
                "FORBIDDEN",
                "The session is not authorized for this command".to_string(),
                None,
                request_id.0,
            );
        }

        if let Err(denial) =
            managed_policy::authorize(&self.access_policy.connection_policy, command)
        {
            return managed_denial(denial, request_id.0);
        }

        if !body.is_empty() && !has_json_content_type(headers) {
            return failure(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "INVALID_CONTENT_TYPE",
                "RPC requests must use application/json".to_string(),
                None,
                request_id.0,
            );
        }

        let deadline = match request_deadline(headers, command) {
            Ok(deadline) => deadline,
            Err(message) => {
                return failure(
                    StatusCode::BAD_REQUEST,
                    "INVALID_DEADLINE",
                    message,
                    None,
                    request_id.0,
                )
            }
        };
        let cancellation_id = match cancellation_id(headers) {
            Ok(id) => id,
            Err(message) => {
                return failure(
                    StatusCode::BAD_REQUEST,
                    "INVALID_CANCELLATION_ID",
                    message,
                    None,
                    request_id.0,
                )
            }
        };
        let concurrency_permit = match self.concurrency.try_acquire(session_id) {
            Ok(permit) => permit,
            Err(RpcAdmissionError::SessionBusy) => {
                return failure(
                    StatusCode::TOO_MANY_REQUESTS,
                    "SESSION_BUSY",
                    "The session has too many active RPC requests".to_string(),
                    None,
                    request_id.0,
                )
            }
            Err(RpcAdmissionError::ServerBusy) => {
                return failure(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "SERVER_BUSY",
                    "The server has too many active RPC requests".to_string(),
                    None,
                    request_id.0,
                )
            }
        };
        let _registration = match self.register_cancellation(cancellation_id.as_deref(), session_id)
        {
            Ok(registration) => registration,
            Err(message) => {
                return failure(
                    StatusCode::CONFLICT,
                    "CANCELLATION_ID_IN_USE",
                    message,
                    None,
                    request_id.0,
                )
            }
        };

        let context = ApplicationRequestContext {
            request_id: request_id.0.clone(),
            deadline: Instant::now() + deadline,
            cancellation_id,
            authorization: granted_authorization,
            session_id,
            lease: RequestLease::new(concurrency_permit),
            principal: principal.clone(),
            grant_epoch: None,
        };
        let scrub_context = context.clone();
        let caller =
            session_id.map(|id| crate::application::read_only::Caller::web(id, window_id(headers)));

        let result = if self.access_policy.access_scope.is_tenant() {
            let Some(principal) = principal else {
                return tenant_denial(request_id.0);
            };
            let targets = match tenant_policy::resolve_targets(
                self.application.as_ref(),
                command,
                &context,
                &body,
            )
            .await
            {
                Ok(targets) => targets,
                Err(InvocationError::TenantAccessDenied) => return tenant_denial(request_id.0),
                Err(InvocationError::InvalidPayload(message)) => {
                    return failure(
                        StatusCode::BAD_REQUEST,
                        "INVALID_REQUEST",
                        message,
                        None,
                        request_id.0,
                    );
                }
                Err(InvocationError::Forbidden(message)) => {
                    return failure(
                        StatusCode::FORBIDDEN,
                        "FORBIDDEN",
                        message.to_string(),
                        None,
                        request_id.0,
                    );
                }
                Err(InvocationError::Application(error)) => {
                    let error = self.scrub_error(scrub_context, error).await;
                    return failure(
                        metadata.application_error_status,
                        metadata.application_error_code,
                        error.message,
                        error.details,
                        request_id.0,
                    );
                }
            };
            match targets {
                None => {
                    if let (Some(grant_store), Some(sid)) =
                        (self.application.access_grants(), session_id)
                    {
                        if grant_store.is_session_invalidated(sid) {
                            return tenant_denial(request_id.0);
                        }
                    }
                    let invocation =
                        crate::application::access_control::scope_tenant_request_with_targets(
                            session_id,
                            principal.clone(),
                            self.application.access_grants(),
                            Vec::new(),
                            async {
                                match caller {
                                    Some(caller) => {
                                        crate::application::read_only::scope(
                                            caller,
                                            self.invoke(
                                                command,
                                                context,
                                                &body,
                                                granted_authorization,
                                            ),
                                        )
                                        .await
                                    }
                                    None => {
                                        self.invoke(command, context, &body, granted_authorization)
                                            .await
                                    }
                                }
                            },
                        );
                    let outcome = tokio::time::timeout(deadline, invocation).await;
                    if let (Some(grant_store), Some(sid)) =
                        (self.application.access_grants(), session_id)
                    {
                        #[cfg(test)]
                        grant_store
                            .run_test_hook(
                                &request_id.0,
                                crate::application::access_control::TenantHookPoint::BeforeResultCheck,
                            )
                            .await;
                        if grant_store.is_session_invalidated(sid) {
                            return tenant_denial(request_id.0);
                        }
                    }
                    outcome
                }
                Some(resolved_targets) => {
                    let Some(grant_store) = self.application.access_grants() else {
                        return tenant_denial(request_id.0);
                    };
                    let Some(sid) = session_id else {
                        return tenant_denial(request_id.0);
                    };
                    #[cfg(test)]
                    grant_store
                        .run_test_hook(
                            &request_id.0,
                            crate::application::access_control::TenantHookPoint::BeforeRegistration,
                        )
                        .await;
                    let targets = resolved_targets.checks;
                    let admitted_targets = resolved_targets.admitted;
                    let conn_ids: Vec<String> =
                        targets.iter().map(|t| t.connection_id.clone()).collect();
                    let dispatcher = self.clone();
                    let body_owned = body.clone();
                    #[cfg(test)]
                    let req_id_for_hook = request_id.0.clone();
                    let principal_for_task = principal.clone();
                    let grant_store_for_task = grant_store.clone();
                    let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
                    let mut task_ctx = context;
                    let join_handle = tokio::spawn(async move {
                        let Ok(registration) = ready_rx.await else {
                            return Err(InvocationError::TenantAccessDenied);
                        };
                        #[cfg(test)]
                        grant_store_for_task
                            .run_test_hook(
                                &req_id_for_hook,
                                crate::application::access_control::TenantHookPoint::BeforeAdmission,
                            )
                            .await;
                        let Some(admitted_epoch) = grant_store_for_task.admit_task(
                            &registration,
                            &principal_for_task,
                            &targets,
                        ) else {
                            return Err(InvocationError::TenantAccessDenied);
                        };
                        #[cfg(test)]
                        grant_store_for_task
                            .run_test_hook(
                                &req_id_for_hook,
                                crate::application::access_control::TenantHookPoint::AfterAdmission,
                            )
                            .await;
                        if registration.is_cancelled() {
                            return Err(InvocationError::TenantAccessDenied);
                        }
                        task_ctx.grant_epoch = Some(admitted_epoch);
                        let run = async {
                            match caller {
                                Some(caller) => {
                                    crate::application::read_only::scope(
                                        caller,
                                        dispatcher.invoke(
                                            command,
                                            task_ctx,
                                            &body_owned,
                                            granted_authorization,
                                        ),
                                    )
                                    .await
                                }
                                None => {
                                    dispatcher
                                        .invoke(
                                            command,
                                            task_ctx,
                                            &body_owned,
                                            granted_authorization,
                                        )
                                        .await
                                }
                            }
                        };
                        let outcome =
                            crate::application::access_control::scope_tenant_request_with_targets(
                                Some(sid),
                                principal_for_task.clone(),
                                Some(grant_store_for_task.clone()),
                                admitted_targets,
                                crate::application::query_sessions::scope_grant_epoch(
                                    Some(admitted_epoch),
                                    run,
                                ),
                            )
                            .await;
                        #[cfg(test)]
                        grant_store_for_task
                            .run_test_hook(
                                &req_id_for_hook,
                                crate::application::access_control::TenantHookPoint::BeforeResultCheck,
                            )
                            .await;
                        if !grant_store_for_task.check_result_for_task(
                            &registration,
                            &principal_for_task,
                            &targets,
                        ) {
                            return Err(InvocationError::TenantAccessDenied);
                        }
                        match outcome {
                            Err(InvocationError::Application(ref err))
                                if err.message
                                    == crate::application::access_control::TENANT_ACCESS_DENIED =>
                            {
                                Err(InvocationError::TenantAccessDenied)
                            }
                            other => other,
                        }
                    });
                    let Some(registration) = grant_store.register_task(
                        sid,
                        principal,
                        conn_ids,
                        join_handle.abort_handle(),
                    ) else {
                        join_handle.abort();
                        drop(ready_tx);
                        return tenant_denial(request_id.0);
                    };
                    let _ = ready_tx.send(registration);
                    let abort_on_timeout = join_handle.abort_handle();
                    match tokio::time::timeout(deadline, join_handle).await {
                        Ok(Ok(res)) => Ok(res),
                        Ok(Err(join_err)) if join_err.is_cancelled() => {
                            Ok(Err(InvocationError::TenantAccessDenied))
                        }
                        Ok(Err(join_err)) => {
                            log::error!(
                                "Tenant-scoped RPC task panicked (request_id={}): {join_err}",
                                request_id.0
                            );
                            Ok(Err(InvocationError::Application(ApplicationError::new(
                                "Internal RPC execution error",
                            ))))
                        }
                        Err(elapsed) => {
                            abort_on_timeout.abort();
                            Err(elapsed)
                        }
                    }
                }
            }
        } else {
            let invocation = async {
                match caller {
                    Some(caller) => {
                        crate::application::read_only::scope(
                            caller,
                            self.invoke(command, context, &body, granted_authorization),
                        )
                        .await
                    }
                    None => {
                        self.invoke(command, context, &body, granted_authorization)
                            .await
                    }
                }
            };
            tokio::time::timeout(deadline, invocation).await
        };

        match result {
            Ok(Ok(data)) => success(data),
            Ok(Err(InvocationError::TenantAccessDenied)) => tenant_denial(request_id.0),
            Ok(Err(InvocationError::Forbidden(message))) => failure(
                StatusCode::FORBIDDEN,
                "FORBIDDEN",
                message.to_string(),
                None,
                request_id.0,
            ),
            Ok(Err(InvocationError::InvalidPayload(message))) => failure(
                StatusCode::BAD_REQUEST,
                "INVALID_REQUEST",
                message,
                None,
                request_id.0,
            ),
            Ok(Err(InvocationError::Application(error))) => {
                let error = self.scrub_error(scrub_context, error).await;
                failure(
                    metadata.application_error_status,
                    metadata.application_error_code,
                    error.message,
                    error.details,
                    request_id.0,
                )
            }
            Err(_) => failure(
                StatusCode::GATEWAY_TIMEOUT,
                "DEADLINE_EXCEEDED",
                "The RPC request exceeded its deadline".to_string(),
                None,
                request_id.0,
            ),
        }
    }

    /// In managed mode a driver or tunnel error must not carry a stored
    /// credential to the browser. Refreshes the known secrets first, because
    /// the administrator may have rotated them since the last error.
    async fn scrub_error(
        &self,
        context: ApplicationRequestContext,
        mut error: ApplicationError,
    ) -> ApplicationError {
        if !self.access_policy.connection_policy.is_managed_only() {
            return error;
        }
        if let Ok(values) = self.application.connection_secret_values(context).await {
            self.access_policy.secret_redactor.extend(values);
        }
        error.message = self.access_policy.secret_redactor.redact(&error.message);
        if let Some(details) = error.details.as_mut() {
            self.access_policy.secret_redactor.redact_value(details);
        }
        error
    }

    async fn invoke(
        &self,
        command: RpcCommand,
        context: ApplicationRequestContext,
        body: &[u8],
        granted_authorization: AuthorizationLevel,
    ) -> Result<Value, InvocationError> {
        connection_policy::authorize_saved_access(
            self.application.as_ref(),
            command,
            &context,
            body,
            granted_authorization,
        )
        .await?;
        match command {
            RpcCommand::IsDebugMode => {
                decode_empty_payload(body).map_err(InvocationError::InvalidPayload)?;
                let result = self
                    .application
                    .is_debug_mode(context)
                    .await
                    .map_err(InvocationError::Application)?;
                serde_json::to_value(result).map_err(|error| {
                    InvocationError::Application(ApplicationError::new(error.to_string()))
                })
            }
            RpcCommand::GetConnections => {
                decode_empty_payload(body).map_err(InvocationError::InvalidPayload)?;
                let result = self
                    .application
                    .get_connections(context)
                    .await
                    .map_err(InvocationError::Application)?;
                serde_json::to_value(result).map_err(|error| {
                    InvocationError::Application(ApplicationError::new(error.to_string()))
                })
            }
            RpcCommand::CancelQuery => {
                let request: CancelQueryRequest =
                    decode_payload(body).map_err(InvocationError::InvalidPayload)?;
                if let Some(request_id) = request.query_request_id.as_deref() {
                    validate_query_request_id(request_id)
                        .map_err(InvocationError::InvalidPayload)?;
                }
                self.application
                    .cancel_query(context, request.connection_id, request.query_request_id)
                    .await
                    .map_err(InvocationError::Application)?;
                Ok(Value::Null)
            }
            RpcCommand::ListServerDirectory => {
                let request: ListServerDirectoryRequest =
                    decode_payload(body).map_err(InvocationError::InvalidPayload)?;
                let listing = super::server_files::list_directory(
                    &self.access_policy.server_file_browser_roots,
                    request.path.as_deref(),
                )
                .map_err(|error| InvocationError::Application(ApplicationError::new(error)))?;
                serde_json::to_value(listing).map_err(|error| {
                    InvocationError::Application(ApplicationError::new(error.to_string()))
                })
            }
            RpcCommand::ResolveServerSaveTarget => {
                let request: ResolveServerSaveTargetRequest =
                    decode_payload(body).map_err(InvocationError::InvalidPayload)?;
                let path = super::server_files::resolve_save_target(
                    &self.access_policy.server_file_browser_roots,
                    &request.directory,
                    &request.file_name,
                )
                .map_err(|error| InvocationError::Application(ApplicationError::new(error)))?;
                Ok(serde_json::json!({ "path": path }))
            }
            RpcCommand::CreateSqliteFile | RpcCommand::CreateSqliteDatabase => {
                let request: SqlitePathRequest =
                    decode_payload(body).map_err(InvocationError::InvalidPayload)?;
                let path = super::server_files::validate_save_target(
                    &self.access_policy.server_file_browser_roots,
                    &request.path,
                )
                .map_err(|error| InvocationError::Application(ApplicationError::new(error)))?;
                if command == RpcCommand::CreateSqliteFile {
                    let database_path = crate::sqlite_database::create_sqlite_file(path)
                        .await
                        .map_err(|error| {
                            InvocationError::Application(ApplicationError::new(error))
                        })?;
                    return Ok(Value::String(database_path));
                }
                self.application
                    .execute_connection_command(
                        context,
                        ConnectionCommand::CreateSqliteDatabase { path },
                    )
                    .await
                    .map_err(InvocationError::Application)
            }
            RpcCommand::OpenDataFile => {
                let request: OpenDataFileRequest =
                    decode_payload(body).map_err(InvocationError::InvalidPayload)?;
                let owner = context.session_id.ok_or_else(|| {
                    InvocationError::InvalidPayload(
                        "An authenticated upload session is required".to_string(),
                    )
                })?;
                self.application
                    .execute_connection_command(
                        context,
                        ConnectionCommand::OpenDataFile {
                            source: crate::application::data_files::DataFileSource::SessionUpload {
                                owner,
                                token: request.upload_token,
                            },
                            workspace_name: request.workspace_name,
                        },
                    )
                    .await
                    .map_err(InvocationError::Application)
            }
            RpcCommand::Query(command) => {
                let command =
                    decode_query_command(command, body).map_err(InvocationError::InvalidPayload)?;
                self.application
                    .execute_query_command(context, command)
                    .await
                    .map_err(InvocationError::Application)
            }
            RpcCommand::Connection(command) => {
                let mut command = decode_connection_command(
                    command,
                    context.session_id,
                    granted_authorization,
                    body,
                )
                .map_err(InvocationError::InvalidPayload)?;
                let restricted_copy = matches!(
                    command,
                    ConnectionCommand::DuplicateConnection {
                        allow_approval_override: false,
                        ..
                    }
                );
                connection_policy::authorize(&command, granted_authorization)
                    .map_err(InvocationError::Forbidden)?;
                connection_policy::authorize_saved_credentials(
                    self.application.as_ref(),
                    &context,
                    &mut command,
                    granted_authorization,
                )
                .await?;
                self.application
                    .execute_connection_command(context, command)
                    .await
                    .map_err(|error| {
                        use crate::application::connections::DUPLICATE_APPROVAL_REQUIRES_ADMIN;
                        if restricted_copy && error.message == DUPLICATE_APPROVAL_REQUIRES_ADMIN {
                            InvocationError::Forbidden(DUPLICATE_APPROVAL_REQUIRES_ADMIN)
                        } else {
                            InvocationError::Application(error)
                        }
                    })
            }
            RpcCommand::ConnectionFiles(command) => {
                let command = decode_connection_files_command(command, granted_authorization, body)
                    .map_err(InvocationError::InvalidPayload)?;
                self.application
                    .execute_connection_files_command(context, command)
                    .await
                    .map_err(InvocationError::Application)
            }
            RpcCommand::DatabaseTransfer(command) => {
                let command = decode_database_transfer_command(command, body)
                    .map_err(InvocationError::InvalidPayload)?;
                self.application
                    .execute_database_transfer_command(context, command)
                    .await
                    .map_err(InvocationError::Application)
            }
            RpcCommand::GenericExport(command) => {
                let command = decode_generic_export_command(command, body)
                    .map_err(InvocationError::InvalidPayload)?;
                self.application
                    .execute_generic_export_command(context, command)
                    .await
                    .map_err(InvocationError::Application)
            }
            RpcCommand::Ai(command) => {
                let command =
                    decode_ai_command(command, body).map_err(InvocationError::InvalidPayload)?;
                self.application
                    .execute_ai_command(context, command)
                    .await
                    .map_err(InvocationError::Application)
            }
            RpcCommand::Metadata(command) => {
                let command = decode_metadata_command(command, body)
                    .map_err(InvocationError::InvalidPayload)?;
                self.application
                    .execute_metadata_command(context, command)
                    .await
                    .map_err(InvocationError::Application)
            }
            RpcCommand::Record(command) => {
                let command = decode_record_command(command, body)
                    .map_err(InvocationError::InvalidPayload)?;
                self.application
                    .execute_record_command(context, command)
                    .await
                    .map_err(InvocationError::Application)
            }
            RpcCommand::DatabaseObject(command) => {
                let command = decode_database_object_command(command, body)
                    .map_err(InvocationError::InvalidPayload)?;
                self.application
                    .execute_database_object_command(context, command)
                    .await
                    .map_err(InvocationError::Application)
            }
            RpcCommand::Tunnel(command) => {
                let command = decode_tunnel_command(command, body)
                    .map_err(InvocationError::InvalidPayload)?;
                self.application
                    .execute_tunnel_command(context, command)
                    .await
                    .map_err(InvocationError::Application)
            }
            RpcCommand::Persistence(command) => {
                let command = decode_persistence_command(command, body)
                    .map_err(InvocationError::InvalidPayload)?;
                self.application
                    .execute_persistence_command(context, command)
                    .await
                    .map_err(InvocationError::Application)
            }
            RpcCommand::Productivity(command) => {
                let command = decode_productivity_command(command, body)
                    .map_err(InvocationError::InvalidPayload)?;
                self.application
                    .execute_productivity_command(context, command)
                    .await
                    .map_err(InvocationError::Application)
            }
            RpcCommand::Notebook(command) => {
                let command = decode_notebook_command(command, body)
                    .map_err(InvocationError::InvalidPayload)?;
                self.application
                    .execute_notebook_command(context, command)
                    .await
                    .map_err(InvocationError::Application)
            }
            RpcCommand::Plugin(command) => {
                let command = decode_plugin_command(command, body)
                    .map_err(InvocationError::InvalidPayload)?;
                self.application
                    .execute_plugin_command(context, command)
                    .await
                    .map_err(InvocationError::Application)
            }
            RpcCommand::Operational(command) => {
                let command = decode_operational_command(command, body)
                    .map_err(InvocationError::InvalidPayload)?;
                self.application
                    .execute_operational_command(context, command)
                    .await
                    .map_err(InvocationError::Application)
            }
            RpcCommand::WriteUnlock(command) => {
                let (connection_id, unlock) =
                    decode_write_unlock(command, body).map_err(InvocationError::InvalidPayload)?;
                self.application
                    .temporary_write(context, connection_id, unlock)
                    .await
                    .map_err(InvocationError::Application)
            }
            RpcCommand::McpHost(command) => {
                let command = decode_mcp_host_command(command, body)
                    .map_err(InvocationError::InvalidPayload)?;
                self.application
                    .execute_mcp_host_command(context, command)
                    .await
                    .map_err(InvocationError::Application)
            }
            RpcCommand::ReadSqlFile => {
                let request: ReadSqlFileRequest =
                    decode_payload(body).map_err(InvocationError::InvalidPayload)?;
                let path = super::server_files::validate_existing_file(
                    &self.access_policy.server_file_browser_roots,
                    &request.path,
                )
                .map_err(|error| InvocationError::Application(ApplicationError::new(error)))?;
                let path = path.to_str().map(str::to_string).ok_or_else(|| {
                    InvocationError::Application(ApplicationError::new(
                        "The selected server path is not valid UTF-8",
                    ))
                })?;
                let content = crate::sql_file::read_sql_file(path)
                    .await
                    .map_err(|error| InvocationError::Application(ApplicationError::new(error)))?;
                Ok(Value::String(content))
            }
            RpcCommand::WriteSqlFile => {
                let request: WriteSqlFileRequest =
                    decode_payload(body).map_err(InvocationError::InvalidPayload)?;
                let path = super::server_files::validate_save_target(
                    &self.access_policy.server_file_browser_roots,
                    &request.path,
                )
                .map_err(|error| InvocationError::Application(ApplicationError::new(error)))?;
                crate::sql_file::write_sql_file(path, request.content)
                    .await
                    .map_err(|error| InvocationError::Application(ApplicationError::new(error)))?;
                Ok(Value::Null)
            }
            RpcCommand::Theme(command) => {
                let command = decode_theme_command(
                    command,
                    body,
                    &self.access_policy.server_file_browser_roots,
                    context.session_id,
                )
                .map_err(InvocationError::InvalidPayload)?;
                self.application
                    .execute_theme_command(context, command)
                    .await
                    .map_err(InvocationError::Application)
            }
            RpcCommand::HostSettings(command) => {
                let command = decode_host_settings_command(
                    command,
                    body,
                    &self.access_policy.server_file_browser_roots,
                )
                .map_err(InvocationError::InvalidPayload)?;
                self.application
                    .execute_host_settings_command(context, command)
                    .await
                    .map_err(InvocationError::Application)
            }
            RpcCommand::TeamShare(command) => {
                let command = decode_team_share_command(
                    command,
                    body,
                    &self.access_policy.server_file_browser_roots,
                )
                .map_err(InvocationError::InvalidPayload)?;
                self.application
                    .execute_team_share_command(context, command)
                    .await
                    .map_err(InvocationError::Application)
            }
            RpcCommand::UiState(command) => {
                let command = decode_ui_state_command(command, body)
                    .map_err(InvocationError::InvalidPayload)?;
                self.application
                    .execute_ui_state_command(context, command)
                    .await
                    .map_err(InvocationError::Application)
            }
        }
    }

    fn register_cancellation(
        &self,
        cancellation_id: Option<&str>,
        session_id: Option<uuid::Uuid>,
    ) -> Result<Option<CancellationRegistration>, String> {
        let Some(id) = cancellation_id else {
            return Ok(None);
        };
        let id =
            session_id.map_or_else(|| id.to_string(), |session_id| format!("{session_id}:{id}"));
        let mut active = self
            .active_cancellations
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if !active.insert(id.clone()) {
            return Err("The cancellation identifier is already active".to_string());
        }
        drop(active);
        Ok(Some(CancellationRegistration {
            id,
            active: self.active_cancellations.clone(),
        }))
    }
}

impl RpcCommand {
    fn parse(name: &str) -> Option<Self> {
        match name {
            "is_debug_mode" => Some(Self::IsDebugMode),
            "get_connections" => Some(Self::GetConnections),
            "cancel_query" => Some(Self::CancelQuery),
            "list_server_directory" => Some(Self::ListServerDirectory),
            "resolve_server_save_target" => Some(Self::ResolveServerSaveTarget),
            "create_sqlite_file" => Some(Self::CreateSqliteFile),
            "create_sqlite_database" => Some(Self::CreateSqliteDatabase),
            "open_data_file" => Some(Self::OpenDataFile),
            "read_sql_file" => Some(Self::ReadSqlFile),
            "write_sql_file" => Some(Self::WriteSqlFile),
            name => QueryRpcCommand::parse(name)
                .map(Self::Query)
                .or_else(|| RecordRpcCommand::parse(name).map(Self::Record))
                .or_else(|| TunnelRpcCommand::parse(name).map(Self::Tunnel))
                .or_else(|| DatabaseObjectRpcCommand::parse(name).map(Self::DatabaseObject))
                .or_else(|| MetadataRpcCommand::parse(name).map(Self::Metadata))
                .or_else(|| ConnectionRpcCommand::parse(name).map(Self::Connection))
                .or_else(|| ConnectionFilesRpcCommand::parse(name).map(Self::ConnectionFiles))
                .or_else(|| DatabaseTransferRpcCommand::parse(name).map(Self::DatabaseTransfer))
                .or_else(|| GenericExportRpcCommand::parse(name).map(Self::GenericExport))
                .or_else(|| AiRpcCommand::parse(name).map(Self::Ai))
                .or_else(|| PersistenceRpcCommand::parse(name).map(Self::Persistence))
                .or_else(|| ProductivityRpcCommand::parse(name).map(Self::Productivity))
                .or_else(|| NotebookRpcCommand::parse(name).map(Self::Notebook))
                .or_else(|| PluginRpcCommand::parse(name).map(Self::Plugin))
                .or_else(|| OperationalRpcCommand::parse(name).map(Self::Operational))
                .or_else(|| McpHostRpcCommand::parse(name).map(Self::McpHost))
                .or_else(|| WriteUnlockRpcCommand::parse(name).map(Self::WriteUnlock))
                .or_else(|| ThemeRpcCommand::parse(name).map(Self::Theme))
                .or_else(|| HostSettingsRpcCommand::parse(name).map(Self::HostSettings))
                .or_else(|| TeamShareRpcCommand::parse(name).map(Self::TeamShare))
                .or_else(|| UiStateRpcCommand::parse(name).map(Self::UiState)),
        }
    }

    fn metadata(self) -> CommandMetadata {
        match self {
            Self::IsDebugMode => CommandMetadata {
                authorization: AuthorizationLevel::LocalAdmin,
                application_error_code: "DEBUG_MODE_FAILED",
                application_error_status: StatusCode::INTERNAL_SERVER_ERROR,
            },
            Self::GetConnections => CommandMetadata {
                authorization: AuthorizationLevel::Database,
                application_error_code: "CONNECTIONS_LOAD_FAILED",
                application_error_status: StatusCode::INTERNAL_SERVER_ERROR,
            },
            Self::CancelQuery => CommandMetadata {
                authorization: AuthorizationLevel::Database,
                application_error_code: "QUERY_CANCELLATION_FAILED",
                application_error_status: StatusCode::CONFLICT,
            },
            Self::ListServerDirectory => CommandMetadata {
                authorization: AuthorizationLevel::LocalAdmin,
                application_error_code: "SERVER_DIRECTORY_LIST_FAILED",
                application_error_status: StatusCode::BAD_REQUEST,
            },
            Self::ResolveServerSaveTarget => CommandMetadata {
                authorization: AuthorizationLevel::LocalAdmin,
                application_error_code: "SERVER_SAVE_TARGET_FAILED",
                application_error_status: StatusCode::BAD_REQUEST,
            },
            Self::CreateSqliteFile | Self::CreateSqliteDatabase => CommandMetadata {
                authorization: AuthorizationLevel::LocalAdmin,
                application_error_code: "SQLITE_DATABASE_CREATE_FAILED",
                application_error_status: StatusCode::CONFLICT,
            },
            // The workspace is a file-backed database whose SQL can read host
            // files, like the other local-path drivers.
            Self::OpenDataFile => CommandMetadata {
                authorization: AuthorizationLevel::LocalAdmin,
                application_error_code: "DATA_FILE_OPEN_FAILED",
                application_error_status: StatusCode::CONFLICT,
            },
            Self::Query(_) => CommandMetadata {
                authorization: AuthorizationLevel::Database,
                application_error_code: "QUERY_FAILED",
                application_error_status: StatusCode::CONFLICT,
            },
            Self::WriteUnlock(_) => CommandMetadata {
                authorization: AuthorizationLevel::Database,
                application_error_code: "WRITE_UNLOCK_FAILED",
                application_error_status: StatusCode::CONFLICT,
            },
            Self::Connection(command) => CommandMetadata {
                authorization: command.authorization(),
                application_error_code: "CONNECTION_COMMAND_FAILED",
                application_error_status: StatusCode::CONFLICT,
            },
            Self::ConnectionFiles(command) => CommandMetadata {
                authorization: command.authorization(),
                application_error_code: "CONNECTION_FILE_COMMAND_FAILED",
                application_error_status: StatusCode::CONFLICT,
            },
            Self::DatabaseTransfer(_) => CommandMetadata {
                authorization: AuthorizationLevel::Sensitive,
                application_error_code: "DATABASE_TRANSFER_FAILED",
                application_error_status: StatusCode::CONFLICT,
            },
            Self::GenericExport(command) => CommandMetadata {
                authorization: command.authorization(),
                application_error_code: "EXPORT_FAILED",
                application_error_status: StatusCode::CONFLICT,
            },
            Self::Ai(command) => CommandMetadata {
                authorization: if command == AiRpcCommand::MigrateProviders {
                    AuthorizationLevel::LocalAdmin
                } else if command == AiRpcCommand::GetSchemaContext {
                    AuthorizationLevel::Database
                } else {
                    AuthorizationLevel::Sensitive
                },
                application_error_code: "AI_COMMAND_FAILED",
                application_error_status: StatusCode::CONFLICT,
            },
            Self::Metadata(_) => CommandMetadata {
                authorization: AuthorizationLevel::Database,
                application_error_code: "METADATA_COMMAND_FAILED",
                application_error_status: StatusCode::CONFLICT,
            },
            Self::Record(command) => CommandMetadata {
                authorization: if matches!(
                    command,
                    RecordRpcCommand::DetectBlobMime | RecordRpcCommand::DetectMimeType
                ) {
                    AuthorizationLevel::Sensitive
                } else {
                    AuthorizationLevel::Database
                },
                application_error_code: "RECORD_COMMAND_FAILED",
                application_error_status: StatusCode::CONFLICT,
            },
            Self::DatabaseObject(command) => CommandMetadata {
                authorization: if command.requires_sensitive_authorization() {
                    AuthorizationLevel::Sensitive
                } else {
                    AuthorizationLevel::Database
                },
                application_error_code: "DATABASE_OBJECT_COMMAND_FAILED",
                application_error_status: StatusCode::CONFLICT,
            },
            Self::Tunnel(command) => CommandMetadata {
                authorization: if command == TunnelRpcCommand::RespondSshAskpass {
                    AuthorizationLevel::Sensitive
                } else {
                    AuthorizationLevel::LocalAdmin
                },
                application_error_code: "TUNNEL_COMMAND_FAILED",
                application_error_status: StatusCode::CONFLICT,
            },
            Self::Persistence(command) => CommandMetadata {
                authorization: command.authorization(),
                application_error_code: "PREFERENCE_COMMAND_FAILED",
                application_error_status: StatusCode::CONFLICT,
            },
            Self::Productivity(_) => CommandMetadata {
                authorization: AuthorizationLevel::Database,
                application_error_code: "PRODUCTIVITY_COMMAND_FAILED",
                application_error_status: StatusCode::CONFLICT,
            },
            Self::Notebook(_) => CommandMetadata {
                authorization: AuthorizationLevel::Database,
                application_error_code: "NOTEBOOK_COMMAND_FAILED",
                application_error_status: StatusCode::CONFLICT,
            },
            Self::Plugin(command) => CommandMetadata {
                authorization: if command == PluginRpcCommand::SecretFields {
                    AuthorizationLevel::Database
                } else {
                    AuthorizationLevel::LocalAdmin
                },
                application_error_code: "PLUGIN_COMMAND_FAILED",
                application_error_status: StatusCode::CONFLICT,
            },
            Self::Operational(command) => CommandMetadata {
                authorization: command.authorization(),
                application_error_code: "OPERATIONAL_COMMAND_FAILED",
                application_error_status: StatusCode::CONFLICT,
            },
            Self::McpHost(_) => CommandMetadata {
                authorization: AuthorizationLevel::LocalAdmin,
                application_error_code: "MCP_HOST_CONFIGURATION_FAILED",
                application_error_status: StatusCode::CONFLICT,
            },
            Self::ReadSqlFile | Self::WriteSqlFile => CommandMetadata {
                authorization: AuthorizationLevel::LocalAdmin,
                application_error_code: "SQL_FILE_COMMAND_FAILED",
                application_error_status: StatusCode::CONFLICT,
            },
            Self::Theme(command) => CommandMetadata {
                authorization: command.authorization(),
                application_error_code: "THEME_COMMAND_FAILED",
                application_error_status: StatusCode::CONFLICT,
            },
            Self::HostSettings(command) => CommandMetadata {
                authorization: command.authorization(),
                application_error_code: "HOST_SETTINGS_COMMAND_FAILED",
                application_error_status: StatusCode::CONFLICT,
            },
            Self::TeamShare(_) => CommandMetadata {
                authorization: AuthorizationLevel::LocalAdmin,
                application_error_code: "TEAM_SHARE_COMMAND_FAILED",
                application_error_status: StatusCode::CONFLICT,
            },
            Self::UiState(_) => CommandMetadata {
                authorization: AuthorizationLevel::Session,
                application_error_code: "UI_STATE_COMMAND_FAILED",
                application_error_status: StatusCode::CONFLICT,
            },
        }
    }
}

impl McpHostRpcCommand {
    fn parse(name: &str) -> Option<Self> {
        Some(match name {
            "get_mcp_status" => Self::GetStatus,
            "install_mcp_config" => Self::InstallConfig,
            _ => return None,
        })
    }
}

impl WriteUnlockRpcCommand {
    fn parse(name: &str) -> Option<Self> {
        Some(match name {
            "grant_temporary_writes" => Self::Grant,
            "lock_temporary_writes" => Self::Lock,
            "temporary_write_status" => Self::Status,
            _ => return None,
        })
    }
}

impl OperationalRpcCommand {
    fn parse(name: &str) -> Option<Self> {
        Some(match name {
            "log_frontend_event" => Self::LogFrontendEvent,
            "get_logs" => Self::GetLogs,
            "clear_logs" => Self::ClearLogs,
            "get_log_settings" => Self::GetLogSettings,
            "set_log_enabled" => Self::SetLogEnabled,
            "set_log_max_size" => Self::SetLogMaxSize,
            "get_process_list" => Self::GetProcessList,
            "get_system_stats" => Self::GetSystemStats,
            "get_tabularis_children" => Self::GetTabularisChildren,
            _ => return None,
        })
    }

    fn authorization(self) -> AuthorizationLevel {
        match self {
            Self::LogFrontendEvent => AuthorizationLevel::Session,
            Self::GetLogs
            | Self::GetLogSettings
            | Self::GetProcessList
            | Self::GetSystemStats
            | Self::GetTabularisChildren => AuthorizationLevel::Sensitive,
            Self::ClearLogs | Self::SetLogEnabled | Self::SetLogMaxSize => {
                AuthorizationLevel::LocalAdmin
            }
        }
    }
}

impl PluginRpcCommand {
    fn parse(name: &str) -> Option<Self> {
        Some(match name {
            "plugin_account" => Self::Account,
            "call_plugin_extension" => Self::CallExtension,
            "set_plugin_secrets" => Self::SetSecrets,
            "get_plugin_secret_fields" => Self::SecretFields,
            "delete_plugin_secrets" => Self::DeleteSecrets,
            "get_plugin_runtime_warnings" => Self::GetRuntimeWarnings,
            "fetch_plugin_registry" => Self::FetchRegistry,
            "fetch_tabularium_plugin_preview" => Self::FetchPreview,
            "fetch_plugin_readme" => Self::FetchReadme,
            "install_plugin" => Self::Install,
            "cancel_plugin_install" => Self::CancelInstall,
            "uninstall_plugin" => Self::Uninstall,
            "get_installed_plugins" => Self::GetInstalled,
            "disable_plugin" => Self::Disable,
            "enable_plugin" => Self::Enable,
            "get_plugin_manifest" => Self::GetManifest,
            "get_plugin_startup_errors" => Self::GetStartupErrors,
            "kill_plugin_process" => Self::KillProcess,
            "restart_plugin_process" => Self::RestartProcess,
            "sync_plugin_settings" => Self::SyncSettings,
            _ => return None,
        })
    }
}

impl AiRpcCommand {
    fn parse(name: &str) -> Option<Self> {
        Some(match name {
            "get_ai_providers" => Self::GetProviders,
            "migrate_ai_providers" => Self::MigrateProviders,
            "set_ai_key" => Self::SetKey,
            "delete_ai_key" => Self::DeleteKey,
            "check_ai_key" => Self::CheckKey,
            "check_ai_key_status" => Self::CheckKeyStatus,
            "get_ai_models" => Self::GetModels,
            "generate_ai_query" => Self::GenerateQuery,
            "cancel_ai_generation" => Self::CancelGeneration,
            "complete_ai_inline" => Self::CompleteInline,
            "cancel_ai_inline" => Self::CancelInline,
            "explain_ai_query" => Self::ExplainQuery,
            "analyze_ai_explain_plan" => Self::AnalyzeExplainPlan,
            "analyze_ai_crash_report" => Self::AnalyzeCrashReport,
            "generate_cell_name" => Self::GenerateCellName,
            "generate_tab_rename" => Self::GenerateTabRename,
            "suggest_table_name" => Self::SuggestTableName,
            "get_ai_schema_context" => Self::GetSchemaContext,
            "get_ai_activity" => Self::GetActivity,
            "get_ai_sessions" => Self::GetSessions,
            "get_ai_session_events" => Self::GetSessionEvents,
            "clear_ai_activity" => Self::ClearActivity,
            "list_pending_approvals" => Self::ListPendingApprovals,
            "decide_pending_approval" => Self::DecidePendingApproval,
            "preview_pending_approval" => Self::PreviewPendingApproval,
            "undo_ai_write" => Self::UndoWrite,
            _ => return None,
        })
    }
}

impl DatabaseTransferRpcCommand {
    fn parse(name: &str) -> Option<Self> {
        Some(match name {
            "get_database_sql_capabilities" => Self::Capabilities,
            "dump_database" => Self::Dump,
            "cancel_dump" => Self::CancelDump,
            "import_database" => Self::Import,
            "cancel_import" => Self::CancelImport,
            "get_table_transfer_capabilities" => Self::GetTableTransferCapabilities,
            "plan_table_transfer" => Self::PlanTableTransfer,
            "run_table_transfer" => Self::RunTableTransfer,
            "cancel_table_transfer" => Self::CancelTableTransfer,
            "read_table_sql_header" => Self::PreviewTableImport,
            "import_table_from_sql" => Self::ImportTable,
            "cancel_table_import" => Self::CancelTableImport,
            _ => return None,
        })
    }
}

impl GenericExportRpcCommand {
    fn parse(name: &str) -> Option<Self> {
        Some(match name {
            "export_query_to_file" => Self::ExportQuery,
            "export_table_to_sql" => Self::ExportTable,
            "cancel_export" => Self::CancelExport,
            "export_rows_to_xlsx" => Self::ExportRowsToXlsx,
            "export_ai_activity_json" => Self::ExportAiActivityJson,
            "export_ai_activity_csv" => Self::ExportAiActivityCsv,
            "export_ai_session_as_notebook" => Self::ExportAiSessionAsNotebook,
            "export_logs" => Self::ExportLogs,
            _ => return None,
        })
    }

    fn authorization(self) -> AuthorizationLevel {
        match self {
            Self::ExportQuery | Self::CancelExport | Self::ExportRowsToXlsx => {
                AuthorizationLevel::Database
            }
            Self::ExportTable
            | Self::ExportAiActivityJson
            | Self::ExportAiActivityCsv
            | Self::ExportAiSessionAsNotebook
            | Self::ExportLogs => AuthorizationLevel::Sensitive,
        }
    }
}

impl ConnectionFilesRpcCommand {
    fn parse(name: &str) -> Option<Self> {
        Some(match name {
            "export_connections_file" => Self::Export,
            "list_connection_import_sources" => Self::ListImportSources,
            "preview_connection_import" => Self::PreviewForeignImport,
            "apply_connection_import" => Self::ApplyForeignImport,
            "preview_tabularis_import_file" => Self::PreviewTabularisImport,
            "apply_prepared_tabularis_import" => Self::ApplyPreparedTabularisImport,
            "get_connections_backup_status" => Self::GetBackupStatus,
            "get_database_backup_status" => Self::GetDatabaseBackupStatus,
            "run_database_backup_now" => Self::RunDatabaseBackup,
            "cancel_database_backup" => Self::CancelDatabaseBackup,
            "set_connections_backup_password" => Self::SetBackupPassword,
            "set_connections_backup_target_password" => Self::SetBackupTargetPassword,
            "run_connections_backup" => Self::RunBackup,
            _ => return None,
        })
    }

    fn authorization(self) -> AuthorizationLevel {
        match self {
            Self::ListImportSources
            | Self::PreviewForeignImport
            | Self::ApplyForeignImport
            | Self::GetBackupStatus
            | Self::GetDatabaseBackupStatus
            | Self::RunDatabaseBackup
            | Self::CancelDatabaseBackup => AuthorizationLevel::LocalAdmin,
            Self::Export
            | Self::PreviewTabularisImport
            | Self::ApplyPreparedTabularisImport
            | Self::SetBackupPassword
            | Self::SetBackupTargetPassword
            | Self::RunBackup => AuthorizationLevel::Sensitive,
        }
    }
}

impl NotebookRpcCommand {
    fn parse(name: &str) -> Option<Self> {
        Some(match name {
            "create_notebook" => Self::Create,
            "save_notebook" => Self::Save,
            "load_notebook" => Self::Load,
            "delete_notebook" => Self::Delete,
            "rename_notebook" => Self::Rename,
            "list_notebooks" => Self::List,
            _ => return None,
        })
    }
}

impl ProductivityRpcCommand {
    fn parse(name: &str) -> Option<Self> {
        Some(match name {
            "get_saved_queries" => Self::GetSavedQueries,
            "save_query" => Self::SaveQuery,
            "update_saved_query" => Self::UpdateSavedQuery,
            "delete_saved_query" => Self::DeleteSavedQuery,
            "get_saved_query_versions" => Self::GetSavedQueryVersions,
            "restore_saved_query_version" => Self::RestoreSavedQueryVersion,
            "get_saved_query_folders" => Self::GetSavedQueryFolders,
            "create_saved_query_folder" => Self::CreateSavedQueryFolder,
            "rename_saved_query_folder" => Self::RenameSavedQueryFolder,
            "delete_saved_query_folder" => Self::DeleteSavedQueryFolder,
            "move_saved_query" => Self::MoveSavedQuery,
            "get_query_history" => Self::GetQueryHistory,
            "add_query_history_entry" => Self::AddQueryHistoryEntry,
            "delete_query_history_entry" => Self::DeleteQueryHistoryEntry,
            "clear_query_history" => Self::ClearQueryHistory,
            "get_query_history_insights" => Self::GetQueryHistoryInsights,
            "get_schema_notes" => Self::GetSchemaNotes,
            "set_schema_note" => Self::SetSchemaNote,
            "set_schema_notes_ai_context" => Self::SetSchemaNotesAiContext,
            "import_schema_notes" => Self::ImportSchemaNotes,
            "export_schema_notes" => Self::ExportSchemaNotes,
            _ => return None,
        })
    }
}

impl PersistenceRpcCommand {
    fn parse(name: &str) -> Option<Self> {
        use crate::application::persistence::PromptKind;
        Some(match name {
            "get_config" => Self::GetConfig,
            "save_config" => Self::SaveConfig,
            "set_cli_connection_access" => Self::SetCliConnectionAccess,
            "get_config_json" => Self::GetConfigJson,
            "save_config_json" => Self::SaveConfigJson,
            "get_keybindings" => Self::GetKeybindings,
            "save_keybindings" => Self::SaveKeybindings,
            "get_all_themes" => Self::GetAllThemes,
            "save_custom_theme" => Self::SaveCustomTheme,
            "delete_custom_theme" => Self::DeleteCustomTheme,
            "get_system_prompt" => Self::GetPrompt(PromptKind::System),
            "save_system_prompt" => Self::SavePrompt(PromptKind::System),
            "reset_system_prompt" => Self::ResetPrompt(PromptKind::System),
            "get_explain_prompt" => Self::GetPrompt(PromptKind::Explain),
            "save_explain_prompt" => Self::SavePrompt(PromptKind::Explain),
            "reset_explain_prompt" => Self::ResetPrompt(PromptKind::Explain),
            "get_explainplan_prompt" => Self::GetPrompt(PromptKind::ExplainPlan),
            "save_explainplan_prompt" => Self::SavePrompt(PromptKind::ExplainPlan),
            "reset_explainplan_prompt" => Self::ResetPrompt(PromptKind::ExplainPlan),
            "get_cellname_prompt" => Self::GetPrompt(PromptKind::CellName),
            "save_cellname_prompt" => Self::SavePrompt(PromptKind::CellName),
            "reset_cellname_prompt" => Self::ResetPrompt(PromptKind::CellName),
            "get_tabrename_prompt" => Self::GetPrompt(PromptKind::TabRename),
            "save_tabrename_prompt" => Self::SavePrompt(PromptKind::TabRename),
            "reset_tabrename_prompt" => Self::ResetPrompt(PromptKind::TabRename),
            "load_editor_preferences" => Self::LoadEditorPreferences,
            "save_editor_preferences" => Self::SaveEditorPreferences,
            "delete_editor_preferences" => Self::DeleteEditorPreferences,
            "get_last_active_connection" => Self::GetLastActiveConnection,
            "set_last_active_connection" => Self::SetLastActiveConnection,
            "get_last_open_connections" => Self::GetLastOpenConnections,
            "set_last_open_connections" => Self::SetLastOpenConnections,
            _ => return None,
        })
    }

    fn authorization(self) -> AuthorizationLevel {
        match self {
            Self::LoadEditorPreferences
            | Self::SaveEditorPreferences
            | Self::DeleteEditorPreferences => AuthorizationLevel::Database,
            Self::GetLastActiveConnection
            | Self::SetLastActiveConnection
            | Self::GetLastOpenConnections
            | Self::SetLastOpenConnections => AuthorizationLevel::Session,
            _ => AuthorizationLevel::LocalAdmin,
        }
    }
}

impl QueryRpcCommand {
    fn parse(name: &str) -> Option<Self> {
        Some(match name {
            "release_query_session" => Self::ReleaseSession,
            "commit_query_session" => Self::CommitSession,
            "rollback_query_session" => Self::RollbackSession,
            "get_open_transactions" => Self::OpenTransactions,
            "execute_query" => Self::Execute,
            "execute_plugin_read_only_query" => Self::PluginReadOnly,
            "execute_query_batch" => Self::ExecuteBatch,
            "execute_transactional_batch" => Self::ExecuteTransactionalBatch,
            "cancel_transactional_batch" => Self::CancelTransactionalBatch,
            "count_query" => Self::Count,
            "explain_query_plan" => Self::Explain,
            "get_server_now" => Self::GetServerNow,
            "preview_dml_changes" => Self::PreviewDml,
            "preview_delete_impact" => Self::DeleteImpact,
            _ => return None,
        })
    }
}

impl RecordRpcCommand {
    fn parse(name: &str) -> Option<Self> {
        Some(match name {
            "delete_record" => Self::Delete,
            "update_record" => Self::Update,
            "insert_record" => Self::Insert,
            "fetch_blob" => Self::FetchBlob,
            "detect_blob_mime" => Self::DetectBlobMime,
            "detect_mime_type" => Self::DetectMimeType,
            _ => return None,
        })
    }
}

impl DatabaseObjectRpcCommand {
    fn parse(name: &str) -> Option<Self> {
        Some(match name {
            "routine_debug" => Self::RoutineDebug,
            "get_table_query_template" => Self::GetTableQueryTemplate,
            "get_column_stats" => Self::GetColumnStats,
            "get_drop_table_sql" => Self::GetDropTableSql,
            "get_data_types" => Self::GetDataTypes,
            "map_inferred_column_types" => Self::MapInferredColumnTypes,
            "execute_clipboard_import" => Self::ExecuteClipboardImport,
            "preview_xlsx_import" => Self::PreviewXlsxImport,
            "execute_xlsx_import" => Self::ExecuteXlsxImport,
            "get_view_definition" => Self::GetViewDefinition,
            "create_view" => Self::CreateView,
            "alter_view" => Self::AlterView,
            "drop_view" => Self::DropView,
            "refresh_materialized_view" => Self::RefreshMaterializedView,
            "get_routine_parameters" => Self::GetRoutineParameters,
            "get_routine_definition" => Self::GetRoutineDefinition,
            "build_routine_call_sql" => Self::BuildRoutineCallSql,
            "get_routine_create_template" => Self::GetRoutineCreateTemplate,
            "get_routine_edit_script" => Self::GetRoutineEditScript,
            "drop_routine" => Self::DropRoutine,
            "get_trigger_definition" => Self::GetTriggerDefinition,
            "create_trigger" => Self::CreateTrigger,
            "drop_trigger" => Self::DropTrigger,
            "get_create_table_sql" => Self::GetCreateTableSql,
            "get_add_column_sql" => Self::GetAddColumnSql,
            "get_alter_column_sql" => Self::GetAlterColumnSql,
            "get_create_index_sql" => Self::GetCreateIndexSql,
            "get_create_foreign_key_sql" => Self::GetCreateForeignKeySql,
            "drop_index_action" => Self::DropIndex,
            "drop_foreign_key_action" => Self::DropForeignKey,
            "get_db_privilege_catalog" => Self::GetDbPrivilegeCatalog,
            "get_db_users" => Self::GetDbUsers,
            "get_db_user_grants" => Self::GetDbUserGrants,
            "get_db_user_privileges" => Self::GetDbUserPrivileges,
            "create_db_user" => Self::CreateDbUser,
            "drop_db_user" => Self::DropDbUser,
            "set_db_user_password" => Self::SetDbUserPassword,
            "apply_db_user_privileges" => Self::ApplyDbUserPrivileges,
            "list_server_sessions" => Self::ListServerSessions,
            "list_server_session_waits" => Self::ListServerSessionWaits,
            "cancel_server_session" => Self::CancelServerSession,
            "terminate_server_session" => Self::TerminateServerSession,
            _ => return None,
        })
    }

    fn requires_sensitive_authorization(self) -> bool {
        matches!(
            self,
            Self::GetDbPrivilegeCatalog
                | Self::GetDbUsers
                | Self::GetDbUserGrants
                | Self::GetDbUserPrivileges
                | Self::CreateDbUser
                | Self::DropDbUser
                | Self::SetDbUserPassword
                | Self::ApplyDbUserPrivileges
                | Self::CancelServerSession
                | Self::TerminateServerSession
        )
    }
}

impl MetadataRpcCommand {
    fn parse(name: &str) -> Option<Self> {
        Some(match name {
            "get_connection_metadata" => Self::GetConnectionMetadata,
            "get_available_databases" => Self::GetAvailableDatabases,
            "get_schemas" => Self::GetSchemas,
            "get_tables" => Self::GetTables,
            "get_columns" => Self::GetColumns,
            "get_approximate_row_count" => Self::GetApproximateRowCount,
            "get_foreign_keys" => Self::GetForeignKeys,
            "get_indexes" => Self::GetIndexes,
            "get_views" => Self::GetViews,
            "get_view_columns" => Self::GetViewColumns,
            "get_materialized_views" => Self::GetMaterializedViews,
            "get_materialized_view_columns" => Self::GetMaterializedViewColumns,
            "get_materialized_view_definition" => Self::GetMaterializedViewDefinition,
            "get_routines" => Self::GetRoutines,
            "get_triggers" => Self::GetTriggers,
            "get_schema_snapshot" => Self::GetSchemaSnapshot,
            "get_selected_schemas" => Self::GetSelectedSchemas,
            "set_selected_schemas" => Self::SetSelectedSchemas,
            "get_schema_preference" => Self::GetSchemaPreference,
            "set_schema_preference" => Self::SetSchemaPreference,
            _ => return None,
        })
    }
}

impl TunnelRpcCommand {
    fn parse(name: &str) -> Option<Self> {
        Some(match name {
            "get_ssh_connections" => Self::GetSshConnections,
            "save_ssh_connection" => Self::SaveSshConnection,
            "update_ssh_connection" => Self::UpdateSshConnection,
            "delete_ssh_connection" => Self::DeleteSshConnection,
            "test_ssh_connection" => Self::TestSshConnection,
            "list_docker_containers" => Self::ListDockerContainers,
            "respond_ssh_askpass" => Self::RespondSshAskpass,
            "get_k8s_connections" => Self::GetK8sConnections,
            "save_k8s_connection" => Self::SaveK8sConnection,
            "update_k8s_connection" => Self::UpdateK8sConnection,
            "delete_k8s_connection" => Self::DeleteK8sConnection,
            "test_k8s_connection_cmd" => Self::TestK8sConnection,
            "get_k8s_contexts_cmd" => Self::GetK8sContexts,
            "get_k8s_namespaces_cmd" => Self::GetK8sNamespaces,
            "get_k8s_resources_cmd" => Self::GetK8sResources,
            "get_k8s_resource_ports_cmd" => Self::GetK8sResourcePorts,
            "validate_k8s_path_cmd" => Self::ValidateK8sPath,
            "test_ssm_connection_cmd" => Self::TestSsmConnection,
            _ => return None,
        })
    }
}

impl ConnectionRpcCommand {
    fn parse(name: &str) -> Option<Self> {
        Some(match name {
            "set_selected_databases" => Self::SetSelectedDatabases,
            "get_connection_by_id" => Self::GetConnectionById,
            "get_connections_with_groups" => Self::GetConnectionsWithGroups,
            "save_connection" => Self::SaveConnection,
            "update_connection" => Self::UpdateConnection,
            "delete_connection" => Self::DeleteConnection,
            "duplicate_connection" => Self::DuplicateConnection,
            "set_connection_appearance" => Self::SetConnectionAppearance,
            "save_connection_icon" => Self::SaveConnectionIcon,
            "delete_connection_icon" => Self::DeleteConnectionIcon,
            "get_connection_groups" => Self::GetConnectionGroups,
            "create_connection_group" => Self::CreateConnectionGroup,
            "create_group_path" => Self::CreateGroupPath,
            "update_connection_group" => Self::UpdateConnectionGroup,
            "move_group_to_parent" => Self::MoveGroupToParent,
            "delete_connection_group" => Self::DeleteConnectionGroup,
            "move_connection_to_group" => Self::MoveConnectionToGroup,
            "reorder_groups" => Self::ReorderGroups,
            "reorder_connections_in_group" => Self::ReorderConnectionsInGroup,
            "list_connection_tags" => Self::ListConnectionTags,
            "create_connection_tag" => Self::CreateConnectionTag,
            "update_connection_tag" => Self::UpdateConnectionTag,
            "delete_connection_tag" => Self::DeleteConnectionTag,
            "set_connection_tags" => Self::SetConnectionTags,
            "list_credential_profiles" => Self::ListCredentialProfiles,
            "create_credential_profile" => Self::CreateCredentialProfile,
            "update_credential_profile" => Self::UpdateCredentialProfile,
            "delete_credential_profile" => Self::DeleteCredentialProfile,
            "get_registered_drivers" => Self::GetRegisteredDrivers,
            "get_driver_manifest" => Self::GetDriverManifest,
            "get_active_connections" => Self::GetActiveConnections,
            "register_active_connection" => Self::RegisterActiveConnection,
            "disconnect_connection" => Self::DisconnectConnection,
            "test_connection" => Self::TestConnection,
            "list_databases" => Self::ListDatabases,
            "open_saved_connection" => Self::OpenSavedConnection,
            "respond_iam_mfa_prompt" => Self::RespondIamMfaPrompt,
            _ => return None,
        })
    }

    fn authorization(self) -> AuthorizationLevel {
        match self {
            Self::ListCredentialProfiles
            | Self::CreateCredentialProfile
            | Self::UpdateCredentialProfile
            | Self::DeleteCredentialProfile => AuthorizationLevel::LocalAdmin,
            Self::RespondIamMfaPrompt => AuthorizationLevel::Sensitive,
            _ => AuthorizationLevel::Database,
        }
    }
}

fn decode_ai_command(command: AiRpcCommand, body: &[u8]) -> Result<AiCommand, String> {
    Ok(match command {
        AiRpcCommand::GetProviders => {
            decode_payload::<Option<Value>>(body)?;
            AiCommand::GetProviders
        }
        AiRpcCommand::MigrateProviders => {
            decode_payload::<Option<Value>>(body)?;
            AiCommand::MigrateProviders
        }
        AiRpcCommand::SetKey => {
            let request: SetAiKeyRequest = decode_payload(body)?;
            AiCommand::SetKey {
                provider: request.provider,
                key: request.key,
            }
        }
        AiRpcCommand::DeleteKey | AiRpcCommand::CheckKey | AiRpcCommand::CheckKeyStatus => {
            let request: AiProviderRequest = decode_payload(body)?;
            match command {
                AiRpcCommand::DeleteKey => AiCommand::DeleteKey {
                    provider: request.provider,
                },
                AiRpcCommand::CheckKey => AiCommand::CheckKey {
                    provider: request.provider,
                },
                AiRpcCommand::CheckKeyStatus => AiCommand::CheckKeyStatus {
                    provider: request.provider,
                },
                _ => unreachable!(),
            }
        }
        AiRpcCommand::GetModels => {
            let request: Option<AiModelsRequest> = decode_payload(body)?;
            AiCommand::GetModels {
                force_refresh: request.is_some_and(|request| request.force_refresh),
            }
        }
        AiRpcCommand::GenerateQuery => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct Generate {
                req: crate::ai::AiGenerateRequest,
                request_id: Option<String>,
            }
            let request: Generate = decode_payload(body)?;
            match request.request_id {
                Some(request_id) => AiCommand::GenerateCancellable {
                    request: request.req,
                    request_id,
                },
                None => AiCommand::GenerateQuery(request.req),
            }
        }
        AiRpcCommand::CompleteInline => {
            let request: AiRequest<crate::ai::inline::InlineRequest> = decode_payload(body)?;
            AiCommand::CompleteInline(request.req)
        }
        AiRpcCommand::CancelInline | AiRpcCommand::CancelGeneration => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct Cancel {
                request_id: String,
            }
            let request: Cancel = decode_payload(body)?;
            let request_id = request.request_id;
            if command == AiRpcCommand::CancelGeneration {
                AiCommand::CancelGeneration { request_id }
            } else {
                AiCommand::CancelInline { request_id }
            }
        }
        AiRpcCommand::ExplainQuery => {
            let request: AiRequest<crate::ai::AiExplainRequest> = decode_payload(body)?;
            AiCommand::ExplainQuery(request.req)
        }
        AiRpcCommand::AnalyzeExplainPlan => {
            let request: AiRequest<crate::ai::AiExplainRequest> = decode_payload(body)?;
            AiCommand::AnalyzeExplainPlan(request.req)
        }
        AiRpcCommand::AnalyzeCrashReport => {
            let request: AiRequest<crate::ai::AiExplainRequest> = decode_payload(body)?;
            AiCommand::AnalyzeCrashReport(request.req)
        }
        AiRpcCommand::GenerateCellName => {
            let request: AiRequest<crate::ai::AiCellNameRequest> = decode_payload(body)?;
            AiCommand::GenerateCellName(request.req)
        }
        AiRpcCommand::GenerateTabRename => {
            let request: AiRequest<crate::ai::AiTabRenameRequest> = decode_payload(body)?;
            AiCommand::GenerateTabRename(request.req)
        }
        AiRpcCommand::SuggestTableName => {
            let request: AiRequest<crate::ai::AiSuggestTableNameRequest> = decode_payload(body)?;
            AiCommand::SuggestTableName(request.req)
        }
        AiRpcCommand::GetSchemaContext => {
            let request: AiSchemaContextRequest = decode_payload(body)?;
            AiCommand::GetSchemaContext {
                connection_id: request.connection_id,
                schema: request.schema,
                database: request.database,
                references: request.references,
            }
        }
        AiRpcCommand::GetActivity => {
            let request: Option<AiActivityRequest> = decode_payload(body)?;
            AiCommand::GetActivity {
                filter: request.and_then(|request| request.filter),
            }
        }
        AiRpcCommand::GetSessions => {
            decode_empty_payload(body)?;
            AiCommand::GetSessions
        }
        AiRpcCommand::GetSessionEvents => {
            let request: AiSessionRequest = decode_payload(body)?;
            AiCommand::GetSessionEvents {
                session_id: request.session_id,
            }
        }
        AiRpcCommand::ClearActivity => {
            decode_empty_payload(body)?;
            AiCommand::ClearActivity
        }
        AiRpcCommand::ListPendingApprovals => {
            decode_empty_payload(body)?;
            AiCommand::ListPendingApprovals
        }
        AiRpcCommand::DecidePendingApproval => {
            let request: AiApprovalDecisionRequest = decode_payload(body)?;
            AiCommand::DecidePendingApproval {
                approval_id: request.approval_id,
                decision: request.decision,
                reason: request.reason,
                edited_query: request.edited_query,
            }
        }
        AiRpcCommand::PreviewPendingApproval => {
            let request: AiApprovalPreviewRequest = decode_payload(body)?;
            AiCommand::PreviewPendingApproval {
                approval_id: request.approval_id,
                edited_query: request.edited_query,
            }
        }
        AiRpcCommand::UndoWrite => {
            let request: AiUndoWriteRequest = decode_payload(body)?;
            AiCommand::UndoWrite {
                event_id: request.event_id,
            }
        }
    })
}

fn decode_database_transfer_command(
    command: DatabaseTransferRpcCommand,
    body: &[u8],
) -> Result<DatabaseTransferCommand, String> {
    Ok(match command {
        DatabaseTransferRpcCommand::Capabilities => {
            let request: ConnectionIdRequest = decode_payload(body)?;
            DatabaseTransferCommand::Capabilities {
                connection_id: request.connection_id,
            }
        }
        DatabaseTransferRpcCommand::Dump => {
            let request: DumpDatabaseRequest = decode_payload(body)?;
            DatabaseTransferCommand::Dump {
                connection_id: request.connection_id,
                options: request.options,
                schema: request.schema,
                database: request.database,
            }
        }
        DatabaseTransferRpcCommand::CancelDump => {
            let request: ConnectionIdRequest = decode_payload(body)?;
            DatabaseTransferCommand::CancelDump {
                connection_id: request.connection_id,
            }
        }
        DatabaseTransferRpcCommand::Import => {
            let request: ImportDatabaseRequest = decode_payload(body)?;
            DatabaseTransferCommand::Import {
                connection_id: request.connection_id,
                upload_token: request.upload_token,
                schema: request.schema,
                database: request.database,
                create_database: request.create_database,
            }
        }
        DatabaseTransferRpcCommand::CancelImport => {
            let request: ConnectionIdRequest = decode_payload(body)?;
            DatabaseTransferCommand::CancelImport {
                connection_id: request.connection_id,
            }
        }
        DatabaseTransferRpcCommand::GetTableTransferCapabilities => {
            decode_empty_payload(body)?;
            DatabaseTransferCommand::GetTableTransferCapabilities
        }
        DatabaseTransferRpcCommand::PlanTableTransfer => {
            let request: TableTransferRpcRequest = decode_payload(body)?;
            DatabaseTransferCommand::PlanTableTransfer {
                request: request.request,
            }
        }
        DatabaseTransferRpcCommand::RunTableTransfer => {
            let request: TableTransferRpcRequest = decode_payload(body)?;
            DatabaseTransferCommand::RunTableTransfer {
                request: request.request,
            }
        }
        DatabaseTransferRpcCommand::CancelTableTransfer => {
            let request: CancelTableTransferRequest = decode_payload(body)?;
            DatabaseTransferCommand::CancelTableTransfer {
                transfer_id: request.transfer_id,
            }
        }
        DatabaseTransferRpcCommand::PreviewTableImport => {
            let request: ReadTableSqlHeaderRequest = decode_payload(body)?;
            DatabaseTransferCommand::PreviewTableImport {
                connection_id: request.connection_id,
                upload_token: request.upload_token,
            }
        }
        DatabaseTransferRpcCommand::ImportTable => {
            let request: ImportTableRequest = decode_payload(body)?;
            DatabaseTransferCommand::ImportTable {
                connection_id: request.connection_id,
                upload_token: request.upload_token,
                options: request.options,
            }
        }
        DatabaseTransferRpcCommand::CancelTableImport => {
            let request: ConnectionIdRequest = decode_payload(body)?;
            DatabaseTransferCommand::CancelTableImport {
                connection_id: request.connection_id,
            }
        }
    })
}

fn decode_generic_export_command(
    command: GenericExportRpcCommand,
    body: &[u8],
) -> Result<GenericExportCommand, String> {
    Ok(match command {
        GenericExportRpcCommand::ExportQuery => {
            let request: QueryExportRequest = decode_payload(body)?;
            GenericExportCommand::ExportQuery {
                connection_id: request.connection_id,
                query: request.query,
                format: request.format,
                csv_delimiter: request.csv_delimiter,
                database: request.database,
                query_session_id: request.session_id,
            }
        }
        GenericExportRpcCommand::ExportTable => {
            let request: ExportTableRequest = decode_payload(body)?;
            GenericExportCommand::ExportTable {
                connection_id: request.connection_id,
                options: request.options,
            }
        }
        GenericExportRpcCommand::CancelExport => {
            let request: ConnectionIdRequest = decode_payload(body)?;
            GenericExportCommand::CancelExport {
                connection_id: request.connection_id,
            }
        }
        GenericExportRpcCommand::ExportRowsToXlsx => {
            let request: RowsXlsxExportRequest = decode_payload(body)?;
            GenericExportCommand::ExportRowsToXlsx {
                columns: request.columns,
                rows: request.rows,
            }
        }
        GenericExportRpcCommand::ExportAiActivityJson => {
            decode_empty_payload(body)?;
            GenericExportCommand::ExportAiActivityJson
        }
        GenericExportRpcCommand::ExportAiActivityCsv => {
            decode_empty_payload(body)?;
            GenericExportCommand::ExportAiActivityCsv
        }
        GenericExportRpcCommand::ExportAiSessionAsNotebook => {
            let request: AiSessionExportRequest = decode_payload(body)?;
            GenericExportCommand::ExportAiSessionAsNotebook {
                session_id: request.session_id,
            }
        }
        GenericExportRpcCommand::ExportLogs => {
            decode_empty_payload(body)?;
            GenericExportCommand::ExportLogs
        }
    })
}

fn decode_connection_files_command(
    command: ConnectionFilesRpcCommand,
    authorization: AuthorizationLevel,
    body: &[u8],
) -> Result<ConnectionFilesCommand, String> {
    Ok(match command {
        ConnectionFilesRpcCommand::Export => {
            let request: ExportConnectionsFileRequest = decode_payload(body)?;
            ConnectionFilesCommand::Export {
                mode: request.mode,
                password: request.password,
                connection_ids: request.connection_ids,
            }
        }
        ConnectionFilesRpcCommand::ListImportSources => {
            decode_empty_payload(body)?;
            ConnectionFilesCommand::ListImportSources
        }
        ConnectionFilesRpcCommand::PreviewForeignImport => {
            let request: PreviewConnectionImportRequest = decode_payload(body)?;
            ConnectionFilesCommand::PreviewForeignImport {
                source_id: request.source_id,
                include_passwords: request.include_passwords,
                file: request.file,
            }
        }
        ConnectionFilesRpcCommand::ApplyForeignImport => {
            let request: ApplyConnectionImportRequest = decode_payload(body)?;
            ConnectionFilesCommand::ApplyForeignImport {
                source_id: request.source_id,
                resolutions: request.resolutions,
            }
        }
        ConnectionFilesRpcCommand::PreviewTabularisImport => {
            let request: PreviewTabularisImportRequest = decode_payload(body)?;
            ConnectionFilesCommand::PreviewTabularisImport {
                file: request.file,
                password: request.password,
            }
        }
        ConnectionFilesRpcCommand::ApplyPreparedTabularisImport => {
            let request: ApplyPreparedImportRequest = decode_payload(body)?;
            ConnectionFilesCommand::ApplyPreparedTabularisImport {
                resolutions: request.resolutions,
                allow_approval_overrides: authorization.permits(AuthorizationLevel::LocalAdmin),
            }
        }
        ConnectionFilesRpcCommand::GetDatabaseBackupStatus => {
            decode_empty_payload(body)?;
            ConnectionFilesCommand::GetDatabaseBackupStatus
        }
        ConnectionFilesRpcCommand::RunDatabaseBackup => {
            decode_empty_payload(body)?;
            ConnectionFilesCommand::RunDatabaseBackup
        }
        ConnectionFilesRpcCommand::CancelDatabaseBackup => {
            decode_empty_payload(body)?;
            ConnectionFilesCommand::CancelDatabaseBackup
        }
        ConnectionFilesRpcCommand::GetBackupStatus => {
            decode_empty_payload(body)?;
            ConnectionFilesCommand::GetBackupStatus
        }
        ConnectionFilesRpcCommand::SetBackupPassword => {
            let request: SetBackupPasswordRequest = decode_payload(body)?;
            ConnectionFilesCommand::SetBackupPassword {
                password: request.password,
            }
        }
        ConnectionFilesRpcCommand::SetBackupTargetPassword => {
            let request: SetBackupTargetPasswordRequest = decode_payload(body)?;
            ConnectionFilesCommand::SetBackupTargetPassword {
                target_id: request.target_id,
                password: request.password,
            }
        }
        ConnectionFilesRpcCommand::RunBackup => {
            decode_empty_payload(body)?;
            ConnectionFilesCommand::RunBackup
        }
    })
}

fn decode_notebook_command(
    command: NotebookRpcCommand,
    body: &[u8],
) -> Result<NotebookCommand, String> {
    Ok(match command {
        NotebookRpcCommand::Create | NotebookRpcCommand::Save => {
            let request: NotebookContentRequest = decode_payload(body)?;
            if command == NotebookRpcCommand::Create {
                NotebookCommand::Create {
                    connection_id: request.connection_id,
                    notebook_id: request.notebook_id,
                    content: request.content,
                }
            } else {
                NotebookCommand::Save {
                    connection_id: request.connection_id,
                    notebook_id: request.notebook_id,
                    content: request.content,
                }
            }
        }
        NotebookRpcCommand::Load | NotebookRpcCommand::Delete => {
            let request: NotebookTargetRequest = decode_payload(body)?;
            if command == NotebookRpcCommand::Load {
                NotebookCommand::Load {
                    connection_id: request.connection_id,
                    notebook_id: request.notebook_id,
                }
            } else {
                NotebookCommand::Delete {
                    connection_id: request.connection_id,
                    notebook_id: request.notebook_id,
                }
            }
        }
        NotebookRpcCommand::Rename => {
            let request: RenameNotebookRequest = decode_payload(body)?;
            NotebookCommand::Rename {
                connection_id: request.connection_id,
                notebook_id: request.notebook_id,
                title: request.title,
            }
        }
        NotebookRpcCommand::List => {
            let request: ConnectionIdRequest = decode_payload(body)?;
            NotebookCommand::List {
                connection_id: request.connection_id,
            }
        }
    })
}

fn decode_operational_command(
    command: OperationalRpcCommand,
    body: &[u8],
) -> Result<OperationalCommand, String> {
    Ok(match command {
        OperationalRpcCommand::LogFrontendEvent => {
            let request: LogFrontendEventRequest = decode_payload(body)?;
            OperationalCommand::LogFrontendEvent {
                level: request.level,
                message: request.message,
            }
        }
        OperationalRpcCommand::GetLogs => {
            let request: GetLogsRpcRequest = decode_payload(body)?;
            OperationalCommand::GetLogs(request.request)
        }
        OperationalRpcCommand::ClearLogs => {
            decode_empty_payload(body)?;
            OperationalCommand::ClearLogs
        }
        OperationalRpcCommand::GetLogSettings => {
            decode_empty_payload(body)?;
            OperationalCommand::GetLogSettings
        }
        OperationalRpcCommand::SetLogEnabled => {
            let request: SetLogEnabledRequest = decode_payload(body)?;
            OperationalCommand::SetLogEnabled {
                enabled: request.enabled,
            }
        }
        OperationalRpcCommand::SetLogMaxSize => {
            let request: SetLogMaxSizeRequest = decode_payload(body)?;
            OperationalCommand::SetLogMaxSize {
                max_size: request.max_size,
            }
        }
        OperationalRpcCommand::GetProcessList => {
            decode_empty_payload(body)?;
            OperationalCommand::GetProcessList
        }
        OperationalRpcCommand::GetSystemStats => {
            decode_empty_payload(body)?;
            OperationalCommand::GetSystemStats
        }
        OperationalRpcCommand::GetTabularisChildren => {
            decode_empty_payload(body)?;
            OperationalCommand::GetTabularisChildren
        }
    })
}

fn decode_mcp_host_command(
    command: McpHostRpcCommand,
    body: &[u8],
) -> Result<McpHostCommand, String> {
    Ok(match command {
        McpHostRpcCommand::GetStatus => {
            decode_empty_payload(body)?;
            McpHostCommand::GetStatus
        }
        McpHostRpcCommand::InstallConfig => {
            let request: McpClientRequest = decode_payload(body)?;
            McpHostCommand::InstallConfig {
                client_id: request.client_id,
            }
        }
    })
}

fn decode_plugin_command(command: PluginRpcCommand, body: &[u8]) -> Result<PluginCommand, String> {
    use crate::application::plugin_extensions::ExtensionCommand;
    Ok(match command {
        PluginRpcCommand::Account => PluginCommand::Account(decode_payload(body)?),
        PluginRpcCommand::CallExtension => {
            PluginCommand::Extension(ExtensionCommand::Call(decode_payload(body)?))
        }
        PluginRpcCommand::SetSecrets => {
            PluginCommand::Extension(ExtensionCommand::SetSecrets(decode_payload(body)?))
        }
        PluginRpcCommand::SecretFields => {
            PluginCommand::Extension(ExtensionCommand::SecretFields(decode_payload(body)?))
        }
        PluginRpcCommand::DeleteSecrets => {
            PluginCommand::Extension(ExtensionCommand::DeleteSecrets(decode_payload(body)?))
        }
        PluginRpcCommand::FetchRegistry => {
            decode_empty_payload(body)?;
            PluginCommand::FetchRegistry
        }
        PluginRpcCommand::FetchPreview => {
            let request: PluginPreviewRequest = decode_payload(body)?;
            PluginCommand::FetchPreview {
                slug: request.slug,
                registry_url: request.registry_url,
                version: request.version,
            }
        }
        PluginRpcCommand::FetchReadme => {
            let request: PluginReadmeRequest = decode_payload(body)?;
            PluginCommand::FetchReadme {
                slug: request.slug,
                locale: request.locale,
                registry_url: request.registry_url,
            }
        }
        PluginRpcCommand::Install => {
            let request: InstallPluginRequest = decode_payload(body)?;
            PluginCommand::Install {
                plugin_id: request.plugin_id,
                version: request.version,
                registry_url: request.registry_url,
            }
        }
        PluginRpcCommand::CancelInstall => {
            let request: PluginIdRequest = decode_payload(body)?;
            PluginCommand::CancelInstall {
                plugin_id: request.plugin_id,
            }
        }
        PluginRpcCommand::Uninstall => {
            let request: PluginIdRequest = decode_payload(body)?;
            PluginCommand::Uninstall {
                plugin_id: request.plugin_id,
            }
        }
        PluginRpcCommand::GetInstalled => {
            decode_empty_payload(body)?;
            PluginCommand::GetInstalled
        }
        PluginRpcCommand::Disable => {
            let request: PluginIdRequest = decode_payload(body)?;
            PluginCommand::Disable {
                plugin_id: request.plugin_id,
            }
        }
        PluginRpcCommand::Enable => {
            let request: PluginIdRequest = decode_payload(body)?;
            PluginCommand::Enable {
                plugin_id: request.plugin_id,
            }
        }
        PluginRpcCommand::GetManifest => {
            let request: PluginIdRequest = decode_payload(body)?;
            PluginCommand::GetManifest {
                plugin_id: request.plugin_id,
            }
        }
        PluginRpcCommand::GetStartupErrors => {
            decode_empty_payload(body)?;
            PluginCommand::GetStartupErrors
        }
        PluginRpcCommand::GetRuntimeWarnings => {
            decode_empty_payload(body)?;
            PluginCommand::GetRuntimeWarnings
        }
        PluginRpcCommand::KillProcess => {
            let request: PluginIdRequest = decode_payload(body)?;
            PluginCommand::KillProcess {
                plugin_id: request.plugin_id,
            }
        }
        PluginRpcCommand::RestartProcess => {
            let request: PluginIdRequest = decode_payload(body)?;
            PluginCommand::RestartProcess {
                plugin_id: request.plugin_id,
            }
        }
        PluginRpcCommand::SyncSettings => {
            let request: PluginIdRequest = decode_payload(body)?;
            PluginCommand::SyncSettings {
                plugin_id: request.plugin_id,
            }
        }
    })
}

fn decode_productivity_command(
    command: ProductivityRpcCommand,
    body: &[u8],
) -> Result<ProductivityCommand, String> {
    Ok(match command {
        ProductivityRpcCommand::GetSavedQueries => {
            let request: ConnectionIdRequest = decode_payload(body)?;
            ProductivityCommand::GetSavedQueries {
                connection_id: request.connection_id,
            }
        }
        ProductivityRpcCommand::SaveQuery => {
            let request: SaveQueryRequest = decode_payload(body)?;
            ProductivityCommand::SaveQuery {
                connection_id: request.connection_id,
                name: request.name,
                sql: request.sql,
                database: request.database,
            }
        }
        ProductivityRpcCommand::UpdateSavedQuery => {
            let request: UpdateSavedQueryRequest = decode_payload(body)?;
            ProductivityCommand::UpdateSavedQuery {
                connection_id: Some(request.connection_id),
                id: request.id,
                name: request.name,
                sql: request.sql,
                database: request.database,
            }
        }
        ProductivityRpcCommand::DeleteSavedQuery => {
            let request: ConnectionItemRequest = decode_payload(body)?;
            ProductivityCommand::DeleteSavedQuery {
                connection_id: Some(request.connection_id),
                id: request.id,
            }
        }
        ProductivityRpcCommand::GetSavedQueryVersions => {
            let request: ConnectionItemRequest = decode_payload(body)?;
            ProductivityCommand::GetSavedQueryVersions {
                connection_id: Some(request.connection_id),
                id: request.id,
            }
        }
        ProductivityRpcCommand::RestoreSavedQueryVersion => {
            let request: RestoreSavedQueryVersionRequest = decode_payload(body)?;
            ProductivityCommand::RestoreSavedQueryVersion {
                connection_id: Some(request.connection_id),
                id: request.id,
                version_id: request.version_id,
            }
        }
        ProductivityRpcCommand::GetSavedQueryFolders => {
            let request: ConnectionIdRequest = decode_payload(body)?;
            ProductivityCommand::GetSavedQueryFolders {
                connection_id: request.connection_id,
            }
        }
        ProductivityRpcCommand::CreateSavedQueryFolder => {
            let request: CreateSavedQueryFolderRequest = decode_payload(body)?;
            ProductivityCommand::CreateSavedQueryFolder {
                connection_id: request.connection_id,
                name: request.name,
            }
        }
        ProductivityRpcCommand::RenameSavedQueryFolder => {
            let request: RenameSavedQueryFolderRequest = decode_payload(body)?;
            ProductivityCommand::RenameSavedQueryFolder {
                connection_id: Some(request.connection_id),
                id: request.id,
                name: request.name,
            }
        }
        ProductivityRpcCommand::DeleteSavedQueryFolder => {
            let request: ConnectionItemRequest = decode_payload(body)?;
            ProductivityCommand::DeleteSavedQueryFolder {
                connection_id: Some(request.connection_id),
                id: request.id,
            }
        }
        ProductivityRpcCommand::MoveSavedQuery => {
            let request: MoveSavedQueryRequest = decode_payload(body)?;
            ProductivityCommand::MoveSavedQuery {
                connection_id: Some(request.connection_id),
                id: request.id,
                folder_id: request.folder_id,
            }
        }
        ProductivityRpcCommand::GetQueryHistory => {
            let request: ConnectionIdRequest = decode_payload(body)?;
            ProductivityCommand::GetQueryHistory {
                connection_id: request.connection_id,
            }
        }
        ProductivityRpcCommand::AddQueryHistoryEntry => {
            let request: AddQueryHistoryEntryRequest = decode_payload(body)?;
            ProductivityCommand::AddQueryHistoryEntry {
                connection_id: request.connection_id,
                sql: request.sql,
                executed_at: request.executed_at,
                execution_time_ms: request.execution_time_ms,
                status: request.status.into_string(),
                rows_affected: request.rows_affected,
                error: request.error,
                database: request.database,
            }
        }
        ProductivityRpcCommand::DeleteQueryHistoryEntry => {
            let request: ConnectionItemRequest = decode_payload(body)?;
            ProductivityCommand::DeleteQueryHistoryEntry {
                connection_id: request.connection_id,
                id: request.id,
            }
        }
        ProductivityRpcCommand::ClearQueryHistory => {
            let request: ConnectionIdRequest = decode_payload(body)?;
            ProductivityCommand::ClearQueryHistory {
                connection_id: request.connection_id,
            }
        }
        ProductivityRpcCommand::GetQueryHistoryInsights => {
            let request: GetQueryHistoryInsightsRpcRequest = decode_payload(body)?;
            ProductivityCommand::GetQueryHistoryInsights {
                request: crate::query_history::QueryHistoryInsightsRequest {
                    connection_id: request.connection_id,
                    database: request.database,
                    window_hours: request.window_hours,
                    dialect: request.dialect,
                    now: request.now,
                    max_groups: request.max_groups,
                    max_executions_per_group: request.max_executions_per_group,
                },
            }
        }
        ProductivityRpcCommand::GetSchemaNotes => {
            let request: ConnectionIdRequest = decode_payload(body)?;
            ProductivityCommand::GetSchemaNotes {
                connection_id: request.connection_id,
            }
        }
        ProductivityRpcCommand::SetSchemaNote => {
            let request: SetSchemaNoteRequest = decode_payload(body)?;
            ProductivityCommand::SetSchemaNote {
                connection_id: request.connection_id,
                target: request.target,
                domain: request.domain,
                note: request.note,
            }
        }
        ProductivityRpcCommand::SetSchemaNotesAiContext => {
            let request: SetSchemaNotesAiContextRequest = decode_payload(body)?;
            ProductivityCommand::SetSchemaNotesAiContext {
                connection_id: request.connection_id,
                enabled: request.enabled,
            }
        }
        ProductivityRpcCommand::ImportSchemaNotes => {
            let request: ImportSchemaNotesRequest = decode_payload(body)?;
            ProductivityCommand::ImportSchemaNotes {
                connection_id: request.connection_id,
                contents: request.contents,
            }
        }
        ProductivityRpcCommand::ExportSchemaNotes => {
            let request: ConnectionIdRequest = decode_payload(body)?;
            ProductivityCommand::ExportSchemaNotes {
                connection_id: request.connection_id,
            }
        }
    })
}

fn decode_persistence_command(
    command: PersistenceRpcCommand,
    body: &[u8],
) -> Result<PersistenceCommand, String> {
    Ok(match command {
        PersistenceRpcCommand::GetConfig => {
            decode_empty_payload(body)?;
            PersistenceCommand::GetConfig
        }
        PersistenceRpcCommand::SaveConfig => {
            let request: SaveConfigRequest = decode_payload(body)?;
            PersistenceCommand::SaveConfig(request.config)
        }
        PersistenceRpcCommand::SetCliConnectionAccess => {
            let request: SetCliConnectionAccessRequest = decode_payload(body)?;
            PersistenceCommand::SetCliConnectionAccess {
                connection_id: request.connection_id,
                allowed: request.allowed,
            }
        }
        PersistenceRpcCommand::GetConfigJson => {
            decode_empty_payload(body)?;
            PersistenceCommand::GetConfigJson
        }
        PersistenceRpcCommand::SaveConfigJson => {
            let request: SaveConfigJsonRequest = decode_payload(body)?;
            PersistenceCommand::SaveConfigJson(request.json)
        }
        PersistenceRpcCommand::GetKeybindings => {
            decode_empty_payload(body)?;
            PersistenceCommand::GetKeybindings
        }
        PersistenceRpcCommand::SaveKeybindings => {
            let request: SaveKeybindingsRequest = decode_payload(body)?;
            PersistenceCommand::SaveKeybindings(request.keybindings)
        }
        PersistenceRpcCommand::GetAllThemes => {
            decode_empty_payload(body)?;
            PersistenceCommand::GetAllThemes
        }
        PersistenceRpcCommand::SaveCustomTheme => {
            let request: SaveThemeRequest = decode_payload(body)?;
            PersistenceCommand::SaveCustomTheme(request.theme)
        }
        PersistenceRpcCommand::DeleteCustomTheme => {
            let request: ThemeIdRequest = decode_payload(body)?;
            PersistenceCommand::DeleteCustomTheme(request.theme_id)
        }
        PersistenceRpcCommand::GetPrompt(kind) => {
            decode_empty_payload(body)?;
            PersistenceCommand::GetPrompt(kind)
        }
        PersistenceRpcCommand::SavePrompt(kind) => {
            let request: SavePromptRequest = decode_payload(body)?;
            PersistenceCommand::SavePrompt(kind, request.prompt)
        }
        PersistenceRpcCommand::ResetPrompt(kind) => {
            decode_empty_payload(body)?;
            PersistenceCommand::ResetPrompt(kind)
        }
        PersistenceRpcCommand::LoadEditorPreferences => {
            let request: ConnectionIdRequest = decode_payload(body)?;
            PersistenceCommand::LoadEditorPreferences(request.connection_id)
        }
        PersistenceRpcCommand::SaveEditorPreferences => {
            let request: SaveEditorPreferencesRequest = decode_payload(body)?;
            PersistenceCommand::SaveEditorPreferences(request.connection_id, request.preferences)
        }
        PersistenceRpcCommand::DeleteEditorPreferences => {
            let request: ConnectionIdRequest = decode_payload(body)?;
            PersistenceCommand::DeleteEditorPreferences(request.connection_id)
        }
        PersistenceRpcCommand::GetLastActiveConnection => {
            decode_empty_payload(body)?;
            PersistenceCommand::GetLastActiveConnection
        }
        PersistenceRpcCommand::SetLastActiveConnection => {
            let request: SetLastActiveConnectionRequest = decode_payload(body)?;
            PersistenceCommand::SetLastActiveConnection(request.connection_id)
        }
        PersistenceRpcCommand::GetLastOpenConnections => {
            decode_empty_payload(body)?;
            PersistenceCommand::GetLastOpenConnections
        }
        PersistenceRpcCommand::SetLastOpenConnections => {
            let request: SetLastOpenConnectionsRequest = decode_payload(body)?;
            PersistenceCommand::SetLastOpenConnections(request.connection_ids)
        }
    })
}

fn decode_query_command(command: QueryRpcCommand, body: &[u8]) -> Result<QueryCommand, String> {
    Ok(match command {
        QueryRpcCommand::ReleaseSession => {
            let request: ReleaseQuerySessionRequest = decode_payload(body)?;
            QueryCommand::ReleaseSession {
                connection_id: request.connection_id,
                query_session_id: request.session_id,
            }
        }
        QueryRpcCommand::CommitSession | QueryRpcCommand::RollbackSession => {
            let request: ReleaseQuerySessionRequest = decode_payload(body)?;
            QueryCommand::EndTransaction {
                connection_id: request.connection_id,
                query_session_id: request.session_id,
                end: if command == QueryRpcCommand::CommitSession {
                    TransactionEnd::Commit
                } else {
                    TransactionEnd::Rollback
                },
            }
        }
        QueryRpcCommand::Execute => {
            let request: ExecuteQueryRequest = decode_payload(body)?;
            QueryCommand::Execute {
                connection_id: request.connection_id,
                query: request.query,
                limit: request.limit,
                page: request.page,
                schema: request.schema,
                query_session_id: request.session_id,
                manual_commit: request.manual_commit,
                read_only: request.read_only,
                database: request.database,
            }
        }
        QueryRpcCommand::PluginReadOnly => {
            let request: ExecuteQueryRequest = decode_payload(body)?;
            QueryCommand::PluginReadOnly {
                connection_id: request.connection_id,
                query: request.query,
                schema: request.schema,
            }
        }
        QueryRpcCommand::ExecuteBatch => {
            let request: ExecuteQueryBatchRequest = decode_payload(body)?;
            QueryCommand::ExecuteBatch {
                connection_id: request.connection_id,
                queries: request.queries,
                limit: request.limit,
                page: request.page,
                schema: request.schema,
                query_session_id: request.session_id,
                manual_commit: request.manual_commit,
                batch_id: request.batch_id,
                database: request.database,
            }
        }
        QueryRpcCommand::ExecuteTransactionalBatch => {
            let request: ExecuteTransactionalBatchRequest = decode_payload(body)?;
            if let Some(request_id) = request.query_request_id.as_deref() {
                validate_query_request_id(request_id)?;
            }
            QueryCommand::ExecuteTransactionalBatch {
                connection_id: request.connection_id,
                queries: request.queries,
                schema: request.schema,
                batch_id: request.batch_id,
                query_request_id: request.query_request_id,
                database: request.database,
            }
        }
        QueryRpcCommand::CancelTransactionalBatch => {
            let request: CancelQueryRequest = decode_payload(body)?;
            if let Some(request_id) = request.query_request_id.as_deref() {
                validate_query_request_id(request_id)?;
            }
            QueryCommand::CancelTransactionalBatch {
                connection_id: request.connection_id,
                query_request_id: request.query_request_id,
            }
        }
        QueryRpcCommand::Count => {
            let request: CountQueryRequest = decode_payload(body)?;
            QueryCommand::Count {
                connection_id: request.connection_id,
                query: request.query,
                schema: request.schema,
                query_session_id: request.session_id,
                database: request.database,
            }
        }
        QueryRpcCommand::Explain => {
            let request: ExplainQueryRequest = decode_payload(body)?;
            QueryCommand::Explain {
                connection_id: request.connection_id,
                query: request.query,
                analyze: request.analyze,
                schema: request.schema,
                database: request.database,
            }
        }
        QueryRpcCommand::GetServerNow => {
            let request: ConnectionIdRequest = decode_payload(body)?;
            QueryCommand::GetServerNow {
                connection_id: request.connection_id,
            }
        }
        QueryRpcCommand::OpenTransactions => {
            let request: ConnectionIdRequest = decode_payload(body)?;
            QueryCommand::OpenTransactions {
                connection_id: request.connection_id,
            }
        }
        QueryRpcCommand::PreviewDml => {
            let request: PreviewDmlChangesRequest = decode_payload(body)?;
            QueryCommand::PreviewDml {
                connection_id: request.connection_id,
                sql: request.sql,
                schema: request.schema,
                database: request.database,
                limit: request.limit,
            }
        }
        QueryRpcCommand::DeleteImpact => {
            let request: PreviewDeleteImpactRequest = decode_payload(body)?;
            QueryCommand::DeleteImpact {
                request: crate::application::delete_impact::DeleteImpactRequest {
                    connection_id: request.connection_id,
                    table: request.table,
                    schema: request.schema,
                    database: request.database,
                    rows: request.rows,
                    force: request.force.unwrap_or(false),
                },
            }
        }
    })
}

fn decode_record_command(command: RecordRpcCommand, body: &[u8]) -> Result<RecordCommand, String> {
    Ok(match command {
        RecordRpcCommand::Delete => {
            let request: RecordIdentityRequest = decode_payload(body)?;
            RecordCommand::Delete {
                connection_id: request.connection_id,
                table: request.table,
                pk_map: request.pk_map,
                schema: request.schema,
                database: request.database,
            }
        }
        RecordRpcCommand::Update => {
            let request: UpdateRecordRequest = decode_payload(body)?;
            RecordCommand::Update {
                connection_id: request.connection_id,
                table: request.table,
                pk_map: request.pk_map,
                col_name: request.col_name,
                new_val: request.new_val,
                expected_values: request.expected_values,
                schema: request.schema,
                database: request.database,
            }
        }
        RecordRpcCommand::Insert => {
            let request: InsertRecordRequest = decode_payload(body)?;
            RecordCommand::Insert {
                connection_id: request.connection_id,
                table: request.table,
                data: request.data,
                schema: request.schema,
                database: request.database,
            }
        }
        RecordRpcCommand::FetchBlob => {
            let request: BlobColumnRequest = decode_payload(body)?;
            RecordCommand::FetchBlob {
                connection_id: request.connection_id,
                table: request.table,
                col_name: request.col_name,
                pk_map: request.pk_map,
                schema: request.schema,
                database: request.database,
            }
        }
        RecordRpcCommand::DetectBlobMime => {
            let request: DetectBlobMimeRequest = decode_payload(body)?;
            RecordCommand::DetectBlobMime {
                base64_data: request.base64_data,
            }
        }
        RecordRpcCommand::DetectMimeType => {
            let request: DetectMimeTypeRequest = decode_payload(body)?;
            RecordCommand::DetectMimeType {
                header_base64: request.header_base64,
            }
        }
    })
}

fn decode_database_object_command(
    command: DatabaseObjectRpcCommand,
    body: &[u8],
) -> Result<DatabaseObjectCommand, String> {
    Ok(match command {
        DatabaseObjectRpcCommand::RoutineDebug => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct Request {
                connection_id: String,
                version: u32,
                command: crate::routine_debug::DebugCommand,
            }
            let request: Request = decode_payload(body)?;
            DatabaseObjectCommand::RoutineDebug {
                connection_id: request.connection_id,
                version: request.version,
                command: request.command,
            }
        }
        DatabaseObjectRpcCommand::GetColumnStats => {
            let request: ColumnStatsRpcRequest = decode_payload(body)?;
            DatabaseObjectCommand::GetColumnStats {
                connection_id: request.connection_id,
                request: request.request,
                database: request.database,
            }
        }
        DatabaseObjectRpcCommand::GetDropTableSql => {
            let request: DropTableSqlRequest = decode_payload(body)?;
            DatabaseObjectCommand::GetDropTableSql {
                connection_id: request.connection_id,
                table: request.table,
                schema: request.schema,
                database: request.database,
            }
        }
        DatabaseObjectRpcCommand::GetTableQueryTemplate => {
            let request: TableQueryTemplateRequest = decode_payload(body)?;
            DatabaseObjectCommand::GetTableQueryTemplate {
                connection_id: request.connection_id,
                request: request.request,
                database: request.database,
            }
        }
        DatabaseObjectRpcCommand::GetDataTypes => {
            let request: DriverTypesRequest = decode_payload(body)?;
            DatabaseObjectCommand::GetDataTypes {
                driver: request.driver,
            }
        }
        DatabaseObjectRpcCommand::MapInferredColumnTypes => {
            let request: MapInferredTypesRequest = decode_payload(body)?;
            DatabaseObjectCommand::MapInferredColumnTypes {
                driver: request.driver,
                kinds: request.kinds,
                connection_id: request.connection_id,
            }
        }
        DatabaseObjectRpcCommand::ExecuteClipboardImport => {
            let request: ClipboardImportRpcRequest = decode_payload(body)?;
            DatabaseObjectCommand::ExecuteClipboardImport { req: request.req }
        }
        DatabaseObjectRpcCommand::PreviewXlsxImport => {
            let request: PreviewXlsxImportRpcRequest = decode_payload(body)?;
            DatabaseObjectCommand::PreviewXlsxImport {
                upload_token: request.upload_token,
                sheet_name: request.sheet_name,
                has_header_row: request.has_header_row,
            }
        }
        DatabaseObjectRpcCommand::ExecuteXlsxImport => {
            let request: ExecuteXlsxImportRpcRequest = decode_payload(body)?;
            DatabaseObjectCommand::ExecuteXlsxImport {
                upload_token: request.upload_token,
                req: request.req,
            }
        }
        DatabaseObjectRpcCommand::GetViewDefinition
        | DatabaseObjectRpcCommand::DropView
        | DatabaseObjectRpcCommand::RefreshMaterializedView => {
            let request: ViewMetadataRequest = decode_payload(body)?;
            match command {
                DatabaseObjectRpcCommand::GetViewDefinition => {
                    DatabaseObjectCommand::GetViewDefinition {
                        connection_id: request.connection_id,
                        view_name: request.view_name,
                        schema: request.schema,
                        database: request.database,
                    }
                }
                DatabaseObjectRpcCommand::DropView => DatabaseObjectCommand::DropView {
                    connection_id: request.connection_id,
                    view_name: request.view_name,
                    schema: request.schema,
                    database: request.database,
                },
                DatabaseObjectRpcCommand::RefreshMaterializedView => {
                    DatabaseObjectCommand::RefreshMaterializedView {
                        connection_id: request.connection_id,
                        view_name: request.view_name,
                        schema: request.schema,
                        database: request.database,
                    }
                }
                _ => unreachable!(),
            }
        }
        DatabaseObjectRpcCommand::CreateView | DatabaseObjectRpcCommand::AlterView => {
            let request: ViewDefinitionRequest = decode_payload(body)?;
            if command == DatabaseObjectRpcCommand::CreateView {
                DatabaseObjectCommand::CreateView {
                    connection_id: request.connection_id,
                    view_name: request.view_name,
                    definition: request.definition,
                    schema: request.schema,
                    database: request.database,
                }
            } else {
                DatabaseObjectCommand::AlterView {
                    connection_id: request.connection_id,
                    view_name: request.view_name,
                    definition: request.definition,
                    schema: request.schema,
                    database: request.database,
                }
            }
        }
        DatabaseObjectRpcCommand::GetRoutineParameters => {
            let request: RoutineNameRequest = decode_payload(body)?;
            DatabaseObjectCommand::GetRoutineParameters {
                connection_id: request.connection_id,
                routine_name: request.routine_name,
                schema: request.schema,
                database: request.database,
                identity_args: request.identity_args,
            }
        }
        DatabaseObjectRpcCommand::GetRoutineDefinition
        | DatabaseObjectRpcCommand::GetRoutineEditScript
        | DatabaseObjectRpcCommand::DropRoutine => {
            let request: RoutineTargetRequest = decode_payload(body)?;
            match command {
                DatabaseObjectRpcCommand::GetRoutineDefinition => {
                    DatabaseObjectCommand::GetRoutineDefinition {
                        connection_id: request.connection_id,
                        routine_name: request.routine_name,
                        routine_type: request.routine_type,
                        schema: request.schema,
                        database: request.database,
                        identity_args: request.identity_args,
                    }
                }
                DatabaseObjectRpcCommand::GetRoutineEditScript => {
                    DatabaseObjectCommand::GetRoutineEditScript {
                        connection_id: request.connection_id,
                        routine_name: request.routine_name,
                        routine_type: request.routine_type,
                        schema: request.schema,
                        database: request.database,
                        identity_args: request.identity_args,
                    }
                }
                DatabaseObjectRpcCommand::DropRoutine => DatabaseObjectCommand::DropRoutine {
                    connection_id: request.connection_id,
                    routine_name: request.routine_name,
                    routine_type: request.routine_type,
                    schema: request.schema,
                    database: request.database,
                    identity_args: request.identity_args,
                },
                _ => unreachable!(),
            }
        }
        DatabaseObjectRpcCommand::BuildRoutineCallSql => {
            let request: RoutineCallRequest = decode_payload(body)?;
            DatabaseObjectCommand::BuildRoutineCallSql {
                connection_id: request.connection_id,
                routine_name: request.routine_name,
                routine_type: request.routine_type,
                args: request.args,
                schema: request.schema,
                database: request.database,
                identity_args: request.identity_args,
            }
        }
        DatabaseObjectRpcCommand::GetRoutineCreateTemplate => {
            let request: RoutineTemplateRequest = decode_payload(body)?;
            DatabaseObjectCommand::GetRoutineCreateTemplate {
                connection_id: request.connection_id,
                routine_type: request.routine_type,
                schema: request.schema,
                database: request.database,
            }
        }
        DatabaseObjectRpcCommand::GetTriggerDefinition | DatabaseObjectRpcCommand::DropTrigger => {
            let request: TriggerTargetRequest = decode_payload(body)?;
            if command == DatabaseObjectRpcCommand::GetTriggerDefinition {
                DatabaseObjectCommand::GetTriggerDefinition {
                    connection_id: request.connection_id,
                    trigger_name: request.trigger_name,
                    table_name: request.table_name,
                    schema: request.schema,
                    database: request.database,
                }
            } else {
                DatabaseObjectCommand::DropTrigger {
                    connection_id: request.connection_id,
                    trigger_name: request.trigger_name,
                    table_name: request.table_name,
                    schema: request.schema,
                    database: request.database,
                }
            }
        }
        DatabaseObjectRpcCommand::CreateTrigger => {
            let request: CreateTriggerRequest = decode_payload(body)?;
            DatabaseObjectCommand::CreateTrigger {
                connection_id: request.connection_id,
                trigger_sql: request.trigger_sql,
                schema: request.schema,
                database: request.database,
            }
        }
        DatabaseObjectRpcCommand::GetCreateTableSql => {
            let request: CreateTableSqlRequest = decode_payload(body)?;
            DatabaseObjectCommand::GetCreateTableSql {
                connection_id: request.connection_id,
                table_name: request.table_name,
                columns: request.columns,
                schema: request.schema,
                database: request.database,
            }
        }
        DatabaseObjectRpcCommand::GetAddColumnSql => {
            let request: AddColumnSqlRequest = decode_payload(body)?;
            DatabaseObjectCommand::GetAddColumnSql {
                connection_id: request.connection_id,
                table: request.table,
                column: request.column,
                schema: request.schema,
                database: request.database,
            }
        }
        DatabaseObjectRpcCommand::GetAlterColumnSql => {
            let request: AlterColumnSqlRequest = decode_payload(body)?;
            DatabaseObjectCommand::GetAlterColumnSql {
                connection_id: request.connection_id,
                table: request.table,
                old_column: request.old_column,
                new_column: request.new_column,
                schema: request.schema,
                database: request.database,
            }
        }
        DatabaseObjectRpcCommand::GetCreateIndexSql => {
            let request: CreateIndexSqlRequest = decode_payload(body)?;
            DatabaseObjectCommand::GetCreateIndexSql {
                connection_id: request.connection_id,
                table: request.table,
                index_name: request.index_name,
                columns: request.columns,
                is_unique: request.is_unique,
                schema: request.schema,
                database: request.database,
            }
        }
        DatabaseObjectRpcCommand::GetCreateForeignKeySql => {
            let request: CreateForeignKeySqlRequest = decode_payload(body)?;
            DatabaseObjectCommand::GetCreateForeignKeySql {
                connection_id: request.connection_id,
                table: request.table,
                fk_name: request.fk_name,
                column: request.column,
                ref_table: request.ref_table,
                ref_column: request.ref_column,
                on_delete: request.on_delete,
                on_update: request.on_update,
                schema: request.schema,
                database: request.database,
            }
        }
        DatabaseObjectRpcCommand::DropIndex => {
            let request: DropIndexRequest = decode_payload(body)?;
            DatabaseObjectCommand::DropIndex {
                connection_id: request.connection_id,
                table: request.table,
                index_name: request.index_name,
                schema: request.schema,
                database: request.database,
            }
        }
        DatabaseObjectRpcCommand::DropForeignKey => {
            let request: DropForeignKeyRequest = decode_payload(body)?;
            DatabaseObjectCommand::DropForeignKey {
                connection_id: request.connection_id,
                table: request.table,
                fk_name: request.fk_name,
                schema: request.schema,
                database: request.database,
            }
        }
        DatabaseObjectRpcCommand::GetDbPrivilegeCatalog => {
            let request: ConnectionIdRequest = decode_payload(body)?;
            DatabaseObjectCommand::GetDbPrivilegeCatalog {
                connection_id: request.connection_id,
            }
        }
        DatabaseObjectRpcCommand::GetDbUsers => {
            let request: ConnectionIdRequest = decode_payload(body)?;
            DatabaseObjectCommand::GetDbUsers {
                connection_id: request.connection_id,
            }
        }
        DatabaseObjectRpcCommand::ListServerSessions => {
            let request: ConnectionIdRequest = decode_payload(body)?;
            DatabaseObjectCommand::ListServerSessions {
                connection_id: request.connection_id,
            }
        }
        DatabaseObjectRpcCommand::ListServerSessionWaits => {
            let request: ConnectionIdRequest = decode_payload(body)?;
            DatabaseObjectCommand::ListServerSessionWaits {
                connection_id: request.connection_id,
            }
        }
        DatabaseObjectRpcCommand::CancelServerSession
        | DatabaseObjectRpcCommand::TerminateServerSession => {
            let request: ServerSessionTargetRequest = decode_payload(body)?;
            match command {
                DatabaseObjectRpcCommand::CancelServerSession => {
                    DatabaseObjectCommand::CancelServerSession {
                        connection_id: request.connection_id,
                        session_id: request.session_id,
                    }
                }
                DatabaseObjectRpcCommand::TerminateServerSession => {
                    DatabaseObjectCommand::TerminateServerSession {
                        connection_id: request.connection_id,
                        session_id: request.session_id,
                    }
                }
                _ => unreachable!(),
            }
        }
        DatabaseObjectRpcCommand::GetDbUserGrants
        | DatabaseObjectRpcCommand::GetDbUserPrivileges
        | DatabaseObjectRpcCommand::DropDbUser => {
            let request: DbUserTargetRequest = decode_payload(body)?;
            match command {
                DatabaseObjectRpcCommand::GetDbUserGrants => {
                    DatabaseObjectCommand::GetDbUserGrants {
                        connection_id: request.connection_id,
                        user: request.user,
                        host: request.host,
                    }
                }
                DatabaseObjectRpcCommand::GetDbUserPrivileges => {
                    DatabaseObjectCommand::GetDbUserPrivileges {
                        connection_id: request.connection_id,
                        user: request.user,
                        host: request.host,
                    }
                }
                DatabaseObjectRpcCommand::DropDbUser => DatabaseObjectCommand::DropDbUser {
                    connection_id: request.connection_id,
                    user: request.user,
                    host: request.host,
                },
                _ => unreachable!(),
            }
        }
        DatabaseObjectRpcCommand::CreateDbUser => {
            let request: CreateDbUserRequest = decode_payload(body)?;
            DatabaseObjectCommand::CreateDbUser {
                connection_id: request.connection_id,
                user: request.user,
                host: request.host,
                password: request.password,
                login: request.login,
            }
        }
        DatabaseObjectRpcCommand::SetDbUserPassword => {
            let request: DbUserPasswordRequest = decode_payload(body)?;
            DatabaseObjectCommand::SetDbUserPassword {
                connection_id: request.connection_id,
                user: request.user,
                host: request.host,
                password: request.password,
            }
        }
        DatabaseObjectRpcCommand::ApplyDbUserPrivileges => {
            let request: ApplyDbUserPrivilegesRequest = decode_payload(body)?;
            DatabaseObjectCommand::ApplyDbUserPrivileges {
                connection_id: request.connection_id,
                user: request.user,
                host: request.host,
                database: request.database,
                schema: request.schema,
                table: request.table,
                privileges: request.privileges,
                grant: request.grant,
            }
        }
    })
}

fn decode_metadata_command(
    command: MetadataRpcCommand,
    body: &[u8],
) -> Result<MetadataCommand, String> {
    Ok(match command {
        MetadataRpcCommand::GetConnectionMetadata => {
            let request: ConnectionIdRequest = decode_payload(body)?;
            MetadataCommand::GetConnectionMetadata {
                connection_id: request.connection_id,
            }
        }
        MetadataRpcCommand::GetAvailableDatabases => {
            let request: ConnectionIdRequest = decode_payload(body)?;
            MetadataCommand::GetAvailableDatabases {
                connection_id: request.connection_id,
            }
        }
        MetadataRpcCommand::GetSchemas => {
            let request: ConnectionIdRequest = decode_payload(body)?;
            MetadataCommand::GetSchemas {
                connection_id: request.connection_id,
                database: request.database,
            }
        }
        MetadataRpcCommand::GetTables => {
            let request: MetadataRequest = decode_payload(body)?;
            MetadataCommand::GetTables {
                connection_id: request.connection_id,
                schema: request.schema,
                database: request.database,
            }
        }
        MetadataRpcCommand::GetColumns => {
            let request: TableMetadataRequest = decode_payload(body)?;
            MetadataCommand::GetColumns {
                connection_id: request.connection_id,
                table_name: request.table_name,
                schema: request.schema,
                database: request.database,
            }
        }
        MetadataRpcCommand::GetApproximateRowCount => {
            let request: TableMetadataRequest = decode_payload(body)?;
            MetadataCommand::GetApproximateRowCount {
                connection_id: request.connection_id,
                table_name: request.table_name,
                schema: request.schema,
                database: request.database,
            }
        }
        MetadataRpcCommand::GetForeignKeys => {
            let request: TableMetadataRequest = decode_payload(body)?;
            MetadataCommand::GetForeignKeys {
                connection_id: request.connection_id,
                table_name: request.table_name,
                schema: request.schema,
                database: request.database,
            }
        }
        MetadataRpcCommand::GetIndexes => {
            let request: TableMetadataRequest = decode_payload(body)?;
            MetadataCommand::GetIndexes {
                connection_id: request.connection_id,
                table_name: request.table_name,
                schema: request.schema,
                database: request.database,
            }
        }
        MetadataRpcCommand::GetViews => {
            let request: MetadataRequest = decode_payload(body)?;
            MetadataCommand::GetViews {
                connection_id: request.connection_id,
                schema: request.schema,
                database: request.database,
            }
        }
        MetadataRpcCommand::GetViewColumns => {
            let request: ViewMetadataRequest = decode_payload(body)?;
            MetadataCommand::GetViewColumns {
                connection_id: request.connection_id,
                view_name: request.view_name,
                schema: request.schema,
                database: request.database,
            }
        }
        MetadataRpcCommand::GetMaterializedViews => {
            let request: MetadataRequest = decode_payload(body)?;
            MetadataCommand::GetMaterializedViews {
                connection_id: request.connection_id,
                schema: request.schema,
                database: request.database,
            }
        }
        MetadataRpcCommand::GetMaterializedViewColumns => {
            let request: ViewMetadataRequest = decode_payload(body)?;
            MetadataCommand::GetMaterializedViewColumns {
                connection_id: request.connection_id,
                view_name: request.view_name,
                schema: request.schema,
                database: request.database,
            }
        }
        MetadataRpcCommand::GetMaterializedViewDefinition => {
            let request: ViewMetadataRequest = decode_payload(body)?;
            MetadataCommand::GetMaterializedViewDefinition {
                connection_id: request.connection_id,
                view_name: request.view_name,
                schema: request.schema,
                database: request.database,
            }
        }
        MetadataRpcCommand::GetRoutines => {
            let request: MetadataRequest = decode_payload(body)?;
            MetadataCommand::GetRoutines {
                connection_id: request.connection_id,
                schema: request.schema,
                database: request.database,
            }
        }
        MetadataRpcCommand::GetTriggers => {
            let request: MetadataRequest = decode_payload(body)?;
            MetadataCommand::GetTriggers {
                connection_id: request.connection_id,
                schema: request.schema,
                database: request.database,
            }
        }
        MetadataRpcCommand::GetSchemaSnapshot => {
            let request: MetadataRequest = decode_payload(body)?;
            MetadataCommand::GetSchemaSnapshot {
                connection_id: request.connection_id,
                schema: request.schema,
                database: request.database,
            }
        }
        MetadataRpcCommand::GetSelectedSchemas => {
            let request: ConnectionIdRequest = decode_payload(body)?;
            MetadataCommand::GetSelectedSchemas {
                connection_id: request.connection_id,
                database: request.database,
            }
        }
        MetadataRpcCommand::SetSelectedSchemas => {
            let request: SetSelectedSchemasRequest = decode_payload(body)?;
            MetadataCommand::SetSelectedSchemas {
                connection_id: request.connection_id,
                schemas: request.schemas,
                database: request.database,
            }
        }
        MetadataRpcCommand::GetSchemaPreference => {
            let request: ConnectionIdRequest = decode_payload(body)?;
            MetadataCommand::GetSchemaPreference {
                connection_id: request.connection_id,
                database: request.database,
            }
        }
        MetadataRpcCommand::SetSchemaPreference => {
            let request: SetSchemaPreferenceRequest = decode_payload(body)?;
            MetadataCommand::SetSchemaPreference {
                connection_id: request.connection_id,
                schema: request.schema,
                database: request.database,
            }
        }
    })
}

fn decode_tunnel_command(command: TunnelRpcCommand, body: &[u8]) -> Result<TunnelCommand, String> {
    Ok(match command {
        TunnelRpcCommand::GetSshConnections => {
            decode_empty_payload(body)?;
            TunnelCommand::GetSshConnections
        }
        TunnelRpcCommand::SaveSshConnection => {
            let request: SaveSshRequest = decode_payload(body)?;
            TunnelCommand::SaveSshConnection {
                name: request.name,
                ssh: request.ssh,
            }
        }
        TunnelRpcCommand::UpdateSshConnection => {
            let request: UpdateSshRequest = decode_payload(body)?;
            TunnelCommand::UpdateSshConnection {
                id: request.id,
                name: request.name,
                ssh: request.ssh,
            }
        }
        TunnelRpcCommand::DeleteSshConnection => {
            let request: IdRequest = decode_payload(body)?;
            TunnelCommand::DeleteSshConnection { id: request.id }
        }
        TunnelRpcCommand::TestSshConnection => {
            let request: TestSshRequest = decode_payload(body)?;
            TunnelCommand::TestSshConnection { ssh: request.ssh }
        }
        TunnelRpcCommand::ListDockerContainers => {
            let request: ListDockerContainersRequest = decode_payload(body)?;
            TunnelCommand::ListDockerContainers { ssh: request.ssh }
        }
        TunnelRpcCommand::RespondSshAskpass => {
            let request: AskpassResponseRequest = decode_payload(body)?;
            TunnelCommand::RespondSshAskpass {
                id: request.id,
                response: request.response,
            }
        }
        TunnelRpcCommand::GetK8sConnections => {
            decode_empty_payload(body)?;
            TunnelCommand::GetK8sConnections
        }
        TunnelRpcCommand::SaveK8sConnection => {
            let request: SaveK8sRequest = decode_payload(body)?;
            TunnelCommand::SaveK8sConnection { k8s: request.k8s }
        }
        TunnelRpcCommand::UpdateK8sConnection => {
            let request: UpdateK8sRequest = decode_payload(body)?;
            TunnelCommand::UpdateK8sConnection {
                id: request.id,
                k8s: request.k8s,
            }
        }
        TunnelRpcCommand::DeleteK8sConnection => {
            let request: IdRequest = decode_payload(body)?;
            TunnelCommand::DeleteK8sConnection { id: request.id }
        }
        TunnelRpcCommand::TestK8sConnection => {
            let request: TestK8sRequest = decode_payload(body)?;
            TunnelCommand::TestK8sConnection {
                context: request.context,
                namespace: request.namespace,
                options: k8s_options(request.kubectl_path, request.kubeconfig_path),
                ssh: request.ssh,
            }
        }
        TunnelRpcCommand::GetK8sContexts => {
            let request: K8sOptionsRequest = decode_optional_payload(body)?;
            TunnelCommand::GetK8sContexts {
                options: k8s_options(request.kubectl_path, request.kubeconfig_path),
                ssh: request.ssh,
            }
        }
        TunnelRpcCommand::GetK8sNamespaces => {
            let request: K8sContextRequest = decode_payload(body)?;
            TunnelCommand::GetK8sNamespaces {
                context: request.context,
                options: k8s_options(request.kubectl_path, request.kubeconfig_path),
                ssh: request.ssh,
            }
        }
        TunnelRpcCommand::GetK8sResources => {
            let request: K8sResourcesRequest = decode_payload(body)?;
            TunnelCommand::GetK8sResources {
                context: request.context,
                namespace: request.namespace,
                resource_type: request.resource_type,
                options: k8s_options(request.kubectl_path, request.kubeconfig_path),
                ssh: request.ssh,
            }
        }
        TunnelRpcCommand::GetK8sResourcePorts => {
            let request: K8sPortsRequest = decode_payload(body)?;
            TunnelCommand::GetK8sResourcePorts {
                context: request.context,
                namespace: request.namespace,
                resource_type: request.resource_type,
                resource_name: request.resource_name,
                options: k8s_options(request.kubectl_path, request.kubeconfig_path),
                ssh: request.ssh,
            }
        }
        TunnelRpcCommand::ValidateK8sPath => {
            let request: ValidateK8sPathRequest = decode_payload(body)?;
            TunnelCommand::ValidateK8sPath {
                path: request.path,
                kind: request.kind,
            }
        }
        TunnelRpcCommand::TestSsmConnection => {
            let request: TestSsmConnectionRequest = decode_payload(body)?;
            TunnelCommand::TestSsmConnection {
                target: request.target,
                profile: request.profile,
                region: request.region,
                host: request.host,
                port: request.port,
            }
        }
    })
}

fn k8s_options(
    kubectl_path: Option<String>,
    kubeconfig_path: Option<String>,
) -> crate::k8s_tunnel::K8sCommandOptions {
    crate::k8s_tunnel::K8sCommandOptions::new(kubectl_path, kubeconfig_path)
}

fn decode_optional_payload<T: for<'de> Deserialize<'de> + Default>(
    body: &[u8],
) -> Result<T, String> {
    if body.is_empty() {
        return Ok(T::default());
    }
    let value: Value = decode_payload(body)?;
    if value.is_null() {
        Ok(T::default())
    } else {
        serde_json::from_value(value).map_err(|error| format!("Invalid command payload: {error}"))
    }
}

fn decode_connection_command(
    command: ConnectionRpcCommand,
    session_id: Option<uuid::Uuid>,
    authorization: AuthorizationLevel,
    body: &[u8],
) -> Result<ConnectionCommand, String> {
    Ok(match command {
        ConnectionRpcCommand::SetSelectedDatabases => {
            let request: SetSelectedDatabasesRequest = decode_payload(body)?;
            ConnectionCommand::SetSelectedDatabases {
                connection_id: request.connection_id,
                databases: request.databases,
            }
        }
        ConnectionRpcCommand::GetConnectionById => {
            let request: IdRequest = decode_payload(body)?;
            ConnectionCommand::GetConnectionById { id: request.id }
        }
        ConnectionRpcCommand::GetConnectionsWithGroups => {
            decode_empty_payload(body)?;
            ConnectionCommand::GetConnectionsWithGroups
        }
        ConnectionRpcCommand::SaveConnection => {
            let request: SaveConnectionRequest = decode_payload(body)?;
            ConnectionCommand::SaveConnection {
                name: request.name,
                params: request.params,
                plugin_secret_changes: request.plugin_secret_changes,
                detect_json_in_text_columns: request.detect_json_in_text_columns,
                environment: request.environment,
            }
        }
        ConnectionRpcCommand::UpdateConnection => {
            let request: UpdateConnectionRequest = decode_payload(body)?;
            ConnectionCommand::UpdateConnection {
                id: request.id,
                expected_connection: request.expected_connection,
                name: request.name,
                params: request.params,
                plugin_secret_changes: request.plugin_secret_changes,
                detect_json_in_text_columns: request.detect_json_in_text_columns,
                environment: request.environment,
            }
        }
        ConnectionRpcCommand::DeleteConnection => {
            let request: IdRequest = decode_payload(body)?;
            ConnectionCommand::DeleteConnection { id: request.id }
        }
        ConnectionRpcCommand::DuplicateConnection => {
            let request: IdRequest = decode_payload(body)?;
            ConnectionCommand::DuplicateConnection {
                id: request.id,
                allow_approval_override: authorization.permits(AuthorizationLevel::LocalAdmin),
            }
        }
        ConnectionRpcCommand::SetConnectionAppearance => {
            let request: AppearanceRequest = decode_payload(body)?;
            ConnectionCommand::SetConnectionAppearance {
                id: request.id,
                appearance: request.appearance,
            }
        }
        ConnectionRpcCommand::SaveConnectionIcon => {
            let request: SaveIconRequest = decode_payload(body)?;
            ConnectionCommand::SaveConnectionIcon {
                connection_id: request.connection_id,
                upload_token: request.upload_token,
                session_id: session_id
                    .ok_or_else(|| "An authenticated upload session is required".to_string())?,
            }
        }
        ConnectionRpcCommand::DeleteConnectionIcon => {
            let request: DeleteIconRequest = decode_payload(body)?;
            ConnectionCommand::DeleteConnectionIcon {
                relative_path: request.relative_path,
            }
        }
        ConnectionRpcCommand::GetConnectionGroups => {
            decode_empty_payload(body)?;
            ConnectionCommand::GetConnectionGroups
        }
        ConnectionRpcCommand::CreateConnectionGroup => {
            let request: CreateGroupRequest = decode_payload(body)?;
            ConnectionCommand::CreateConnectionGroup {
                name: request.name,
                parent_id: request.parent_id,
            }
        }
        ConnectionRpcCommand::CreateGroupPath => {
            let request: CreateGroupPathRequest = decode_payload(body)?;
            ConnectionCommand::CreateGroupPath {
                path: request.path,
                parent_id: request.parent_id,
            }
        }
        ConnectionRpcCommand::UpdateConnectionGroup => {
            let request: UpdateGroupRequest = decode_payload(body)?;
            ConnectionCommand::UpdateConnectionGroup {
                id: request.id,
                name: request.name,
                collapsed: request.collapsed,
                sort_order: request.sort_order,
            }
        }
        ConnectionRpcCommand::MoveGroupToParent => {
            let request: MoveGroupRequest = decode_payload(body)?;
            ConnectionCommand::MoveGroupToParent {
                id: request.id,
                parent_id: request.parent_id,
            }
        }
        ConnectionRpcCommand::DeleteConnectionGroup => {
            let request: IdRequest = decode_payload(body)?;
            ConnectionCommand::DeleteConnectionGroup { id: request.id }
        }
        ConnectionRpcCommand::MoveConnectionToGroup => {
            let request: MoveConnectionRequest = decode_payload(body)?;
            ConnectionCommand::MoveConnectionToGroup {
                connection_id: request.connection_id,
                group_id: request.group_id,
                sort_order: request.sort_order,
            }
        }
        ConnectionRpcCommand::ReorderGroups => {
            let request: ReorderGroupsRequest = decode_payload(body)?;
            ConnectionCommand::ReorderGroups {
                group_orders: request.group_orders,
            }
        }
        ConnectionRpcCommand::ReorderConnectionsInGroup => {
            let request: ReorderConnectionsRequest = decode_payload(body)?;
            ConnectionCommand::ReorderConnectionsInGroup {
                connection_orders: request.connection_orders,
            }
        }
        ConnectionRpcCommand::ListConnectionTags => {
            decode_empty_payload(body)?;
            ConnectionCommand::ListConnectionTags
        }
        ConnectionRpcCommand::CreateConnectionTag => {
            let request: CreateTagRequest = decode_payload(body)?;
            ConnectionCommand::CreateConnectionTag {
                name: request.name,
                color: request.color,
            }
        }
        ConnectionRpcCommand::UpdateConnectionTag => {
            let request: TagMutationRequest = decode_payload(body)?;
            ConnectionCommand::UpdateConnectionTag {
                id: request.id,
                name: request.name,
                color: request.color,
            }
        }
        ConnectionRpcCommand::DeleteConnectionTag => {
            let request: IdRequest = decode_payload(body)?;
            ConnectionCommand::DeleteConnectionTag { id: request.id }
        }
        ConnectionRpcCommand::SetConnectionTags => {
            let request: SetTagsRequest = decode_payload(body)?;
            ConnectionCommand::SetConnectionTags {
                connection_id: request.connection_id,
                tag_ids: request.tag_ids,
            }
        }
        ConnectionRpcCommand::ListCredentialProfiles => {
            decode_empty_payload(body)?;
            ConnectionCommand::ListCredentialProfiles
        }
        ConnectionRpcCommand::CreateCredentialProfile => {
            let request: CreateCredentialProfileRequest = decode_payload(body)?;
            ConnectionCommand::CreateCredentialProfile {
                name: request.name,
                username: request.username,
                password: request.password,
            }
        }
        ConnectionRpcCommand::UpdateCredentialProfile => {
            let request: UpdateCredentialProfileRequest = decode_payload(body)?;
            ConnectionCommand::UpdateCredentialProfile {
                id: request.id,
                name: request.name,
                username: request.username,
                password: request.password,
            }
        }
        ConnectionRpcCommand::DeleteCredentialProfile => {
            let request: IdRequest = decode_payload(body)?;
            ConnectionCommand::DeleteCredentialProfile { id: request.id }
        }
        ConnectionRpcCommand::GetRegisteredDrivers => {
            decode_empty_payload(body)?;
            ConnectionCommand::GetRegisteredDrivers
        }
        ConnectionRpcCommand::GetDriverManifest => {
            let request: DriverManifestRequest = decode_payload(body)?;
            ConnectionCommand::GetDriverManifest {
                driver_id: request.driver_id,
            }
        }
        ConnectionRpcCommand::GetActiveConnections => {
            decode_empty_payload(body)?;
            ConnectionCommand::GetActiveConnections
        }
        ConnectionRpcCommand::RegisterActiveConnection => {
            let request: ConnectionIdRequest = decode_payload(body)?;
            ConnectionCommand::RegisterActiveConnection {
                connection_id: request.connection_id,
            }
        }
        ConnectionRpcCommand::DisconnectConnection => {
            let request: ConnectionIdRequest = decode_payload(body)?;
            ConnectionCommand::DisconnectConnection {
                connection_id: request.connection_id,
            }
        }
        ConnectionRpcCommand::TestConnection => {
            let request: TestRequest = decode_payload(body)?;
            ConnectionCommand::TestConnection {
                request: request.request,
            }
        }
        ConnectionRpcCommand::ListDatabases => {
            let request: TestRequest = decode_payload(body)?;
            ConnectionCommand::ListDatabases {
                request: request.request,
            }
        }
        ConnectionRpcCommand::OpenSavedConnection => {
            let request: ConnectionIdRequest = decode_payload(body)?;
            ConnectionCommand::OpenSavedConnection {
                connection_id: request.connection_id,
            }
        }
        ConnectionRpcCommand::RespondIamMfaPrompt => {
            let request: IamMfaResponseRequest = decode_payload(body)?;
            ConnectionCommand::RespondIamMfaPrompt {
                id: request.id,
                code: request.code,
            }
        }
    })
}

impl Drop for CancellationRegistration {
    fn drop(&mut self) {
        self.active
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .remove(&self.id);
    }
}

fn decode_empty_payload(body: &[u8]) -> Result<(), String> {
    if body.is_empty() {
        return Ok(());
    }
    let value: Value = decode_payload(body)?;
    if value.is_null() || value.as_object().is_some_and(|object| object.is_empty()) {
        Ok(())
    } else {
        Err("This command does not accept a payload".to_string())
    }
}

fn decode_payload<T: for<'de> Deserialize<'de>>(body: &[u8]) -> Result<T, String> {
    serde_json::from_slice(body).map_err(|error| format!("Invalid command payload: {error}"))
}

/// Deadline of a request that does not ask for one.
fn default_deadline(command: RpcCommand) -> Duration {
    match command {
        RpcCommand::Ai(
            AiRpcCommand::GenerateQuery
            | AiRpcCommand::ExplainQuery
            | AiRpcCommand::AnalyzeExplainPlan
            | AiRpcCommand::AnalyzeCrashReport
            | AiRpcCommand::GenerateCellName
            | AiRpcCommand::GenerateTabRename
            | AiRpcCommand::SuggestTableName
            | AiRpcCommand::UndoWrite,
        ) => AI_REPLY_DEADLINE,
        _ => DEFAULT_DEADLINE,
    }
}

fn request_deadline(headers: &HeaderMap, command: RpcCommand) -> Result<Duration, String> {
    let Some(value) = headers.get(RPC_DEADLINE_HEADER_NAME) else {
        return Ok(default_deadline(command));
    };
    let milliseconds = value
        .to_str()
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .filter(|value| *value > 0)
        .ok_or_else(|| "The RPC deadline must be a positive number of milliseconds".to_string())?;
    let deadline = Duration::from_millis(milliseconds);
    if deadline > MAX_DEADLINE {
        return Err(format!(
            "The RPC deadline cannot exceed {} milliseconds",
            MAX_DEADLINE.as_millis()
        ));
    }
    Ok(deadline)
}

fn window_id(headers: &HeaderMap) -> String {
    let Some(value) = headers.get(RPC_WINDOW_HEADER_NAME) else {
        return "session".to_string();
    };
    let Ok(value) = value.to_str() else {
        return "session".to_string();
    };
    if value.is_empty()
        || value.len() > 80
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return "session".to_string();
    }
    value.to_string()
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WriteUnlockGrantRequest {
    connection_id: String,
    minutes: u64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WriteUnlockLockRequest {
    connection_id: String,
    rollback: bool,
}

fn decode_write_unlock(
    command: WriteUnlockRpcCommand,
    body: &[u8],
) -> Result<(String, crate::application::read_only::WriteUnlockCommand), String> {
    match command {
        WriteUnlockRpcCommand::Grant => {
            let request: WriteUnlockGrantRequest = decode_payload(body)?;
            Ok((
                request.connection_id,
                crate::application::read_only::WriteUnlockCommand::Grant {
                    minutes: request.minutes,
                },
            ))
        }
        WriteUnlockRpcCommand::Lock => {
            let request: WriteUnlockLockRequest = decode_payload(body)?;
            Ok((
                request.connection_id,
                crate::application::read_only::WriteUnlockCommand::Lock {
                    rollback: request.rollback,
                },
            ))
        }
        WriteUnlockRpcCommand::Status => {
            let request: ConnectionIdRequest = decode_payload(body)?;
            Ok((
                request.connection_id,
                crate::application::read_only::WriteUnlockCommand::Status,
            ))
        }
    }
}

fn cancellation_id(headers: &HeaderMap) -> Result<Option<String>, String> {
    let Some(value) = headers.get(RPC_CANCELLATION_HEADER_NAME) else {
        return Ok(None);
    };
    let value = value
        .to_str()
        .map_err(|_| "The cancellation identifier is not valid text".to_string())?;
    if value.is_empty()
        || value.len() > MAX_CANCELLATION_ID_LENGTH
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b':'))
    {
        return Err("The cancellation identifier has an invalid format".to_string());
    }
    Ok(Some(value.to_string()))
}

fn validate_query_request_id(request_id: &str) -> Result<(), String> {
    if request_id.is_empty()
        || request_id.len() > MAX_CANCELLATION_ID_LENGTH
        || !request_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b':'))
    {
        return Err("The query request identifier has an invalid format".to_string());
    }
    Ok(())
}

fn has_json_content_type(headers: &HeaderMap) -> bool {
    headers
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| {
            value
                .split(';')
                .next()
                .is_some_and(|mime| mime.trim().eq_ignore_ascii_case("application/json"))
        })
}

fn success(data: Value) -> Response {
    (
        StatusCode::OK,
        [(CACHE_CONTROL, "no-store")],
        Json(RpcSuccess { ok: true, data }),
    )
        .into_response()
}

/// The envelope every managed-mode denial uses, including the upload endpoints.
pub(crate) fn managed_denial(denial: PolicyDenial, request_id: String) -> Response {
    failure(
        StatusCode::FORBIDDEN,
        denial.code(),
        "This connection is managed by an administrator and cannot be changed here".to_string(),
        Some(serde_json::json!({ "action": denial.action.as_str() })),
        request_id,
    )
}

pub(crate) fn tenant_denial(request_id: String) -> Response {
    failure(
        StatusCode::FORBIDDEN,
        TENANT_ACCESS_DENIED,
        "Access to this resource is not granted for the current user and tenant".to_string(),
        None,
        request_id,
    )
}

fn failure(
    status: StatusCode,
    code: &'static str,
    message: String,
    details: Option<Value>,
    request_id: String,
) -> Response {
    (
        status,
        [(CACHE_CONTROL, "no-store")],
        Json(RpcFailure {
            ok: false,
            error: RpcError {
                code,
                message,
                details,
                request_id,
            },
        }),
    )
        .into_response()
}

#[cfg(test)]
#[path = "rpc_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "rpc_managed_tests.rs"]
mod managed_tests;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateSavedQueryFolderRequest {
    connection_id: String,
    name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RenameSavedQueryFolderRequest {
    connection_id: String,
    id: String,
    name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RestoreSavedQueryVersionRequest {
    connection_id: String,
    id: String,
    version_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MoveSavedQueryRequest {
    connection_id: String,
    id: String,
    folder_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ColumnStatsRpcRequest {
    connection_id: String,
    request: crate::models::ColumnStatsRequest,
    database: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DropTableSqlRequest {
    connection_id: String,
    table: String,
    schema: Option<String>,
    database: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TableQueryTemplateRequest {
    connection_id: String,
    request: crate::models::TableQueryTemplateRequest,
    database: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DriverTypesRequest {
    driver: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MapInferredTypesRequest {
    driver: String,
    kinds: Vec<String>,
    connection_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ClipboardImportRpcRequest {
    req: crate::clipboard_import::ClipboardImportRequest,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PreviewXlsxImportRpcRequest {
    upload_token: String,
    sheet_name: Option<String>,
    has_header_row: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ExecuteXlsxImportRpcRequest {
    upload_token: String,
    req: crate::application::xlsx_import::ExecuteXlsxImportRequest,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SetSelectedDatabasesRequest {
    connection_id: String,
    databases: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LogFrontendEventRequest {
    level: String,
    message: String,
}
