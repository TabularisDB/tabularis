import type {PluginAccountRequest} from '@/types/pluginAccount';
import type {DatabaseBackupStatus} from '@/types/databaseBackup';
import type {DebugCommand, DebugResponse} from '@/types/routineDebug';
import type {ChatGptModel, ChatGptSession} from '@/types/chatgpt';
import type {TableQueryTemplateRequest} from '@/utils/tableQueryTemplates';
import type {DataTypeRegistry} from '@/types/dataTypes';
import type {
    ConnectionAppearance,
    ConnectionGroup,
    ConnectionsFile,
    RoutineInfo,
    SavedConnection,
    TableInfo,
    TriggerInfo,
    ViewInfo,
} from '@/contexts/DatabaseContext';
import type {
    InstalledPluginInfo,
    DatabaseSqlCapabilities,
    PluginLoadError,
    PluginManifest,
    PluginReadme,
    RegistryPluginWithStatus,
    ConnectionMetadata,
    PluginRuntimeWarning,
} from '@/types/plugins';
import type {ConnectionTag} from '@/types/tags';
import type {ExplainQueryOutput} from '@tabularis/explain';
import type {TabTransactionStateEvent} from './events';
import type {
    BatchStatementResult,
    EditorPreferences,
    QueryResult,
    TableColumn,
    TableSchema,
} from '@/types/editor';
import type {EditorRequest} from '@/types/editorRequests';
import type {ForeignKey, Index} from '@/types/schema';
import type {MonacoThemeDefinition, Theme} from '@/types/theme';
import type {Settings} from '@/contexts/SettingsContext';
import type {SavedQuery, SavedQueryFolder, SavedQueryVersion} from '@/contexts/SavedQueriesContext';
import type {ColumnStatsRequest, PluginColumnStats} from '@/utils/columnStats';
import type {
    QueryHistoryEntry,
    QueryHistoryInsightsRequest,
    QueryHistoryInsightsResponse,
    QueryHistoryResponse,
} from '@/types/queryHistory';
import type {SchemaNoteTarget, SchemaNotesState} from '@/types/schemaNotes';
import type {UserOverrides} from '@/utils/keybindings';
import type {K8sResourceType} from '@/utils/k8sResourceTypes';
import type {NotebookMetadata} from '@/types/notebook';
import type {
    AiActivityEvent,
    AiEventFilter,
    AiExplainRequest,
    AiGenerateRequest,
    AiInlineRequest,
    AiKeyStatus,
    AiNameRequest,
    AiNotebookExport,
    AiProviderModels,
    AiSessionSummary,
    AiTableNameRequest,
    AiUndoOutcome,
    ApprovalDecisionPayload,
    PendingApproval,
} from '@/types/ai';
import type {ImportPreview, ImportResolution, ImportSourceInfo} from '@/types/connectionImport';
import type {
    LinkedDirectoryListing,
    LinkedFileContent,
    LinkedFileSaved,
    LinkedFolder,
    LinkedFolderSearchResult,
    LinkedFolderStatus,
} from '@/types/linkedFolders';
import type {RequestId} from './errors';
import type {
    LinkedGitStatus,
    LinkedGitReview,
    LinkedGitReviewedFile,
    LinkedGitCommit,
} from '@/types/linkedFolderGit';
import type {
    LogEntry,
    LogSettings,
    ProcessInfo,
    SystemStats,
    TabularisChildProcess,
} from '@/types/operations';
import type {McpClientStatus} from '@/types/mcp';
import type {McpApprovalMode} from '@/types/ai';
import type {
    LocalThemePreview,
    NativeThemeCatalog,
    NativeThemeContribution,
    ThemeCommit,
} from '@/types/themeCatalog';
import type {ThemeRegistryPlugin, ThemeRegistrySnapshot} from '@/utils/themeDiscovery';
import type {StorageLocationInfo, StorageLocationInspection} from '@/utils/storageLocation';
import type {TeamShareStatus} from '@/utils/teamShare';

export type AuthorizationLevel = 'session' | 'database' | 'sensitive' | 'local-admin';

export interface CommandDefinition<Request, Response, Authorization extends AuthorizationLevel> {
    readonly request: Request;
    readonly response: Response;
    readonly authorization: Authorization;
}

export interface ServerPathEntry {
    readonly name: string;
    readonly path: string;
    readonly kind: 'file' | 'directory';
}

export interface ServerDirectoryListing {
    readonly path: string | null;
    readonly parent: string | null;
    readonly entries: readonly ServerPathEntry[];
}

export interface ListServerDirectoryRequest {
    readonly path?: string;
}

export interface ResolveServerSaveTargetRequest {
    readonly directory: string;
    readonly fileName: string;
}

export interface ServerSaveTarget {
    readonly path: string;
}

export interface SqlitePathRequest {
    readonly path: string;
}

export interface OpenDataFileRequest {
    /** Desktop-only source path. */
    filePath?: string;
    /** Browser-only opaque upload token. */
    uploadToken?: string;
    /** Name for the workspace connection when this call creates it. */
    workspaceName: string;
}

/** A data file exposed as a table of the data file workspace connection. */
export interface OpenedDataFile {
    connectionId: string;
    /** Id of the driver behind the workspace connection. */
    driver: string;
    table: string;
    format: string;
}

/**
 * A local theme archive. Desktop sends a host path from the native dialog;
 * browsers send either an upload token (purpose {@link THEME_PACKAGE_UPLOAD_PURPOSE})
 * or a server path chosen with the server file browser.
 */
export type LocalThemeArchiveRequest =
    | {readonly path: string; readonly uploadToken?: never}
    | {readonly uploadToken: string; readonly path?: never};

/** Upload purpose the server expects for local theme archives. */
export const THEME_PACKAGE_UPLOAD_PURPOSE = 'theme-package';

export interface ThemePackageRequest {
    readonly registryKey: string;
    readonly packageName: string;
}

/** Values stored in the shared UI state database, keyed by UI state key. */
export type UiStateEntries = Readonly<Record<string, unknown>>;

/**
 * The value a conditional `set_ui_state` expects to replace, compared as JSON;
 * `null` expects the key to have no value. Wrapped so that "expect no value"
 * differs from leaving the expectation out.
 */
export interface UiStateExpectation {
    readonly value: unknown;
}

/**
 * Answer to a conditional `set_ui_state`. On a conflict nothing was written and
 * `current` is the stored value (`null` when there is none).
 */
export type UiStateSetOutcome =
    {readonly applied: true} | {readonly applied: false; readonly current: unknown};

export interface ConnectionParameters {
    read_only?: boolean;
    /** Omit to preserve the current override on edit; send null to inherit. */
    mcp_approval_mode?: McpApprovalMode | null;
    mcp_skip_read_only_transaction?: boolean;
    driver: string;
    database: string | string[];
    default_database?: string;
    host?: string;
    port?: number;
    username?: string;
    password?: string;
    connection_uri?: string;
    connection_uri_in_keychain?: boolean;
    ssl_mode?: string;
    ssl_ca?: string;
    ssl_cert?: string;
    ssl_key?: string;
    enable_cleartext_plugin?: boolean;
    pipes_as_concat?: boolean;
    use_iam_auth?: boolean;
    iam_auto_generate_token?: boolean;
    iam_aws_profile?: string;
    iam_aws_region?: string;
    iam_prompt_mfa?: boolean;
    credential_profile_id?: string;
    ssh_enabled?: boolean;
    ssh_connection_id?: string;
    ssh_host?: string;
    ssh_port?: number;
    ssh_user?: string;
    ssh_password?: string;
    ssh_key_file?: string;
    ssh_key_passphrase?: string;
    ssh_allow_passphrase_prompt?: boolean;
    /** Docker container on the SSH host to forward to instead of host:port. */
    docker_container?: string;
    docker_compose_project?: string;
    docker_compose_service?: string;
    docker_network?: string;
    docker_relay?: 'exec' | 'run';
    save_in_keychain?: boolean;
    k8s_enabled?: boolean;
    k8s_connection_id?: string;
    k8s_context?: string;
    k8s_namespace?: string;
    k8s_resource_type?: string;
    k8s_resource_name?: string;
    k8s_port?: number;
    k8s_kubectl_path?: string;
    k8s_kubeconfig_path?: string;
    k8s_ssh_mode?: K8sSshMode;
    startup_script?: string;
    extra?: Record<string, string>;
    connection_id?: string;
}

/** Per-field plugin secret mutations: a string sets, null clears, a missing key keeps. */
export type PluginSecretChanges = Record<string, string | null>;

export interface TestConnectionRequest {
    params: ConnectionParameters;
    connection_id?: string;
    progress_id?: string;
    plugin_secret_changes?: PluginSecretChanges;
}

export interface SshConnection {
    id: string;
    name: string;
    host: string;
    port: number;
    user: string;
    auth_type?: 'password' | 'ssh_key';
    password?: string;
    key_file?: string;
    key_passphrase?: string;
    allow_passphrase_prompt?: boolean;
    save_in_keychain?: boolean;
    jump_host_id?: string;
}

export type SshConnectionInput = Partial<Omit<SshConnection, 'id' | 'name'>>;

export interface CredentialProfile {
    id: string;
    name: string;
    username: string;
}

/** A running container on an SSH host, offered as a Docker tunnel target. */
export interface DockerContainerInfo {
    name: string;
    image: string;
    compose_project: string | null;
    compose_service: string | null;
    /** TCP ports the container exposes, as seen inside the container. */
    ports: number[];
    networks: string[];
}

