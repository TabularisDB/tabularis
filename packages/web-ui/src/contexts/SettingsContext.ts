import {createContext} from 'react';
import type {AppLanguage} from '@/i18n/config';
import {DEFAULT_MASKING_PATTERNS} from '@/utils/columnMasking';
import type {AutocompleteKeywordCase} from '@/utils/autocomplete';
import type {NullDisplay} from '@/utils/nullDisplay';
import {DEFAULT_DISABLED_SMELL_RULES, type SqlSmellRule} from '@/utils/sqlSmells/analyze';
import type {GlobalProxySettings, ProxyOverride} from '@/types/proxy';
import type {CopyFormat} from '@/utils/clipboard';

export type {AppLanguage, CopyFormat};
/** How NULL is written when rows are copied as CSV or Markdown ("" writes an empty field). */
export type CopyNullLabel = 'null' | 'NULL' | '';
export type DefaultSortDirection = 'asc' | 'desc';
/** Row density of the result grid: today's rows, or shorter rows with less padding. */
export type ResultGridDensity = 'comfortable' | 'compact';
export type AiProvider =
    | 'chatgpt'
    | 'openai'
    | 'anthropic'
    | 'openrouter'
    | 'requesty'
    | 'api-route'
    | 'ollama'
    | 'custom-openai'
    | 'minimax'
    | (string & {});
export type ERDiagramLayout = 'LR' | 'TB';
export type WindowDecorationsMode = 'automatic' | 'alwaysShow' | 'alwaysHide';
export const TITLE_BAR_ITEMS = ['logo', 'connection', 'database', 'schema', 'table'] as const;
export type TitleBarItem = (typeof TITLE_BAR_ITEMS)[number];

export interface PluginConfig {
    interpreter?: string;
    settings?: Record<string, unknown>;
    /** Per-plugin override of `pluginCallTimeoutSeconds`. Unset inherits the global value; 0 disables the timeout. */
    callTimeoutSeconds?: number;
    /** Per-plugin override of `pluginShutdownGraceSeconds`. Unset inherits the global value. */
    shutdownGraceSeconds?: number;
}

/** One entry in the append-only driver-migration history. Kept even after an
 * undo so a filed issue has the before/after to attach. */
export interface DriverMigrationRecord {
    /** Connection that was migrated. */
    connectionId: string;
    /** Driver id migrated from (e.g. the built-in "postgres"). */
    fromDriver: string;
    /** Driver id migrated to (e.g. the plugin "postgresql"). */
    toDriver: string;
    /** ISO-8601 timestamp of the migration. */
    migratedAt: string;
    /** Whether the post-migration "Switched — Undo" toast was dismissed. */
    toastDismissed?: boolean;
}

/** Whether a built-in driver's migration is opt-in or forced. Flipping to
 * "forced" is a separate, later decision; the default everywhere is "opt-in". */
export type MigrationMode = 'opt-in' | 'forced';

export type ManualCommitCloseAction = 'ask' | 'commit' | 'rollback';

