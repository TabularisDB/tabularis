import type {
    CommandAuthorization,
    CommandRequest,
    CommandResponse,
    TypedCommandCaller,
    UiStateSetOutcome,
} from '@/api/contract';
import type {EventEnvelope, EventSubscriber} from '@/api/events';
import type {RpcFailure} from '@/api/errors';
import type {QueryResult} from '@/types/editor';

function assertCommandContract(caller: TypedCommandCaller): void {
    const debugMode: Promise<boolean> = caller.call('is_debug_mode', undefined, {
        requestId: 'request-1',
        deadlineMs: 30_000,
        cancellationId: 'startup-debug',
    });
    const sshProfiles = caller.call('get_ssh_connections', undefined);
    const credentialProfiles = caller.call('list_credential_profiles', undefined);
    const createdCredentialProfile = caller.call('create_credential_profile', {
        name: 'Shared',
        username: 'app',
        password: 'write-only-secret',
    });
    const updatedCredentialProfile = caller.call('update_credential_profile', {
        id: 'profile-1',
        name: 'Shared',
        username: 'app',
        password: 'rotated-secret',
    });
    const deletedCredentialProfile = caller.call('delete_credential_profile', {id: 'profile-1'});
    const askpassResponse = caller.call('respond_ssh_askpass', {
        id: 7,
        response: null,
    });
    const queryResult: Promise<QueryResult> = caller.call(
        'execute_query',
        {
            connectionId: 'connection-1',
            query: 'SELECT 1',
            limit: 100,
            page: 1,
        },
        {requestId: 'query-request-1', cancellationId: 'query-request-1'},
    );
    const explainResult = caller.call('explain_query_plan', {
        connectionId: 'connection-1',
        query: 'SELECT 1',
        analyze: false,
    });
    const cancellation = caller.call('cancel_query', {
        connectionId: 'connection-1',
        queryRequestId: 'query-request-1',
    });
    const columns = caller.call('get_columns', {
        connectionId: 'connection-1',
        tableName: 'users',
        schema: 'public',
    });
    const materializedViewDefinition: Promise<string> = caller.call(
        'get_materialized_view_definition',
        {
            connectionId: 'connection-1',
            viewName: 'active_users',
            schema: 'public',
        },
    );
    const selectedSchemas: Promise<string[]> = caller.call('get_selected_schemas', {
        connectionId: 'connection-1',
    });
    const updatedRows: Promise<number> = caller.call('update_record', {
        connectionId: 'connection-1',
        table: 'files',
        pkMap: {id: 1},
        colName: 'payload',
        newVal: 'BLOB:4:application/octet-stream:AAECAw==',
    });
    const blob = caller.call('fetch_blob', {
        connectionId: 'connection-1',
        table: 'files',
        pkMap: {id: 1},
        colName: 'payload',
    });
    const viewDefinition: Promise<string> = caller.call('get_view_definition', {
        connectionId: 'connection-1',
        viewName: 'active_users',
        schema: 'public',
    });
    const passwordChange: Promise<void> = caller.call('set_db_user_password', {
        connectionId: 'connection-1',
        user: 'app',
        host: '%',
        password: 'write-only-secret',
    });
    const config = caller.call('get_config', undefined);
    const savedConfig: Promise<void> = caller.call('save_config', {
        config: {language: 'en', formatterTabWidth: 2},
    });
    const editorPreferences = caller.call('load_editor_preferences', {
        connectionId: 'connection-1',
    });
    const sessionSelection: Promise<string[]> = caller.call('get_last_open_connections', undefined);
    const savedQueries = caller.call('get_saved_queries', {
        connectionId: 'connection-1',
    });
    const history = caller.call('get_query_history', {
        connectionId: 'connection-1',
    });
    const deletedSavedQuery: Promise<void> = caller.call('delete_saved_query', {
        connectionId: 'connection-1',
        id: 'saved-query-1',
    });
    const notebookContent: Promise<string | null> = caller.call('load_notebook', {
        connectionId: 'connection-1',
        notebookId: 'notebook-1',
    });
    const savedNotebook: Promise<void> = caller.call('save_notebook', {
        connectionId: 'connection-1',
        notebookId: 'notebook-1',
        content: '{}',
    });
    const notebooks = caller.call('list_notebooks', {
        connectionId: 'connection-1',
    });
    const pluginRegistry = caller.call('fetch_plugin_registry', undefined);
    const pluginInstall: Promise<void> = caller.call('install_plugin', {
        pluginId: 'postgres-driver',
        version: '1.2.3',
        registryUrl: 'https://registry.example/api',
    });
    const pluginCancellation: Promise<boolean> = caller.call('cancel_plugin_install', {
        pluginId: 'postgres-driver',
    });
    const pluginReadme = caller.call('fetch_plugin_readme', {
        slug: 'postgres-driver',
        locale: 'en',
    });
    const pluginRestart: Promise<void> = caller.call('restart_plugin_process', {
        pluginId: 'postgres-driver',
    });
    const mcpStatus = caller.call('get_mcp_status', undefined);
    const installedMcpClient: Promise<string> = caller.call('install_mcp_config', {
        clientId: 'claude',
    });
    const logs = caller.call('get_logs', {
        request: {limit: 100, level_filter: 'ERROR'},
    });
    const logSettings = caller.call('get_log_settings', undefined);
    const processes = caller.call('get_process_list', undefined);
    const systemStats = caller.call('get_system_stats', undefined);
    const childProcesses = caller.call('get_tabularis_children', undefined);
    const clearedLogs: Promise<void> = caller.call('clear_logs', undefined);
    const toggledLogging: Promise<void> = caller.call('set_log_enabled', {
        enabled: true,
    });
    const resizedLogBuffer: Promise<void> = caller.call('set_log_max_size', {
        maxSize: 1000,
    });

    const themeCatalog = caller.call('get_theme_catalog', undefined);
    const uploadedThemePreview = caller.call('preview_local_theme_package', {
        uploadToken: 'upload-1',
    });
    const serverThemeInstall = caller.call('install_local_theme_package', {
        path: '/srv/themes/nord.zip',
        packageName: 'acme/nord',
        expectedDigest: 'digest',
    });
    const uiState: Promise<Readonly<Record<string, unknown>>> = caller.call('get_ui_state', {
        keys: ['tabularis_sidebar_width'],
    });
    const savedUiState: Promise<UiStateSetOutcome | null> = caller.call('set_ui_state', {
        key: 'tabularis_sidebar_width',
        value: 320,
    });
    const swappedUiState: Promise<UiStateSetOutcome | null> = caller.call('set_ui_state', {
        key: 'tabularis:filter-presets',
        value: {conn: {}},
        expected: {value: null},
    });
    const sqlFile: Promise<string> = caller.call('read_sql_file', {
        path: '/srv/sql/report.sql',
    });
    // @ts-expect-error A local archive is either uploaded or a server path, never both.
    caller.call('preview_local_theme_package', {path: '/a.zip', uploadToken: 't'});
    // @ts-expect-error UI state writes need a key.
    caller.call('set_ui_state', {value: 1});
    // @ts-expect-error The expected value is wrapped, so null can mean "no value".
    caller.call('set_ui_state', {key: 'k', value: 1, expected: null});

    // @ts-expect-error Log limits must be numeric.
    caller.call('get_logs', {request: {limit: '100'}});
    // @ts-expect-error Plugin identifiers are required for lifecycle mutations.
    caller.call('install_plugin', {version: '1.2.3'});
    // @ts-expect-error Notebook operations require explicit connection scoping.
    caller.call('load_notebook', {notebookId: 'notebook-1'});
    // @ts-expect-error Saved-query mutations require explicit connection scoping.
    caller.call('delete_saved_query', {id: 'saved-query-1'});
    // @ts-expect-error execute_query requires a connection id.
    caller.call('execute_query', {query: 'SELECT 1'});
    // @ts-expect-error Unknown commands must use the tracked escape hatch.
    caller.call('get_unmigrated_data', undefined);
    // @ts-expect-error The response of execute_query is not a string.
    const wrongResponse: Promise<string> = caller.call('execute_query', {
        connectionId: 'connection-1',
        query: 'SELECT 1',
    });

    const unmigratedResult: Promise<unknown> = caller.callUnmigrated(
        'get_unmigrated_data',
        {connectionId: 'connection-1'},
        {
            task: 'WEB-050',
            callSite: 'src/example.ts:10',
            reason: 'The command has not been added to CommandMap yet.',
        },
    );
    caller.callUnmigrated(
        // @ts-expect-error Migrated commands cannot bypass their typed contract.
        'execute_query',
        {},
        {
            task: 'WEB-050',
            callSite: 'src/example.ts:20',
            reason: 'Invalid bypass attempt.',
        },
    );
    // @ts-expect-error Every unmigrated call must include tracking metadata.
    caller.callUnmigrated('get_unmigrated_data', {});

    void [
        debugMode,
        sshProfiles,
        credentialProfiles,
        createdCredentialProfile,
        updatedCredentialProfile,
        deletedCredentialProfile,
        askpassResponse,
        queryResult,
        columns,
        materializedViewDefinition,
        selectedSchemas,
        updatedRows,
        blob,
        viewDefinition,
        passwordChange,
        config,
        savedConfig,
        editorPreferences,
        sessionSelection,
        savedQueries,
        history,
        deletedSavedQuery,
        notebookContent,
        savedNotebook,
        notebooks,
        pluginRegistry,
        pluginInstall,
        pluginCancellation,
        pluginReadme,
        pluginRestart,
        mcpStatus,
        installedMcpClient,
        logs,
        logSettings,
        processes,
        systemStats,
        childProcesses,
        clearedLogs,
        toggledLogging,
        resizedLogBuffer,
        explainResult,
        cancellation,
        wrongResponse,
        unmigratedResult,
        themeCatalog,
        uploadedThemePreview,
        serverThemeInstall,
        uiState,
        savedUiState,
        swappedUiState,
        sqlFile,
    ];
}