export interface SshTestRequest extends Partial<SshConnection> {
    connection_id?: string;
    db_connection_id?: string;
    progress_id?: string;
}

export interface K8sConnection {
    id: string;
    name: string;
    context: string;
    namespace: string;
    resource_type: K8sResourceType;
    resource_name: string;
    port: number;
    kubectl_path?: string;
    kubeconfig_path?: string;
}

export interface K8sConnectionInput {
    name: string;
    context: string;
    namespace: string;
    resource_type: string;
    resource_name: string;
    port: number;
    kubectl_path?: string;
    kubeconfig_path?: string;
}

/** Where kubectl runs for a Kubernetes route that goes through SSH. */
export type K8sSshMode = 'remote' | 'proxy';

/** Kubernetes discovery through an SSH login: kubectl on the SSH host, or here through its SOCKS5 proxy. */
export interface K8sSshRoute {
    mode: K8sSshMode;
    ssh: SshTestRequest;
}

export interface K8sCommandOptions {
    kubectl_path?: string;
    kubeconfig_path?: string;
    ssh?: K8sSshRoute;
}

export interface K8sCommandRequest {
    kubectlPath?: string;
    kubeconfigPath?: string;
    ssh?: K8sSshRoute;
}

export interface SaveConnectionRequest {
    name: string;
    params: ConnectionParameters;
    pluginSecretChanges?: PluginSecretChanges;
    detectJsonInTextColumns?: boolean | null;
    environment?: string | null;
}

export interface UpdateConnectionRequest extends SaveConnectionRequest {
    id: string;
    /** Redacted snapshot from the list when recovering a missing password. */
    expectedConnection?: SavedConnection;
}

interface ConnectionIdRequest {
    connectionId: string;
}

export interface WriteUnlockStatus {
    active: boolean;
    held_for_transaction: boolean;
    remaining_seconds: number;
}

interface NotebookTargetRequest extends ConnectionIdRequest {
    notebookId: string;
}

interface NotebookContentRequest extends NotebookTargetRequest {
    content: string;
}

interface MetadataRequest extends ConnectionIdRequest {
    database?: string;
    schema?: string;
}

interface TableMetadataRequest extends MetadataRequest {
    tableName: string;
}

interface ViewMetadataRequest extends MetadataRequest {
    viewName: string;
}

export interface ExecuteQueryRequest extends MetadataRequest {
    /** Accept only a single read and run it with the driver's read-only protection. */
    readOnly?: boolean;
    sessionId?: string;
    /** Run in the tab session's transaction instead of committing each statement. */
    manualCommit?: boolean;
    query: string;
    limit?: number;
    page?: number;
}

export interface ExecutePluginReadOnlyQueryRequest extends MetadataRequest {
    query: string;
}

export interface ExecuteQueryBatchRequest extends MetadataRequest {
    sessionId?: string;
    /** Run in the tab session's transaction instead of committing each statement. */
    manualCommit?: boolean;
    queries: string[];
    limit?: number;
    page?: number;
    batchId?: string;
}

export interface ExecuteTransactionalBatchRequest extends MetadataRequest {
    queries: string[];
    batchId?: string;
    queryRequestId?: string;
}

export interface TransactionalBatchResult {
    completedBatches: number;
    totalBatches: number;
    cancelled: boolean;
    rollbackError?: string | null;
    affectedRows?: number | null;
}

export interface ExplainQueryRequest extends MetadataRequest {
    query: string;
    analyze: boolean;
}

export interface PreviewDmlChangesRequest extends MetadataRequest {
    sql: string;
    limit?: number;
}

export interface DmlPreview {
    kind: 'update' | 'delete';
    target: string;
    sourceSql: string;
    connectionId: string;
    schema: string | null;
    database: string | null;
    previewSql: string;
    assignedColumns: string[];
    hasFilter: boolean;
    limit: number;
    /** Exact number of rows the statement targets, from the same snapshot as `result`. */
    matchedRows: number;
    truncated: boolean;
    /** When the count and the rows were read, in UTC. */
    computedAt: string;
    triggers: number;
    rules: number;
    /** Row-level security applies, so the statement can affect a different number of rows. */
    rowSecurity: boolean;
    result: QueryResult;
}

export interface PreviewPendingApprovalRequest {
    approvalId: string;
    /** The reviewer's text, when it differs from the requested one. */
    editedQuery?: string;
}

export interface PreviewDeleteImpactRequest extends MetadataRequest {
    table: string;
    /** The identity of each row to delete, as `delete_record` gets it. */
    rows: Record<string, unknown>[];
    /** Check even when there are more rows than `rowCap`. */
    force?: boolean;
}

export type DeleteImpactAction = 'cascade' | 'setNull' | 'setDefault' | 'block' | 'unknown';

export interface DeleteImpactEntry {
    table: string;
    schema: string | null;
    constraint: string;
    columns: string[];
    /** The table whose deleted rows these rows reference. */
    via: string;
    depth: number;
    action: DeleteImpactAction;
    rows: number;
    /** The cascade reached a table already on its path and was not followed further. */
    cycle: boolean;
}

export interface DeleteImpact {
    status: 'checked' | 'unsupported' | 'tooManyRows' | 'timedOut';
    entries: DeleteImpactEntry[];
    blocked: boolean;
    limitReached: boolean;
    /** The foreign keys of some schemas could not be read: references from there are missing. */
    incomplete: boolean;
    maxDepth: number;
    rowCap: number;
    timeoutSecs: number;
}

export interface CancelQueryRequest extends ConnectionIdRequest {
    queryRequestId?: RequestId;
}

export interface RecordLocator extends MetadataRequest {
    table: string;
    database?: string;
}

export interface RecordIdentityRequest extends RecordLocator {
    pkMap: Record<string, unknown>;
}

export interface BlobColumnRequest extends RecordIdentityRequest {
    colName: string;
}

export interface ColumnDefinition {
    name: string;
    data_type: string;
    is_nullable: boolean;
    is_pk: boolean;
    is_auto_increment: boolean;
    default_value: string | null;
}

export interface RoutineParameterInfo {
    name: string;
    data_type: string;
    mode: string;
    ordinal_position: number;
}

export interface RoutineCallArg {
    name: string;
    mode: string;
    value: string | null;
    is_raw: boolean;
}

export interface DbUserInfo {
    user: string;
    host: string;
    locked: boolean;
    can_login?: boolean;
    is_superuser?: boolean;
}

export interface ServerSession {
    id: string;
    user: string;
    host: string | null;
    database: string | null;
    command: string | null;
    state: string | null;
    duration_ms: number | null;
    query: string | null;
    is_current: boolean;
}

export type BlockingWaitsStatus =
    'available' | 'unsupported' | 'insufficient_privileges' | 'unavailable';

export interface ServerSessionWait {
    waiting_session_id: string;
    blocking_session_id: string;
}

export interface ServerSessionWaitsResult {
    status: BlockingWaitsStatus;
    waits: ServerSessionWait[];
    message?: string | null;
}

export interface DbPrivilegeCatalog {
    database: string[];
    global: string[];
    table: string[];
    schema?: string[];
    supports_host?: boolean;
}

export interface DbUserGrantSet {
    database: string | null;
    schema?: string | null;
    table: string | null;
    privileges: string[];
}

interface RoutineTargetRequest extends MetadataRequest {
    identityArgs?: string;
    routineName: string;
    routineType: string;
}

interface TriggerTargetRequest extends MetadataRequest {
    triggerName: string;
    tableName: string;
}

interface DbUserTargetRequest extends ConnectionIdRequest {
    user: string;
    host: string;
}

export type BlobFetchResponse =
    | {
          kind: 'inline';
          wireValue: string;
      }
    | {
          kind: 'download';
          token: string;
          size: number;
          mimeType: string;
      };

export type ConnectionExportMode = 'encrypted' | 'noSecrets' | 'plaintext';

export type GeneratedFile =
    | {
          kind: 'inline';
          fileName: string;
          mimeType: string;
          contents: string;
      }
    | {
          kind: 'download';
          fileName: string;
          mimeType: string;
          token: string;
          size: number;
      };

export type ConnectionImportFile =
    {kind: 'serverPath'; path: string} | {kind: 'upload'; token: string};

export type TabularisImportPreviewResult =
    {kind: 'passwordRequired'} | {kind: 'preview'; preview: ImportPreview};

export interface BackupStatus {
    passwordSet: boolean;
    targetPasswordSet: boolean;
    lastBackupAt: string | null;
    targetKind: 'serverDirectory' | 'webdav';
    targetDisplay: string | null;
}

export interface BackupRunResult {
    serverLocation: string;
    targetKind: 'serverDirectory' | 'webdav';
    download: GeneratedFile | null;
}

export interface DumpOptions {
    /** `"sql"` (default) or the plugin's `native_backup.format` id. */
    format?: string;
    structure: boolean;
    data: boolean;
    tables?: string[] | null;
}

export interface DatabaseDumpRequest extends ConnectionIdRequest {
    options: DumpOptions;
    schema?: string;
    database?: string;
    /** Desktop-only save path. Browser requests omit this and receive a download. */
    filePath?: string;
}

export interface DatabaseImportRequest extends ConnectionIdRequest {
    createDatabase?: boolean;
    schema?: string;
    database?: string;
    /** Desktop-only source path. */
    filePath?: string;
    /** Browser-only opaque upload token. */
    uploadToken?: string;
}

