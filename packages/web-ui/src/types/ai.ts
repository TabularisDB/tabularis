// Types mirror the Rust structs in src-tauri/src/ai_activity.rs and
// src-tauri/src/ai_approval.rs (camelCase via #[serde(rename_all)]).

export type AiQueryKind = 'select' | 'write' | 'ddl' | 'unknown';

export interface AiKeyStatus {
    configured: boolean;
    fromEnv: boolean;
}

export type AiProviderModels = Record<string, string[]>;

export interface AiAssistantManifest {
    id: string;
    name: string;
    version: string;
    description: string;
    kind: 'ai-assistant';
    builtin?: boolean;
    icon?: string | null;
    ai_assistant: {
        api_version: 1;
        authentication: 'api-key' | 'none';
        api_key_env?: string | null;
        optional_api_key?: boolean;
        require_explicit_model?: boolean;
        auto_select_priority?: number | null;
        default_models: string[];
        /** Set for driver plugins: a saved connection holds the credentials. */
        connection?: {api_key: string; settings: Record<string, string>} | null;
    };
    settings: import('@/types/plugins').PluginSettingDefinition[];
}

export interface AiProviderCatalog {
    providers: AiAssistantManifest[];
    pendingMigration: string[];
}

export interface AiGenerateRequest {
    purpose?: 'assistant' | 'question' | 'chart';
    reasoningEffort?: string;
    provider: string;
    model: string;
    prompt: string;
    schema: string;
}

/** An identifier of the SQL a request is about, with the qualifier written before it. */
export interface SchemaReference {
    schema?: string;
    name: string;
}

export interface AiInlineRequest {
    requestId: string;
    provider: string;
    model: string;
    prefix: string;
    suffix: string;
    schema: string;
    dialect: string;
}

export interface AiExplainRequest {
    provider: string;
    model: string;
    query: string;
    language: string;
}

export interface AiNameRequest {
    provider: string;
    model: string;
    query: string;
}

export interface AiTableNameRequest {
    provider: string;
    model: string;
    headers: string[];
    sample_rows: string[][];
}

export type AiActivityStatus =
    | 'success'
    | 'blocked_readonly'
    | 'blocked_pending_approval'
    | 'denied'
    | 'error'
    | 'timeout'
    | 'cancelled';

export type AiToolName =
    | 'list_connections'
    | 'list_databases'
    | 'list_schemas'
    | 'list_objects'
    | 'list_tables'
    | 'describe_table'
    | 'run_query'
    | 'explain_query'
    | 'start_query'
    | 'query_status'
    | 'cancel_query'
    | 'fetch_result_page'
    | 'close_result'
    | 'open_in_editor'
    | 'undo_write'
    | (string & {});

/** Whether a logged write can be undone, or the name of the reason why not. */
export interface AiUndoInfo {
    available: boolean;
    reason?: string;
}

/** What came of an undo. All rows are restored, or none. */
export type AiUndoOutcome =
    | {status: 'undone'; rows: number}
    | {status: 'conflict'; keys: string[]; total: number}
    | {status: 'refused'; reason: string};

export interface AiActivityEvent {
    id: string;
    sessionId: string;
    timestamp: string;
    tool: AiToolName;
    connectionId: string | null;
    connectionName: string | null;
    /** Database picked by the MCP caller, when not the connection's default. */
    database?: string | null;
    query: string | null;
    queryKind: AiQueryKind | null;
    durationMs: number;
    status: AiActivityStatus;
    rows: number | null;
    error: string | null;
    clientHint: string | null;
    approvalId: string | null;
    /** The `SELECT` of the last row preview the reviewer saw before deciding. */
    previewSql?: string;
    /** That preview was for a different text than `query`. */
    previewStale?: boolean;
    /** Set for a write that ran. */
    undo?: AiUndoInfo;
    /** For an undo: the id of the entry whose write it reverted. */
    undoOf?: string;
}

export interface AiSessionSummary {
    sessionId: string;
    startedAt: string;
    endedAt: string;
    eventCount: number;
    runQueryCount: number;
    connectionNames: string[];
    clientHint: string | null;
}

export interface AiEventFilter {
    sessionId?: string;
    connectionId?: string;
    tool?: string;
    status?: AiActivityStatus;
    queryContains?: string;
    since?: string;
    until?: string;
}

export interface PendingApproval {
    id: string;
    createdAt: string;
    sessionId: string;
    connectionId: string;
    connectionName: string;
    /** Database picked by the MCP caller, when not the connection's default. */
    database?: string | null;
    /** Schema picked by the MCP caller for a query plan. */
    schema?: string | null;
    query: string;
    queryKind: AiQueryKind;
    clientHint: string | null;
    explainPlan: unknown | null;
    explainError: string | null;
}

export type ApprovalDecisionKind = 'approve' | 'deny';

export interface ApprovalDecisionPayload {
    approvalId: string;
    decision: ApprovalDecisionKind;
    reason?: string;
    editedQuery?: string;
}

export type McpApprovalMode = 'off' | 'writes_only' | 'all';

// Notebook export shape returned by `export_ai_session_as_notebook`. The
// frontend treats it as a NotebookFile (see src/types/notebook.ts).
export interface AiNotebookExportCell {
    type: 'sql' | 'markdown';
    content: string;
    name?: string;
    schema?: string;
}

export interface AiNotebookExport {
    version: number;
    title: string;
    createdAt: string;
    cells: AiNotebookExportCell[];
}