export interface Settings {
    resultPageSize: number; // Changed from queryLimit to match backend config
    language: AppLanguage;
    /** IANA timezone name (e.g. "Asia/Tokyo") for rendering timestamps, or "auto" to follow the OS timezone. */
    displayTimezone?: string;
    fontFamily: string;
    fontSize: number;
    /** Whole desktop interface scale in percent; separate from font preferences. */
    interfaceScale?: number;
    /** Colorize query result cell values by their data type. Default: false. */
    resultColorByType?: boolean;
    /** Per-type hex color overrides for result cell values (keys: number, string, date, boolean). */
    resultTypeColors?: Record<string, string>;
    /** Keep the result grid's column headers pinned to the top while scrolling. Default: true. */
    stickyColumnHeaders?: boolean;
    /** Shade every other result grid row for easier scanning. Default: false. */
    resultZebraStripes?: boolean;
    /** Result grid row density: "comfortable" (default, 35 px rows) or "compact" (shorter rows that follow the font size). */
    resultGridDensity?: ResultGridDensity;
    /** Where the row count, pagination and edit toolbars of a result sit: above the grid ("top", default) or below it ("bottom"). */
    resultToolbarPosition?: 'top' | 'bottom';
    /** Where the editor's open tabs sit: along the top ("horizontal") or down the left ("vertical"). Default: "horizontal". */
    tabLayout?: 'horizontal' | 'vertical';
    /** Show a thick bar in the active connection's color along the bottom of the window. Default: false. */
    connectionColorBar?: boolean;
    /** Default sort direction on the first column header click in the data grid: "asc" (default) or "desc". */
    defaultSortDirection?: DefaultSortDirection;
    rememberTableLayout?: boolean;
    /** Font used for query result cells. A font name from AVAILABLE_FONTS, a custom family, or RESULT_FONT_INHERIT to follow the interface font. Default: "JetBrains Mono". */
    resultFontFamily?: string;
    aiEnabled: boolean;
    aiInlineCompletionEnabled?: boolean;
    aiProvider: AiProvider | null;
    aiModel: string | null;
    aiCustomModels?: Record<string, string[]>;
    aiOllamaPort?: number;
    aiCustomOpenaiUrl?: string;
    aiCustomOpenaiModel?: string;
    autoCheckUpdatesOnStartup?: boolean;
    /** Last plugin release shown in a startup notification, keyed by plugin id. */
    notifiedPluginVersions?: Record<string, string>;
    releaseChannel?: 'stable' | 'nightly';
    loggingEnabled?: boolean;
    maxLogEntries?: number;
    erDiagramDefaultLayout?: ERDiagramLayout;
    copyFormat?: CopyFormat;
    /** How NULL values are shown in the data grid. Display only: copy and export are unchanged. Default: "default". */
    nullDisplay?: NullDisplay;
    csvDelimiter?: string;
    /** Whether copied CSV output includes a header row. Default: true. */
    csvIncludeHeaders?: boolean;
    /** How NULL is written when rows are copied as CSV or Markdown. Default: "null". */
    copyNullLabel?: CopyNullLabel;
    /** Whether the row editor sidebar follows row selection. Default: true. */
    rowEditorFollowSelection?: boolean;
    /** Scroll the grid to a clicked cell that is only partly visible. Default: true. */
    scrollToClickedCell?: boolean;
    groupSidebarConnectionsByFolder?: boolean;
    christmasMode?: boolean;
    /** What happens on double-click of a data cell: "inline" (edit in place), "sidebar" (open in row editor), "both" (inline + update sidebar). Default: "inline". */
    cellDoubleClickAction?: 'inline' | 'sidebar' | 'both';
    activeExternalDrivers?: string[];
    /** Base URL of the Tabularium plugin registry. Defaults to the built-in instance when unset. */
    tabulariumRegistryUrl?: string;
    plugins?: Record<string, PluginConfig>;
    /** Seconds the host waits for a plugin to answer a single call. 0 disables the timeout. Default: 120. */
    pluginCallTimeoutSeconds?: number;
    /** Seconds in-flight plugin calls may run after shutdown is requested. 0 waits until they finish. Default: 2. */
    pluginShutdownGraceSeconds?: number;
    editorTheme?: string;
    editorFontFamily?: string;
    editorFontSize?: number;
    editorLineHeight?: number;
    editorTabSize?: number;
    editorWordWrap?: boolean;
    editorMinimap?: boolean;
    /** Render ordinary spaces and tabs. Default: selection. */
    editorRenderWhitespace?: 'none' | 'selection' | 'all';
    /** Highlight invisible Unicode and look-alike characters in SQL. Default: true. */
    editorHighlightInvisibleCharacters?: boolean;
    editorShowLineNumbers?: boolean;
    editorAcceptSuggestionOnEnter?: boolean;
    /** Enable Vim keybindings in SQL editors. Default: false. */
    editorVimMode?: boolean;
    runStatementUnderCursor?: boolean;
    /** Show a run button in the SQL editor's gutter beside each statement. Default: true. */
    editorStatementRunButtons?: boolean;
    /** Case of SQL keywords inserted by autocomplete. Default: "match". */
    autocompleteKeywordCase?: AutocompleteKeywordCase;
    /** Mark unresolved tables, columns and aliases in PostgreSQL SELECT statements. Default: false. */
    sqlDiagnosticsEnabled?: boolean;
    /** Mark advisory SQL smells (SELECT *, missing `;`, ...) with quick-fixes. Default: false. */
    sqlSmellsEnabled?: boolean;
    /** Smell rules left out while smells are on. Default: `missingSemicolon`, the noisiest. */
    sqlSmellsDisabledRules?: SqlSmellRule[] | null;
    /** Delay destructive-query and production-write confirmations for five seconds. Default: false. */
    safetyConfirmationDelayEnabled?: boolean;
    /** Send a desktop notification when a long-running query finishes while the window is unfocused. Default: true. */
    notifyLongQueries?: boolean;
    /** Minimum execution time in seconds before a finished query triggers a notification. Default: 20. */
    notifyLongQueriesThresholdSec?: number;
    /** What closing a tab or disconnecting does with a Manual commit
     * transaction that holds changes. Default: "ask". */
    manualCommitCloseAction?: ManualCommitCloseAction;
    // SQL Formatter
    formatterKeywordCase?: 'upper' | 'lower' | 'preserve';
    formatterIndentStyle?: 'standard' | 'tabularLeft' | 'tabularRight';
    formatterTabWidth?: number;
    formatterUseTabs?: boolean;
    formatterFunctionCase?: 'upper' | 'lower' | 'preserve';
    formatterLinesBetweenQueries?: number;
    formatterDenseOperators?: boolean;
    formatterPreset?: 'tabularis-default' | 'compact' | 'verbose';
    formatterInsertSemicolons?: boolean;
    formatterQualifyIdentifiers?: boolean;
    formatterExpandStar?: boolean;
    pingInterval?: number;
    autoReconnect?: boolean;
    queryHistoryMaxEntries?: number;
    showWelcome?: boolean;
    /** Reconnect to the last active connection on startup. Default: true. */
    autoConnectLastConnection?: boolean;
    /** Maximize the window on startup. Default: false. */
    startMaximized?: boolean;
    /** Controls whether Tauri uses native window decorations. */
    windowDecorations?: WindowDecorationsMode;
    /** macOS only: show the window buttons inside the app instead of in a separate title bar. Default: false. */
    overlayTitleBar?: boolean;
    /** What the merged title bar shows. Default: everything. */
    titleBarItems?: TitleBarItem[];
    // AI / MCP safety
    aiAuditEnabled?: boolean;
    aiAuditMaxEntries?: number;
    aiSessionGapMinutes?: number;
    mcpOutputFormat?: 'json' | 'toon';
    mcpReadonlyDefault?: boolean;
    mcpReadonlyConnections?: string[];
    mcpEnabled?: boolean;
    mcpDisabledDefault?: boolean;
    mcpDisabledConnections?: string[];
    mcpAllowedConnections?: string[];
    cliAllowedConnections?: string[];
    mcpApprovalMode?: 'off' | 'writes_only' | 'all';
    mcpApprovalTimeoutSeconds?: number;
    mcpPreflightExplain?: boolean;
    mcpUndoCapture?: boolean;
    mcpApprovalAlwaysOnTop?: boolean;
    mcpApprovalNotifySound?: boolean;
    // Automatic connections backup
    /** When backups run: "manual" (default), "interval", "onClose" or "onLaunch". */
    backupMode?: 'manual' | 'interval' | 'onClose' | 'onLaunch';
    /** Directory the backup files are written to. */
    backupDirectory?: string;
    /** Minutes between automatic backups in interval mode. Default: 1440. */
    backupIntervalMinutes?: number;
    /** Number of backup files kept before rotation. Default: 10. */
    backupRetention?: number;
    /** Backup destination: "local" (default) or "webdav". */
    backupTarget?: 'local' | 'webdav';
    /** WebDAV collection URL the backups are uploaded into. */
    backupWebdavUrl?: string;
    /** WebDAV username; the password lives in the OS keychain. */
    backupWebdavUsername?: string;
    // Scheduled database content backup
    /** Daily scheduled backup plan for database contents (Milestone 1). */
    databaseBackupPlan?: import('../types/databaseBackup').DatabaseBackupPlan;
    // Privacy
    /** Mask values of sensitive columns in the results grid (display only). Default: true. */
    columnMaskingEnabled?: boolean;
    /** Column-name patterns (case-insensitive substring) that trigger masking. */
    columnMaskingPatterns?: string[];
    /** Per-connection `table.column` include/exclude overrides, keyed by connection id. */
    columnMaskingOverrides?: Record<string, {include?: string[]; exclude?: string[]}>;
    /** Append-only record of every connection migrated between built-in and
     * plugin drivers. Kept even after an undo. */
    driverMigrationHistory?: DriverMigrationRecord[];
    /** Map of pluginId → list of capability-gap feature names already reported,
     * so the same user isn't prompted to re-report a gap already filed. */
    knownCapabilityGaps?: Record<string, string[]>;
    /** Per built-in driver id → migration mode. Defaults to "opt-in" when unset;
     * flipping an entry to "forced" is a separate, later decision. */
    migrationModeByDriver?: Record<string, MigrationMode>;
    /** Shared custom proxy endpoint and per-scope routing modes. */
    proxy?: GlobalProxySettings;
    /** Per AI-provider proxy overrides. */
    aiProviderProxies?: Partial<Record<AiProvider, ProxyOverride>>;
}