export type TableTransferConflictMode = 'fail' | 'skip';

export interface TableTransferColumnMapping {
    sourceColumn: string;
    /** `null` skips the source column explicitly. */
    targetColumn: string | null;
}

export interface TableTransferSelection {
    sourceTable: string;
    targetTable: string;
    /** Omitted columns are matched to the target by name. */
    columns?: TableTransferColumnMapping[];
}

/** How text is compared; the other types always compare by value. */
export interface CompareOptions {
    ignoreCase: boolean;
    trimWhitespace: boolean;
    emptyEqualsNull: boolean;
}

/** The source is the reference, the target is what a script changes. */
export interface DataCompareRequest {
    sourceConnectionId: string;
    sourceDatabase?: string;
    sourceSchema?: string;
    sourceTable: string;
    sourceFilter?: string;
    targetConnectionId: string;
    targetDatabase?: string;
    targetSchema?: string;
    targetTable: string;
    targetFilter?: string;
    /** Source names. Empty: the suggested key. */
    keyColumns?: string[];
    ignoredColumns?: string[];
    options?: CompareOptions;
    compareId?: string;
}

export interface CompareIssue {
    code: string;
    column?: string;
}

export interface ComparedColumn {
    sourceName: string;
    targetName: string;
    sourceType: string;
    targetType: string;
    isKey: boolean;
    ignored: boolean;
    canBeKey: boolean;
}

export type CompareScriptSupport =
    | 'available'
    | 'readOnlyConnection'
    | 'readOnlyDriver'
    | 'unsupportedDialect'
    /** Of a result only: rows may have been matched wrongly. */
    | 'uncertainKey';

export interface DataComparePlan {
    columns: ComparedColumn[];
    sourceOnly: string[];
    targetOnly: string[];
    generated: string[];
    /** Reasons not to start. */
    issues: CompareIssue[];
    warnings: CompareIssue[];
    script: CompareScriptSupport;
}

/** `insert`: only in the source. `update`: different. `delete`: only in the target. */
export type DiffKind = 'insert' | 'update' | 'delete';

export interface CompareCounts {
    sourceRows: number;
    targetRows: number;
    identical: number;
    insert: number;
    update: number;
    delete: number;
    nullKeys: number;
    duplicateKeys: number;
    outsideFilter: number;
    skipped: number;
}

export interface DataCompareResult {
    /** What every later request for the result has to name. */
    reference: DataCompareRef;
    status: 'completed' | 'cancelled';
    columns: ComparedColumn[];
    counts: CompareCounts;
    /** Differences kept for the grid and the script. */
    kept: number;
    /** Kept updates each column differs in, by position in `columns`. */
    changed: number[];
    duplicateSample: string[] | null;
    warnings: CompareIssue[];
    script: CompareScriptSupport;
    finishedAt: string;
    durationMs: number;
}

/** Names a finished comparison together with the connections and databases it read. */
export interface DataCompareRef {
    compareId: string;
    sourceConnectionId: string;
    sourceDatabase?: string;
    sourceSchema?: string;
    targetConnectionId: string;
    targetDatabase?: string;
    targetSchema?: string;
}

/** Every value is text: a number would lose digits in JavaScript. */
export interface CompareValue {
    text: string;
    /** Only the beginning of the value. */
    cut?: boolean;
}

export interface CompareRow {
    id: number;
    kind: DiffKind;
    source: (CompareValue | null)[] | null;
    target: (CompareValue | null)[] | null;
    /** Positions of the columns that differ. */
    changed: number[];
}

/** All rows of a kind but `except`, or none but `except`. */
export interface KindSelection {
    all: boolean;
    except: number[];
}

export type CompareSelection = Record<DiffKind, KindSelection>;

export interface CompareScriptRequest {
    compare: DataCompareRef;
    selection: CompareSelection;
    transaction: boolean;
    /** For a preview: `sql` stops after about this many bytes. */
    maxBytes?: number;
}

export interface CompareScript {
    sql: string;
    deletes: number;
    updates: number;
    inserts: number;
    /** Rows with a value the target's SQL can't write exactly, and deletes that would reach others. */
    leftOut: number;
    totalBytes: number;
    cut: boolean;
}

export interface TableTransferRequest {
    sourceConnectionId: string;
    sourceDatabase?: string;
    sourceSchema?: string;
    targetConnectionId: string;
    targetDatabase?: string;
    targetSchema?: string;
    tables: TableTransferSelection[];
    conflict?: TableTransferConflictMode;
    batchRows?: number;
    /** Required to run; identifies the job for progress events and cancellation. */
    transferId?: string;
}

export interface TableTransferCapabilities {
    pairs: Array<{source: string; target: string}>;
    writeModes: string[];
    conflictModes: TableTransferConflictMode[];
    maxBatchRows: number;
    defaultBatchRows: number;
}

export interface TableTransferIssue {
    code: string;
    column?: string;
}

export interface TableTransferColumnPlan {
    sourceColumn: string;
    sourceType: string;
    targetColumn: string | null;
    targetType: string | null;
    rule: 'exact' | 'checked' | null;
    skipped: boolean;
    issue: string | null;
}

export interface TableTransferTablePlan {
    sourceTable: string;
    targetTable: string;
    columns: TableTransferColumnPlan[];
    issues: TableTransferIssue[];
    blocking: boolean;
    estimatedRows: number | null;
}

export interface TableTransferPlan {
    tables: TableTransferTablePlan[];
    issues: TableTransferIssue[];
    blocking: boolean;
}

export type TableTransferStatus = 'completed' | 'failed' | 'cancelled' | 'notStarted' | 'running';

export interface TableTransferTableResult {
    sourceTable: string;
    targetTable: string;
    status: TableTransferStatus;
    rowsRead: number;
    rowsWritten: number;
    rowsSkipped: number;
    /** Rows of the batch that was rolled back when the table failed. */
    rowsFailed: number;
    error: string | null;
}

export interface TableTransferResult {
    transferId: string;
    status: TableTransferStatus;
    tables: TableTransferTableResult[];
}

export type TableSqlContent = 'structure_and_data' | 'structure_only';
export type TableSqlStructureSource = 'driver' | 'generated';
/** What "Import table from SQL" does when the table already exists. */
export type IfTableExists = 'fail' | 'drop_and_recreate' | 'append';

export interface TableExportOptions {
    table: string;
    content: TableSqlContent;
    schema?: string;
    database?: string;
}

export interface TableExportRequest extends ConnectionIdRequest {
    options: TableExportOptions;
    /** Desktop-only save path. Browser requests omit this and receive a download. */
    filePath?: string;
}

export interface TableExportResult {
    rows: number;
    bytes: number;
    structureSource: TableSqlStructureSource;
    /** The browser download; `null` when the desktop app wrote `filePath`. */
    file: GeneratedFile | null;
}

/** The metadata header of a table export file. */
export interface TableSqlHeader {
    formatVersion: number;
    tabularisVersion: string;
    driver: string;
    driverVersion: string | null;
    source: string;
    table: string;
    content: TableSqlContent;
    structureSource: TableSqlStructureSource;
    rows: number;
    exported: string;
}

export interface XlsxInferredColumn {
    name: string;
    sqlType: 'INTEGER' | 'REAL' | 'BOOLEAN' | 'DATE' | 'DATETIME' | 'TEXT' | 'JSON';
    nullable: boolean;
    sampleValues: string[];
    confidence: 'high' | 'low';
}

export interface XlsxPreviewResult {
    sheets: string[];
    selectedSheet: string;
    headers: string[];
    rows: string[][];
    inferredColumns: XlsxInferredColumn[];
    rowCount: number;
    hasHeaderRow: boolean;
    warnings: string[];
}

export type XlsxImportSourceRequest =
    {filePath: string; uploadToken?: never} | {uploadToken: string; filePath?: never};

export type PreviewXlsxImportRequest = XlsxImportSourceRequest & {
    sheetName?: string;
    hasHeaderRow?: boolean;
};

export type ExecuteXlsxImportRequest = XlsxImportSourceRequest & {
    req: {
        connection_id: string;
        table_name: string;
        schema: string | null;
        sheet_name: string;
        has_header_row: boolean;
        column_indices: number[];
        columns: ColumnDefinition[];
        create_table: boolean;
        if_exists: 'fail' | 'append' | 'replace';
        add_columns?: ColumnDefinition[];
        /** Same as `execute_clipboard_import`; `insert` when omitted. */
        row_mode?: 'insert' | 'update' | 'upsert' | 'skip';
        key_columns?: string[];
    };
};

export interface TableImportFileRequest extends ConnectionIdRequest {
    /** Desktop-only source path. */
    filePath?: string;
    /** Browser-only opaque upload token. */
    uploadToken?: string;
}

export interface TableImportPreview {
    header: TableSqlHeader;
    structure: string;
    structureTruncated: boolean;
    /** Why this connection can't import the file, or `null` when it can. */
    problem: string | null;
}

export interface TableImportOptions {
    ifExists: IfTableExists;
    schema?: string;
    database?: string;
}

export interface TableImportRequest extends TableImportFileRequest {
    options: TableImportOptions;
}

export interface TableImportResult {
    table: string;
    statements: number;
    rows: number;
}

export interface QueryExportRequest extends ConnectionIdRequest {
    sessionId?: string;
    query: string;
    format: 'csv' | 'json' | 'ndjson' | 'markdown' | 'html' | 'xlsx';
    csvDelimiter?: string;
    database?: string;
    /** Desktop-only save path. Browser requests omit this and receive a download. */
    filePath?: string;
}