function assertEventContract(subscriber: EventSubscriber): void {
    subscriber.subscribe('database-dropped', (payload) => {
        const connectionId: string = payload.connectionId;
        const database: string = payload.database;
        void [connectionId, database];
    });

    subscriber.subscribe('schema-changed', (payload) => {
        const connectionId: string = payload.connectionId;
        void connectionId;
    });

    subscriber.subscribe('ssh-askpass://request', (payload) => {
        const id: number = payload.id;
        const prompt: string = payload.prompt;
        void [id, prompt];
    });

    subscriber.subscribe('query-status', (payload) => {
        const requestId: string = payload.requestId;
        const status: 'started' | 'completed' | 'failed' = payload.status;
        void [requestId, status];
    });

    subscriber.subscribe('ui-state://changed', (payload) => {
        const key: string = payload.key;
        void key;
    });
    subscriber.subscribe('theme-catalog-changed', () => undefined);

    // @ts-expect-error database-dropped does not carry a batch id.
    subscriber.subscribe('database-dropped', (payload) => payload.batch_id);
    // @ts-expect-error Unknown event names are rejected.
    subscriber.subscribe('untracked-event', () => undefined);
}

type ExecuteQueryRequest = CommandRequest<'execute_query'>;
type ExecuteQueryResponse = CommandResponse<'execute_query'>;
type DatabaseDroppedEnvelope = EventEnvelope<'database-dropped'>;