export interface SettingsContextType {
    settings: Settings;
    /** Overloaded: pass a plain value, or an updater that receives the
     * *current* value at the moment the state update actually runs (React's
     * functional-setState pattern) rather than whatever was in scope when
     * `updateSetting` was called. Needed for any read-then-append onto a
     * setting — e.g. a migration-history array — from inside an async loop
     * that calls `updateSetting` more than once: a caller that captures
     * `settings.foo` once, before the loop starts, and reuses that same
     * snapshot on every iteration only ever appends onto that first snapshot,
     * so every write but the last is silently overwritten by the one after it.
     * No `Settings` field is itself function-typed, so the two signatures
     * don't collide at any call site.
     *
     * `alreadySaved` only takes over a value the caller has just saved itself. */
    updateSetting: {
        <K extends keyof Settings>(
            key: K,
            value: Settings[K],
            options?: {alreadySaved: boolean},
        ): Promise<void>;
        <K extends keyof Settings>(
            key: K,
            updater: (prev: Settings[K]) => Settings[K],
        ): Promise<void>;
    };
    /** Atomically persists a partial batch of settings via a single `save_config` call,
     * updating local state only after persistence succeeds and rejecting on failure. */
    updateSettings: (patch: Partial<Settings>) => Promise<void>;
    isLoading: boolean;
    /** True only after the saved settings loaded successfully from the backend. */
    settingsLoaded: boolean;
    isLanguageReady: boolean;
    isLanguageSettled: boolean;
}