/** Rows the client already holds (the grid's loaded rows), written as an Excel workbook. */
export interface RowsXlsxExportRequest {
    columns: string[];
    rows: unknown[][];
    /** Desktop-only save path. Browser requests omit this and receive a download. */
    filePath?: string;
}

export interface PersistedConfig extends Partial<Settings> {
    theme?: string;
    followSystemTheme?: boolean;
    lightThemeId?: string;
    darkThemeId?: string;
    checkForUpdates?: boolean;
    lastDismissedVersion?: string;
    lastActiveConnectionId?: string;
    lastOpenConnectionIds?: string[];
}

export interface CommandMap {
    // ChatGPT OAuth uses the desktop callback and browser opener. The browser UI
    // does not expose these host-account commands.
    get_chatgpt_session: CommandDefinition<undefined, ChatGptSession, 'local-admin'>;
    get_chatgpt_models: CommandDefinition<undefined, ChatGptModel[], 'local-admin'>;
    sign_in_chatgpt: CommandDefinition<{profileId: string | null}, ChatGptSession, 'local-admin'>;
    select_chatgpt_profile: CommandDefinition<{profileId: string}, ChatGptSession, 'local-admin'>;
    sign_out_chatgpt: CommandDefinition<{profileId: string}, string | null, 'local-admin'>;
    cancel_chatgpt_sign_in: CommandDefinition<undefined, void, 'local-admin'>;
    open_chatgpt_usage: CommandDefinition<undefined, void, 'local-admin'>;
    get_table_query_template: CommandDefinition<
        MetadataRequest & {request: TableQueryTemplateRequest},
        string | null,
        'database'
    >;
    release_query_session: CommandDefinition<
        ConnectionIdRequest & {sessionId: string},
        void,
        'database'
    >;
    commit_query_session: CommandDefinition<
        ConnectionIdRequest & {sessionId: string},
        void,
        'database'
    >;
    rollback_query_session: CommandDefinition<
        ConnectionIdRequest & {sessionId: string},
        void,
        'database'
    >;
    set_selected_databases: CommandDefinition<
        ConnectionIdRequest & {databases: string[]},
        void,
        'database'
    >;
    log_frontend_event: CommandDefinition<{level: string; message: string}, void, 'session'>;
    get_data_types: CommandDefinition<{driver: string}, DataTypeRegistry, 'database'>;
    map_inferred_column_types: CommandDefinition<
        {driver: string; connectionId?: string; kinds: string[]},
        string[],
        'database'
    >;
    execute_clipboard_import: CommandDefinition<
        {
            req: {
                connection_id: string;
                table_name: string;
                schema: string | null;
                database?: string | null;
                columns: ColumnDefinition[];
                rows: Array<Array<string | null>>;
                create_table: boolean;
                if_exists: 'fail' | 'append' | 'replace';
                add_columns: ColumnDefinition[];
                /** What to do with rows whose key exists; `insert` when omitted (#1716). */
                row_mode?: 'insert' | 'update' | 'upsert' | 'skip';
                /** The primary or unique key `row_mode` matches rows by. */
                key_columns?: string[];
            };
        },
        {rows_inserted: number; rows_updated: number; rows_skipped: number; table_created: boolean},
        'database'
    >;
    preview_xlsx_import: CommandDefinition<PreviewXlsxImportRequest, XlsxPreviewResult, 'database'>;
    execute_xlsx_import: CommandDefinition<
        ExecuteXlsxImportRequest,
        {rows_inserted: number; rows_updated: number; rows_skipped: number; table_created: boolean},
        'database'
    >;
    is_debug_mode: CommandDefinition<undefined, boolean, 'local-admin'>;
    list_server_directory: CommandDefinition<
        ListServerDirectoryRequest,
        ServerDirectoryListing,
        'local-admin'
    >;
    resolve_server_save_target: CommandDefinition<
        ResolveServerSaveTargetRequest,
        ServerSaveTarget,
        'local-admin'
    >;
    create_sqlite_file: CommandDefinition<SqlitePathRequest, string, 'local-admin'>;
    create_sqlite_database: CommandDefinition<SqlitePathRequest, SavedConnection, 'local-admin'>;
    // The workspace is a file-backed database whose SQL can read host files.
    open_data_file: CommandDefinition<OpenDataFileRequest, OpenedDataFile, 'local-admin'>;
    /** Desktop-only: host paths the system handed to the app ("Open with", command line). */
    consume_pending_data_files: CommandDefinition<undefined, string[], 'local-admin'>;
    /** Desktop-only: queries sent by the `open_in_editor` MCP tool. */
    claim_editor_requests: CommandDefinition<undefined, EditorRequest[], 'local-admin'>;
    complete_editor_request: CommandDefinition<{id: string; error?: string}, void, 'local-admin'>;
    get_installation_source: CommandDefinition<undefined, string | null, 'local-admin'>;
    // MCP client status and installation operate on host configuration files or
    // local client CLIs, so browsers may use them only in local-admin Web mode.
    get_mcp_status: CommandDefinition<undefined, McpClientStatus[], 'local-admin'>;
    install_mcp_config: CommandDefinition<{clientId: string}, string, 'local-admin'>;

    get_logs: CommandDefinition<
        {
            request: {
                limit?: number | null;
                level_filter?: string | null;
            };
        },
        LogEntry[],
        'sensitive'
    >;
    clear_logs: CommandDefinition<undefined, void, 'local-admin'>;
    get_log_settings: CommandDefinition<undefined, LogSettings, 'sensitive'>;
    set_log_enabled: CommandDefinition<{enabled: boolean}, void, 'local-admin'>;
    set_log_max_size: CommandDefinition<{maxSize: number}, void, 'local-admin'>;
    get_process_list: CommandDefinition<undefined, ProcessInfo[], 'sensitive'>;
    get_system_stats: CommandDefinition<undefined, SystemStats, 'sensitive'>;
    get_tabularis_children: CommandDefinition<undefined, TabularisChildProcess[], 'sensitive'>;

    get_connections: CommandDefinition<undefined, SavedConnection[], 'database'>;
    get_connection_by_id: CommandDefinition<{id: string}, SavedConnection, 'database'>;
    get_connections_with_groups: CommandDefinition<undefined, ConnectionsFile, 'database'>;
    get_active_connections: CommandDefinition<undefined, string[], 'database'>;
    register_active_connection: CommandDefinition<ConnectionIdRequest, void, 'database'>;
    save_connection: CommandDefinition<SaveConnectionRequest, SavedConnection, 'database'>;
    update_connection: CommandDefinition<UpdateConnectionRequest, SavedConnection, 'database'>;
    delete_connection: CommandDefinition<{id: string}, void, 'database'>;
    duplicate_connection: CommandDefinition<{id: string}, SavedConnection, 'database'>;
    set_connection_appearance: CommandDefinition<
        {id: string; appearance?: ConnectionAppearance},
        void,
        'database'
    >;
    save_connection_icon: CommandDefinition<
        {connectionId: string; uploadToken: string},
        string,
        'database'
    >;
    delete_connection_icon: CommandDefinition<{relativePath: string}, void, 'database'>;

    get_connection_groups: CommandDefinition<undefined, ConnectionGroup[], 'database'>;
    create_connection_group: CommandDefinition<
        {name: string; parentId?: string | null},
        ConnectionGroup,
        'database'
    >;
    create_group_path: CommandDefinition<
        {path: string; parentId?: string | null},
        ConnectionGroup,
        'database'
    >;
    update_connection_group: CommandDefinition<
        {id: string; name?: string; collapsed?: boolean; sortOrder?: number},
        ConnectionGroup,
        'database'
    >;
    move_group_to_parent: CommandDefinition<
        {id: string; parentId: string | null},
        ConnectionGroup,
        'database'
    >;
    delete_connection_group: CommandDefinition<{id: string}, void, 'database'>;
    move_connection_to_group: CommandDefinition<
        {connectionId: string; groupId: string | null; sortOrder?: number},
        SavedConnection,
        'database'
    >;
    reorder_groups: CommandDefinition<{groupOrders: Array<[string, number]>}, void, 'database'>;
    reorder_connections_in_group: CommandDefinition<
        {connectionOrders: Array<[string, number]>},
        void,
        'database'
    >;

    list_connection_tags: CommandDefinition<undefined, ConnectionTag[], 'database'>;
    create_connection_tag: CommandDefinition<
        {name: string; color: string},
        ConnectionTag,
        'database'
    >;
    update_connection_tag: CommandDefinition<
        {id: string; name: string; color: string},
        void,
        'database'
    >;
    delete_connection_tag: CommandDefinition<{id: string}, void, 'database'>;
    set_connection_tags: CommandDefinition<
        {connectionId: string; tagIds: string[]},
        void,
        'database'
    >;

    list_credential_profiles: CommandDefinition<undefined, CredentialProfile[], 'local-admin'>;
    create_credential_profile: CommandDefinition<
        {name: string; username: string; password: string},
        CredentialProfile,
        'local-admin'
    >;
    update_credential_profile: CommandDefinition<
        {id: string; name: string; username: string; password?: string},
        void,
        'local-admin'
    >;
    delete_credential_profile: CommandDefinition<{id: string}, void, 'local-admin'>;

    get_registered_drivers: CommandDefinition<undefined, PluginManifest[], 'database'>;
    get_driver_manifest: CommandDefinition<{driverId: string}, PluginManifest | null, 'database'>;