const executeQueryAuthorization: CommandAuthorization<'execute_query'> = 'database';
const sshAuthorization: CommandAuthorization<'get_ssh_connections'> = 'local-admin';
const listCredentialProfilesAuthorization: CommandAuthorization<'list_credential_profiles'> =
    'local-admin';
const createCredentialProfileAuthorization: CommandAuthorization<'create_credential_profile'> =
    'local-admin';
const askpassAuthorization: CommandAuthorization<'respond_ssh_askpass'> = 'sensitive';
const passwordAuthorization: CommandAuthorization<'set_db_user_password'> = 'sensitive';
const userListAuthorization: CommandAuthorization<'get_db_users'> = 'sensitive';
const configAuthorization: CommandAuthorization<'get_config'> = 'local-admin';
const editorPreferencesAuthorization: CommandAuthorization<'load_editor_preferences'> = 'database';
const sessionSelectionAuthorization: CommandAuthorization<'get_last_open_connections'> = 'session';
const savedQueryAuthorization: CommandAuthorization<'save_query'> = 'database';
const queryHistoryAuthorization: CommandAuthorization<'get_query_history'> = 'database';
const notebookAuthorization: CommandAuthorization<'save_notebook'> = 'database';
const pluginInstallAuthorization: CommandAuthorization<'install_plugin'> = 'local-admin';
const mcpAuthorization: CommandAuthorization<'install_mcp_config'> = 'local-admin';
const logReadAuthorization: CommandAuthorization<'get_logs'> = 'sensitive';
const clearLogsAuthorization: CommandAuthorization<'clear_logs'> = 'local-admin';
const taskStatsAuthorization: CommandAuthorization<'get_system_stats'> = 'sensitive';
const themeCatalogAuthorization: CommandAuthorization<'get_theme_catalog'> = 'session';
const themeImportAuthorization: CommandAuthorization<'import_theme'> = 'local-admin';
const proxySecretAuthorization: CommandAuthorization<'set_proxy_password'> = 'sensitive';
const uiStateAuthorization: CommandAuthorization<'set_ui_state'> = 'session';
// @ts-expect-error Personal theme writes change host files.
const wrongThemeAuthorization: CommandAuthorization<'create_personal_theme'> = 'session';
// @ts-expect-error Plugin installation is never a plain session operation.
const wrongPluginAuthorization: CommandAuthorization<'install_plugin'> = 'session';
// @ts-expect-error execute_query is not a local-admin operation.
const wrongAuthorization: CommandAuthorization<'execute_query'> = 'local-admin';
const rpcFailure: RpcFailure = {
    ok: false,
    error: {
        code: 'QUERY_FAILED',
        message: 'Query failed',
        details: null,
        requestId: 'request-1',
    },
};
const failureWithoutRequestId: RpcFailure = {
    ok: false,
    // @ts-expect-error Errors must expose the request id used for diagnostics.
    error: {
        code: 'QUERY_FAILED',
        message: 'Query failed',
        details: null,
    },
};

void assertCommandContract;
void assertEventContract;
void (null as unknown as ExecuteQueryRequest);
void (null as unknown as ExecuteQueryResponse);
void (null as unknown as DatabaseDroppedEnvelope);
void executeQueryAuthorization;
void sshAuthorization;
void listCredentialProfilesAuthorization;
void createCredentialProfileAuthorization;
void askpassAuthorization;
void passwordAuthorization;
void userListAuthorization;
void configAuthorization;
void editorPreferencesAuthorization;
void sessionSelectionAuthorization;
void savedQueryAuthorization;
void queryHistoryAuthorization;
void notebookAuthorization;
void pluginInstallAuthorization;
void mcpAuthorization;
void logReadAuthorization;
void clearLogsAuthorization;
void taskStatsAuthorization;
void wrongPluginAuthorization;
void wrongAuthorization;
void rpcFailure;
void failureWithoutRequestId;
void themeCatalogAuthorization;
void themeImportAuthorization;
void proxySecretAuthorization;
void uiStateAuthorization;
void wrongThemeAuthorization;