export const SettingsContext = createContext<SettingsContextType | undefined>(undefined);

export const DEFAULT_SETTINGS: Settings = {
    resultPageSize: 500,
    language: 'auto',
    displayTimezone: 'auto',
    fontFamily: 'System',
    fontSize: 14,
    interfaceScale: 100,
    resultColorByType: false,
    resultTypeColors: {},
    stickyColumnHeaders: true,
    resultZebraStripes: false,
    resultGridDensity: 'comfortable',
    resultToolbarPosition: 'top',
    tabLayout: 'horizontal',
    connectionColorBar: false,
    christmasMode: true,
    defaultSortDirection: 'asc',
    rememberTableLayout: true,
    scrollToClickedCell: true,
    resultFontFamily: 'JetBrains Mono',
    aiEnabled: false,
    aiInlineCompletionEnabled: false,
    aiProvider: null,
    aiModel: null,
    aiCustomModels: undefined,
    aiOllamaPort: 11434,
    aiCustomOpenaiUrl: '',
    aiCustomOpenaiModel: '',
    loggingEnabled: true,
    maxLogEntries: 1000,
    copyFormat: 'csv',
    nullDisplay: 'default',
    csvDelimiter: ',',
    csvIncludeHeaders: true,
    copyNullLabel: 'null',
    erDiagramDefaultLayout: 'LR',
    editorFontFamily: 'JetBrains Mono',
    editorFontSize: 14,
    editorLineHeight: 1.5,
    editorTabSize: 2,
    editorWordWrap: true,
    editorMinimap: false,
    editorHighlightInvisibleCharacters: true,
    editorRenderWhitespace: 'selection',
    editorShowLineNumbers: true,
    editorAcceptSuggestionOnEnter: true,
    editorVimMode: false,
    runStatementUnderCursor: true,
    editorStatementRunButtons: true,
    autocompleteKeywordCase: 'match',
    sqlDiagnosticsEnabled: false,
    sqlSmellsEnabled: false,
    sqlSmellsDisabledRules: [...DEFAULT_DISABLED_SMELL_RULES],
    safetyConfirmationDelayEnabled: false,
    notifyLongQueries: true,
    notifyLongQueriesThresholdSec: 20,
    manualCommitCloseAction: 'ask',
    formatterKeywordCase: 'upper',
    formatterIndentStyle: 'standard',
    formatterTabWidth: 2,
    formatterUseTabs: false,
    formatterFunctionCase: 'preserve',
    formatterLinesBetweenQueries: 1,
    formatterDenseOperators: false,
    formatterPreset: 'tabularis-default',
    formatterInsertSemicolons: false,
    formatterQualifyIdentifiers: false,
    formatterExpandStar: false,
    pingInterval: 30,
    autoReconnect: false,
    queryHistoryMaxEntries: 500,
    autoConnectLastConnection: true,
    startMaximized: false,
    windowDecorations: 'automatic',
    overlayTitleBar: false,
    titleBarItems: [...TITLE_BAR_ITEMS],
    aiAuditEnabled: true,
    aiAuditMaxEntries: 5000,
    aiSessionGapMinutes: 10,
    mcpOutputFormat: 'json',
    mcpReadonlyDefault: false,
    mcpReadonlyConnections: [],
    mcpEnabled: true,
    mcpDisabledDefault: false,
    mcpDisabledConnections: [],
    mcpAllowedConnections: [],
    cliAllowedConnections: [],
    mcpApprovalMode: 'writes_only',
    mcpApprovalTimeoutSeconds: 120,
    mcpPreflightExplain: true,
    mcpUndoCapture: true,
    mcpApprovalAlwaysOnTop: true,
    mcpApprovalNotifySound: true,
    backupMode: 'manual',
    backupDirectory: '',
    backupIntervalMinutes: 1440,
    backupRetention: 10,
    databaseBackupPlan: undefined,
    columnMaskingEnabled: true,
    columnMaskingPatterns: DEFAULT_MASKING_PATTERNS,
    columnMaskingOverrides: {},
};