    // Plugin lifecycle commands are local-admin operations because they can
    // access configured registries, mutate the server plugin directory, and
    // start or stop subprocesses. Raw plugin paths and files are intentionally
    // excluded from the browser RPC contract.
    /** Opaque extension methods can mutate resources and require administrator access. */
    plugin_account: CommandDefinition<PluginAccountRequest, unknown, 'local-admin'>;
    call_plugin_extension: CommandDefinition<
        {pluginId: string; connectionId: string; method: string; args: Record<string, unknown>},
        unknown,
        'local-admin'
    >;
    set_plugin_secrets: CommandDefinition<
        {pluginId: string; connectionId: string; secrets: Record<string, string>},
        void,
        'local-admin'
    >;
    get_plugin_secret_fields: CommandDefinition<
        {pluginId: string; connectionId: string},
        string[],
        'database'
    >;
    delete_plugin_secrets: CommandDefinition<
        {pluginId: string; connectionId: string},
        void,
        'local-admin'
    >;
    fetch_plugin_registry: CommandDefinition<undefined, RegistryPluginWithStatus[], 'local-admin'>;
    fetch_tabularium_plugin_preview: CommandDefinition<
        {
            slug: string;
            registryUrl?: string | null;
            version?: string | null;
        },
        RegistryPluginWithStatus,
        'local-admin'
    >;
    fetch_plugin_readme: CommandDefinition<
        {
            slug: string;
            locale?: string | null;
            registryUrl?: string | null;
        },
        PluginReadme,
        'local-admin'
    >;
    install_plugin: CommandDefinition<
        {
            pluginId: string;
            version?: string | null;
            registryUrl?: string | null;
        },
        void,
        'local-admin'
    >;
    cancel_plugin_install: CommandDefinition<{pluginId: string}, boolean, 'local-admin'>;
    uninstall_plugin: CommandDefinition<{pluginId: string}, void, 'local-admin'>;
    get_installed_plugins: CommandDefinition<undefined, InstalledPluginInfo[], 'local-admin'>;
    disable_plugin: CommandDefinition<{pluginId: string}, void, 'local-admin'>;
    enable_plugin: CommandDefinition<{pluginId: string}, void, 'local-admin'>;
    /** Desktop-only folder action; the browser UI hides this control. */
    open_plugins_dir: CommandDefinition<undefined, void, 'local-admin'>;
    get_plugin_manifest: CommandDefinition<{pluginId: string}, PluginManifest, 'local-admin'>;
    get_plugin_startup_errors: CommandDefinition<undefined, PluginLoadError[], 'local-admin'>;
    kill_plugin_process: CommandDefinition<{pluginId: string}, void, 'local-admin'>;
    restart_plugin_process: CommandDefinition<{pluginId: string}, void, 'local-admin'>;
    sync_plugin_settings: CommandDefinition<{pluginId: string}, void, 'local-admin'>;

    test_connection: CommandDefinition<{request: TestConnectionRequest}, string, 'database'>;
    open_saved_connection: CommandDefinition<ConnectionIdRequest, string, 'database'>;
    respond_iam_mfa_prompt: CommandDefinition<{id: number; code: string | null}, void, 'sensitive'>;
    disconnect_connection: CommandDefinition<ConnectionIdRequest, void, 'database'>;

    export_connections_file: CommandDefinition<
        {
            mode: ConnectionExportMode;
            password?: string;
            connectionIds?: string[] | null;
        },
        GeneratedFile,
        'sensitive'
    >;
    list_connection_import_sources: CommandDefinition<undefined, ImportSourceInfo[], 'local-admin'>;
    preview_connection_import: CommandDefinition<
        {
            sourceId: string;
            includePasswords: boolean;
            file?: ConnectionImportFile | null;
        },
        ImportPreview,
        'local-admin'
    >;
    apply_connection_import: CommandDefinition<
        {sourceId: string; resolutions: ImportResolution[]},
        void,
        'local-admin'
    >;
    preview_tabularis_import_file: CommandDefinition<
        {file: ConnectionImportFile; password?: string},
        TabularisImportPreviewResult,
        'sensitive'
    >;
    apply_prepared_tabularis_import: CommandDefinition<
        {resolutions: ImportResolution[]},
        void,
        'sensitive'
    >;
    get_database_backup_status: CommandDefinition<undefined, DatabaseBackupStatus, 'local-admin'>;
    run_database_backup_now: CommandDefinition<undefined, string, 'local-admin'>;
    cancel_database_backup: CommandDefinition<undefined, void, 'local-admin'>;
    get_connections_backup_status: CommandDefinition<undefined, BackupStatus, 'local-admin'>;
    set_connections_backup_password: CommandDefinition<{password: string}, void, 'sensitive'>;
    set_connections_backup_target_password: CommandDefinition<
        {targetId: string; password: string},
        void,
        'sensitive'
    >;
    run_connections_backup: CommandDefinition<undefined, BackupRunResult, 'sensitive'>;

    get_database_sql_capabilities: CommandDefinition<
        ConnectionIdRequest,
        DatabaseSqlCapabilities | null,
        'sensitive'
    >;
    dump_database: CommandDefinition<DatabaseDumpRequest, GeneratedFile | null, 'sensitive'>;
    cancel_dump: CommandDefinition<ConnectionIdRequest, void, 'sensitive'>;
    import_database: CommandDefinition<DatabaseImportRequest, void, 'sensitive'>;
    cancel_import: CommandDefinition<ConnectionIdRequest, void, 'sensitive'>;
    get_table_transfer_capabilities: CommandDefinition<
        undefined,
        TableTransferCapabilities,
        'sensitive'
    >;
    plan_table_transfer: CommandDefinition<
        {request: TableTransferRequest},
        TableTransferPlan,
        'sensitive'
    >;
    run_table_transfer: CommandDefinition<
        {request: TableTransferRequest},
        TableTransferResult,
        'sensitive'
    >;
    cancel_table_transfer: CommandDefinition<{transferId: string}, void, 'sensitive'>;
    plan_data_compare: CommandDefinition<
        {request: DataCompareRequest},
        DataComparePlan,
        'sensitive'
    >;
    run_data_compare: CommandDefinition<
        {request: DataCompareRequest & {compareId: string}},
        DataCompareResult,
        'sensitive'
    >;
    cancel_data_compare: CommandDefinition<{compareId: string}, void, 'sensitive'>;
    get_data_compare_rows: CommandDefinition<
        {request: {compare: DataCompareRef; kinds: DiffKind[]; offset: number; limit: number}},
        {total: number; rows: CompareRow[]},
        'sensitive'
    >;
    get_data_compare_row: CommandDefinition<
        {request: {compare: DataCompareRef; id: number}},
        CompareRow,
        'sensitive'
    >;
    build_data_compare_script: CommandDefinition<
        {request: CompareScriptRequest},
        CompareScript,
        'sensitive'
    >;
    release_data_compare: CommandDefinition<{compareId: string}, void, 'sensitive'>;
    export_table_to_sql: CommandDefinition<TableExportRequest, TableExportResult, 'sensitive'>;
    read_table_sql_header: CommandDefinition<
        TableImportFileRequest,
        TableImportPreview,
        'sensitive'
    >;
    import_table_from_sql: CommandDefinition<TableImportRequest, TableImportResult, 'sensitive'>;
    cancel_table_import: CommandDefinition<ConnectionIdRequest, void, 'sensitive'>;

    get_ssh_connections: CommandDefinition<undefined, SshConnection[], 'local-admin'>;
    save_ssh_connection: CommandDefinition<
        {name: string; ssh: SshConnectionInput},
        SshConnection,
        'local-admin'
    >;
    update_ssh_connection: CommandDefinition<
        {id: string; name: string; ssh: SshConnectionInput},
        SshConnection,
        'local-admin'
    >;
    delete_ssh_connection: CommandDefinition<{id: string}, void, 'local-admin'>;
    test_ssh_connection: CommandDefinition<{ssh: SshTestRequest}, string, 'local-admin'>;
    list_docker_containers: CommandDefinition<
        {ssh?: SshTestRequest},
        DockerContainerInfo[],
        'local-admin'
    >;
    respond_ssh_askpass: CommandDefinition<
        {id: number; response: string | null},
        void,
        'sensitive'
    >;

    get_k8s_connections: CommandDefinition<undefined, K8sConnection[], 'local-admin'>;
    save_k8s_connection: CommandDefinition<{k8s: K8sConnectionInput}, K8sConnection, 'local-admin'>;
    update_k8s_connection: CommandDefinition<
        {id: string; k8s: K8sConnectionInput},
        K8sConnection,
        'local-admin'
    >;
    delete_k8s_connection: CommandDefinition<{id: string}, void, 'local-admin'>;
    test_k8s_connection_cmd: CommandDefinition<
        {context: string; namespace: string} & K8sCommandRequest,
        string,
        'local-admin'
    >;
    get_k8s_contexts_cmd: CommandDefinition<K8sCommandRequest | undefined, string[], 'local-admin'>;
    get_k8s_namespaces_cmd: CommandDefinition<
        {context: string} & K8sCommandRequest,
        string[],
        'local-admin'
    >;
    get_k8s_resources_cmd: CommandDefinition<
        {context: string; namespace: string; resourceType: string} & K8sCommandRequest,
        string[],
        'local-admin'
    >;
    get_k8s_resource_ports_cmd: CommandDefinition<
        {
            context: string;
            namespace: string;
            resourceType: string;
            resourceName: string;
        } & K8sCommandRequest,
        number[],
        'local-admin'
    >;
    validate_k8s_path_cmd: CommandDefinition<
        {path: string; kind: 'kubectl' | 'kubeconfig'},
        void,
        'local-admin'
    >;

    get_available_databases: CommandDefinition<ConnectionIdRequest, string[], 'database'>;
    list_databases: CommandDefinition<{request: TestConnectionRequest}, string[], 'database'>;
    get_schemas: CommandDefinition<MetadataRequest, string[], 'database'>;
    get_tables: CommandDefinition<MetadataRequest, TableInfo[], 'database'>;
    get_columns: CommandDefinition<TableMetadataRequest, TableColumn[], 'database'>;
    get_approximate_row_count: CommandDefinition<TableMetadataRequest, number | null, 'database'>;
    get_foreign_keys: CommandDefinition<TableMetadataRequest, ForeignKey[], 'database'>;
    get_indexes: CommandDefinition<TableMetadataRequest, Index[], 'database'>;
    get_views: CommandDefinition<MetadataRequest, ViewInfo[], 'database'>;
    get_view_columns: CommandDefinition<ViewMetadataRequest, TableColumn[], 'database'>;
    get_materialized_views: CommandDefinition<MetadataRequest, ViewInfo[], 'database'>;
    get_materialized_view_columns: CommandDefinition<
        ViewMetadataRequest,
        TableColumn[],
        'database'
    >;
    get_materialized_view_definition: CommandDefinition<ViewMetadataRequest, string, 'database'>;
    get_routines: CommandDefinition<MetadataRequest, RoutineInfo[], 'database'>;
    get_triggers: CommandDefinition<MetadataRequest, TriggerInfo[], 'database'>;
    get_schema_snapshot: CommandDefinition<MetadataRequest, TableSchema[], 'database'>;
    get_selected_schemas: CommandDefinition<MetadataRequest, string[], 'database'>;
    set_selected_schemas: CommandDefinition<
        MetadataRequest & {schemas: string[]},
        void,
        'database'
    >;
    get_schema_preference: CommandDefinition<MetadataRequest, string | null, 'database'>;
    set_schema_preference: CommandDefinition<MetadataRequest & {schema: string}, void, 'database'>;

    get_view_definition: CommandDefinition<ViewMetadataRequest, string, 'database'>;
    create_view: CommandDefinition<ViewMetadataRequest & {definition: string}, void, 'database'>;
    alter_view: CommandDefinition<ViewMetadataRequest & {definition: string}, void, 'database'>;
    drop_view: CommandDefinition<ViewMetadataRequest, void, 'database'>;
    refresh_materialized_view: CommandDefinition<ViewMetadataRequest, void, 'database'>;

    get_routine_parameters: CommandDefinition<
        MetadataRequest & {routineName: string; identityArgs?: string},
        RoutineParameterInfo[],
        'database'
    >;
    get_routine_definition: CommandDefinition<RoutineTargetRequest, string, 'database'>;
    build_routine_call_sql: CommandDefinition<
        RoutineTargetRequest & {args: RoutineCallArg[]},
        string,
        'database'
    >;
    get_routine_create_template: CommandDefinition<
        MetadataRequest & {routineType: string},
        string,
        'database'
    >;
    get_routine_edit_script: CommandDefinition<RoutineTargetRequest, string, 'database'>;
    drop_routine: CommandDefinition<RoutineTargetRequest, void, 'database'>;
    routine_debug: CommandDefinition<
        {connectionId: string; version: 1; command: DebugCommand},
        DebugResponse,
        'database'
    >;

    get_trigger_definition: CommandDefinition<TriggerTargetRequest, string, 'database'>;
    create_trigger: CommandDefinition<MetadataRequest & {triggerSql: string}, void, 'database'>;
    drop_trigger: CommandDefinition<TriggerTargetRequest, void, 'database'>;

    get_create_table_sql: CommandDefinition<
        MetadataRequest & {tableName: string; columns: ColumnDefinition[]},
        string[],
        'database'
    >;
    get_add_column_sql: CommandDefinition<
        MetadataRequest & {table: string; column: ColumnDefinition},
        string[],
        'database'
    >;
    get_alter_column_sql: CommandDefinition<
        MetadataRequest & {
            table: string;
            oldColumn: ColumnDefinition;
            newColumn: ColumnDefinition;
        },
        string[],
        'database'
    >;
    get_create_index_sql: CommandDefinition<
        MetadataRequest & {
            table: string;
            indexName: string;
            columns: string[];
            isUnique: boolean;
        },
        string[],
        'database'
    >;
    get_create_foreign_key_sql: CommandDefinition<
        MetadataRequest & {
            table: string;
            fkName: string;
            column: string;
            refTable: string;
            refColumn: string;
            onDelete?: string | null;
            onUpdate?: string | null;
        },
        string[],
        'database'
    >;
    get_drop_table_sql: CommandDefinition<
        MetadataRequest & {table: string},
        string | null,
        'database'
    >;
    get_column_stats: CommandDefinition<
        ConnectionIdRequest & {request: ColumnStatsRequest; database?: string},
        PluginColumnStats | null,
        'database'
    >;
    drop_index_action: CommandDefinition<
        MetadataRequest & {table: string; indexName: string},
        void,
        'database'
    >;
    drop_foreign_key_action: CommandDefinition<
        MetadataRequest & {table: string; fkName: string},
        void,
        'database'
    >;

    get_db_privilege_catalog: CommandDefinition<
        ConnectionIdRequest,
        DbPrivilegeCatalog,
        'sensitive'
    >;
    get_db_users: CommandDefinition<ConnectionIdRequest, DbUserInfo[], 'sensitive'>;
    get_db_user_grants: CommandDefinition<DbUserTargetRequest, string[], 'sensitive'>;
    get_db_user_privileges: CommandDefinition<DbUserTargetRequest, DbUserGrantSet[], 'sensitive'>;
    create_db_user: CommandDefinition<
        DbUserTargetRequest & {password: string; login?: boolean},
        void,
        'sensitive'
    >;
    drop_db_user: CommandDefinition<DbUserTargetRequest, void, 'sensitive'>;
    set_db_user_password: CommandDefinition<
        DbUserTargetRequest & {password: string},
        void,
        'sensitive'
    >;
    apply_db_user_privileges: CommandDefinition<
        DbUserTargetRequest & {
            database: string | null;
            schema?: string | null;
            table: string | null;
            privileges: string[];
            grant: boolean;
        },
        void,
        'sensitive'
    >;
    list_server_sessions: CommandDefinition<ConnectionIdRequest, ServerSession[], 'session'>;
    list_server_session_waits: CommandDefinition<
        ConnectionIdRequest,
        ServerSessionWaitsResult,
        'session'
    >;
    cancel_server_session: CommandDefinition<
        ConnectionIdRequest & {sessionId: string},
        void,
        'sensitive'
    >;
    terminate_server_session: CommandDefinition<
        ConnectionIdRequest & {sessionId: string},
        void,
        'sensitive'
    >;

    execute_query: CommandDefinition<ExecuteQueryRequest, QueryResult, 'database'>;
    execute_plugin_read_only_query: CommandDefinition<
        ExecutePluginReadOnlyQueryRequest,
        QueryResult,
        'database'
    >;
    execute_query_batch: CommandDefinition<
        ExecuteQueryBatchRequest,
        BatchStatementResult[],
        'database'
    >;
    execute_transactional_batch: CommandDefinition<
        ExecuteTransactionalBatchRequest,
        TransactionalBatchResult,
        'database'
    >;
    count_query: CommandDefinition<
        MetadataRequest & {query: string; sessionId?: string},
        number,
        'database'
    >;
    grant_temporary_writes: CommandDefinition<
        ConnectionIdRequest & {minutes: number},
        WriteUnlockStatus,
        'database'
    >;
    lock_temporary_writes: CommandDefinition<
        ConnectionIdRequest & {rollback: boolean},
        WriteUnlockStatus,
        'database'
    >;
    temporary_write_status: CommandDefinition<ConnectionIdRequest, WriteUnlockStatus, 'database'>;
    explain_query_plan: CommandDefinition<ExplainQueryRequest, ExplainQueryOutput, 'database'>;
    preview_dml_changes: CommandDefinition<PreviewDmlChangesRequest, DmlPreview, 'database'>;
    preview_delete_impact: CommandDefinition<PreviewDeleteImpactRequest, DeleteImpact, 'database'>;
    cancel_query: CommandDefinition<CancelQueryRequest, void, 'database'>;
    cancel_transactional_batch: CommandDefinition<CancelQueryRequest, void, 'database'>;
    get_server_now: CommandDefinition<ConnectionIdRequest, string, 'database'>;
    get_open_transactions: CommandDefinition<
        ConnectionIdRequest,
        TabTransactionStateEvent[],
        'database'
    >;

    get_saved_queries: CommandDefinition<ConnectionIdRequest, SavedQuery[], 'database'>;
    save_query: CommandDefinition<
        ConnectionIdRequest & {
            name: string;
            sql: string;
            database: string | null;
        },
        SavedQuery,
        'database'
    >;
    update_saved_query: CommandDefinition<
        ConnectionIdRequest & {
            id: string;
            name: string;
            sql: string;
            database: string | null;
        },
        SavedQuery,
        'database'
    >;
    delete_saved_query: CommandDefinition<ConnectionIdRequest & {id: string}, void, 'database'>;
    get_saved_query_versions: CommandDefinition<
        ConnectionIdRequest & {id: string},
        SavedQueryVersion[],
        'database'
    >;
    restore_saved_query_version: CommandDefinition<
        ConnectionIdRequest & {id: string; versionId: string},
        SavedQuery,
        'database'
    >;
    get_saved_query_folders: CommandDefinition<ConnectionIdRequest, SavedQueryFolder[], 'database'>;
    create_saved_query_folder: CommandDefinition<
        ConnectionIdRequest & {name: string},
        SavedQueryFolder,
        'database'
    >;
    rename_saved_query_folder: CommandDefinition<
        ConnectionIdRequest & {id: string; name: string},
        SavedQueryFolder,
        'database'
    >;
    delete_saved_query_folder: CommandDefinition<
        ConnectionIdRequest & {id: string},
        void,
        'database'
    >;
    move_saved_query: CommandDefinition<
        ConnectionIdRequest & {id: string; folderId: string | null},
        void,
        'database'
    >;
    get_query_history: CommandDefinition<ConnectionIdRequest, QueryHistoryResponse, 'database'>;
    add_query_history_entry: CommandDefinition<
        ConnectionIdRequest & {
            sql: string;
            executedAt: string;
            executionTimeMs: number | null;
            status: 'success' | 'error';
            rowsAffected: number | null;
            error: string | null;
            database: string | null;
        },
        QueryHistoryEntry,
        'database'
    >;
    delete_query_history_entry: CommandDefinition<
        ConnectionIdRequest & {id: string},
        void,
        'database'
    >;
    clear_query_history: CommandDefinition<ConnectionIdRequest, void, 'database'>;
    get_query_history_insights: CommandDefinition<
        QueryHistoryInsightsRequest,
        QueryHistoryInsightsResponse,
        'database'
    >;

    get_schema_notes: CommandDefinition<ConnectionIdRequest, SchemaNotesState, 'database'>;
    /** `target: null` edits the connection-wide note; an empty note without domain removes it. */
    set_schema_note: CommandDefinition<
        ConnectionIdRequest & {
            target: SchemaNoteTarget | null;
            domain: string | null;
            note: string;
        },
        SchemaNotesState,
        'database'
    >;
    set_schema_notes_ai_context: CommandDefinition<
        ConnectionIdRequest & {enabled: boolean},
        SchemaNotesState,
        'database'
    >;
    import_schema_notes: CommandDefinition<
        ConnectionIdRequest & {contents: string},
        SchemaNotesState,
        'database'
    >;
    export_schema_notes: CommandDefinition<ConnectionIdRequest, string, 'database'>;

    create_notebook: CommandDefinition<NotebookContentRequest, void, 'database'>;
    save_notebook: CommandDefinition<NotebookContentRequest, void, 'database'>;
    load_notebook: CommandDefinition<NotebookTargetRequest, string | null, 'database'>;
    delete_notebook: CommandDefinition<NotebookTargetRequest, void, 'database'>;
    rename_notebook: CommandDefinition<NotebookTargetRequest & {title: string}, void, 'database'>;
    list_notebooks: CommandDefinition<ConnectionIdRequest, NotebookMetadata[], 'database'>;

    delete_record: CommandDefinition<RecordIdentityRequest, number, 'database'>;
    update_record: CommandDefinition<
        RecordIdentityRequest & {
            colName: string;
            newVal: unknown;
            expectedValues?: Record<string, unknown>;
        },
        number,
        'database'
    >;
    insert_record: CommandDefinition<
        RecordLocator & {data: Record<string, unknown>},
        number,
        'database'
    >;
    fetch_blob: CommandDefinition<BlobColumnRequest, BlobFetchResponse, 'database'>;
    detect_blob_mime: CommandDefinition<{base64Data: string}, string, 'sensitive'>;
    detect_mime_type: CommandDefinition<{headerBase64: string}, string, 'sensitive'>;

    cancel_export: CommandDefinition<ConnectionIdRequest, void, 'database'>;
    export_query_to_file: CommandDefinition<QueryExportRequest, GeneratedFile | null, 'database'>;
    export_rows_to_xlsx: CommandDefinition<RowsXlsxExportRequest, GeneratedFile | null, 'database'>;
    export_ai_activity_json: CommandDefinition<undefined, string, 'sensitive'>;
    export_ai_activity_csv: CommandDefinition<undefined, string, 'sensitive'>;
    export_ai_session_as_notebook: CommandDefinition<
        {sessionId: string},
        AiNotebookExport,
        'sensitive'
    >;
    export_logs: CommandDefinition<{filePath?: string}, GeneratedFile | null, 'sensitive'>;

    set_ai_key: CommandDefinition<{provider: string; key: string}, void, 'sensitive'>;
    delete_ai_key: CommandDefinition<{provider: string}, void, 'sensitive'>;
    check_ai_key: CommandDefinition<{provider: string}, boolean, 'sensitive'>;
    check_ai_key_status: CommandDefinition<{provider: string}, AiKeyStatus, 'sensitive'>;
    get_ai_providers: CommandDefinition<
        undefined,
        import('@/types/ai').AiProviderCatalog,
        'sensitive'
    >;
    migrate_ai_providers: CommandDefinition<undefined, void, 'local-admin'>;
    get_ai_models: CommandDefinition<
        {forceRefresh?: boolean} | undefined,
        AiProviderModels,
        'sensitive'
    >;
    generate_ai_query: CommandDefinition<{req: AiGenerateRequest}, string, 'sensitive'>;
    complete_ai_inline: CommandDefinition<{req: AiInlineRequest}, string, 'sensitive'>;
    cancel_ai_inline: CommandDefinition<{requestId: string}, void, 'sensitive'>;
    explain_ai_query: CommandDefinition<{req: AiExplainRequest}, string, 'sensitive'>;
    analyze_ai_explain_plan: CommandDefinition<{req: AiExplainRequest}, string, 'sensitive'>;
    analyze_ai_crash_report: CommandDefinition<{req: AiExplainRequest}, string, 'sensitive'>;
    generate_cell_name: CommandDefinition<{req: AiNameRequest}, string, 'sensitive'>;
    generate_tab_rename: CommandDefinition<{req: AiNameRequest}, string, 'sensitive'>;
    suggest_table_name: CommandDefinition<{req: AiTableNameRequest}, string, 'sensitive'>;
    get_ai_schema_context: CommandDefinition<MetadataRequest, string, 'database'>;
    get_ai_activity: CommandDefinition<
        {filter?: AiEventFilter} | undefined,
        AiActivityEvent[],
        'sensitive'
    >;
    get_ai_sessions: CommandDefinition<undefined, AiSessionSummary[], 'sensitive'>;
    get_ai_session_events: CommandDefinition<{sessionId: string}, AiActivityEvent[], 'sensitive'>;
    clear_ai_activity: CommandDefinition<undefined, void, 'sensitive'>;
    list_pending_approvals: CommandDefinition<undefined, PendingApproval[], 'sensitive'>;
    decide_pending_approval: CommandDefinition<ApprovalDecisionPayload, void, 'sensitive'>;
    preview_pending_approval: CommandDefinition<
        PreviewPendingApprovalRequest,
        DmlPreview,
        'sensitive'
    >;
    undo_ai_write: CommandDefinition<{eventId: string}, AiUndoOutcome, 'sensitive'>;

    get_config: CommandDefinition<undefined, PersistedConfig, 'local-admin'>;
    save_config: CommandDefinition<{config: PersistedConfig}, void, 'local-admin'>;
    get_config_json: CommandDefinition<undefined, string, 'local-admin'>;
    save_config_json: CommandDefinition<{json: string}, void, 'local-admin'>;

    get_keybindings: CommandDefinition<undefined, UserOverrides, 'local-admin'>;
    save_keybindings: CommandDefinition<{keybindings: UserOverrides}, void, 'local-admin'>;

    get_all_themes: CommandDefinition<undefined, Theme[], 'local-admin'>;
    save_custom_theme: CommandDefinition<{theme: Theme}, void, 'local-admin'>;
    delete_custom_theme: CommandDefinition<{themeId: string}, void, 'local-admin'>;

    get_system_prompt: CommandDefinition<undefined, string, 'local-admin'>;
    save_system_prompt: CommandDefinition<{prompt: string}, void, 'local-admin'>;
    reset_system_prompt: CommandDefinition<undefined, string, 'local-admin'>;
    get_explain_prompt: CommandDefinition<undefined, string, 'local-admin'>;
    save_explain_prompt: CommandDefinition<{prompt: string}, void, 'local-admin'>;
    reset_explain_prompt: CommandDefinition<undefined, string, 'local-admin'>;
    get_explainplan_prompt: CommandDefinition<undefined, string, 'local-admin'>;
    save_explainplan_prompt: CommandDefinition<{prompt: string}, void, 'local-admin'>;
    reset_explainplan_prompt: CommandDefinition<undefined, string, 'local-admin'>;
    get_cellname_prompt: CommandDefinition<undefined, string, 'local-admin'>;
    save_cellname_prompt: CommandDefinition<{prompt: string}, void, 'local-admin'>;
    reset_cellname_prompt: CommandDefinition<undefined, string, 'local-admin'>;
    get_tabrename_prompt: CommandDefinition<undefined, string, 'local-admin'>;
    save_tabrename_prompt: CommandDefinition<{prompt: string}, void, 'local-admin'>;
    reset_tabrename_prompt: CommandDefinition<undefined, string, 'local-admin'>;

    load_editor_preferences: CommandDefinition<
        ConnectionIdRequest,
        EditorPreferences | null,
        'database'
    >;
    save_editor_preferences: CommandDefinition<
        ConnectionIdRequest & {preferences: EditorPreferences},
        void,
        'database'
    >;
    delete_editor_preferences: CommandDefinition<ConnectionIdRequest, void, 'database'>;

    get_last_active_connection: CommandDefinition<undefined, string | null, 'session'>;
    set_last_active_connection: CommandDefinition<{connectionId: string | null}, void, 'session'>;
    get_last_open_connections: CommandDefinition<undefined, string[], 'session'>;
    set_last_open_connections: CommandDefinition<{connectionIds: string[]}, void, 'session'>;

    get_theme_catalog: CommandDefinition<undefined, NativeThemeCatalog, 'session'>;
    preview_theme_document: CommandDefinition<
        {source: string; name: string},
        NativeThemeContribution,
        'session'
    >;
    create_personal_theme: CommandDefinition<
        {name: string; source: string},
        NativeThemeContribution,
        'local-admin'
    >;
    create_personal_snapshot: CommandDefinition<
        {name: string; source: string},
        NativeThemeContribution,
        'local-admin'
    >;
    update_personal_theme: CommandDefinition<
        {themeId: string; name: string; source: string; expectedRevision: string},
        NativeThemeContribution,
        'local-admin'
    >;
    update_personal_snapshot: CommandDefinition<
        {
            themeId: string;
            name: string;
            source: string;
            editor: MonacoThemeDefinition;
            expectedRevision: string;
        },
        NativeThemeContribution,
        'local-admin'
    >;
    duplicate_personal_theme: CommandDefinition<
        {themeId: string; name: string; editor?: MonacoThemeDefinition | null},
        NativeThemeContribution,
        'local-admin'
    >;
    import_theme: CommandDefinition<
        {themeJson: string; name?: string | null},
        Theme,
        'local-admin'
    >;
    export_theme: CommandDefinition<{themeId: string}, string, 'local-admin'>;
    preview_local_theme_package: CommandDefinition<
        LocalThemeArchiveRequest,
        LocalThemePreview,
        'local-admin'
    >;
    install_local_theme_package: CommandDefinition<
        LocalThemeArchiveRequest & {packageName: string; expectedDigest: string},
        ThemeCommit,
        'local-admin'
    >;
    fetch_theme_registry: CommandDefinition<
        {packageName?: string | null; expectedRegistryKey?: string | null} | undefined,
        ThemeRegistrySnapshot,
        'local-admin'
    >;
    fetch_theme_package_detail: CommandDefinition<
        {
            packageName: string;
            expectedRegistryKey: string;
            requestedRegistryUrl?: string | null;
        },
        ThemeRegistryPlugin,
        'local-admin'
    >;
    install_registry_theme: CommandDefinition<
        {packageName: string; expectedRegistryKey: string; version?: string | null},
        ThemeCommit,
        'local-admin'
    >;
    cancel_theme_install: CommandDefinition<ThemePackageRequest, boolean, 'local-admin'>;
    set_theme_package_enabled: CommandDefinition<
        ThemePackageRequest & {enabled: boolean},
        void,
        'local-admin'
    >;
    uninstall_theme_package: CommandDefinition<ThemePackageRequest, ThemeCommit, 'local-admin'>;
    recover_theme_packages: CommandDefinition<undefined, string[], 'local-admin'>;

    proxy_password_is_set: CommandDefinition<{slot: string}, boolean, 'sensitive'>;
    set_proxy_password: CommandDefinition<{slot: string; password: string}, void, 'sensitive'>;
    delete_proxy_password: CommandDefinition<{slot: string}, void, 'sensitive'>;

    /** Paths are host paths; browsers may only use server file browser roots. */
    get_storage_location: CommandDefinition<undefined, StorageLocationInfo, 'local-admin'>;
    inspect_storage_location: CommandDefinition<
        {path: string},
        StorageLocationInspection,
        'local-admin'
    >;
    set_storage_location: CommandDefinition<
        {path: string; copyData: boolean},
        StorageLocationInfo,
        'local-admin'
    >;
    reset_storage_location: CommandDefinition<undefined, StorageLocationInfo, 'local-admin'>;
    get_app_data_dir: CommandDefinition<undefined, string, 'local-admin'>;

    /** Team share: selected connections and their credentials in a vault on a shared folder. */
    get_team_share_status: CommandDefinition<undefined, TeamShareStatus, 'local-admin'>;
    /** `path` is a host folder; browsers may only use server file browser roots. */
    setup_team_share: CommandDefinition<
        {path: string; masterPassword: string},
        TeamShareStatus,
        'local-admin'
    >;
    unlock_team_share: CommandDefinition<{masterPassword: string}, TeamShareStatus, 'local-admin'>;
    lock_team_share: CommandDefinition<undefined, TeamShareStatus, 'local-admin'>;
    sync_team_share: CommandDefinition<undefined, TeamShareStatus, 'local-admin'>;
    disable_team_share: CommandDefinition<
        {keepConnections: boolean},
        TeamShareStatus,
        'local-admin'
    >;
    set_connections_shared: CommandDefinition<
        {connectionIds: string[]; shared: boolean},
        TeamShareStatus,
        'local-admin'
    >;

    /** Paths are host paths; browsers may only use server file browser roots. */
    read_sql_file: CommandDefinition<{path: string}, string, 'local-admin'>;
    write_sql_file: CommandDefinition<{path: string; content: string}, void, 'local-admin'>;

    /** Desktop only: linked folders are never routed through the web server. */
    list_linked_folders: CommandDefinition<undefined, LinkedFolderStatus[], 'local-admin'>;
    linked_git_status: CommandDefinition<{id: string}, LinkedGitStatus, 'local-admin'>;
    linked_git_review: CommandDefinition<
        {id: string; relativePath: string},
        LinkedGitReview,
        'local-admin'
    >;
    linked_git_commit: CommandDefinition<
        {id: string; files: LinkedGitReviewedFile[]; message: string},
        LinkedGitCommit,
        'local-admin'
    >;
    link_local_folder: CommandDefinition<{path: string}, LinkedFolder, 'local-admin'>;
    unlink_local_folder: CommandDefinition<{id: string}, void, 'local-admin'>;
    list_linked_directory: CommandDefinition<
        {id: string; relativePath: string},
        LinkedDirectoryListing,
        'local-admin'
    >;
    read_linked_sql_file: CommandDefinition<
        {id: string; relativePath: string},
        LinkedFileContent,
        'local-admin'
    >;
    write_linked_sql_file: CommandDefinition<
        {
            id: string;
            relativePath: string;
            content: string;
            expectedVersion: string | null;
            overwrite: boolean;
        },
        LinkedFileSaved,
        'local-admin'
    >;
    search_linked_folder: CommandDefinition<
        {
            id: string;
            query: string;
            caseSensitive: boolean;
        },
        LinkedFolderSearchResult,
        'local-admin'
    >;
    cancel_linked_folder_search: CommandDefinition<undefined, void, 'local-admin'>;

    get_connection_metadata: CommandDefinition<
        ConnectionIdRequest,
        ConnectionMetadata | null,
        'database'
    >;
    get_plugin_runtime_warnings: CommandDefinition<
        undefined,
        PluginRuntimeWarning[],
        'local-admin'
    >;
    test_ssm_connection_cmd: CommandDefinition<
        {
            target: string;
            profile?: string | null;
            region?: string | null;
            host: string;
            port: number;
        },
        string,
        'local-admin'
    >;

    /** Shared UI state (SQLite in the host config folder); omit keys to read all. */
    get_ui_state: CommandDefinition<{keys?: string[]} | undefined, UiStateEntries, 'session'>;
    /**
     * Without `expected`, replaces the value and answers `null`. With it, the
     * backend writes only if the stored value still matches, atomically across
     * windows and processes, and answers with the outcome.
     */
    set_ui_state: CommandDefinition<
        {key: string; value: unknown; expected?: UiStateExpectation},
        UiStateSetOutcome | null,
        'session'
    >;
    delete_ui_state: CommandDefinition<{key: string}, void, 'session'>;
}

export type CommandName = keyof CommandMap;
export type CommandRequest<K extends CommandName> = CommandMap[K]['request'];
export type CommandResponse<K extends CommandName> = CommandMap[K]['response'];
export type CommandAuthorization<K extends CommandName> = CommandMap[K]['authorization'];

export interface CommandCallOptions {
    requestId?: RequestId;
    deadlineMs?: number;
    cancellationId?: string;
}

export interface UnmigratedCommandTracking {
    task: `WEB-${number}`;
    callSite: `${string}:${number}`;
    reason: string;
}

export interface TypedCommandCaller {
    call<K extends CommandName>(
        command: K,
        request: CommandRequest<K>,
        options?: CommandCallOptions,
    ): Promise<CommandResponse<K>>;

    /**
     * Temporary escape hatch for commands that are not in CommandMap yet.
     * The unknown result must be narrowed by the caller, and mandatory metadata
     * keeps every use searchable until its owning migration task removes it.
     */
    callUnmigrated<K extends string>(
        command: K extends CommandName ? never : K,
        request: unknown,
        tracking: UnmigratedCommandTracking,
        options?: CommandCallOptions,
    ): Promise<unknown>;
}
