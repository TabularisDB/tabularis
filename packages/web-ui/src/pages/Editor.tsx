import {toErrorMessage} from '@/utils/errors';
import {tabIsRunning} from '@/utils/transactionMode';
import {Select} from '@/components/ui/Select';
import {useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo, useId} from 'react';
import {useAutoRefresh} from '@/hooks/useAutoRefresh';
import {hasPendingTableEdits, reloadDiscardsEdits, tableRefreshIdentity} from '@/utils/autoRefresh';
import {useLocation, useNavigate} from 'react-router-dom';
import {useTranslation} from 'react-i18next';
import {
    buildDuplicatedTab,
    canDuplicateTab,
    canRenameTab,
    getTabDisplayTitle,
    getTabFullTitle,
    reconstructTableQuery,
    resolveTabPageSize,
} from '@/utils/editor';
import {shouldShowStatementSuccess} from '@/utils/resultPresentation';
import {
    formatRowsForCopy,
    copyTextToClipboard,
    sqlUpdateBlocker,
    type CopyFormat,
} from '@/utils/clipboard';
import {onActivationKey, isTypingTarget} from '@/utils/keyboardEvents';
import {
    exportShortensBlobs,
    formatResultForExport,
    defaultExportScope,
    hasUnloadedRows,
    resolveExportScope,
    type ExportScope,
    getLoadedRowsExportLimit,
    getExportFileType,
    type EditorExportFormat,
    type ResultExportFormat,
} from '@/utils/resultExport';
import {serializePkKey, buildPkMap, updateSortClause} from '@/utils/dataGrid';
import {
    COLUMN_LOCK_MESSAGE_KEYS,
    countTableInstances,
    findSiblingRowIdentities,
    isJoinCellLocked,
    JoinUpdateConflictError,
    joinWriteCells,
    removeJoinCellCopies,
    resolveJoinChange,
    type JoinEditGridBinding,
    type JoinEditModel,
} from '@/utils/columnEditability';
import {
    getJoinRowCells,
    planJoinTableSaves,
    type JoinStagedEdit,
    type TableRowSaves,
} from '@/utils/joinEditSaves';
import {useJoinEditModel} from '@/hooks/useJoinEditModel';
import {useResultForeignKeys} from '@/hooks/useResultForeignKeys';
import {
    createGridHistory,
    recordGridEdit,
    undoGridEdit,
    redoGridEdit,
    canUndoGrid,
    canRedoGrid,
    clonePendingChanges,
    clonePendingDeletions,
    clonePendingInsertions,
    clonePendingOriginalValues,
    type GridPendingSnapshot,
    type PendingOriginalValuesMap,
} from '@/utils/gridUndo';
import {TONE_SOFT_BG_CLASS, TONE_TEXT_CLASS, tint} from '@/utils/tones';
import {buildKeylessUpdatePlan, resolveRowIdentity} from '@/utils/rowIdentity';
import {
    buildRowOriginalValues,
    buildSelectRowByPkSql,
    capturePendingOriginalValue,
    capturePendingOriginalValueCopies,
    keepPendingOriginalValues,
    mergeConflictOriginals,
    releasePendingOriginalValue,
    saveGridEditsWithConflictHandling,
    type InspectedServerRow,
    type PendingRowSaveInput,
    type RowConflictResolution,
    type RowEditConflict,
    type SaveGridEditsBatchResult,
} from '@/utils/gridConflicts';
import {
    getTableDataChangeScope,
    isMultiDatabaseCapable,
    isSchemaBasedMultiDb,
    usesMultiDatabaseLayout,
    resolveHistoryDatabase,
    resolveFlatMultiDbTabDatabase,
    resolveTabQuerySchema,
    selectFlatMultiDbTabDatabase,
    toFlatMultiDbTabTarget,
} from '@/utils/database';
import {
    findDriverManifest,
    isReadonly,
    speaksGenericSql,
    supportsExplain,
    usesQueryDocuments,
} from '@/utils/driverCapabilities';
import {canShowPreviewAction, supportsDmlPreview} from '@/utils/dmlPreview';
import type {DmlPreview} from '@/api/contract';
import {useClickOutside} from '@/hooks/useClickOutside';
import {DANGEROUS_QUERY_I18N} from '@/hooks/useDangerousQueryGuard';
import {useProductionGuard} from '@/hooks/useProductionGuard';
import {useQueryGuards} from '@/hooks/useQueryGuards';
import {
    generateTempId,
    initializeNewRow,
    validatePendingInsertion,
    insertionToBackendData,
} from '@/utils/pendingInsertions';
import {AiQueryModal} from '@/components/modals/AiQueryModal';
import {AiExplainModal} from '@/components/modals/AiExplainModal';
import {AiDropdownButton} from '@/components/ui/AiDropdownButton';
import {AiSqlEditPanel} from '@/components/ui/AiSqlEditPanel';
import {useAiPanelDocking} from '@/hooks/useAiPanelDocking';
import {captureSqlSelection, type SqlSelection} from '@/utils/aiSqlEdit';
import {VisualExplainModal} from '@/components/modals/VisualExplainModal';
import {
    Play,
    Cloud,
    Plus,
    Minus,
    Download,
    Square,
    ChevronDown,
    ChevronUp,
    Save,
    SaveAll,
    Bookmark,
    X,
    Database,
    Table as TableIcon,
    FileCode,
    FolderOpen,
    Network,
    ChevronLeft,
    ChevronRight,
    ChevronsLeft,
    ChevronsRight,
    ArrowLeft,
    ArrowRight,
    ArrowLeftToLine,
    ArrowRightToLine,
    XCircle,
    Trash2,
    Undo2,
    Redo2,
    Check,
    BookOpen,
    UsersRound,
    Activity,
    Pencil,
    Pin,
    PinOff,
    Hash,
    Loader2,
    Copy,
    FileText,
    FileJson,
    FileSpreadsheet,
    Maximize2,
    Minimize2,
    ExternalLink,
    CheckCircle2,
    Eye,
} from 'lucide-react';
import {invoke} from '@tauri-apps/api/core';
import {TableToolbar, type ToolbarStructuredFilters} from '@/components/ui/TableToolbar';
import {TransactionControls} from '@/components/ui/TransactionControls';
import {FormatSqlSplitButton} from '@/components/ui/FormatSqlSplitButton';
import type {DataGridCommandTarget} from '@/components/ui/DataGrid';
import {OrderedDataGrid} from '@/components/ui/OrderedDataGrid';
import {MultiResultPanel} from '@/components/ui/MultiResultPanel';
import {ErrorDisplay} from '@/components/ui/ErrorDisplay';
import {buildFixQueryPrompt} from '@/utils/aiFixPrompt';
import {PageIndicator} from '@/components/ui/PageIndicator';
import {PageSizeSelector} from '@/components/ui/PageSizeSelector';
import {LazyResultChart} from '@/components/ui/LazyResultChart';
import {totalPageCount} from '@/utils/pagination';
import {RowRangeLabel} from '@/components/ui/RowRangeLabel';
import {batchSnapshotLimit, isSnapshotResult, snapshotPage} from '@/utils/batchSnapshot';
import {ResultViewToggle} from '@/components/ui/ResultViewToggle';
import {LazyResultMap} from '@/components/ui/LazyResultMap';
import {useRevealRow} from '@/hooks/useRevealRow';
import type {ResultView} from '@/utils/resultChart';
import {TransposeIcon} from '@/components/icons/TransposeIcon';
import {HiddenColumnsIndicator} from '@/components/ui/HiddenColumnsIndicator';
import {NewRowModal} from '@/components/modals/NewRowModal';
import {QuerySelectionModal} from '@/components/modals/QuerySelectionModal';
import {ConfirmModal} from '@/components/modals/ConfirmModal';
import {ExplainSelectionModal} from '@/components/modals/ExplainSelectionModal';
import {DmlPreviewModal} from '@/components/modals/DmlPreviewModal';
import {GridEditConflictModal} from '@/components/modals/GridEditConflictModal';
import {DeleteImpactModal} from '@/components/modals/DeleteImpactModal';
import {useDeleteImpactConfirmation} from '@/hooks/useDeleteImpactConfirmation';
import {pendingEditsUnchanged} from '@/utils/deleteImpact';
import {useTabSwitcher} from '@/hooks/useTabSwitcher';
import {TabSwitcherModal} from '@/components/modals/TabSwitcherModal';
import {QueryModal} from '@/components/modals/QueryModal';
import {QueryParamsModal} from '@/components/modals/QueryParamsModal';
import {ErrorModal} from '@/components/modals/ErrorModal';
import {VisualQueryBuilder} from '@/components/ui/VisualQueryBuilder';
import {ContextMenu} from '@/components/ui/ContextMenu';
import {ExportProgressModal, type ExportStatus} from '@/components/modals/ExportProgressModal';
import {
    splitQueries,
    splitStatements,
    splitBatches,
    findStatementAtOffset,
    extractTableName,
    getExplainableQueries,
    statementLabel,
    type Statement,
} from '@/utils/sql';
import {findNextStatementStart, optionsFor, type DialectInput} from '@/utils/sqlSplitter';
import {resolveSqlSyntax} from '@/utils/sqlSyntax';
import {canStripSqlComments, stripSqlComments} from '@/utils/stripSqlComments';
import {resolveRunTarget, type RunContext} from '@/utils/runTarget';
import {
    createResultEntries,
    clearEntryScrollTops as clearScrollTopsForTab,
    createEntriesFromResultSets,
    updateResultEntry,
    removeResultEntry,
    removeOtherEntries,
    removeEntriesToRight,
    removeEntriesToLeft,
    findActiveEntry,
} from '@/utils/multiResult';
import {extractQueryParams, interpolateQueryParams} from '@/utils/queryParameters';
import {formatDuration, formatTimingTooltip} from '@/utils/formatTime';
import {useTimingLabels} from '@/hooks/useTimingLabels';
import {useResultChartState} from '@/hooks/useResultChartState';
import {isDocumentParadigm} from '@/utils/documentView';
import {DocumentView} from '@/components/ui/DocumentView';
import {useHiddenColumns} from '@/hooks/useHiddenColumns';
import {useColumnOrder} from '@/hooks/useColumnOrder';
import {useDateTimeColumns} from '@/hooks/useDateTimeColumns';
import {notifyQueryFinished} from '@/utils/queryNotification';
import {
    buildSyncPayload,
    applyAction,
    RESULTS_ACTION_EVENT,
    RESULTS_READY_EVENT,
    RESULTS_CLOSED_EVENT,
    RESULTS_COPY_EVENT,
    RESULTS_SYNC_EVENT,
    type CopiedRows,
    type ResultsCopyPayload,
    type ResultsWindowActionHandlers,
} from '@/utils/resultsWindowSync';
import type {
    ResultsSessionAction,
    ResultsSessionClosed,
    ResultsSessionRequest,
    ResultsSessionSnapshot,
} from '@/platform/secondaryWindowSessions';
import {SqlEditorWrapper, type SqlFormatMetadataOptions} from '@/components/ui/SqlEditorWrapper';
import {PluginWorkspaceView} from '@/components/plugins/PluginWorkspaceView';
import {inlineSchema, inlineTables} from '@/utils/aiInlineCompletion';
import {NotebookView} from '@/components/notebook/NotebookView';
import {UserManagementView} from '@/components/users/UserManagementView';
import {ServerSessionsView} from '@/components/sessions/ServerSessionsView';
import {supportsServerSessionBlockingChains} from '@/utils/blockingChains';
import {supportsServerSessionCancel} from '@/utils/serverSessions';
import {useSqlAutocompleteRegistration} from '@/hooks/useSqlAutocompleteRegistration';
import {useSqlDiagnosticsOptions} from '@/hooks/useSqlDiagnosticsOptions';
import {getTableColumns} from '@/utils/autocomplete';
import {createNotebook, renameNotebook} from '@/utils/notebookStore';
import type {OnMount, Monaco} from '@monaco-editor/react';
import {useAlert} from '@/hooks/useAlert';
import {useToast} from '@/hooks/useToast';
import {useDatabase} from '@/hooks/useDatabase';
import {useDrivers} from '@/hooks/useDrivers';
import {getConnectionAccent} from '@/utils/driverUI';
import {resolveTabLayout} from '@/utils/tabLayout';
import {useSavedQueries} from '@/hooks/useSavedQueries';
import {useQueryHistory} from '@/hooks/useQueryHistory';
import {ActiveTabPath} from '@/components/layout/TitleBarParts';
import {useOverlayTitleBar} from '@/hooks/useOverlayTitleBar';
import {useSettings} from '@/hooks/useSettings';
import {refreshConnectionTransactions, useTabTransactions} from '@/hooks/useTabTransactions';
import {useTabTransactionMode} from '@/hooks/useTabTransactionMode';
import {useEditor} from '@/hooks/useEditor';
import {useConnectionLayoutContext} from '@/hooks/useConnectionLayoutContext';
import {useKeybindings} from '@/hooks/useKeybindings';
import {usePlatformCapabilities} from '@/hooks/usePlatformCapabilities';
import {openSqlFile, saveSqlFile} from '@/utils/sqlFileTransfer';
import {
    charColumnToUtf16Column,
    getLinkedFileConflict,
    getLinkedFolderErrorKey,
    readLinkedSqlFile,
    savedLinkedFileTab,
    writeLinkedSqlFile,
    type LinkedFileConflictKind,
} from '@/utils/linkedFolders';
import {LinkedFileConflictModal} from '@/components/modals/LinkedFileConflictModal';
import {useSecondaryWindows} from '@/hooks/useSecondaryWindows';
import type {
    BatchStatementResult,
    QueryResult,
    Tab,
    PendingInsertion,
    ForeignKey,
    EditorNavigationIntent,
    EditorNavigationRequest,
} from '@/types/editor';
import {createEditorNavigationIntent, parseEditorNavigationIntent} from '@/utils/editorNavigation';
import {confirmEditorRequest, editorRequestStep, takeEditorRequest} from '@/utils/editorRequests';
import {CommandPaletteScopeBridge} from '@/components/layout/CommandPaletteScopeBridge';
import type {CommandScope} from '@/types/commands';
import {ROOT_COMMAND_SCOPE_ID} from '@/utils/commandScopeStore';
import {createActiveEditorCommands} from '@/utils/editorCommands';
import {
    SQL_BOOKMARK_ACTIONS,
    runSqlBookmarkCommand,
    type SqlBookmarkCommand,
} from '@/utils/sqlEditorBookmarks';
import {runSqlEditorAction, SQL_EDITOR_ACTIONS} from '@/utils/sqlEditorActions';
import {buildForeignKeyFilterClause, getReferencedSchema} from '@/utils/foreignKeys';
import {followableSources, pickResultForeignKeys} from '@/utils/resultForeignKeys';
import {
    buildCellValueFilterClause,
    combineFilterClauses,
    type CellValueFilterOperator,
} from '@/utils/cellValueFilter';
import {
    buildDocumentFilter,
    combineDocumentFilters,
    resolveTypedValue,
} from '@/utils/documentFilter';
import {normalizeClauseQuotes} from '@/utils/smartQuotes';
import {
    getColumnStatsSource,
    loadColumnStats,
    loadPluginColumnStats,
    type ColumnStats,
    type ColumnStatsSupport,
    type PluginColumnStatsFetcher,
} from '@/utils/columnStats';
import {filterHistoryKey, recordFilterHistory} from '@/utils/filterHistory';
import {clampTabGap, getAdjacentTabGap} from '@/utils/tabDnd';
import {getBulkClosedTabIds} from '@/utils/tabPins';
import {
    isPinnedResultShown,
    pinResult,
    showPinnedResult,
    unpinResult,
    usePinnedResult,
} from '@/hooks/usePinnedResult';
import {useMaskedColumns} from '@/hooks/useMaskedColumns';
import {createPinnedResult, getPinUnavailableReason} from '@/utils/pinnedResult';
import {
    PinnedResultSwitch,
    PinnedResultView,
    PinResultButton,
} from '@/components/ui/PinnedResultView';
import {usePinUnavailableMessage} from '@/hooks/usePinUnavailableMessage';
import {
    createSqlFileTab,
    getSqlFileName,
    hasUnsavedSqlFileTabs,
    isSqlFileDirty,
    savedSqlFileTab,
} from '@/utils/sqlFile';
import {RelatedRecordsPanel} from '@/components/ui/RelatedRecordsPanel';
import {getTabScrollState, getAdjacentTabIndex, isFocusedPane} from '@/utils/tabScroll';
import {computeAutoScrollSpeed} from '@/utils/notebookDnd';
import {buildExportFileName} from '@/utils/exportFileName';
import clsx from 'clsx';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {createRequestId} from '@/api/errors';
import {downloadGeneratedFile, downloadTextFile} from '@/utils/fileDownloads';
import {useUiState} from '@/hooks/useUiState';
import {UI_STATE_KEYS, uiStateStore} from '@/utils/uiStateStore';
import {DEFAULT_EDITOR_PANEL_HEIGHT, resolveEditorPanelHeight} from '@/utils/editorPanelHeight';
import {useTableLayout} from '@/hooks/useTableLayout';
import {
    getTableLayout,
    hiddenIndicesToNames,
    reconcileStructuredFilters,
    resolveLayoutHiddenColumns,
    sanitizeSortClauseForColumns,
    sanitizeTableLayouts,
    tableLayoutScope,
    updateTableLayout,
} from '@/utils/tableLayout';
import {restoreDocumentSort} from '@/utils/documentSort';
import {filterPresetsLocation} from '@/utils/filterPresets';
import {NO_HIDDEN_COLUMNS} from '@/utils/hiddenColumns';
import {buildStructuredFilterClause, type FilterCombinator} from '@/utils/filterBar';

const LOADED_ROWS_EXPORT_MIME_TYPES: Record<ResultExportFormat, string> = {
    csv: 'text/csv',
    json: 'application/json',
    ndjson: 'application/x-ndjson',
    markdown: 'text/markdown',
    'sql-insert': 'application/sql',
    html: 'text/html',
};

const NO_COLUMNS: string[] = [];
const COPY_FORMAT_OPTIONS: CopyFormat[] = ['csv', 'json', 'sql-insert', 'sql-update', 'markdown'];
const COPY_FORMAT_LABELS: Record<CopyFormat, string> = {
    csv: 'CSV',
    json: 'JSON',
    'sql-insert': 'SQL INSERT',
    'sql-update': 'SQL UPDATE',
    markdown: 'Markdown',
};
const CSV_DELIMITER_OPTIONS = [',', ';', '\t', '|'];
// Execution units: one per `GO` batch on T-SQL, one per statement elsewhere.
function splitBatchQueries(sql: string, dialect: DialectInput): string[] {
    return splitBatches(sql, dialect).map((statement) => statement.text);
}

// Resolves the statement the cursor is currently inside (TablePlus-style
// "run statement at cursor"), used by both the Run and Explain actions.
function getStatementAtCursor(
    editor: Parameters<OnMount>[0],
    dialect: DialectInput,
    split = splitBatches,
): Statement | undefined {
    const model = editor.getModel();
    const position = editor.getPosition();
    if (!model || !position) return undefined;
    const offset = model.getOffsetAt(position);
    const statements = split(model.getValue(), dialect);
    return findStatementAtOffset(statements, offset);
}

interface RunQueryOptions {
    paramsOverride?: Record<string, string>;
    filterOverride?: string;
    sortOverride?: string;
    limitOverride?: number;
    preservePendingChanges?: {
        pendingChanges?: Record<
            string,
            {pkOriginalValue: unknown; changes: Record<string, unknown>}
        >;
        pendingDeletions?: Record<string, unknown>;
        pendingInsertions?: Record<string, PendingInsertion>;
        pendingOriginalValues?: PendingOriginalValuesMap;
    };
    /**
     * Skips tab state (which may not have re-rendered yet) when the page size is
     * changed and re-run in the same handler; 0 = no pagination.
     */
    pageSizeOverride?: number;
    background?: boolean;
    automatic?: boolean;
    /** For a run the user did not start: a single read, enforced by the driver. */
    readOnly?: boolean;
    /** Called once the run is certain: guards confirmed and parameters filled in. */
    onAccepted?: () => void;
    /**
     * Called if the run is dropped without running: the user declined to discard
     * unsaved edits or closed the parameters dialog, or another prompt was already
     * waiting for an answer.
     */
    onDeclined?: () => void;
    /**
     * Started from the main window's editor (Run, a gutter button), so it may ask
     * for parameters there even while the tab's results are shown in a detached window.
     */
    fromEditor?: boolean;
    /** The user already agreed to drop the tab's unsaved grid edits, so this run does not ask again. */
    discardConfirmed?: boolean;
}

const NO_VIEW_NAMES: ReadonlySet<string> = new Set();

interface EditorProps {
    /** Split panes provide a connection id; the routed editor owns the root scope. */
    commandScopeId?: string;
}

/** The source column's type; a result with no single table has none to use. */
function getForeignKeySourceType(tab: Tab, fk: ForeignKey): string | undefined {
    if (!tab.activeTable) return undefined;
    return tab.columnMetadata?.find((c) => c.name === fk.column_name)?.data_type;
}

export const Editor = ({commandScopeId}: EditorProps) => {
    const client = useTabularisClient();
    const platform = usePlatformCapabilities();
    const {openResultsWindow, closeResultsWindow} = useSecondaryWindows();
    const {t} = useTranslation();
    const {
        activeConnectionId,
        connections,
        views,
        materializedViews,
        activeDriver,
        activeSchema,
        activeCapabilities,
        selectedDatabases,
        connectionDataMap,
        activeConnectionName,
        activeDatabaseName,
        tables,
        schemaDataMap,
        databaseDataMap,
        nestedDatabaseDataMap,
    } = useDatabase();
    const {allDrivers} = useDrivers();
    const {explorerConnectionId} = useConnectionLayoutContext();
    const {settings} = useSettings();
    const overlayTitleBar = useOverlayTitleBar();
    const {saveQuery} = useSavedQueries();
    const {addEntry: addHistoryEntry} = useQueryHistory();
    const {
        tabs,
        activeTab,
        activeTabId,
        updateTab,
        reorderTab,
        setTabPinned,
        updateResultEntry: patchResultEntry,
        addTab,
        setActiveTabId,
        closeTab,
        closeAllTabs,
        closeOtherTabs,
        closeTabsToLeft,
        closeTabsToRight,
        getAutoRefreshSchedule,
        getRecentTabIds,
        tabsLoaded,
        reopenClosedTab,
        canReopenClosedTab,
    } = useEditor();
    const selectedRowIndices = useMemo(
        () => new Set(activeTab?.selectedRows ?? []),
        [activeTab?.selectedRows],
    );
    const location = useLocation();
    const {matchesShortcut, isMac} = useKeybindings();
    const timingLabels = useTimingLabels();
    const {showAlert} = useAlert();
    const {showToast} = useToast();

    // The toolbar's Commit and Rollback. A failure leaves the state the
    // backend reports, so the buttons stay right.
    const endTabTransaction = useCallback(
        async (tab: Tab, end: 'commit_query_session' | 'rollback_query_session') => {
            try {
                await client.call(end, {connectionId: tab.connectionId, sessionId: tab.id});
            } catch (error) {
                showAlert(t('editor.transaction.endFailed', {error: toErrorMessage(error)}), {
                    kind: 'error',
                });
            }
        },
        [client, showAlert, t],
    );
    const navigate = useNavigate();

    const driverReadonly = isReadonly(activeCapabilities);
    const driverSupportsExplain = supportsExplain(activeCapabilities);
    const driverSupportsDmlPreview = supportsDmlPreview(activeCapabilities);
    // The connection's resolved SQL syntax (`sql_dialect` preset plus any
    // declared `sql_syntax`), passed wherever a dialect is needed. Cached per
    // capabilities, so it is as stable as the dialect string it replaces.
    const activeDialect = resolveSqlSyntax(activeCapabilities);

    // Editor panes stay mounted (hidden with display:none) so Monaco never
    // remounts. Render them sorted by id, decoupled from the tab-strip order:
    // reordering tabs must not make React move live Monaco DOM nodes.
    const paneTabs = useMemo(() => [...tabs].sort((a, b) => a.id.localeCompare(b.id)), [tabs]);

    const [tabContextMenu, setTabContextMenu] = useState<{
        x: number;
        y: number;
        tabId: string;
    } | null>(null);
    const [editingTabId, setEditingTabId] = useState<string | null>(null);
    const [editingTabTitle, setEditingTabTitle] = useState('');

    const [errorModal, setErrorModal] = useState<{
        isOpen: boolean;
        message: string;
    }>({isOpen: false, message: ''});

    const conflictBatchSeqRef = useRef(0);
    const [gridConflictState, setGridConflictState] = useState<{
        batchId: number;
        isOpen: boolean;
        tabId: string;
        connectionId: string;
        tableName: string;
        schema?: string;
        database?: string;
        isKeyless: boolean;
        /** Set for a JOIN result, whose conflicts are rows of its source tables. */
        joinModel?: JoinEditModel;
        savedCount: number;
        conflicts: RowEditConflict[];
        busy: boolean;
    } | null>(null);

    const [exportState, setExportState] = useState<{
        isOpen: boolean;
        status: ExportStatus;
        rowsProcessed: number;
        fileName: string;
        errorMessage?: string;
        warningMessage?: string;
        /** Whether `cancel_export` can stop this export. */
        cancellable: boolean;
    }>({
        isOpen: false,
        status: 'exporting',
        rowsProcessed: 0,
        fileName: '',
        cancellable: false,
    });

    const [activeFkQuery, setActiveFkQuery] = useState<{
        fk: ForeignKey;
        value: unknown;
        sourceColumnType?: string;
    } | null>(null);

    useEffect(() => {
        setActiveFkQuery(null);
    }, [activeTabId]);

    // Tabs that left a transaction open. Such a tab holds a pooled connection
    // until it commits, rolls back or closes, so the state is shown on the tab
    // and the connection is released when it goes away.
    const tabTransactions = useTabTransactions();
    const tabTransactionsRef = useRef(tabTransactions);
    tabTransactionsRef.current = tabTransactions;
    const {support: manualCommitSupport, modeOf, isManualCommit} = useTabTransactionMode();
    // A failed Manual commit request, one past its deadline included, gets no
    // state event for a run that may have opened the transaction: ask the
    // backend, so Commit and Rollback show what it holds.
    const refreshAfterFailedRun = useCallback(
        (connectionId: string, tab: Tab | undefined) => {
            if (!tab || !isManualCommit(tab)) return;
            refreshConnectionTransactions(client, connectionId).catch((error: unknown) =>
                console.warn('Could not refresh the open transactions:', error),
            );
        },
        [client, isManualCommit],
    );
    const transactionHint = (tabId: string) => {
        const pending = tabTransactions.get(tabId)?.pendingStatements ?? 0;
        return pending > 0
            ? t('editor.transaction.pendingHint', {count: pending})
            : t('editor.transactionOpenHint');
    };

    useEffect(() => {
        let disposed = false;
        let unsubscribe: (() => void) | undefined;
        void client
            .subscribe('export_progress', ({rows_processed: rowsProcessed}) => {
                setExportState((prev) => ({...prev, rowsProcessed}));
            })
            .then((stop) => {
                if (disposed) stop();
                else unsubscribe = stop;
            });
        return () => {
            disposed = true;
            unsubscribe?.();
        };
    }, [client]);

    const handleTabContextMenu = (e: React.MouseEvent, tabId: string) => {
        e.preventDefault();
        e.stopPropagation();
        setTabContextMenu({x: e.clientX, y: e.clientY, tabId});
    };

    const startTabRename = useCallback((tabId: string) => {
        const tab = tabsRef.current.find((t) => t.id === tabId);
        if (!tab || !canRenameTab(tab)) return;
        setEditingTabId(tabId);
        setEditingTabTitle(tab.title);
    }, []);

    const commitTabRename = useCallback(() => {
        const tabId = editingTabId;
        if (!tabId) return;
        setEditingTabId(null);
        const title = editingTabTitle.trim();
        const tab = tabsRef.current.find((t) => t.id === tabId);
        if (!tab || !title || title === tab.title) return;
        updateTab(tabId, {title});
        // Persist the rename to the notebook file too (covers background tabs whose
        // NotebookView isn't mounted to sync the title automatically).
        if (tab.type === 'notebook' && tab.notebookId && tab.connectionId) {
            renameNotebook(tab.notebookId, tab.connectionId, title, client).catch((e) =>
                console.error('Failed to rename notebook:', e),
            );
        }
    }, [client, editingTabId, editingTabTitle, updateTab]);

    const handleConvertToConsole = useCallback(
        (tabId: string) => {
            const tab = tabsRef.current.find((t) => t.id === tabId);
            if (!tab) return;

            const effectiveSchema = activeCapabilities?.schemas === true ? tab.schema : undefined;
            const tabForQuery = {...tab, schema: effectiveSchema};
            const query =
                tab.type === 'table' && tab.activeTable
                    ? reconstructTableQuery(
                          tabForQuery,
                          activeCapabilities ?? activeDriver ?? undefined,
                      )
                    : tab.query;

            addTab({
                type: 'console',
                title: `Console - ${tab.title}`,
                query: query,
                connectionId: tab.connectionId,
            });
        },
        [addTab, activeDriver, activeCapabilities],
    );

    const [saveQueryModal, setSaveQueryModal] = useState<{
        isOpen: boolean;
        sql: string;
    }>({isOpen: false, sql: ''});

    const [queryParamsModal, setQueryParamsModal] = useState<{
        isOpen: boolean;
        sql: string;
        parameters: string[];
        pendingPageNum: number;
        pendingTabId?: string;
        mode: 'run' | 'save' | 'explain' | 'preview';
        pendingMultiQueries?: string[];
        /** The options of the run waiting for these values. */
        pendingRun?: Pick<
            RunQueryOptions,
            | 'filterOverride'
            | 'sortOverride'
            | 'limitOverride'
            | 'pageSizeOverride'
            | 'discardConfirmed'
            | 'onAccepted'
            | 'onDeclined'
            | 'fromEditor'
            | 'readOnly'
        >;
    }>({
        isOpen: false,
        sql: '',
        parameters: [],
        pendingPageNum: 1,
        mode: 'save',
    });

    const [showNewRowModal, setShowNewRowModal] = useState(false);
    const [exportMenuOpen, setExportMenuOpen] = useState(false);
    const [exportScopeChoice, setExportScopeChoice] = useState<{
        result: WeakRef<QueryResult>;
        scope: ExportScope;
    } | null>(null);
    const [isSaveMenuOpen, setIsSaveMenuOpen] = useState(false);
    // Saved across restarts and shared by every editor pane (see utils/editorPanelHeight).
    const [storedEditorHeight, setEditorHeight] = useUiState<unknown>(
        UI_STATE_KEYS.editorPanelHeight,
        DEFAULT_EDITOR_PANEL_HEIGHT,
    );
    const editorHeight = resolveEditorPanelHeight(storedEditorHeight, window.innerHeight);
    const editorHeightRef = useRef(editorHeight);
    // Root of this editor instance: the resize logic must stay scoped to it,
    // in split view every pane mounts its own Editor
    const editorRootRef = useRef<HTMLDivElement>(null);
    const [isResultsCollapsed, setIsResultsCollapsed] = useState(false);
    // Ids of tabs whose results are detached into their own separate windows (one
    // window per tab). Each window keeps showing its tab even when the user
    // switches tabs in the main window.
    const [detachedTabIds, setDetachedTabIds] = useState<Set<string>>(() => new Set());
    // Mirror of detachedTabIds for use inside callbacks/refs without re-creating
    // them or reading stale closures. Kept in sync alongside tabsRef below.
    const detachedTabIdsRef = useRef(detachedTabIds);
    const resultSessionIdsRef = useRef(new Map<string, string>());
    const resultTabIdsBySessionRef = useRef(new Map<string, string>());
    const isDragging = useRef(false);
    const rafRef = useRef<number | null>(null);
    const editorsRef = useRef<Record<string, Parameters<OnMount>[0]>>({});
    // DataGrid's scroll offset per tab (#823), kept out of tab/store state:
    // routing it through updateTab would fire EditorProvider's tabs-changed
    // effect (which persists via a Tauri invoke) on every scroll pixel.
    const scrollTopByTabIdRef = useRef<Map<string, number>>(new Map());
    // Same, for each MultiResultPanel grid, keyed `${tabId}:${entryId}`.
    const scrollTopByEntryKeyRef = useRef<Map<string, number>>(new Map());
    // Track insertion counts across tab switches so the grid only scrolls to
    // an insertion when the count on that tab actually grows (#823 follow-up).
    const prevInsertionCountByTabIdRef = useRef<Map<string, number>>(new Map());
    const [monacoInstance, setMonacoInstance] = useState<Monaco | null>(null);

    const [selectableQueries, setSelectableQueries] = useState<string[]>([]);
    // What Run would execute right now, reported by the editor on every cursor,
    // selection and content change.
    const [runContext, setRunContext] = useState<RunContext>({
        hasSelection: false,
        hasSingleSelection: false,
        statementCount: 0,
    });
    // The label only distinguishes ≤1 from >1 statements, so bail out of count
    // changes that can't affect it (typing a ';' mid-way through a script) —
    // each accepted update re-renders this whole page component.
    const handleRunContextChange = useCallback((context: RunContext) => {
        setRunContext((previous) =>
            previous.hasSelection === context.hasSelection &&
            previous.hasSingleSelection === context.hasSingleSelection &&
            previous.statementCount > 1 === context.statementCount > 1
                ? previous
                : context,
        );
    }, []);
    const [isQuerySelectionModalOpen, setIsQuerySelectionModalOpen] = useState(false);
    const {
        pending: dangerousQuery,
        guardQuery: guardQueryExecution,
        resolve: resolveDangerousQuery,
    } = useQueryGuards(activeConnectionId);
    const guardProductionWrite = useProductionGuard();
    const {confirmDeleteImpact, modalProps: deleteImpactModalProps} = useDeleteImpactConfirmation(
        client,
        activeConnectionId,
        activeCapabilities,
    );
    const tabSwitcher = useTabSwitcher({
        tabs,
        activeTabId,
        connectionId: activeConnectionId,
        enabled: isFocusedPane(explorerConnectionId, activeConnectionId),
        getRecentTabIds,
        setActiveTabId,
    });
    const [isRunDropdownOpen, setIsRunDropdownOpen] = useState(false);
    const [isDbDropdownOpen, setIsDbDropdownOpen] = useState(false);
    // Toolbar dropdowns close on outside mousedown instead of a fixed backdrop:
    // the toolbar is a CSS size container (@container), which would scope a
    // `fixed inset-0` backdrop to the toolbar itself.
    const runDropdownRef = useRef<HTMLDivElement>(null);
    const saveMenuRef = useRef<HTMLDivElement>(null);
    const exportMenuRef = useRef<HTMLDivElement>(null);
    const dbDropdownRef = useRef<HTMLDivElement>(null);
    const dataGridCommandTargetRef = useRef<DataGridCommandTarget>(null);
    const pendingSortFocusRef = useRef<{
        tabId: string;
        sortClause: string;
        columnIndex: number;
        columnName: string;
        staleResult: QueryResult | null | undefined;
        sawLoading: boolean;
    } | null>(null);
    const getResultCommands = useCallback(
        () => dataGridCommandTargetRef.current?.getResultCommands() ?? null,
        [],
    );
    useClickOutside(runDropdownRef, () => setIsRunDropdownOpen(false), isRunDropdownOpen);
    useClickOutside(saveMenuRef, () => setIsSaveMenuOpen(false), isSaveMenuOpen);
    useClickOutside(exportMenuRef, () => setExportMenuOpen(false), exportMenuOpen);
    useClickOutside(dbDropdownRef, () => setIsDbDropdownOpen(false), isDbDropdownOpen);
    const [isAiModalOpen, setIsAiModalOpen] = useState(false);
    const [aiFixPrompt, setAiFixPrompt] = useState<string | null>(null);
    const [isAiExplainModalOpen, setIsAiExplainModalOpen] = useState(false);
    const [isVisualExplainOpen, setIsVisualExplainOpen] = useState(false);
    const [visualExplainQuery, setVisualExplainQuery] = useState<string | null>(null);
    const [isExplainSelectionOpen, setIsExplainSelectionOpen] = useState(false);
    const [explainSelectableQueries, setExplainSelectableQueries] = useState<
        {query: string; index: number}[]
    >([]);
    const [isDmlPreviewOpen, setIsDmlPreviewOpen] = useState(false);
    const [dmlPreview, setDmlPreview] = useState<DmlPreview | null>(null);
    const [dmlPreviewError, setDmlPreviewError] = useState<string | null>(null);
    const [dmlPreviewLoading, setDmlPreviewLoading] = useState(false);
    // The tab the open preview belongs to, so "Run statement" runs there.
    const [dmlPreviewTabId, setDmlPreviewTabId] = useState<string | undefined>();
    // Bumped by every preview request and by closing the modal, so a late
    // response from a superseded request is dropped.
    const dmlPreviewGenerationRef = useRef(0);
    const [isCountLoading, setIsCountLoading] = useState(false);
    const [applyToAll, setApplyToAll] = useState(false);
    const [copyFormat, setCopyFormat] = useState<CopyFormat>(settings.copyFormat ?? 'csv');
    const [csvDelimiter, setCsvDelimiter] = useState(settings.csvDelimiter ?? ',');
    const [csvIncludeHeaders, setCsvIncludeHeaders] = useState(settings.csvIncludeHeaders ?? true);

    const activeTabType = activeTab?.type;
    const activeTabQuery = activeTab?.query;
    const isTableTab = activeTab?.type === 'table';
    // Grid edits commit on a pooled connection, outside the tab's transaction,
    // and could wait on its own row locks. Until they join the transaction,
    // a Manual commit console, or one that holds a transaction whatever its
    // switch shows, keeps its results read-only.
    const gridEditsOutsideTransaction =
        !!activeTab &&
        (isManualCommit(activeTab) ||
            (manualCommitSupport === 'supported' && tabTransactions.has(activeTab.id)));
    const isNotebookTab = activeTab?.type === 'notebook';
    // Users tabs render full-height like notebooks: no SQL toolbar, no results panel.
    const isUsersTab = activeTab?.type === 'users';
    const isSessionsTab = activeTab?.type === 'sessions';
    const isPluginWorkspaceTab = activeTab?.type === 'plugin-workspace';
    // Grid | Chart toggle for a query tab's single result (table tabs keep the grid).
    const resultChartEnabled =
        !!activeTab && !isTableTab && (activeTab.result?.columns.length ?? 0) > 0;
    // Document databases also get a read-only Documents view, which is their default.
    const isDocumentDriver = isDocumentParadigm(
        allDrivers.find((driver) => driver.id === activeDriver)?.paradigms,
    );
    const queryDocuments = usesQueryDocuments(activeCapabilities);
    const documentViewEnabled = isDocumentDriver && (activeTab?.result?.columns.length ?? 0) > 0;
    const resultViewEnabled = resultChartEnabled || documentViewEnabled;
    const resultViews: ResultView[] = [
        'grid',
        ...(documentViewEnabled ? (['documents'] as const) : []),
        ...(resultChartEnabled ? (['chart', 'map'] as const) : []),
    ];
    const resultChart = useResultChartState(
        resultViewEnabled ? (activeTab?.id ?? null) : null,
        documentViewEnabled ? 'documents' : 'grid',
    );
    const showResultChart = resultChartEnabled && resultChart.view === 'chart';
    const showResultMap = resultChartEnabled && resultChart.view === 'map';
    const showDocumentView = documentViewEnabled && resultChart.view === 'documents';
    // Chart, Map and Documents replace the grid, so the grid's own toolbars step aside.
    const showNonGridResult = showResultChart || showResultMap || showDocumentView;
    const {request: revealRow, reveal: revealGridRow, clear: clearRevealRow} = useRevealRow();
    // Columns hidden in the active tab's grid (#1299).
    const resultHiddenColumns = useHiddenColumns(
        activeTab?.id ?? null,
        activeTab?.result?.columns ?? [],
    );
    const resultColumnOrder = useColumnOrder(
        activeTab?.id ?? null,
        activeTab?.result?.columns ?? [],
    );
    // One read-only copy of a query tab's single result (#1869).
    const canPinResult = activeTab?.type === 'console' && !activeTab.results;
    const pinnedResult = usePinnedResult(activeTab?.type === 'console' ? activeTab.id : null);
    const liveMaskedColumns = useMaskedColumns(
        activeTab?.result?.columns ?? NO_COLUMNS,
        activeTab?.activeTable,
        activeConnectionId,
    );
    const pinUnavailableReason = useMemo(
        () =>
            canPinResult
                ? getPinUnavailableReason(
                      activeTab.result,
                      !!activeTab.isLoading,
                      liveMaskedColumns,
                  )
                : 'noColumns',
        [canPinResult, activeTab?.result, activeTab?.isLoading, liveMaskedColumns],
    );
    const pinUnavailableMessage = usePinUnavailableMessage()(pinUnavailableReason);
    const handlePinResult = () => {
        if (!activeTab?.result || !activeConnectionId || pinUnavailableReason !== null) return;
        pinResult(
            activeTab.id,
            createPinnedResult(activeTab.result, liveMaskedColumns, {
                connectionId: activeConnectionId,
                tableName: activeTab.activeTable,
            }),
        );
    };
    const isMultiDb = usesMultiDatabaseLayout(activeCapabilities, selectedDatabases);
    const tabStripId = useId();
    const consoleTarget = (tab: Tab) => {
        if (tab.type !== 'console') return undefined;
        if (isMultiDb) return resolveFlatMultiDbTabDatabase(tab, selectedDatabases);
        if (!activeCapabilities?.schemas) return undefined;
        const allDatabasesMode =
            activeConnectionId && connectionDataMap?.[activeConnectionId]?.allDatabasesMode;
        return [
            tab.database ??
                (allDatabasesMode ? undefined : selectedDatabases[0]) ??
                activeDatabaseName,
            resolveTabQuerySchema(tab, isMultiDb, selectedDatabases, activeSchema),
        ]
            .filter(Boolean)
            .join(' / ');
    };
    const tabFullTitle = (tab: Tab) => getTabFullTitle(tab, tabs, consoleTarget(tab));

    const handleOpenSqlFile = useCallback(async () => {
        try {
            const opened = await openSqlFile(platform, client, [
                {
                    name: t('editor.sqlFileFilter'),
                    extensions: ['sql', 'psql', 'pgsql'],
                },
            ]);
            if (!opened) return;
            const schema = isMultiDb ? selectedDatabases[0] : undefined;
            addTab(
                opened.kind === 'path'
                    ? createSqlFileTab(opened.path, opened.query, schema)
                    : {
                          // An uploaded copy has no host path; saving it downloads a file.
                          type: 'console',
                          title: getSqlFileName(opened.name),
                          query: opened.query,
                          ...(schema ? {schema} : {}),
                      },
            );
        } catch (error) {
            showAlert(`${t('editor.openSqlFileError')}: ${String(error)}`, {
                title: t('common.error'),
                kind: 'error',
            });
        }
    }, [addTab, client, isMultiDb, platform, selectedDatabases, showAlert, t]);

    // Save is a no-op on a clean file and on an empty console (which would
    // otherwise open a Save As dialog for nothing).
    const canSaveSqlFile = useCallback(
        (tab: Tab) => (tab.sourceFilePath ? tab.sourceFileDirty === true : !!tab.query?.trim()),
        [],
    );

    const [linkedConflict, setLinkedConflict] = useState<{
        tabId: string;
        kind: LinkedFileConflictKind;
    } | null>(null);
    const [isResolvingLinkedConflict, setIsResolvingLinkedConflict] = useState(false);

    // Linked files are written only while the disk copy still matches what the
    // tab last read or wrote; otherwise the conflict dialog decides.
    const saveLinkedSqlFile = useCallback(
        async (tab: Tab, overwrite: boolean) => {
            const link = tab.sourceFileLink;
            if (!link) return;
            const savedQuery = tab.query;
            try {
                const saved = await writeLinkedSqlFile(client, link, savedQuery, overwrite);
                updateTab(tab.id, (currentTab) =>
                    savedLinkedFileTab(
                        currentTab.sourceFileLink ?? link,
                        saved,
                        savedQuery,
                        currentTab.query,
                    ),
                );
                setLinkedConflict(null);
                showToast(t('editor.sqlFileSaved'), {kind: 'success'});
            } catch (error) {
                const kind = getLinkedFileConflict(error);
                if (kind) {
                    setLinkedConflict({tabId: tab.id, kind});
                    return;
                }
                const key = getLinkedFolderErrorKey(error);
                showAlert(`${t('editor.saveSqlFileError')}: ${key ? t(key) : String(error)}`, {
                    title: t('common.error'),
                    kind: 'error',
                });
            }
        },
        [client, showAlert, showToast, t, updateTab],
    );

    const handleSaveSqlFile = useCallback(
        async (tab: Tab, saveAs = false) => {
            if (tab.sourceFileLink && !saveAs) {
                await saveLinkedSqlFile(tab, false);
                return;
            }
            try {
                const savedQuery = tab.query;
                const saved = await saveSqlFile(platform, client, {
                    query: savedQuery,
                    title: tab.title,
                    sourceFilePath: tab.sourceFilePath,
                    saveAs,
                    filters: [
                        {
                            name: t('editor.sqlFileFilter'),
                            extensions: ['sql', 'psql', 'pgsql'],
                        },
                    ],
                });
                if (!saved) return;
                if (saved.kind === 'path') {
                    updateTab(tab.id, (currentTab) =>
                        // Save As detaches the tab from the linked folder.
                        ({
                            ...savedSqlFileTab(saved.path, savedQuery, currentTab.query),
                            sourceFileLink: undefined,
                        }),
                    );
                }
                setLinkedConflict(null);
                showToast(t('editor.sqlFileSaved'), {kind: 'success'});
            } catch (error) {
                showAlert(`${t('editor.saveSqlFileError')}: ${String(error)}`, {
                    title: t('common.error'),
                    kind: 'error',
                });
            }
        },
        [client, platform, saveLinkedSqlFile, showAlert, showToast, t, updateTab],
    );

    const linkedConflictTab = linkedConflict
        ? tabs.find((tab) => tab.id === linkedConflict.tabId)
        : undefined;

    const resolveLinkedConflict = useCallback(
        async (action: 'overwrite' | 'reload') => {
            const tab = linkedConflictTab;
            const link = tab?.sourceFileLink;
            if (!tab || !link) return;
            setIsResolvingLinkedConflict(true);
            try {
                if (action === 'overwrite') {
                    await saveLinkedSqlFile(tab, true);
                    return;
                }
                const file = await readLinkedSqlFile(client, link.folderId, link.relativePath);
                updateTab(tab.id, {
                    query: file.content,
                    sourceFilePath: file.path,
                    sourceFileContent: file.content,
                    sourceFileDirty: false,
                    sourceFileLink: {...link, version: file.version},
                });
                setLinkedConflict(null);
            } catch (error) {
                const key = getLinkedFolderErrorKey(error);
                showAlert(`${t('editor.openSqlFileError')}: ${key ? t(key) : String(error)}`, {
                    title: t('common.error'),
                    kind: 'error',
                });
            } finally {
                setIsResolvingLinkedConflict(false);
            }
        },
        [client, linkedConflictTab, saveLinkedSqlFile, showAlert, t, updateTab],
    );

    const isEditorOpen = !isTableTab && (activeTab?.isEditorOpen ?? activeTab?.type !== 'table');
    const activeResultEntry = useMemo(
        () =>
            activeTab?.results
                ? findActiveEntry(activeTab.results, activeTab.activeResultId)
                : undefined,
        [activeTab?.activeResultId, activeTab?.results],
    );
    const entryChart = useResultChartState(activeResultEntry?.id ?? null);
    const showResultTabs = useRef<(() => void) | null>(null);
    const chartSource = activeResultEntry ?? activeTab;
    const aiChartResult =
        activeTab &&
        !pinnedResult?.showing &&
        !detachedTabIds.has(activeTab.id) &&
        !chartSource?.error &&
        !chartSource?.isLoading
            ? chartSource?.result
            : null;
    // Export writes what is shown: the pinned copy's rows, never a re-run of its query.
    const pinnedExportResult = useMemo<QueryResult | undefined>(
        () =>
            pinnedResult?.showing
                ? {
                      columns: pinnedResult.pinned.columns,
                      rows: pinnedResult.pinned.rows,
                      affected_rows: 0,
                      truncated: pinnedResult.pinned.truncated,
                  }
                : undefined,
        [pinnedResult],
    );
    const activeExportResult = pinnedExportResult ?? activeResultEntry?.result ?? activeTab?.result;
    const canExportActiveResult =
        (activeExportResult?.rows.length ?? 0) > 0 || (activeExportResult?.columns.length ?? 0) > 0;
    // A result set split from a multi-set statement cannot be re-run on its own.
    const canStreamActiveResult = !pinnedExportResult && !activeResultEntry?.fromResultSets;
    const showExportScope =
        !!activeExportResult && canStreamActiveResult && hasUnloadedRows(activeExportResult);
    // The scope choice belongs to the result it was made on, the same object.
    // A new run, page or refresh shows another result, which starts on its own
    // default: a "Current results" pick never silently truncates another
    // result's export, and an "All rows" pick never re-runs another statement.
    // The result is held weakly, so an old choice does not keep its rows alive.
    const exportScope: ExportScope = !activeExportResult
        ? 'all'
        : exportScopeChoice !== null && exportScopeChoice.result.deref() === activeExportResult
          ? exportScopeChoice.scope
          : defaultExportScope(activeExportResult);

    const activeTabFlatDatabase = isMultiDb
        ? resolveFlatMultiDbTabDatabase(activeTab, selectedDatabases)
        : undefined;
    // Where the active tab's SQL runs: the database the toolbar selector shows
    // in the flat multi-db layout (#1674).
    const activeTabQuerySchema = resolveTabQuerySchema(
        activeTab,
        isMultiDb,
        selectedDatabases,
        activeSchema,
    );

    const aiEditDatabase =
        activeTabFlatDatabase ?? activeTab?.database ?? activeDatabaseName ?? undefined;
    const aiEditScope =
        settings.aiEnabled &&
        activeConnectionId &&
        activeTab?.type === 'console' &&
        !activeTab.readOnly &&
        isEditorOpen
            ? JSON.stringify([
                  activeConnectionId,
                  activeTab.id,
                  aiEditDatabase,
                  settings.aiProvider,
                  settings.aiModel,
              ])
            : null;
    const [aiSelection, setAiSelection] = useState<SqlSelection | null>(null);
    // A selection and its conversation belong to one console, database and provider.
    // Not to a schema: browsing the Explorer changes the active one, and the next
    // request reads its context from there.
    if (aiSelection && aiSelection.scope !== aiEditScope) setAiSelection(null);
    const editSelectionWithAi = useCallback(() => {
        if (!aiEditScope || !activeTabId) return;
        const selection = captureSqlSelection(editorsRef.current[activeTabId], aiEditScope);
        if (selection) setAiSelection(selection);
        else showToast(t('ai.selectSql'), {kind: 'info'});
    }, [activeTabId, aiEditScope, showToast, t]);

    const rememberTableLayout = settings.rememberTableLayout !== false;
    const activeTableLayoutDatabase = activeTab?.database ?? activeDatabaseName ?? null;
    const activeFilterHistoryScope =
        isTableTab && activeTab?.connectionId && activeTab.activeTable
            ? filterHistoryKey(
                  activeTab.connectionId,
                  activeTableLayoutDatabase,
                  activeTabQuerySchema ?? null,
                  activeTab.activeTable,
              )
            : undefined;
    const activePresetsLocation = filterPresetsLocation(
        isMultiDb,
        activeTableLayoutDatabase,
        activeTabQuerySchema ?? null,
    );
    const activeTableLayout = useTableLayout(
        activeConnectionId,
        activeTableLayoutDatabase,
        activeTabQuerySchema ?? null,
        isTableTab ? (activeTab?.activeTable ?? null) : null,
        {enabled: rememberTableLayout},
    );
    const [layoutResetVersionByTab, setLayoutResetVersionByTab] = useState<Record<string, number>>(
        {},
    );
    const bumpTabLayoutVersion = useCallback((tabId: string) => {
        setLayoutResetVersionByTab((prev) => ({...prev, [tabId]: (prev[tabId] ?? 0) + 1}));
    }, []);
    const activeTabLayoutVersion = activeTab ? (layoutResetVersionByTab[activeTab.id] ?? 0) : 0;
    const layoutRestoreGenerationRef = useRef<Record<string, number>>({});

    const activeHiddenColumns = useMemo(() => {
        if (isTableTab && activeTab?.activeTable && rememberTableLayout) {
            return resolveLayoutHiddenColumns(
                activeTableLayout.layout,
                activeTab.result?.columns ?? [],
            );
        }
        return resultHiddenColumns.hidden;
    }, [
        isTableTab,
        activeTab?.activeTable,
        activeTab?.result?.columns,
        rememberTableLayout,
        activeTableLayout.layout,
        resultHiddenColumns.hidden,
    ]);

    const handleHiddenColumnsChange = useCallback(
        (next: ReadonlySet<number>) => {
            if (isTableTab && activeTab?.activeTable && rememberTableLayout) {
                const columns = activeTab.result?.columns ?? [];
                activeTableLayout.savePatch({
                    hiddenColumns: hiddenIndicesToNames(columns, next),
                });
                return;
            }
            resultHiddenColumns.setHidden(next);
        },
        [
            isTableTab,
            activeTab?.activeTable,
            activeTab?.result?.columns,
            rememberTableLayout,
            activeTableLayout,
            resultHiddenColumns,
        ],
    );

    const handleTableColumnWidthChange = useCallback(
        (columnName: string, width: number) => {
            if (
                !isTableTab ||
                !activeTab?.activeTable ||
                !rememberTableLayout ||
                !activeConnectionId
            )
                return;
            const scope = tableLayoutScope(
                activeTableLayoutDatabase,
                activeTabQuerySchema ?? null,
                activeTab.activeTable,
            );
            const currentAll = sanitizeTableLayouts(
                uiStateStore.get<unknown>(UI_STATE_KEYS.tableLayouts.key, {}),
            );
            const currentWidths =
                getTableLayout(currentAll, activeConnectionId, scope)?.columnWidths ?? {};
            activeTableLayout.savePatch(
                {columnWidths: {...currentWidths, [columnName]: width}},
                {debounceMs: 250},
            );
        },
        [
            isTableTab,
            activeTab?.activeTable,
            rememberTableLayout,
            activeConnectionId,
            activeTableLayoutDatabase,
            activeTabQuerySchema,
            activeTableLayout,
        ],
    );

    const handleTableColumnWidthsReset = useCallback(() => {
        if (!isTableTab || !activeTab?.activeTable || !rememberTableLayout) return;
        activeTableLayout.savePatch({columnWidths: {}});
    }, [isTableTab, activeTab?.activeTable, rememberTableLayout, activeTableLayout]);

    // Update window title when the active tab changes
    useEffect(() => {
        const updateTitle = async () => {
            try {
                let title = 'tabularis';
                if (activeConnectionName && activeDatabaseName) {
                    const schemaSuffix =
                        activeSchema && activeCapabilities?.schemas === true
                            ? `/${activeSchema}`
                            : '';
                    let dbDisplay: string;
                    if (isMultiDb) {
                        dbDisplay = activeTabFlatDatabase ?? activeDatabaseName;
                    } else {
                        dbDisplay = activeDatabaseName;
                    }
                    title = `tabularis - ${activeConnectionName} (${dbDisplay}${schemaSuffix})`;
                }
                if (platform.negotiation.environment === 'browser') {
                    document.title = title;
                } else {
                    await invoke('set_window_title', {title});
                }
            } catch (e) {
                console.error('Failed to update window title', e);
            }
        };
        updateTitle();
    }, [
        activeTabId,
        activeTabFlatDatabase,
        activeConnectionName,
        activeDatabaseName,
        activeSchema,
        activeCapabilities,
        isMultiDb,
        platform,
    ]);

    // Define updateActiveTab first to be used in handleQueryChange
    const updateActiveTab = useCallback(
        (partial: Partial<Tab>) => {
            if (activeTabId) updateTab(activeTabId, partial);
        },
        [activeTabId, updateTab],
    );

    // Placeholder Logic - memoized to avoid recalculation on every render

    const placeholders = useMemo(
        () => ({
            column: activeTab?.result?.columns?.[0] || 'id',
            sort: activeTab?.result?.columns?.[0] || 'created_at',
        }),
        [activeTab?.result?.columns],
    );

    const dropdownQueries = useMemo(() => {
        if (activeTabType === 'query_builder' && activeTabQuery) {
            return [activeTabQuery];
        }
        return selectableQueries;
    }, [activeTabType, activeTabQuery, selectableQueries]);

    const tabsRef = useRef<Tab[]>([]);
    const activeTabIdRef = useRef<string | null>(null);
    const activeConnectionIdRef = useRef(activeConnectionId);
    const pendingTabCloseActionRef = useRef<(() => void) | null>(null);
    const [hasPendingSqlFileClose, setHasPendingSqlFileClose] = useState(false);
    // Last executed SQL per tab — used to preserve the loaded row count across
    // pagination of the SAME query while resetting it when the query changes.
    const lastRunQueryRef = useRef<Record<string, string>>({});
    // Database/schema each tab's last executed SQL ran in.
    const lastRunSchemaRef = useRef<Record<string, string | null | undefined>>({});
    // Database/schema the tab's foreign keys were last loaded for.
    const fkNamespaceRef = useRef<Record<string, string>>({});
    // Bumped on every runQuery call per tab so a slower, earlier run's async
    // fetchPkColumn response can detect it's stale (e.g. cursor-driven runs on
    // two different statements/tables in quick succession) and skip applying
    // its (now wrong-table) column metadata over the newer run's.
    const queryGenerationRef = useRef<Record<string, number>>({});
    const activeQueryRequestIdsRef = useRef<Set<string>>(new Set());
    // A reload that would throw away unsaved grid edits waits here for the
    // user's answer, and `proceed` runs it once they agree (#1793).
    const [discardRequest, setDiscardRequest] = useState<{
        proceed: () => void;
        cancel?: () => void;
    } | null>(null);
    // Bumped when a filter, sort or limit change is declined, so the toolbar
    // shows what is applied again instead of the text that was turned down.
    // Per tab: a change declined for one tab must not reset the toolbar, and the drafts
    // typed in it, of whichever tab is active by the time they answer.
    const [toolbarResetTokens, setToolbarResetTokens] = useState<Record<string, number>>({});
    // The same request for code that runs later than the render it came from: a
    // reload that waited in a tab's schedule must not replace a prompt already open.
    const discardRequestRef = useRef(discardRequest);
    useLayoutEffect(() => {
        discardRequestRef.current = discardRequest;
    }, [discardRequest]);
    // The "Run statement and move to next" press still waiting on a confirmation.
    const pendingAdvanceRef = useRef<(() => void) | null>(null);
    // Stable refs for functions used inside Monaco actions (which capture closures at mount time)
    const runQueryRef = useRef<typeof runQuery>(null!);
    const runMultipleQueriesRef = useRef<typeof runMultipleQueries>(null!);
    const openExplainForQueryRef = useRef<(query: string) => void>(null!);
    const activeDialectRef = useRef<typeof activeDialect>(undefined);
    // Per-editor Monaco context keys that gate the Copy SQL Without Comments
    // action, so it is hidden where the connection declares no SQL dialect.
    const stripCommentsKeysRef = useRef<Map<string, {set(value: boolean): void}>>(new Map());
    const supportsExplainRef = useRef(false);
    const requestDmlPreviewRef = useRef<(sql: string, tabId?: string) => void>(null!);
    const supportsDmlPreviewRef = useRef(false);
    const tabScrollRef = useRef<HTMLDivElement>(null);
    // Tabs run along the top by default, or down the left side when set to vertical.
    const verticalTabs = resolveTabLayout(settings.tabLayout) === 'vertical';
    const dockAiPanel = useAiPanelDocking(editorRootRef, !!aiSelection, verticalTabs);
    const resultToolbarsAtBottom = settings.resultToolbarPosition === 'bottom';
    const [canScrollLeft, setCanScrollLeft] = useState(false);
    const [canScrollRight, setCanScrollRight] = useState(false);

    useEffect(() => {
        const el = tabScrollRef.current;
        if (!el || !activeTabId) return;
        const idx = tabs.findIndex((t) => t.id === activeTabId);
        if (idx === -1) return;
        const tabEl = el.querySelectorAll('[data-tab-id]')[idx];
        tabEl?.scrollIntoView({behavior: 'smooth', block: 'nearest', inline: 'nearest'});
    }, [activeTabId, tabs]);

    const updateScrollArrows = useCallback(() => {
        const el = tabScrollRef.current;
        if (!el) return;
        const {canScrollLeft, canScrollRight} = getTabScrollState(el);
        setCanScrollLeft(canScrollLeft);
        setCanScrollRight(canScrollRight);
    }, []);

    const scrollTabs = useCallback(
        (direction: 'left' | 'right') => {
            const currentIndex = tabs.findIndex((t) => t.id === activeTabId);
            const targetIndex = getAdjacentTabIndex(currentIndex, tabs.length, direction);
            if (targetIndex === null) return;
            const targetTab = tabs[targetIndex];
            setActiveTabId(targetTab.id);
            const el = tabScrollRef.current;
            if (!el) return;
            const tabEl = el.querySelectorAll('[data-tab-id]')[targetIndex];
            tabEl?.scrollIntoView({
                behavior: 'smooth',
                block: 'nearest',
                inline: 'nearest',
            });
        },
        [tabs, activeTabId, setActiveTabId],
    );

    // Tab reordering via native HTML5 drag-and-drop. `dropPos` is a gap index
    // into `tabs` (0 = before the first tab, tabs.length = after the last);
    // `dropIndicatorOffset` is its pixel offset within the scroll container, used
    // to render the insertion line.
    const [dragTabId, setDragTabId] = useState<string | null>(null);
    const [dropPos, setDropPos] = useState<number | null>(null);
    const [dropIndicatorOffset, setDropIndicatorOffset] = useState<number | null>(null);
    const autoScrollRafRef = useRef<number | null>(null);
    const autoScrollSpeedRef = useRef(0);

    const stopTabAutoScroll = useCallback(() => {
        if (autoScrollRafRef.current !== null) {
            cancelAnimationFrame(autoScrollRafRef.current);
            autoScrollRafRef.current = null;
        }
        autoScrollSpeedRef.current = 0;
    }, []);

    // rAF loop so the tab strip keeps scrolling while the cursor is held near an
    // edge, even when no further dragover events fire (native DnD doesn't
    // auto-scroll the container on its own).
    const stepTabAutoScroll = useCallback(() => {
        const tick = () => {
            const el = tabScrollRef.current;
            const speed = autoScrollSpeedRef.current;
            if (!el || speed === 0) {
                autoScrollRafRef.current = null;
                return;
            }
            if (verticalTabs) el.scrollTop += speed;
            else el.scrollLeft += speed;
            autoScrollRafRef.current = requestAnimationFrame(tick);
        };
        tick();
    }, [verticalTabs]);

    useEffect(() => stopTabAutoScroll, [stopTabAutoScroll]);

    const handleTabDragStart = useCallback((e: React.DragEvent<HTMLDivElement>, tabId: string) => {
        e.dataTransfer.effectAllowed = 'move';
        // WebKitGTK (and Firefox) won't start a drag with an empty data store.
        e.dataTransfer.setData('text/plain', tabId);
        setDragTabId(tabId);
    }, []);

    const handleTabDragEnd = useCallback(() => {
        setDragTabId(null);
        setDropPos(null);
        setDropIndicatorOffset(null);
        stopTabAutoScroll();
    }, [stopTabAutoScroll]);

    // Pixel offset of the insertion line for a gap: the leading edge (left, or top for
    // vertical tabs) of the tab after it, or the trailing edge of the last tab.
    const tabGapOffset = useCallback(
        (gap: number): number => {
            const tabEls = Array.from(
                tabScrollRef.current?.querySelectorAll<HTMLElement>('[data-tab-id]') ?? [],
            );
            const start = (el: HTMLElement) => (verticalTabs ? el.offsetTop : el.offsetLeft);
            const next = tabEls[gap];
            if (next) return start(next);
            const last = tabEls.at(-1);
            return last ? start(last) + (verticalTabs ? last.offsetHeight : last.offsetWidth) : 0;
        },
        [verticalTabs],
    );

    const handleTabDragOver = useCallback(
        (index: number) => (e: React.DragEvent<HTMLDivElement>) => {
            if (!dragTabId) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            // First half of the tab drops before it, second half drops after it. Pinned
            // tabs stay before unpinned ones, so the gap is kept in the dragged tab's group.
            const rect = e.currentTarget.getBoundingClientRect();
            const after = verticalTabs
                ? e.clientY > rect.top + rect.height / 2
                : e.clientX > rect.left + rect.width / 2;
            const gap = clampTabGap(tabs, dragTabId, after ? index + 1 : index);
            setDropPos(gap);
            setDropIndicatorOffset(tabGapOffset(gap));
        },
        [dragTabId, tabs, tabGapOffset, verticalTabs],
    );

    // Drive edge auto-scroll from the scroll container, and fall back to
    // "drop after the last tab" when hovering empty space past the last tab.
    const handleTabsContainerDragOver = useCallback(
        (e: React.DragEvent<HTMLDivElement>) => {
            if (!dragTabId) return;
            const container = tabScrollRef.current;
            if (!container) return;
            e.preventDefault();
            const containerRect = container.getBoundingClientRect();
            const speed = verticalTabs
                ? computeAutoScrollSpeed(
                      {top: containerRect.top, bottom: containerRect.bottom},
                      e.clientY,
                  )
                : computeAutoScrollSpeed(
                      {top: containerRect.left, bottom: containerRect.right},
                      e.clientX,
                  );
            autoScrollSpeedRef.current = speed;
            if (speed !== 0 && autoScrollRafRef.current === null) {
                autoScrollRafRef.current = requestAnimationFrame(stepTabAutoScroll);
            }
            if (e.target === container) {
                const gap = clampTabGap(tabs, dragTabId, tabs.length);
                setDropPos(gap);
                setDropIndicatorOffset(tabGapOffset(gap));
            }
        },
        [dragTabId, tabs, stepTabAutoScroll, tabGapOffset, verticalTabs],
    );

    const handleTabsDrop = useCallback(
        (e: React.DragEvent<HTMLDivElement>) => {
            e.preventDefault();
            stopTabAutoScroll();
            const fromTabId = dragTabId;
            const insertAt = dropPos;
            setDragTabId(null);
            setDropPos(null);
            setDropIndicatorOffset(null);
            if (fromTabId === null || insertAt === null) return;
            reorderTab(fromTabId, insertAt);
        },
        [dragTabId, dropPos, stopTabAutoScroll, reorderTab],
    );

    const processingRef = useRef<string | null>(null);
    const pendingExecutionsRef = useRef<
        Record<string, {sql: string; page: number; readOnly?: boolean; requestId?: string}>
    >({});

    // A result that spans several tables (a JOIN) has no single table. The
    // driver's `column_sources` say where each column comes from, and the
    // grid shows why each column that can't be edited is locked.
    const joinEditEnabled =
        !!activeTab &&
        (activeTab.type === 'console' || activeTab.type === 'query_builder') &&
        !activeTab.activeTable &&
        !driverReadonly &&
        !activeTab.materialized &&
        // Only a result that really spans several table instances: a single
        // table the existing path leaves alone (aggregates, GROUP BY, ...)
        // stays as it is. That includes a JOIN whose selected columns all come
        // from one table (`SELECT o.id, o.total FROM orders o JOIN customers
        // c ...`): it is read-only, with no lock icons, because the join can
        // repeat or drop that table's rows and a save would not say so.
        countTableInstances(activeTab.result?.column_sources) > 1;
    // Only a result the model applies to needs the view names.
    const viewNames = useMemo(
        () =>
            joinEditEnabled
                ? new Set([...views, ...materializedViews].map((v) => v.name.toLowerCase()))
                : NO_VIEW_NAMES,
        [joinEditEnabled, views, materializedViews],
    );
    // Only the schema or database a saved change is written to (the scope
    // Save uses): a source table in another one stays locked, as a qualified
    // name does for a single table.
    const joinEditScope = getTableDataChangeScope(
        activeCapabilities,
        isMultiDb ? activeTabQuerySchema : activeTab?.schema,
        activeSchema,
        activeTab?.database,
    );
    const joinEditNamespace = joinEditScope.schema ?? joinEditScope.database ?? activeDatabaseName;
    const joinEditContextSchemas = useMemo(
        () => (joinEditNamespace ? [joinEditNamespace] : []),
        [joinEditNamespace],
    );
    const activeTabResultSql = activeTab
        ? (lastRunQueryRef.current[activeTab.id] ?? activeTab.lastRunQuery ?? activeTab.query)
        : null;
    const activeTabResultSchema = activeTab
        ? (lastRunSchemaRef.current[activeTab.id] ??
          activeTab.lastRunSchema ??
          activeTabQuerySchema)
        : null;
    const joinEdit = useJoinEditModel({
        client,
        connectionId: activeConnectionId,
        enabled: joinEditEnabled,
        result: activeTab?.result,
        sql: activeTabResultSql,
        viewNames,
        contextSchemas: joinEditContextSchemas,
        schema: activeTabQuerySchema,
        database: activeTab?.database,
    });
    // The result column names the grid shows: unique labels for a join result,
    // so a repeated name such as `id` gets its own lock reason.
    const gridColumnNames = joinEdit?.gridColumns ?? activeTab?.result?.columns;
    // Integer columns shown as date/time in the active tab's grid (#693).
    const resultDateTimeColumns = useDateTimeColumns(activeTab?.id ?? null, gridColumnNames ?? []);
    const joinColumnLocks = useMemo(() => {
        if (!joinEdit) return undefined;
        const locks = new Map<string, string>();
        joinEdit.columnStates.forEach((state, index) => {
            if (state.editable || !state.reason) return;
            locks.set(
                joinEdit.gridColumns[index],
                t(COLUMN_LOCK_MESSAGE_KEYS[state.reason], {
                    table: state.table,
                    columns: state.primaryKey?.join(', '),
                }),
            );
        });
        return locks;
    }, [joinEdit, t]);

    const joinEditRef = useRef<{
        model: JoinEditModel;
        sources: QueryResult['column_sources'];
    } | null>(null);
    // The grid's per-cell check: a cell is locked when its column is, or when
    // its table has no row in that result row (a LEFT JOIN without a match).
    const joinEditBinding = useMemo((): JoinEditGridBinding | null => {
        const rows = activeTab?.result?.rows;
        if (!joinEdit || !rows) return null;
        const indexByLabel = new Map(joinEdit.gridColumns.map((label, index) => [label, index]));
        return {
            isCellLocked: (rowIndex, columnLabel) => {
                const row = rows[rowIndex];
                const columnIndex = indexByLabel.get(columnLabel);
                if (!row || columnIndex === undefined) return true;
                return isJoinCellLocked(joinEdit, row, columnIndex);
            },
        };
    }, [joinEdit, activeTab?.result?.rows]);

    // A result with no single table (a JOIN, a grouped query) follows each
    // column's own source table for the FK actions.
    const resultSources = useMemo(
        () =>
            followableSources(
                activeTabResultSql ?? '',
                activeTab?.result?.column_sources,
                activeTabResultSchema,
                activeDialect,
            ),
        [
            activeTabResultSql,
            activeTab?.result?.column_sources,
            activeTabResultSchema,
            activeDialect,
        ],
    );
    const resultForeignKeysEnabled =
        !!activeTab &&
        (activeTab.type === 'console' || activeTab.type === 'query_builder') &&
        !activeTab.activeTable &&
        !activeTab.materialized &&
        !!resultSources;
    // Read keys where the shown result ran, not where the selector points now.
    const resultContextSchemas = useMemo(
        () => (activeTabResultSchema ? [activeTabResultSchema] : joinEditContextSchemas),
        [activeTabResultSchema, joinEditContextSchemas],
    );
    const resultForeignKeys = useResultForeignKeys({
        client,
        connectionId: activeConnectionId,
        enabled: resultForeignKeysEnabled,
        sources: resultSources,
        contextSchemas: resultContextSchemas,
        schema: activeTabResultSchema,
        database: activeTab?.database,
    });
    const columnForeignKeys = useMemo(
        () =>
            resultForeignKeysEnabled
                ? pickResultForeignKeys(gridColumnNames ?? [], resultSources, resultForeignKeys)
                : undefined,
        [resultForeignKeysEnabled, gridColumnNames, resultSources, resultForeignKeys],
    );

    const joinEditNullableColumns = useMemo(
        () => joinEdit?.columnMetadata.filter((c) => c.is_nullable).map((c) => c.name),
        [joinEdit],
    );

    // Identity used to address rows in UPDATE/DELETE statements: the primary
    // key when the table has one, otherwise a fallback on all comparable
    // columns (keyless tables, see resolveRowIdentity). A join result's
    // identity is the primary keys of every editable table.
    const rowIdentity = useMemo(
        () =>
            joinEdit
                ? {columns: joinEdit.pkLabels, isKeyless: false}
                : resolveRowIdentity(
                      activeTab?.pkColumns,
                      activeTab?.columnMetadata,
                      activeTab?.result?.columns,
                      activeCapabilities ?? activeDriver,
                  ),
        [
            joinEdit,
            activeTab?.pkColumns,
            activeTab?.columnMetadata,
            activeTab?.result?.columns,
            activeCapabilities,
            activeDriver,
        ],
    );

    const selectionHasPending = useMemo(() => {
        if (!activeTab) return false;
        const {pendingChanges, pendingDeletions, pendingInsertions, selectedRows, result} =
            activeTab;
        const pkColumns = rowIdentity?.columns ?? null;
        const hasGlobalPending =
            (pendingChanges && Object.keys(pendingChanges).length > 0) ||
            (pendingDeletions && Object.keys(pendingDeletions).length > 0) ||
            (pendingInsertions && Object.keys(pendingInsertions).length > 0);

        if (!selectedRows || selectedRows.length === 0) return hasGlobalPending;

        const existingRowCount = result?.rows.length || 0;

        return selectedRows.some((rowIndex) => {
            // Check if this is an insertion row (displayIndex >= existingRowCount)
            if (rowIndex >= existingRowCount) {
                // This is an insertion row
                return pendingInsertions && Object.keys(pendingInsertions).length > 0;
            }

            // This is an existing row - check for changes/deletions
            if (!result || !pkColumns || pkColumns.length === 0) return false;
            const pkIndices = pkColumns.map((c) => (gridColumnNames ?? result.columns).indexOf(c));
            if (pkIndices.some((i) => i === -1)) return false;

            const row = result.rows[rowIndex];
            if (!row) return false;
            const pkKey = serializePkKey(buildPkMap(pkColumns, row, pkIndices));
            return (
                (pendingChanges && pendingChanges[pkKey]) ||
                (pendingDeletions && pendingDeletions[pkKey])
            );
        });
    }, [activeTab, rowIdentity, gridColumnNames]);

    const hasPendingChanges = useMemo(() => {
        return (
            (activeTab?.pendingChanges && Object.keys(activeTab.pendingChanges).length > 0) ||
            (activeTab?.pendingDeletions && Object.keys(activeTab.pendingDeletions).length > 0) ||
            (activeTab?.pendingInsertions && Object.keys(activeTab.pendingInsertions).length > 0)
        );
    }, [activeTab?.pendingChanges, activeTab?.pendingDeletions, activeTab?.pendingInsertions]);

    const canUndoGridActiveTab = useMemo(
        () => canUndoGrid(activeTab?.gridHistory),
        [activeTab?.gridHistory],
    );
    const canRedoGridActiveTab = useMemo(
        () => canRedoGrid(activeTab?.gridHistory),
        [activeTab?.gridHistory],
    );
    const showPendingChangesBar = hasPendingChanges || canUndoGridActiveTab || canRedoGridActiveTab;
    // Row and copy actions act on the grid, so Chart view leaves them out. It keeps the
    // pending-changes bar while there is something to submit or roll back.
    // A join result has no table of its own, so it gets only the pending-changes
    // bar (Submit, Rollback, Undo): its edits are staged like a table's.
    const isTableResult = !!activeTab?.activeTable;
    const showDataToolbar =
        !!activeTab?.result &&
        (!showNonGridResult || hasPendingChanges) &&
        (isTableResult || (!!joinEdit && showPendingChangesBar));
    const showRowTools = isTableResult && !showNonGridResult;

    useLayoutEffect(() => {
        tabsRef.current = tabs;
        activeTabIdRef.current = activeTabId;
        activeConnectionIdRef.current = activeConnectionId;
        detachedTabIdsRef.current = detachedTabIds;
        joinEditRef.current = joinEdit
            ? {model: joinEdit, sources: activeTab?.result?.column_sources}
            : null;
    }, [
        tabs,
        activeTabId,
        activeConnectionId,
        detachedTabIds,
        joinEdit,
        activeTab?.result?.column_sources,
    ]);

    const requestTabClosure = useCallback((tabIds: string[], action: () => void) => {
        // EditorProvider releases a closed tab's session once it leaves the
        // list, and the backend then reports its transaction closed.
        const close = () => {
            setLayoutResetVersionByTab((prev) => {
                if (!tabIds.some((id) => id in prev)) return prev;
                const next = {...prev};
                for (const id of tabIds) delete next[id];
                return next;
            });
            for (const id of tabIds) {
                delete layoutRestoreGenerationRef.current[id];
            }
            action();
        };
        if (!hasUnsavedSqlFileTabs(tabsRef.current, tabIds)) {
            close();
            return;
        }
        pendingTabCloseActionRef.current = close;
        setHasPendingSqlFileClose(true);
    }, []);

    const clearEntryScrollTops = useCallback((tabId: string) => {
        clearScrollTopsForTab(scrollTopByEntryKeyRef.current, tabId);
    }, []);

    const handleDuplicateTab = useCallback(
        (tabId: string) => {
            const source = tabsRef.current.find((tab) => tab.id === tabId);
            if (!source) return;
            const duplicate = buildDuplicatedTab(source);
            if (!duplicate) return;
            addTab(duplicate, {insertAfterId: source.id, forceNew: true});
        },
        [addTab],
    );

    const handleCloseTab = useCallback(
        (tabId: string) => {
            requestTabClosure([tabId], () => {
                delete editorsRef.current[tabId];
                scrollTopByTabIdRef.current.delete(tabId);
                clearEntryScrollTops(tabId);
                prevInsertionCountByTabIdRef.current.delete(tabId);
                closeTab(tabId);
            });
        },
        [clearEntryScrollTops, closeTab, requestTabClosure],
    );

    // Bulk close actions leave pinned tabs open, so only the tabs they close are
    // checked for unsaved changes.
    const handleCloseOtherTabs = useCallback(
        (tabId: string) => {
            const tabIds = getBulkClosedTabIds(tabsRef.current, 'others', tabId);
            requestTabClosure(tabIds, () => closeOtherTabs(tabId));
        },
        [closeOtherTabs, requestTabClosure],
    );

    const handleCloseTabsToRight = useCallback(
        (tabId: string) => {
            const tabIds = getBulkClosedTabIds(tabsRef.current, 'right', tabId);
            requestTabClosure(tabIds, () => closeTabsToRight(tabId));
        },
        [closeTabsToRight, requestTabClosure],
    );

    const handleCloseTabsToLeft = useCallback(
        (tabId: string) => {
            const tabIds = getBulkClosedTabIds(tabsRef.current, 'left', tabId);
            requestTabClosure(tabIds, () => closeTabsToLeft(tabId));
        },
        [closeTabsToLeft, requestTabClosure],
    );

    const handleCloseAllTabs = useCallback(() => {
        requestTabClosure(getBulkClosedTabIds(tabsRef.current, 'all'), closeAllTabs);
    }, [closeAllTabs, requestTabClosure]);

    const cancelPendingTabClosure = useCallback(() => {
        pendingTabCloseActionRef.current = null;
        setHasPendingSqlFileClose(false);
    }, []);

    const confirmPendingTabClosure = useCallback(() => {
        const action = pendingTabCloseActionRef.current;
        pendingTabCloseActionRef.current = null;
        setHasPendingSqlFileClose(false);
        action?.();
    }, []);

    useEffect(() => {
        updateScrollArrows();
    }, [tabs, updateScrollArrows]);

    const fetchPkColumn = useCallback(
        async (
            table: string,
            generation: number,
            tabId?: string,
            tabSchema?: string,
            tabDatabase?: string,
        ) => {
            if (!activeConnectionId) return;
            const effectiveSchema = tabSchema ?? activeSchema;
            const effectiveDatabase = tabDatabase;
            const targetId = tabId || activeTabId;
            // A newer runQuery on this tab may have started (and kicked off its own
            // fetchPkColumn) while this call was still in flight — e.g. running two
            // different statements/tables back to back via cursor-driven Run. If so,
            // this response is stale and must not clobber the newer one's metadata.
            const isStale = () => !targetId || queryGenerationRef.current[targetId] !== generation;
            try {
                const [cols, fks] = await Promise.all([
                    client.call('get_columns', {
                        connectionId: activeConnectionId,
                        tableName: table,
                        ...(effectiveSchema ? {schema: effectiveSchema} : {}),
                        ...(effectiveDatabase ? {database: effectiveDatabase} : {}),
                    }),
                    client
                        .call('get_foreign_keys', {
                            connectionId: activeConnectionId,
                            tableName: table,
                            ...(effectiveSchema ? {schema: effectiveSchema} : {}),
                            ...(effectiveDatabase ? {database: effectiveDatabase} : {}),
                        })
                        .catch((e) => {
                            console.warn('Failed to fetch foreign keys:', e);
                            return [] as ForeignKey[];
                        }),
                ]);
                if (isStale()) return;
                const pks = cols.filter((c) => c.is_pk).map((c) => c.name);
                const autoInc = cols.filter((c) => c.is_auto_increment).map((c) => c.name);
                const defaultVal = cols
                    .filter((c) => c.default_value !== undefined && c.default_value !== null)
                    .map((c) => c.name);
                const nullable = cols.filter((c) => c.is_nullable).map((c) => c.name);
                if (targetId)
                    updateTab(targetId, {
                        pkColumns: pks.length > 0 ? pks : null,
                        autoIncrementColumns: autoInc,
                        defaultValueColumns: defaultVal,
                        nullableColumns: nullable,
                        columnMetadata: cols,
                        foreignKeys: fks,
                    });
            } catch (e) {
                console.error('Failed to fetch PK:', e);
                if (isStale()) return;
                // Even if PK fetch fails, set pkColumns to null to unblock the UI
                if (targetId)
                    updateTab(targetId, {
                        pkColumns: null,
                        autoIncrementColumns: [],
                        defaultValueColumns: [],
                        nullableColumns: [],
                        columnMetadata: [],
                        foreignKeys: [],
                    });
            }
        },
        [client, activeConnectionId, activeTabId, updateTab, activeSchema],
    );

    const stopQuery = useCallback(async () => {
        if (!activeConnectionId) return;
        const requestIds = [...activeQueryRequestIdsRef.current];
        try {
            if (requestIds.length === 0) {
                await client.call('cancel_query', {connectionId: activeConnectionId});
            } else {
                await Promise.allSettled(
                    requestIds.map((queryRequestId) =>
                        client.call('cancel_query', {
                            connectionId: activeConnectionId,
                            queryRequestId,
                        }),
                    ),
                );
            }
            updateActiveTab({isLoading: false});
        } catch (e) {
            console.error('Failed to stop:', e);
        }
    }, [client, activeConnectionId, updateActiveTab]);

    const runQuery = useCallback(
        async (
            sql?: string,
            pageNum: number = 1,
            tabId?: string,
            {
                paramsOverride,
                filterOverride,
                sortOverride,
                limitOverride,
                preservePendingChanges,
                pageSizeOverride,
                background: backgroundRefresh = false,
                automatic: automaticRefresh = false,
                onAccepted,
                onDeclined,
                fromEditor = false,
                discardConfirmed = false,
                readOnly = false,
            }: RunQueryOptions = {},
        ) => {
            const targetTabId = tabId || activeTabIdRef.current;
            if (!activeConnectionId || !targetTabId) return;

            const originalTab = tabsRef.current.find((t) => t.id === targetTabId);
            if (!originalTab || originalTab.type === 'plugin-workspace') return;
            // A restored builder may target a database that left the selection.
            // Its schema-qualified SQL is not safe to replay on the new default.
            const database = originalTab.database;
            if (originalTab.type === 'query_builder' && database && activeCapabilities?.schemas) {
                const available = selectedDatabases.length
                    ? selectedDatabases.includes(database)
                    : connections.some(
                          (conn) =>
                              conn.id === originalTab.connectionId &&
                              conn.params.database === database,
                      );
                if (!available) {
                    showAlert(`${t('connectionErrors.db-not-found.summary')}: ${database}`, {
                        kind: 'warning',
                    });
                    onDeclined?.();
                    return false;
                }
            }
            // Any other run clears the tab's pending edits below and its undo
            // history with them. Ask first, before the schedule or the tab is touched.
            const discardsEdits = (tab: Tab) =>
                reloadDiscardsEdits(tab, {
                    background: backgroundRefresh,
                    preserving: !!preservePendingChanges,
                    confirmed: discardConfirmed,
                });
            const askToDiscard = () => {
                // One prompt at a time. This run may be asking late, after waiting in the
                // schedule, when the user is already answering another one: leave theirs
                // be and drop this run, which has changed nothing yet.
                if (discardRequestRef.current) {
                    onDeclined?.();
                    return;
                }
                setDiscardRequest({
                    proceed: () =>
                        // The tab that asked, not whichever is active by the time they answer.
                        runQueryRef.current(sql, pageNum, targetTabId, {
                            paramsOverride,
                            filterOverride,
                            sortOverride,
                            limitOverride,
                            pageSizeOverride,
                            onAccepted,
                            onDeclined,
                            fromEditor,
                            readOnly,
                            discardConfirmed: true,
                        }),
                    cancel: onDeclined,
                });
            };
            if (discardsEdits(originalTab)) {
                askToDiscard();
                return;
            }
            const targetConnectionId = originalTab.connectionId;
            const schedule = getAutoRefreshSchedule(targetTabId);
            if (!automaticRefresh) schedule.invalidate();

            const execute = async () => {
                const targetTab = tabsRef.current.find((t) => t.id === targetTabId);
                if (!targetTab || targetTab.connectionId !== targetConnectionId) return false;
                // A reload queued behind a running query leaves the grid editable while it
                // waits, so an edit committed meanwhile is checked for here, not only above.
                if (discardsEdits(targetTab)) {
                    askToDiscard();
                    return false;
                }
                const revision = schedule.getSnapshot().revision;
                const identity = tableRefreshIdentity(targetTab);
                const canApplyRefresh = (tab: Tab) =>
                    activeTabIdRef.current === targetTabId &&
                    activeConnectionIdRef.current === targetConnectionId &&
                    schedule.getSnapshot().revision === revision &&
                    (!automaticRefresh || schedule.getSnapshot().intervalMs > 0) &&
                    !schedule.getSnapshot().editing &&
                    !dataGridCommandTargetRef.current?.isEditing() &&
                    !hasPendingTableEdits(tab) &&
                    tableRefreshIdentity(tab) === identity &&
                    // selectedRows are row indexes: new rows would shift them onto other
                    // records, so automatic ticks wait until the selection is cleared.
                    (!automaticRefresh || !tab.selectedRows?.length);
                if (
                    backgroundRefresh &&
                    (!canApplyRefresh(targetTab) || (automaticRefresh && targetTab.isLoading))
                )
                    return false;

                // When the target tab's results live in a detached window, this run was
                // triggered from that window: don't touch main-window-only UI state
                // (results panel, params modal) — it belongs to whatever tab is active here.
                const isDetached = detachedTabIdsRef.current.has(targetTabId);

                // Prefer the exact statement that produced the tab's current result
                // over the raw editor buffer — the buffer can hold several statements
                // (e.g. cursor-driven Run on one of several in the same tab), and
                // callers like pagination/refresh that omit `sql` mean "re-run what's
                // currently shown", not "run everything in the editor".
                let textToRun =
                    sql?.trim() ||
                    lastRunQueryRef.current[targetTabId] ||
                    targetTab?.lastRunQuery ||
                    targetTab?.query;
                // For Table Tabs, reconstruct query if filter/sort are present
                if (targetTab?.type === 'table' && targetTab.activeTable) {
                    const effectiveSchema =
                        activeCapabilities?.schemas === true ? targetTab.schema : undefined;
                    const tabForQuery = {...targetTab, schema: effectiveSchema};
                    textToRun = reconstructTableQuery(
                        tabForQuery,
                        activeCapabilities ?? activeDriver ?? undefined,
                        {
                            filterOverride:
                                filterOverride !== undefined ? filterOverride : undefined,
                            sortOverride: sortOverride !== undefined ? sortOverride : undefined,
                            limitOverride: limitOverride !== undefined ? limitOverride : undefined,
                            wrapLimitSubquery: true,
                        },
                    );
                }

                if (!textToRun || !textToRun.trim()) return;

                // Guard per statement: a T-SQL batch can hide a DELETE behind a SELECT.
                const mayRun = await guardQueryExecution(splitQueries(textToRun, activeDialect));
                if (!mayRun) return true;
                if (backgroundRefresh && !canApplyRefresh(targetTab)) return false;

                // Check for parameters. A query document has none: `:word` is text in a value.
                const isDocumentQuery = queryDocuments && targetTab?.type === 'table';
                const params = isDocumentQuery ? [] : extractQueryParams(textToRun, activeDialect);
                if (params.length > 0) {
                    const storedParams = paramsOverride || targetTab.queryParams || {};
                    const missingParams = params.filter(
                        (p) => storedParams[p] === undefined || storedParams[p].trim() === '',
                    );

                    // If we have missing params
                    if (missingParams.length > 0) {
                        // The params modal lives in the main window; don't pop it for a run
                        // triggered from a detached window (it would hijack the active tab).
                        if (!isDetached || fromEditor) {
                            setQueryParamsModal({
                                isOpen: true,
                                sql: textToRun,
                                parameters: params,
                                pendingPageNum: pageNum,
                                pendingTabId: targetTabId,
                                mode: 'run',
                                // What this run was asked, so the values complete the same run:
                                // an approval to discard edits stays given, a page size or
                                // filter change is still saved once it is certain.
                                pendingRun: {
                                    filterOverride,
                                    sortOverride,
                                    limitOverride,
                                    pageSizeOverride,
                                    discardConfirmed,
                                    onAccepted,
                                    onDeclined,
                                    fromEditor,
                                    readOnly,
                                },
                            });
                        } else {
                            onDeclined?.();
                        }
                        return true;
                    }

                    // Interpolate parameters before execution
                    textToRun = interpolateQueryParams(textToRun, storedParams, activeDialect);
                }

                // Automatically open the results panel when running a query — but only
                // for the main window; a detached run must not re-expand the main panel.
                if (!isDetached) {
                    setIsResultsCollapsed(false);
                }

                // Preserve total_rows across page changes so the count doesn't disappear
                const previousTotalRows = targetTab?.result?.pagination?.total_rows ?? null;

                const generation = (queryGenerationRef.current[targetTabId] ?? 0) + 1;
                queryGenerationRef.current[targetTabId] = generation;

                // A run the user starts shows its live result, not the pinned copy.
                if (!backgroundRefresh) showPinnedResult(targetTabId, false);
                updateTab(
                    targetTabId,
                    backgroundRefresh
                        ? {
                              isLoading: true,
                              isAutoRefreshing: true,
                              autoRefreshError: '',
                          }
                        : {
                              isLoading: true,
                              isAutoRefreshing: false,
                              autoRefreshError: '',
                              error: '',
                              result: null,
                              executionTime: null,
                              page: pageNum,
                              // Clear multi-result state when running a single query
                              results: undefined,
                              activeResultId: undefined,
                              // Clear pending changes and selection when running a new query (unless preserving)
                              pendingChanges: preservePendingChanges?.pendingChanges,
                              pendingDeletions: preservePendingChanges?.pendingDeletions,
                              pendingInsertions: preservePendingChanges?.pendingInsertions,
                              pendingOriginalValues: preservePendingChanges?.pendingOriginalValues,
                              // Submitting changes or running queries establishes a clean history boundary
                              gridHistory: undefined,
                              selectedRows: [],
                          },
                );
                // A fresh query's result set can be a different size (or empty), so an
                // old scroll offset from a larger one shouldn't linger (#823).
                if (!backgroundRefresh) {
                    scrollTopByTabIdRef.current.delete(targetTabId);
                    clearEntryScrollTops(targetTabId);
                }
                onAccepted?.();

                const shouldRecordHistory =
                    targetTab?.type === 'console' || targetTab?.type === 'query_builder';

                const schema = resolveTabQuerySchema(
                    targetTab,
                    isMultiDb,
                    selectedDatabases,
                    activeSchema,
                );
                // For history: store the tab's database (not the schema) so replay
                // reopens the tab scoped to the right database. The schema is NOT the
                // database — storing it as `database` made replay open the primary
                // instead of the source database, and for a plain single-database
                // connection it made replay try to connect to a database literally named
                // after the schema (e.g. "public"). See resolveHistoryDatabase in
                // utils/database.ts.
                const historyDb = resolveHistoryDatabase(
                    {database: targetTab?.database, schema: targetTab?.schema},
                    isMultiDb,
                    activeDatabaseName,
                    schema,
                );

                const start = performance.now();
                const queryRequestId = createRequestId();
                activeQueryRequestIdsRef.current.add(queryRequestId);

                try {
                    // Per-tab page size (falling back to the global Result Page Size)
                    // drives pagination; the "Total Limit" input is handled in the SQL.
                    // undefined disables pagination entirely (the user picked "All").
                    const pageSize = resolveTabPageSize(
                        pageSizeOverride ?? targetTab.pageSize,
                        settings.resultPageSize,
                    );
                    const res = await client.call(
                        'execute_query',
                        {
                            connectionId: targetConnectionId,
                            query: textToRun,
                            limit: pageSize,
                            page: pageNum,
                            // One statement at a time is how a transaction is driven: BEGIN,
                            // the changes, a verifying SELECT, COMMIT. Without the session the
                            // run would land on a different pooled connection each time.
                            sessionId: targetTabId,
                            manualCommit: !!targetTab && isManualCommit(targetTab),
                            ...(readOnly ? {readOnly} : {}),
                            ...(schema ? {schema} : {}),
                            ...(targetTab?.database ? {database: targetTab.database} : {}),
                        },
                        {requestId: queryRequestId, cancellationId: queryRequestId},
                    );
                    const end = performance.now();
                    const latestTab = tabsRef.current.find((tab) => tab.id === targetTabId);
                    if (backgroundRefresh && (!latestTab || !canApplyRefresh(latestTab)))
                        return false;

                    // A single statement can return several result sets (e.g. a MySQL
                    // CALL to a procedure with multiple SELECTs): show them as separate
                    // result tabs, reusing the multi-statement results UI. Row editing
                    // metadata (activeTable / pkColumns) is skipped — procedure output
                    // is not row-editable.
                    if (res.additional_results && res.additional_results.length > 0) {
                        const entries = createEntriesFromResultSets(
                            targetTabId,
                            textToRun,
                            res,
                            end - start,
                            t('editor.multiResult.resultSetPrefix'),
                        );
                        // A newer run on this tab owns the displayed result.
                        if (queryGenerationRef.current[targetTabId] === generation) {
                            updateTab(targetTabId, {
                                results: entries,
                                activeResultId: entries[0].id,
                                result: null,
                                executionTime: end - start,
                                isLoading: false,
                                activeTable: null,
                                pkColumns: null,
                            });
                        }
                        if (shouldRecordHistory) {
                            addHistoryEntry(
                                textToRun,
                                end - start,
                                'success',
                                null,
                                null,
                                historyDb,
                                targetConnectionId,
                            );
                        }
                        // Automatic ticks never notify: a background window would get one on
                        // every refresh once the query crosses the threshold.
                        if (!automaticRefresh) {
                            void notifyQueryFinished({
                                enabled: settings.notifyLongQueries,
                                thresholdSec: settings.notifyLongQueriesThresholdSec,
                                durationMs: end - start,
                                content: {
                                    title: t('editor.queryNotification.successTitle'),
                                    body: t('editor.queryNotification.body', {
                                        tab: targetTab.title,
                                        duration: formatDuration(end - start),
                                    }),
                                },
                            });
                        }
                        return;
                    }

                    // Fetch PK column if this is a Table Tab (activeTable is authoritative
                    // and fixed there) OR if the query references a table. A console/query
                    // tab's activeTable is just a leftover from whatever ran last on it —
                    // trusting it here would skip re-deriving the table for a *different*
                    // statement run on the same tab (e.g. cursor-driven Run on statement 2
                    // after statement 1 already set activeTable).
                    const currentTab = tabsRef.current.find((t) => t.id === targetTabId);
                    let tableName =
                        currentTab?.type === 'table' ? currentTab.activeTable : undefined;

                    if (!tableName && textToRun) {
                        const extracted = extractTableName(textToRun, schema ?? activeDatabaseName);
                        // Reject views and materialized views — they are not row-editable
                        // (materialized views only accept REFRESH, not INSERT/UPDATE/DELETE).
                        if (
                            extracted &&
                            !views.some((v) => v.name === extracted) &&
                            !materializedViews.some((v) => v.name === extracted)
                        ) {
                            tableName = extracted;
                        }
                    }

                    // A newer runQuery may have started on this tab while this one was
                    // in flight (e.g. cursor-driven Run on two different statements back
                    // to back). Drop this now-stale response instead of clobbering the
                    // newer one's displayed result/table, and keep pagination, count
                    // and export on the statement that is shown.
                    const isStaleRun = queryGenerationRef.current[targetTabId] !== generation;
                    const isSameQuery = lastRunQueryRef.current[targetTabId] === textToRun;
                    if (!isStaleRun) {
                        lastRunQueryRef.current[targetTabId] = textToRun;
                        lastRunSchemaRef.current[targetTabId] = schema;
                    }
                    const resultWithCount =
                        res.pagination &&
                        res.pagination.total_rows === null &&
                        previousTotalRows !== null &&
                        isSameQuery
                            ? {
                                  ...res,
                                  pagination: {
                                      ...res.pagination,
                                      total_rows: previousTotalRows,
                                  },
                              }
                            : res;

                    const fkNamespace = `${currentTab?.database ?? ''}\u0000${schema ?? ''}`;
                    const previousFkNamespace = fkNamespaceRef.current[targetTabId];
                    const namespaceChanged =
                        previousFkNamespace !== undefined && previousFkNamespace !== fkNamespace;
                    if (!isStaleRun) {
                        fkNamespaceRef.current[targetTabId] = fkNamespace;
                        updateTab(targetTabId, (tab) =>
                            backgroundRefresh && !canApplyRefresh(tab)
                                ? {}
                                : {
                                      result: resultWithCount,
                                      // Kept on the tab, as the refs are gone once the
                                      // editor unmounts (a visit to the settings).
                                      lastRunQuery: textToRun,
                                      lastRunSchema: schema,
                                      executionTime: end - start,
                                      isLoading: false,
                                      activeTable: tableName || null,
                                      // FKs belong to the previous table until its metadata loads.
                                      ...(tab.activeTable !== (tableName || null) ||
                                      namespaceChanged
                                          ? {foreignKeys: []}
                                          : {}),
                                      // A manual Refresh keeps the grid in place, but the indexes
                                      // may now point at different records, so drop the selection.
                                      ...(backgroundRefresh && tab.selectedRows?.length
                                          ? {selectedRows: []}
                                          : {}),
                                  },
                        );

                        const fksCleared =
                            targetTab?.activeTable !== (tableName || null) || namespaceChanged;
                        if (tableName && (!backgroundRefresh || fksCleared)) {
                            // Also refetch when a background refresh cleared the FKs, so the
                            // indicators come back without a manual run.
                            // Fetch column metadata in the background; tab updates when ready
                            fetchPkColumn(
                                tableName,
                                generation,
                                targetTabId,
                                schema ?? undefined,
                                targetTab?.database,
                            );
                        } else if (!tableName) {
                            updateTab(targetTabId, {pkColumns: null});
                        }

                        // Automatic ticks never notify: a background window would get one on
                        // every refresh once the query crosses the threshold.
                        if (!automaticRefresh) {
                            void notifyQueryFinished({
                                enabled: settings.notifyLongQueries,
                                thresholdSec: settings.notifyLongQueriesThresholdSec,
                                durationMs: end - start,
                                content: {
                                    title: t('editor.queryNotification.successTitle'),
                                    body: t('editor.queryNotification.body', {
                                        tab: targetTab.title,
                                        duration: formatDuration(end - start),
                                    }),
                                },
                            });
                        }
                    }

                    if (shouldRecordHistory) {
                        addHistoryEntry(
                            textToRun,
                            end - start,
                            'success',
                            res.pagination?.total_rows ?? null,
                            null,
                            historyDb,
                            targetConnectionId,
                        );
                    }
                } catch (err) {
                    refreshAfterFailedRun(targetConnectionId, targetTab);
                    const latestTab = tabsRef.current.find((tab) => tab.id === targetTabId);
                    if (backgroundRefresh && (!latestTab || !canApplyRefresh(latestTab)))
                        return false;
                    if (queryGenerationRef.current[targetTabId] === generation) {
                        updateTab(targetTabId, (tab) =>
                            backgroundRefresh && !canApplyRefresh(tab)
                                ? {}
                                : {
                                      ...(backgroundRefresh
                                          ? {autoRefreshError: toErrorMessage(err)}
                                          : {error: toErrorMessage(err)}),
                                      isLoading: false,
                                  },
                        );

                        const errorElapsed = performance.now() - start;
                        if (!automaticRefresh) {
                            void notifyQueryFinished({
                                enabled: settings.notifyLongQueries,
                                thresholdSec: settings.notifyLongQueriesThresholdSec,
                                durationMs: errorElapsed,
                                content: {
                                    title: t('editor.queryNotification.errorTitle'),
                                    body: t('editor.queryNotification.body', {
                                        tab: targetTab.title,
                                        duration: formatDuration(errorElapsed),
                                    }),
                                },
                            });
                        }
                    }

                    if (shouldRecordHistory) {
                        addHistoryEntry(
                            textToRun,
                            null,
                            'error',
                            null,
                            toErrorMessage(err),
                            historyDb,
                            targetConnectionId,
                        );
                    }
                } finally {
                    activeQueryRequestIdsRef.current.delete(queryRequestId);
                    if (queryGenerationRef.current[targetTabId] === generation) {
                        updateTab(targetTabId, {isLoading: false, isAutoRefreshing: false});
                    }
                    if (!automaticRefresh && targetTab.type === 'table') schedule.complete();
                }
                return true;
            };
            return originalTab.type === 'table'
                ? schedule.run(execute, automaticRefresh).then((attempted) => attempted ?? false)
                : execute();
        },
        [
            client,
            connections,
            showAlert,
            clearEntryScrollTops,
            activeConnectionId,
            updateTab,
            settings.resultPageSize,
            queryDocuments,
            settings.notifyLongQueries,
            settings.notifyLongQueriesThresholdSec,
            fetchPkColumn,
            t,
            activeDriver,
            activeSchema,
            activeCapabilities,
            views,
            materializedViews,
            isMultiDb,
            selectedDatabases,
            activeDatabaseName,
            addHistoryEntry,
            guardQueryExecution,
            activeDialect,
            getAutoRefreshSchedule,
            isManualCommit,
            refreshAfterFailedRun,
        ],
    );

    const runMultipleQueries = useCallback(
        async (queries: string[], paramsOverride?: Record<string, string>) => {
            const targetTabId = activeTabIdRef.current;
            if (!activeConnectionId || !targetTabId) return;

            const targetTab = tabsRef.current.find((t) => t.id === targetTabId);
            if (!targetTab || targetTab.type === 'plugin-workspace') return;

            const mayRun = await guardQueryExecution(
                queries.flatMap((q) => splitQueries(q, activeDialect)),
            );
            if (!mayRun) return;

            // Collect all unique parameters across all queries
            const allParams = [
                ...new Set(queries.flatMap((q) => extractQueryParams(q, activeDialect))),
            ];
            if (allParams.length > 0) {
                const storedParams = paramsOverride || targetTab.queryParams || {};
                const missingParams = allParams.filter(
                    (p) => storedParams[p] === undefined || storedParams[p].trim() === '',
                );
                if (missingParams.length > 0) {
                    setQueryParamsModal({
                        isOpen: true,
                        sql: queries.join(';\n'),
                        parameters: allParams,
                        pendingPageNum: 1,
                        pendingTabId: targetTabId,
                        mode: 'run',
                        pendingMultiQueries: queries,
                    });
                    return;
                }
                // Interpolate all queries with the stored params
                queries = queries.map((q) =>
                    interpolateQueryParams(q, storedParams, activeDialect),
                );
            }

            const pageSize = resolveTabPageSize(targetTab.pageSize, settings.resultPageSize);
            const schema = resolveTabQuerySchema(
                targetTab,
                isMultiDb,
                selectedDatabases,
                activeSchema,
            );
            const historyDb = resolveHistoryDatabase(
                {database: targetTab?.database, schema: targetTab?.schema},
                isMultiDb,
                activeDatabaseName,
                schema,
            );

            // Entry ids are reused per tab, so drop offsets from the previous run.
            clearEntryScrollTops(targetTabId);
            // Single runs still in flight must not publish over this batch, and a
            // newer run on this tab must not be overwritten when the batch ends.
            const generation = (queryGenerationRef.current[targetTabId] ?? 0) + 1;
            queryGenerationRef.current[targetTabId] = generation;
            const isCurrentRun = () => queryGenerationRef.current[targetTabId] === generation;
            const entries = createResultEntries(targetTabId, queries);

            setIsResultsCollapsed(false);
            showPinnedResult(targetTabId, false);
            updateTab(targetTabId, {
                results: entries,
                activeResultId: entries[0].id,
                result: null,
                error: '',
                isLoading: true,
                executionTime: null,
            });

            const shouldRecordHistory =
                targetTab?.type === 'console' || targetTab?.type === 'query_builder';

            // Resolves a single result tab the moment its statement finishes:
            // records history and patches that entry in place (no whole-array
            // rewrite) so the UI shows per-statement status in real time instead of
            // waiting for the entire batch.
            const applied = new Set<number>();
            const applyStatement = (index: number, item: BatchStatementResult) => {
                const entry = entries[index];
                if (!entry) return;
                const execTime = item?.execution_time_ms ?? null;
                if (item?.error) {
                    if (shouldRecordHistory) {
                        addHistoryEntry(
                            entry.query,
                            execTime,
                            'error',
                            null,
                            item.error,
                            historyDb,
                            activeConnectionId,
                        );
                    }
                    if (isCurrentRun()) {
                        patchResultEntry(targetTabId, entry.id, {
                            error: item.error,
                            executionTime: execTime,
                            isLoading: false,
                        });
                    }
                    return;
                }
                const res = item?.result ?? null;
                const tableName =
                    extractTableName(entry.query, schema ?? activeDatabaseName) ?? null;
                if (shouldRecordHistory) {
                    addHistoryEntry(
                        entry.query,
                        execTime,
                        'success',
                        res?.pagination?.total_rows ?? null,
                        null,
                        historyDb,
                        activeConnectionId,
                    );
                }
                if (!isCurrentRun()) return;
                const snapshot = pageSize && isSnapshotResult(res) ? res : undefined;
                patchResultEntry(targetTabId, entry.id, {
                    result: snapshot && pageSize ? snapshotPage(snapshot, 1, pageSize) : res,
                    snapshot,
                    executionTime: execTime,
                    isLoading: false,
                    activeTable: tableName,
                });
            };

            // A unique id ties the live events to this run, so a listener ignores
            // events from any other batch executing concurrently.
            const batchId = `batch-${targetTabId}-${performance.now()}`;
            // Registered before `invoke` so no early statement event is missed.
            const unlisten = await client.subscribe('batch-statement-complete', (p) => {
                if (p.batch_id !== batchId || applied.has(p.index)) return;
                applied.add(p.index);
                applyStatement(p.index, p.statement);
            });

            // Run the whole script on a single pooled connection so statements
            // can share session state (SET @var, LAST_INSERT_ID(), transactions,
            // TEMP TABLE).
            const batchStart = performance.now();
            let batchResults: BatchStatementResult[];
            const queryRequestId = createRequestId();
            activeQueryRequestIdsRef.current.add(queryRequestId);
            try {
                batchResults = await client.call(
                    'execute_query_batch',
                    {
                        connectionId: activeConnectionId,
                        queries: entries.map((e) => e.query),
                        // Capture a snapshot per statement: later pages are cut from
                        // it, since re-running a statement after the batch would see
                        // different session state (#205).
                        limit: batchSnapshotLimit(pageSize),
                        page: 1,
                        batchId,
                        // The tab is the session: a transaction it leaves open keeps
                        // this tab's connection so the next run continues it.
                        sessionId: targetTabId,
                        manualCommit: !!targetTab && isManualCommit(targetTab),
                        ...(schema ? {schema} : {}),
                        ...(targetTab?.database ? {database: targetTab.database} : {}),
                    },
                    {requestId: queryRequestId, cancellationId: queryRequestId},
                );
            } catch (err) {
                unlisten();
                refreshAfterFailedRun(activeConnectionId, targetTab);
                // Batch-level failure (e.g. connection acquisition, cancellation):
                // mark only the entries that haven't already resolved via a live event
                // as failed, so statements that completed first keep their results.
                const fallbackElapsed = performance.now() - batchStart;
                void notifyQueryFinished({
                    enabled: settings.notifyLongQueries,
                    thresholdSec: settings.notifyLongQueriesThresholdSec,
                    durationMs: fallbackElapsed,
                    content: {
                        title: t('editor.queryNotification.errorTitle'),
                        body: t('editor.queryNotification.body', {
                            tab: targetTab.title,
                            duration: formatDuration(fallbackElapsed),
                        }),
                    },
                });
                const message = toErrorMessage(err);
                entries.forEach((entry, idx) => {
                    if (applied.has(idx)) return;
                    if (shouldRecordHistory) {
                        addHistoryEntry(
                            entry.query,
                            fallbackElapsed,
                            'error',
                            null,
                            message,
                            historyDb,
                            activeConnectionId,
                        );
                    }
                    if (isCurrentRun()) {
                        patchResultEntry(targetTabId, entry.id, {
                            error: message,
                            executionTime: fallbackElapsed,
                            isLoading: false,
                        });
                    }
                });
                if (isCurrentRun()) updateTab(targetTabId, {isLoading: false});
                return;
            } finally {
                activeQueryRequestIdsRef.current.delete(queryRequestId);
            }

            unlisten();

            // Reconcile any statement whose live event was missed (dropped/raced),
            // then clear the tab-level loading flag.
            batchResults.forEach((item, idx) => {
                if (applied.has(idx)) return;
                applied.add(idx);
                applyStatement(idx, item);
            });
            const firstResultEntry = batchResults.findIndex(
                (item) => (item.result?.rows.length ?? 0) > 0,
            );
            if (isCurrentRun()) {
                updateTab(targetTabId, {
                    isLoading: false,
                    ...(firstResultEntry >= 0
                        ? {activeResultId: entries[firstResultEntry].id}
                        : {}),
                });
            }

            const failed = batchResults.filter((r) => r?.error).length;
            const succeeded = batchResults.length - failed;
            const total = performance.now() - batchStart;
            void notifyQueryFinished({
                enabled: settings.notifyLongQueries,
                thresholdSec: settings.notifyLongQueriesThresholdSec,
                durationMs: total,
                content: {
                    title: t(
                        failed > 0
                            ? 'editor.queryNotification.batchErrorTitle'
                            : 'editor.queryNotification.batchSuccessTitle',
                    ),
                    body: t('editor.queryNotification.batchBody', {
                        tab: targetTab.title,
                        succeeded,
                        failed,
                        duration: formatDuration(total),
                    }),
                },
            });
        },
        [
            client,
            clearEntryScrollTops,
            activeConnectionId,
            updateTab,
            patchResultEntry,
            settings.resultPageSize,
            settings.notifyLongQueries,
            settings.notifyLongQueriesThresholdSec,
            activeSchema,
            t,
            isMultiDb,
            selectedDatabases,
            activeDatabaseName,
            addHistoryEntry,
            guardQueryExecution,
            activeDialect,
            isManualCommit,
            refreshAfterFailedRun,
        ],
    );

    // Auto-run entry point for navigation-initiated executions (sidebar "open
    // and run" flows). Multi-statement scripts — e.g. a routine invocation with
    // OUT session variables (SET / CALL / SELECT) — must go through the batch
    // path so every statement shares one connection and session state survives;
    // a single statement keeps the plain runQuery path.
    const runAutoQuery = useCallback(
        (sql: string, page: number, tabId: string, readOnly = false) => {
            if (readOnly) {
                runQuery(sql, page, tabId, {readOnly});
                return;
            }
            const statements = splitBatchQueries(sql, activeDialect);
            if (statements.length > 1) {
                runMultipleQueries(statements);
            } else {
                runQuery(sql, page, tabId);
            }
        },
        [activeDialect, runMultipleQueries, runQuery],
    );

    const executeEditorNavigationIntent = useCallback(
        (intent: EditorNavigationIntent) => {
            // Split panels call this directly, bypassing the route-state check, and a
            // mismatch here would run the query against the wrong connection.
            if (intent.targetConnectionId && intent.targetConnectionId !== activeConnectionId) {
                return;
            }

            const targetTabInput = toFlatMultiDbTabTarget(intent.addTabInput, isMultiDb);
            const tabId = addTab(targetTabInput);
            if (!tabId) return;

            if (intent.execution.patchReadOnlyOnDuplicate) {
                updateTab(tabId, {readOnly: true});
            }
            if (!intent.execution.autoRun) return;

            const sql = intent.addTabInput.query;
            const existingTab = tabsRef.current.find((tab) => tab.id === tabId);

            if (
                targetTabInput.type === 'table' &&
                targetTabInput.activeTable &&
                activeConnectionId &&
                rememberTableLayout &&
                !existingTab?.result
            ) {
                const tableName = targetTabInput.activeTable;
                const layoutDb = targetTabInput.database ?? activeDatabaseName ?? null;
                const layoutSchema =
                    resolveTabQuerySchema(
                        targetTabInput as Tab,
                        isMultiDb,
                        selectedDatabases,
                        activeSchema,
                    ) ?? null;
                const scope = tableLayoutScope(layoutDb, layoutSchema, tableName);
                const storedAll = sanitizeTableLayouts(
                    uiStateStore.get<unknown>(UI_STATE_KEYS.tableLayouts.key, {}),
                );
                const saved = getTableLayout(storedAll, activeConnectionId, scope);
                if (saved && (saved.sortClause || (saved.structuredFilters?.length ?? 0) > 0)) {
                    const effectiveSchema =
                        activeCapabilities?.schemas === true
                            ? (layoutSchema ?? undefined)
                            : undefined;
                    const effectiveDatabase =
                        targetTabInput.database ??
                        (isMultiDb && layoutSchema ? layoutSchema : undefined);
                    const connId = activeConnectionId;
                    const restoreGen = (layoutRestoreGenerationRef.current[tabId] ?? 0) + 1;
                    layoutRestoreGenerationRef.current[tabId] = restoreGen;
                    const startQueryGen = queryGenerationRef.current[tabId] ?? 0;
                    void client
                        .call('get_columns', {
                            connectionId: connId,
                            tableName,
                            ...(effectiveSchema ? {schema: effectiveSchema} : {}),
                            ...(effectiveDatabase ? {database: effectiveDatabase} : {}),
                        })
                        .then((cols) => {
                            if (layoutRestoreGenerationRef.current[tabId] !== restoreGen) {
                                const currentTab = tabsRef.current.find((tb) => tb.id === tabId);
                                if (
                                    (queryGenerationRef.current[tabId] ?? 0) === startQueryGen &&
                                    currentTab &&
                                    currentTab.activeTable === tableName &&
                                    currentTab.connectionId === connId
                                ) {
                                    updateTab(tabId, {columnMetadata: cols});
                                    if (!currentTab.result && !currentTab.isLoading) {
                                        runAutoQuery(sql, 1, tabId);
                                    }
                                }
                                return;
                            }
                            const colNames = cols.map((c) => c.name);
                            // Structured filters build SQL conditions, and the document toolbar
                            // has no way to show or remove them.
                            const reconciled = queryDocuments
                                ? {
                                      filters: [],
                                      changed: (saved.structuredFilters?.length ?? 0) > 0,
                                  }
                                : reconcileStructuredFilters(
                                      saved.structuredFilters ?? [],
                                      colNames,
                                  );
                            const combinator: FilterCombinator = saved.filterCombinator ?? 'AND';
                            const sanitizedSort = queryDocuments
                                ? restoreDocumentSort(saved.sortClause)
                                : sanitizeSortClauseForColumns(saved.sortClause, colNames);
                            const filterClause = buildStructuredFilterClause(
                                reconciled.filters,
                                activeCapabilities ?? activeDriver,
                                combinator,
                                'auto',
                                cols,
                            );

                            if (reconciled.changed || sanitizedSort !== (saved.sortClause ?? '')) {
                                const latestAll = sanitizeTableLayouts(
                                    uiStateStore.get<unknown>(UI_STATE_KEYS.tableLayouts.key, {}),
                                );
                                uiStateStore.set(
                                    UI_STATE_KEYS.tableLayouts.key,
                                    updateTableLayout(latestAll, connId, scope, {
                                        structuredFilters: reconciled.filters,
                                        filterCombinator: combinator,
                                        sortClause: sanitizedSort,
                                    }),
                                );
                            }

                            updateTab(tabId, {
                                filterClause,
                                sortClause: sanitizedSort,
                                structuredFilters: reconciled.filters,
                                filterCombinator: combinator,
                                columnMetadata: cols,
                            });
                            bumpTabLayoutVersion(tabId);
                            setTimeout(() => {
                                if (layoutRestoreGenerationRef.current[tabId] !== restoreGen) {
                                    return;
                                }
                                void runQuery(undefined, 1, tabId, {
                                    filterOverride: filterClause,
                                    sortOverride: sanitizedSort,
                                });
                            }, 0);
                        })
                        .catch(() => {
                            if (layoutRestoreGenerationRef.current[tabId] !== restoreGen) {
                                const currentTab = tabsRef.current.find((tb) => tb.id === tabId);
                                if (
                                    (queryGenerationRef.current[tabId] ?? 0) === startQueryGen &&
                                    currentTab &&
                                    currentTab.activeTable === tableName &&
                                    currentTab.connectionId === connId &&
                                    !currentTab.result &&
                                    !currentTab.isLoading
                                ) {
                                    runAutoQuery(sql, 1, tabId);
                                }
                                return;
                            }
                            pendingExecutionsRef.current[tabId] = {sql, page: 1};
                            if (tabsRef.current.find((tab) => tab.id === tabId)) {
                                runAutoQuery(sql, 1, tabId);
                                delete pendingExecutionsRef.current[tabId];
                            }
                        });
                    return;
                }
            }

            const {readOnlyRun} = intent.execution;
            pendingExecutionsRef.current[tabId] = {
                sql,
                page: 1,
                readOnly: readOnlyRun,
                requestId: intent.requestId,
            };
            if (existingTab) {
                runAutoQuery(sql, 1, tabId, readOnlyRun);
                delete pendingExecutionsRef.current[tabId];
            }
        },
        [
            activeCapabilities,
            activeConnectionId,
            activeDatabaseName,
            activeDriver,
            activeSchema,
            addTab,
            bumpTabLayoutVersion,
            client,
            isMultiDb,
            queryDocuments,
            rememberTableLayout,
            runAutoQuery,
            runQuery,
            selectedDatabases,
            updateTab,
        ],
    );

    const openEditorInScope = useCallback(
        (request: EditorNavigationRequest) =>
            executeEditorNavigationIntent(
                createEditorNavigationIntent(request, t('sidebar.newConsole')),
            ),
        [executeEditorNavigationIntent, t],
    );

    const runResultEntryPage = useCallback(
        async (entryId: string, pageNum: number, tabIdArg?: string) => {
            const targetTabId = tabIdArg ?? activeTabIdRef.current;
            if (!activeConnectionId || !targetTabId) return;

            const currentTab = tabsRef.current.find((t) => t.id === targetTabId);
            const entry = currentTab?.results?.find((r) => r.id === entryId);
            if (!entry) return;

            const pageSize = resolveTabPageSize(currentTab?.pageSize, settings.resultPageSize);
            const schema = resolveTabQuerySchema(
                currentTab,
                isMultiDb,
                selectedDatabases,
                activeSchema,
            );

            scrollTopByEntryKeyRef.current.delete(`${targetTabId}:${entryId}`);

            // Run All results page through the rows captured during the batch.
            if (entry.snapshot && currentTab?.results) {
                const pageResult = snapshotPage(entry.snapshot, pageNum, pageSize ?? 0);
                updateTab(targetTabId, {
                    results: updateResultEntry(currentTab.results, entryId, {
                        result: pageResult,
                        page: pageResult.pagination?.page ?? 1,
                    }),
                });
                return;
            }

            // Mark this entry as loading
            if (currentTab?.results) {
                updateTab(targetTabId, {
                    results: updateResultEntry(currentTab.results, entryId, {
                        isLoading: true,
                    }),
                });
            }

            const queryRequestId = createRequestId();
            activeQueryRequestIdsRef.current.add(queryRequestId);
            try {
                const start = performance.now();
                const res = await client.call(
                    'execute_query',
                    {
                        connectionId: activeConnectionId,
                        query: entry.query,
                        sessionId: targetTabId,
                        manualCommit: !!currentTab && isManualCommit(currentTab),
                        limit: pageSize,
                        page: pageNum,
                        ...(schema ? {schema} : {}),
                        ...(currentTab?.database ? {database: currentTab.database} : {}),
                    },
                    {requestId: queryRequestId, cancellationId: queryRequestId},
                );
                const end = performance.now();

                const latestTab = tabsRef.current.find((t) => t.id === targetTabId);
                if (latestTab?.results) {
                    const previousTotalRows = entry.result?.pagination?.total_rows ?? null;
                    const resultWithCount =
                        res.pagination &&
                        res.pagination.total_rows === null &&
                        previousTotalRows !== null
                            ? {
                                  ...res,
                                  pagination: {
                                      ...res.pagination,
                                      total_rows: previousTotalRows,
                                  },
                              }
                            : res;

                    updateTab(targetTabId, {
                        results: updateResultEntry(latestTab.results, entryId, {
                            result: resultWithCount,
                            executionTime: end - start,
                            isLoading: false,
                            page: pageNum,
                        }),
                    });
                }
            } catch (err) {
                refreshAfterFailedRun(activeConnectionId, currentTab);
                const latestTab = tabsRef.current.find((t) => t.id === targetTabId);
                if (latestTab?.results) {
                    updateTab(targetTabId, {
                        results: updateResultEntry(latestTab.results, entryId, {
                            error: toErrorMessage(err),
                            isLoading: false,
                        }),
                    });
                }
            } finally {
                activeQueryRequestIdsRef.current.delete(queryRequestId);
            }
        },
        [
            client,
            activeConnectionId,
            updateTab,
            settings.resultPageSize,
            activeSchema,
            isMultiDb,
            selectedDatabases,
            isManualCommit,
            refreshAfterFailedRun,
        ],
    );

    const handlePageSizeChange = useCallback(
        (newSize: number) => {
            const targetTabId = activeTabIdRef.current;
            const tab = tabsRef.current.find((t) => t.id === targetTabId);
            if (!targetTabId || !tab) return;
            const apply = (discardConfirmed: boolean) => {
                // Keep the first visible row in view when the page size changes
                const pagination = tab.result?.pagination;
                const newPage =
                    newSize > 0 && pagination
                        ? Math.floor(((pagination.page - 1) * pagination.page_size) / newSize) + 1
                        : 1;
                // The override carries the new size: tab state won't have re-rendered
                // into tabsRef by the time runQuery reads it.
                runQuery(undefined, newPage, targetTabId, {
                    pageSizeOverride: newSize,
                    discardConfirmed,
                    // The tab takes the size only once the run is certain: a reload queued
                    // behind another query can still be declined when it starts.
                    onAccepted: () => updateTab(targetTabId, {pageSize: newSize}),
                });
            };
            // As with a new filter, the size is only taken once the run goes ahead.
            if (reloadDiscardsEdits(tab, {})) {
                setDiscardRequest({proceed: () => apply(true)});
                return;
            }
            apply(false);
        },
        [runQuery, updateTab],
    );

    const loadCount = useCallback(
        async (tabIdArg?: string) => {
            const tab = tabIdArg ? tabsRef.current.find((t) => t.id === tabIdArg) : activeTab;
            if (!tab?.result?.pagination || !activeConnectionId) return;
            // Count the reconstructed filtered query, not tab.query (which omits the
            // filter box's WHERE); LIMIT is dropped so it can't cap the count.
            const countTarget =
                tab.type === 'table' && tab.activeTable
                    ? reconstructTableQuery(
                          {
                              ...tab,
                              schema: activeCapabilities?.schemas === true ? tab.schema : undefined,
                          },
                          activeCapabilities ?? activeDriver ?? undefined,
                          {sortOverride: null, limitOverride: null},
                      )
                    : // The editor buffer can hold several statements; count the one
                      // whose result is shown.
                      (lastRunQueryRef.current[tab.id] ?? tab.lastRunQuery ?? tab.query);
            // setIsCountLoading drives the spinner in the main window only; skip it for
            // a count triggered from a detached window (its own window owns its spinner).
            const isDetached = detachedTabIdsRef.current.has(tab.id);
            if (!isDetached) setIsCountLoading(true);
            const schedule = getAutoRefreshSchedule(tab.id);
            const execute = async () => {
                try {
                    const total = await client.call('count_query', {
                        connectionId: tab.connectionId,
                        query: countTarget,
                        schema:
                            resolveTabQuerySchema(
                                tab,
                                isMultiDb,
                                selectedDatabases,
                                activeSchema,
                            ) ?? undefined,
                        database: tab.database,
                        // Inside a transaction, count what the tab sees, uncommitted rows included.
                        sessionId: tabTransactionsRef.current.has(tab.id) ? tab.id : undefined,
                    });
                    const latest = tabsRef.current.find((t) => t.id === tab.id) ?? tab;
                    if (!latest.result?.pagination) return;
                    // Another statement may be shown by now; its total is not this one.
                    if (
                        tab.type !== 'table' &&
                        (lastRunQueryRef.current[tab.id] ?? latest.lastRunQuery ?? latest.query) !==
                            countTarget
                    ) {
                        return;
                    }
                    updateTab(tab.id, {
                        result: {
                            ...latest.result,
                            pagination: {...latest.result.pagination, total_rows: total},
                        },
                    });
                } catch (error) {
                    showAlert(t('editor.rowCountFailed', {error: toErrorMessage(error)}), {
                        kind: 'error',
                    });
                } finally {
                    if (!isDetached) setIsCountLoading(false);
                    if (tab.type === 'table') schedule.complete();
                }
            };
            return tab.type === 'table' ? schedule.run(execute) : execute();
        },
        [
            activeTab,
            activeConnectionId,
            activeSchema,
            isMultiDb,
            selectedDatabases,
            activeDriver,
            activeCapabilities,
            updateTab,
            client,
            getAutoRefreshSchedule,
            showAlert,
            t,
        ],
    );

    // --- Detached results windows (one per detached tab) ---
    const handleDetachResults = useCallback(async () => {
        if (!activeTab) return;
        const tabId = activeTab.id;
        const sessionId = crypto.randomUUID();
        resultSessionIdsRef.current.set(tabId, sessionId);
        resultTabIdsBySessionRef.current.set(sessionId, tabId);
        try {
            await openResultsWindow(sessionId, `${activeTab.title} — Query Results`);
            setDetachedTabIds((prev) => new Set(prev).add(tabId));
        } catch (e) {
            resultSessionIdsRef.current.delete(tabId);
            resultTabIdsBySessionRef.current.delete(sessionId);
            console.error('Failed to detach results', e);
        }
    }, [activeTab, openResultsWindow]);

    const handleReattachResults = useCallback(
        async (tabId: string) => {
            const sessionId = resultSessionIdsRef.current.get(tabId) ?? tabId;
            try {
                await closeResultsWindow(sessionId);
            } catch (e) {
                console.error('Failed to close results window', e);
            }
            resultSessionIdsRef.current.delete(tabId);
            resultTabIdsBySessionRef.current.delete(sessionId);
            setDetachedTabIds((prev) => {
                const next = new Set(prev);
                next.delete(tabId);
                return next;
            });
        },
        [closeResultsWindow],
    );

    // Push each detached tab's result state to its window whenever the tabs
    // change.
    useEffect(() => {
        if (detachedTabIds.size === 0) return;
        for (const id of detachedTabIds) {
            const tab = tabs.find((t) => t.id === id);
            const sessionId = resultSessionIdsRef.current.get(id);
            if (tab && sessionId) {
                void platform.publishRouteEvent<ResultsSessionSnapshot>(RESULTS_SYNC_EVENT, {
                    sessionId,
                    payload: buildSyncPayload(tab, {
                        connectionId: activeConnectionId,
                        copyFormat,
                        csvDelimiter,
                        csvIncludeHeaders,
                    }),
                });
            }
        }
    }, [
        tabs,
        detachedTabIds,
        activeConnectionId,
        copyFormat,
        csvDelimiter,
        csvIncludeHeaders,
        platform,
    ]);

    // If a detached tab is closed in the main window, close its orphaned window.
    // Closing the window emits RESULTS_CLOSED_EVENT, whose listener owns pruning
    // detachedTabIds — so this effect stays side-effect-only (no setState here).
    useEffect(() => {
        for (const id of detachedTabIds) {
            if (!tabs.some((t) => t.id === id)) {
                const sessionId = resultSessionIdsRef.current.get(id) ?? id;
                void closeResultsWindow(sessionId).catch(() => {});
            }
        }
    }, [closeResultsWindow, tabs, detachedTabIds]);

    // Reads every query page and formats the full result set for the
    // clipboard. Returns null when there is nothing to copy.
    const fetchAllRows = useCallback(
        async (
            query: string,
            result: QueryResult | null,
            schema: string | null | undefined,
            tableName: string | null,
            sessionId: string,
            database: string | null | undefined,
            pkColumns: string[] | null | undefined,
            manualCommit: boolean,
        ): Promise<CopiedRows | null> => {
            const columns = result?.columns ?? [];
            if (!activeConnectionId || columns.length === 0 || !query.trim()) {
                return null;
            }
            const rows: unknown[][] = [];
            let fetchedColumns = columns;
            let page = 1;
            let limit = 10_000;
            while (true) {
                // A page sent after the tab closed would open a session nobody
                // can commit or roll back.
                const tab = tabsRef.current.find((t) => t.id === sessionId);
                if (!tab) return null;
                const res = await client
                    .call('execute_query', {
                        connectionId: activeConnectionId,
                        query,
                        limit,
                        page,
                        // Copying every row must see what the tab's own transaction sees,
                        // and a statement it repeats stays in that transaction.
                        sessionId,
                        manualCommit,
                        ...(schema ? {schema} : {}),
                        ...(database ? {database} : {}),
                    })
                    .catch((error: unknown) => {
                        refreshAfterFailedRun(activeConnectionId, tab);
                        throw error;
                    });
                if (page === 1) fetchedColumns = res.columns ?? columns;
                rows.push(...res.rows);
                if (!res.pagination?.has_more || res.rows.length === 0) break;
                // The server may clamp our limit. Use its actual size for subsequent
                // offsets so copying never skips rows, including with unknown totals.
                limit = res.pagination.page_size;
                page += 1;
            }
            const text = formatRowsForCopy(rows, fetchedColumns, copyFormat, {
                withHeaders: true,
                csvIncludeHeaders,
                csvDelimiter,
                tableName,
                driver: activeCapabilities,
                nullLabel: settings.copyNullLabel ?? 'null',
                pkColumns,
            });
            const asInsert =
                copyFormat === 'sql-update' && sqlUpdateBlocker(fetchedColumns, pkColumns) !== null;
            return {text, count: rows.length, ...(asInsert ? {asInsert} : {})};
        },
        [
            client,
            activeConnectionId,
            activeCapabilities,
            copyFormat,
            csvDelimiter,
            csvIncludeHeaders,
            settings.copyNullLabel,
            refreshAfterFailedRun,
        ],
    );

    // Schema resolution mirrors runQuery so the full fetch targets the same
    // database/schema as the page the user is looking at.
    const fetchTabAllRows = useCallback(
        async (tabId: string) => {
            const tab = tabsRef.current.find((t) => t.id === tabId);
            if (!tab) return null;

            const effectiveSchema = activeCapabilities?.schemas === true ? tab.schema : undefined;
            const query =
                tab.type === 'table' && tab.activeTable
                    ? // limitOverride: copy-all goes beyond the tab's "Total Limit" — the
                      // user explicitly asked for every row. Sort is kept so the copy
                      // matches the on-screen order.
                      reconstructTableQuery(
                          {...tab, schema: effectiveSchema},
                          activeCapabilities ?? activeDriver ?? undefined,
                          {limitOverride: null},
                      )
                    : // The editor buffer can hold several statements or unresolved
                      // parameters; the last run text is what produced this result.
                      (lastRunQueryRef.current[tab.id] ?? tab.lastRunQuery ?? tab.query);

            const fetch = () =>
                fetchAllRows(
                    query,
                    tab.result,
                    resolveTabQuerySchema(tab, isMultiDb, selectedDatabases, activeSchema),
                    tab.activeTable,
                    tab.id,
                    tab.database,
                    tab.pkColumns,
                    isManualCommit(tab),
                );
            if (tab.type !== 'table') return fetch();

            // Table tabs share one queue with runs and auto-refresh ticks, so the
            // full fetch never races a refresh on the same session.
            const schedule = getAutoRefreshSchedule(tab.id);
            const rows = await schedule.run(async () => {
                try {
                    return await fetch();
                } finally {
                    schedule.complete();
                }
            });
            return rows ?? null;
        },
        [
            activeCapabilities,
            activeDriver,
            activeSchema,
            fetchAllRows,
            getAutoRefreshSchedule,
            isManualCommit,
            isMultiDb,
            selectedDatabases,
        ],
    );

    const fetchEntryAllRows = useCallback(
        async (entryId: string, tabIdArg?: string) => {
            const tabId = tabIdArg ?? activeTabIdRef.current;
            const tab = tabsRef.current.find((t) => t.id === tabId);
            const entry = tab?.results?.find((r) => r.id === entryId);
            if (!tab || !entry) return null;

            return fetchAllRows(
                entry.query,
                entry.result,
                resolveTabQuerySchema(tab, isMultiDb, selectedDatabases, activeSchema),
                entry.activeTable,
                tab.id,
                tab.database,
                entry.pkColumns,
                isManualCommit(tab),
            );
        },
        [activeSchema, fetchAllRows, isManualCommit, isMultiDb, selectedDatabases],
    );

    const copyAllRows = useCallback(
        async (rows: Promise<CopiedRows | null>) => {
            try {
                const copied = await rows;
                if (!copied) return;
                await copyTextToClipboard(copied.text);
                showToast(
                    t(copied.asInsert ? 'dataGrid.copiedAsInsertNoKey' : 'dataGrid.copiedRows', {
                        count: copied.count,
                    }),
                    {kind: 'success'},
                );
            } catch (e) {
                showAlert(t('common.error') + ': ' + e, {
                    title: t('common.error'),
                    kind: 'error',
                });
            }
        },
        [showAlert, showToast, t],
    );

    // Respond to the detached windows' handshakes and forwarded actions. The main
    // window owns all query/DB logic, so actions map onto the existing handlers
    // targeting the tab named in each event (not necessarily the active one).
    //
    // Registered unconditionally (no detachedTabIds.size gate): a freshly opened
    // window emits its ready handshake as soon as it boots, and listen() registers
    // asynchronously — gating behind the first detach races that emit and can leave
    // the window stuck on "Loading…". Each handler self-guards (action via
    // detachedTabIdsRef, ready via the tabsRef lookup, closed via prev.has).
    useEffect(() => {
        const emitSyncFor = (sessionId: string) => {
            const tabId = resultTabIdsBySessionRef.current.get(sessionId);
            const tab = tabsRef.current.find((candidate) => candidate.id === tabId);
            if (tab) {
                void platform.publishRouteEvent<ResultsSessionSnapshot>(RESULTS_SYNC_EVENT, {
                    sessionId,
                    payload: buildSyncPayload(tab, {
                        connectionId: activeConnectionId,
                        copyFormat,
                        csvDelimiter,
                        csvIncludeHeaders,
                    }),
                });
            }
        };

        const makeHandlers = (tabId: string): ResultsWindowActionHandlers => {
            const tabResults = () => {
                const tab = tabsRef.current.find((t) => t.id === tabId);
                return tab && tab.results ? tab : null;
            };
            const sendCopyResult = async (rows: Promise<CopiedRows | null>) => {
                let payload: ResultsCopyPayload;
                try {
                    const copied = await rows;
                    if (!copied) return;
                    payload = {tabId, ...copied};
                } catch (e) {
                    payload = {tabId, error: String(e)};
                }
                void platform.publishRouteEvent(RESULTS_COPY_EVENT, payload);
            };
            return {
                onRunQueryPage: (query, page) => runQuery(query, page, tabId),
                onPageChange: (entryId, page) => runResultEntryPage(entryId, page, tabId),
                onRerunEntry: (entryId) => runResultEntryPage(entryId, 1, tabId),
                onLoadCount: () => loadCount(tabId),
                onCopyAllRows: () => sendCopyResult(fetchTabAllRows(tabId)),
                onCopyEntryAllRows: (entryId) => sendCopyResult(fetchEntryAllRows(entryId, tabId)),
                onSelectResult: (entryId) => updateTab(tabId, {activeResultId: entryId}),
                onCloseEntry: (entryId) => {
                    const tab = tabResults();
                    if (!tab) return;
                    const {results: newResults, nextActiveId} = removeResultEntry(
                        tab.results!,
                        entryId,
                        tab.activeResultId,
                    );
                    if (newResults.length === 0) {
                        updateTab(tab.id, {results: undefined, activeResultId: undefined});
                    } else {
                        updateTab(tab.id, {
                            results: newResults,
                            activeResultId: nextActiveId,
                        });
                    }
                },
                onCloseOtherEntries: (entryId) => {
                    const tab = tabResults();
                    if (!tab) return;
                    const {results: newResults, nextActiveId} = removeOtherEntries(
                        tab.results!,
                        entryId,
                    );
                    updateTab(tab.id, {
                        results: newResults,
                        activeResultId: nextActiveId,
                    });
                },
                onCloseEntriesToRight: (entryId) => {
                    const tab = tabResults();
                    if (!tab) return;
                    const {results: newResults, nextActiveId} = removeEntriesToRight(
                        tab.results!,
                        entryId,
                        tab.activeResultId,
                    );
                    updateTab(tab.id, {
                        results: newResults,
                        activeResultId: nextActiveId,
                    });
                },
                onCloseEntriesToLeft: (entryId) => {
                    const tab = tabResults();
                    if (!tab) return;
                    const {results: newResults, nextActiveId} = removeEntriesToLeft(
                        tab.results!,
                        entryId,
                        tab.activeResultId,
                    );
                    updateTab(tab.id, {
                        results: newResults,
                        activeResultId: nextActiveId,
                    });
                },
                onCloseAllEntries: () =>
                    updateTab(tabId, {results: undefined, activeResultId: undefined}),
                onRenameEntry: (entryId, label) => {
                    const tab = tabResults();
                    if (!tab) return;
                    updateTab(tab.id, {
                        results: updateResultEntry(tab.results!, entryId, {label}),
                    });
                },
            };
        };

        const readyP = platform.subscribeRouteEvent<ResultsSessionRequest>(
            RESULTS_READY_EVENT,
            ({sessionId}) => emitSyncFor(sessionId),
        );
        const actionP = platform.subscribeRouteEvent<ResultsSessionAction>(
            RESULTS_ACTION_EVENT,
            ({sessionId, action}) => {
                const tabId = resultTabIdsBySessionRef.current.get(sessionId);
                // Only honor actions for sessions we actually have detached — defense
                // in depth against events arriving for an expired route.
                if (!tabId || !detachedTabIdsRef.current.has(tabId)) return;
                applyAction(action, makeHandlers(tabId));
            },
        );
        const closedP = platform.subscribeRouteEvent<ResultsSessionClosed>(
            RESULTS_CLOSED_EVENT,
            ({sessionId}) => {
                const closedId = resultTabIdsBySessionRef.current.get(sessionId);
                if (!closedId) return;
                resultTabIdsBySessionRef.current.delete(sessionId);
                resultSessionIdsRef.current.delete(closedId);
                setDetachedTabIds((prev) => {
                    if (!prev.has(closedId)) return prev;
                    const next = new Set(prev);
                    next.delete(closedId);
                    return next;
                });
            },
        );

        return () => {
            readyP.then((u) => u());
            actionP.then((u) => u());
            closedP.then((u) => u());
        };
    }, [
        activeConnectionId,
        copyFormat,
        csvDelimiter,
        csvIncludeHeaders,
        runQuery,
        runResultEntryPage,
        loadCount,
        fetchTabAllRows,
        fetchEntryAllRows,
        updateTab,
        platform,
    ]);

    // Keep the Run button honest about its target: with no selection a pasted
    // multi-statement script only runs the statement under the cursor, and a
    // button that just reads "Run" gives no hint that the rest was skipped.
    // handleRunButton below dispatches on the same resolveRunTarget call.
    // Table and query-builder tabs always run their whole (generated) query;
    // runContext also still describes the last SQL editor tab on a builder tab.
    const runTarget =
        isTableTab || activeTab?.type === 'query_builder'
            ? 'whole'
            : resolveRunTarget({
                  hasSelection: runContext.hasSelection,
                  statementCount: runContext.statementCount,
                  runStatementUnderCursor: settings.runStatementUnderCursor !== false,
              });

    const runLabel =
        runTarget === 'selection'
            ? t('editor.runSelection')
            : runTarget === 'statement'
              ? t('editor.runStatement')
              : t('editor.run');

    const runButtonBase = `${runLabel} (${isMac ? 'Cmd+Enter' : 'Ctrl+Enter'})`;
    // Surface the whole-script escape hatch exactly when the button would run
    // one statement out of several.
    const runTitle =
        runTarget === 'statement'
            ? `${runButtonBase} · ${t('editor.runAll')} (${isMac ? 'Cmd+Shift+Enter' : 'Ctrl+Shift+Enter'})`
            : runButtonBase;

    // A run started in the main window's editor: page 1, and allowed to ask for
    // parameters even while the tab's results are detached.
    const runFromEditor = useCallback(
        (sql: string, tabId?: string) => runQuery(sql, 1, tabId, {fromEditor: true}),
        [runQuery],
    );

    const handleRunAll = useCallback(() => {
        if (!activeTab || activeTab.type === 'plugin-workspace') return;
        // Prefer the live editor content — activeTab.query lags behind by the
        // onChange debounce.
        const editor = editorsRef.current[activeTab.id];
        const text = (editor?.getModel()?.getValue() ?? activeTab.query ?? '').trim();
        if (!text) return;
        const queries = splitBatchQueries(text, activeDialect);
        if (queries.length <= 1) runQuery(queries[0] || text, 1);
        else runMultipleQueries(queries);
    }, [activeTab, activeDialect, runQuery, runMultipleQueries]);

    const handleRunButton = useCallback(() => {
        if (!activeTab || activeTab.type === 'plugin-workspace') return;

        // Table Tab: run query with filter/sort/limit from activeTab
        if (activeTab.type === 'table') {
            runQuery(undefined, 1);
            return;
        }

        // Visual Query Builder: run the generated SQL directly
        if (activeTab.type === 'query_builder') {
            if (activeTab.query && activeTab.query.trim()) {
                runQuery(activeTab.query, 1);
            }
            return;
        }

        // Monaco Editor: handle selection and multi-query
        if (!editorsRef.current[activeTab.id]) {
            // Fallback: no cursor context available (editor not mounted yet). Never
            // fire a whole script the user didn't ask for — with more than one
            // statement, ask which one to run.
            if (activeTab.query?.trim()) {
                const queries = splitBatchQueries(activeTab.query, activeDialect);
                if (queries.length <= 1) {
                    runQuery(queries[0] || activeTab.query, 1);
                } else {
                    setSelectableQueries(queries);
                    setIsQuerySelectionModalOpen(true);
                }
            }
            return;
        }
        const editor = editorsRef.current[activeTab.id];
        const selection = editor.getSelection();
        const selectedText = selection ? editor.getModel()?.getValueInRange(selection) : undefined;
        const hasSelection = !!(selectedText && selection && !selection.isEmpty());

        const fullText = editor.getValue();
        if (!hasSelection && !fullText.trim()) return;

        const queries = splitBatchQueries(fullText, activeDialect);
        // Dispatch on the same resolution that labels the Run button, so the
        // label and the behaviour cannot drift apart.
        switch (
            resolveRunTarget({
                hasSelection,
                statementCount: queries.length,
                runStatementUnderCursor: settings.runStatementUnderCursor !== false,
            })
        ) {
            case 'selection': {
                const selectedQueries = splitBatchQueries(selectedText!, activeDialect);
                if (selectedQueries.length > 1) {
                    runMultipleQueries(selectedQueries);
                } else {
                    runFromEditor(selectedQueries[0] || selectedText!);
                }
                return;
            }
            case 'whole':
                runFromEditor(queries[0] || fullText);
                return;
            case 'statement': {
                const statement = getStatementAtCursor(editor, activeDialect);
                // Only undefined without a model/position; the first statement is
                // what the cursor resolution would have picked then.
                runFromEditor(statement?.text ?? queries[0]);
                return;
            }
            case 'pick':
                setSelectableQueries(queries);
                setIsQuerySelectionModalOpen(true);
                return;
        }
    }, [
        activeTab,
        activeDialect,
        runQuery,
        runFromEditor,
        runMultipleQueries,
        settings.runStatementUnderCursor,
    ]);

    // Reserves "Run statement and move to next" until the run is accepted or
    // dropped. A run resumed from the parameters dialog takes the reservation again.
    const runReserved = useCallback(
        (
            sql: string,
            pageNum: number,
            tabId: string,
            params: Record<string, string> | undefined,
            onAccepted: () => void,
            // What an earlier prompt already settled for this run, when it resumes.
            resumed?: Pick<RunQueryOptions, 'discardConfirmed' | 'onDeclined'>,
        ) => {
            const release = () => {
                if (pendingAdvanceRef.current === onAccepted) pendingAdvanceRef.current = null;
            };
            pendingAdvanceRef.current = onAccepted;
            runQuery(sql, pageNum, tabId, {
                ...resumed,
                paramsOverride: params,
                fromEditor: true,
                onAccepted: () => {
                    release();
                    onAccepted();
                },
            }).finally(release);
        },
        [runQuery],
    );

    // Runs the statement under the cursor through the same runQuery path as
    // Run statement (which applies the query guard and confirmations), then
    // steps the cursor to the next statement so a script can be walked
    // through from the keyboard. The cursor stays put on the last statement
    // and when the run is cancelled.
    const handleRunStatementAndAdvance = useCallback(() => {
        if (!activeTab || !activeConnectionId) return;
        // The shortcut bypasses the palette, which withholds this on read-only tabs.
        if (activeTab.readOnly) return;
        // runQuery lets a second run start while one is in flight, so a quick
        // second press would send the next statement before the previous one
        // returned. Wait for it, as the palette does for its run commands.
        if (activeTab.isLoading) return;
        // The confirmation leaves focus in the editor, and the cursor has not moved
        // yet: a second press would queue the same statement and could run it twice.
        if (pendingAdvanceRef.current || queryParamsModal.isOpen || discardRequest) return;
        const editor = editorsRef.current[activeTab.id];
        const model = editor?.getModel();
        const position = editor?.getPosition();
        if (!editor || !model || !position) return;

        const sql = model.getValue();
        const statements = splitBatches(sql, activeDialect);
        const offset = model.getOffsetAt(position);
        const statement = findStatementAtOffset(statements, offset);
        if (!statement) return;

        const nextStart = findNextStatementStart(
            sql,
            statements,
            offset,
            optionsFor(activeDialect),
        );
        const advance = () => {
            // While a confirmation was open the text may have been edited, or the
            // editor unmounted (no model): nextStart no longer points at a statement.
            if (nextStart === undefined || editor.getModel()?.getValue() !== sql) return;
            const nextPosition = model.getPositionAt(nextStart);
            editor.setPosition(nextPosition);
            editor.revealPositionInCenterIfOutsideViewport(nextPosition);
        };
        runReserved(statement.text, 1, activeTab.id, undefined, advance);
    }, [
        activeTab,
        activeConnectionId,
        activeDialect,
        queryParamsModal.isOpen,
        discardRequest,
        runReserved,
    ]);

    const getEditorCommands = useCallback<NonNullable<CommandScope['getEditorCommands']>>(() => {
        if (!activeTab) return null;

        const editor = editorsRef.current[activeTab.id];
        const editorText = editor?.getValue() ?? activeTab.query ?? '';
        // Palette commands run the editor's own bookmark actions, then hand focus back to it.
        const runBookmarkAction = (command: SqlBookmarkCommand) => () =>
            runSqlBookmarkCommand(editor, command);
        return createActiveEditorCommands({
            tabType: activeTab.type,
            hasConnection: !!activeConnectionId,
            hasRunnableQuery: activeTab.type === 'table' || editorText.trim().length > 0,
            isReadOnly: activeTab.readOnly === true,
            isLoading: activeTab.isLoading === true,
            canSaveSqlFile: canSaveSqlFile(activeTab),
            statementCount: splitBatchQueries(editorText, activeDialect).length,
            aiEnabled: settings.aiEnabled === true,
            // Marks are only offered while they can be seen.
            hasBookmarks: isEditorOpen && !!editor?.getAction(SQL_BOOKMARK_ACTIONS.toggle),
            hasSqlActions: isEditorOpen && !!editor?.getAction(SQL_EDITOR_ACTIONS.expandWildcards),
            labels: {
                run: runLabel,
                runStatementAndAdvance: t('editor.runStatementAndAdvance'),
                runAll: t('editor.runAll'),
                saveSqlFile: t('editor.saveSqlFile'),
                closeTab: t('editor.closeTab'),
                aiGenerate: `${t('ai.assist')}: ${t('ai.generateSql')}`,
                aiExplain: t('ai.explainQuery'),
                toggleBookmark: t('editor.bookmarks.toggle'),
                nextBookmark: t('editor.bookmarks.next'),
                previousBookmark: t('editor.bookmarks.previous'),
                clearBookmarks: t('editor.bookmarks.clear'),
                expandWildcards: t('editor.expandWildcards'),
                insertSemicolons: t('editor.insertSemicolons'),
                qualifyObjectNames: t('editor.qualifyObjectNames'),
                renameAlias: t('editor.renameAlias'),
            },
            actions: {
                run: handleRunButton,
                runStatementAndAdvance: handleRunStatementAndAdvance,
                runAll: handleRunAll,
                saveSqlFile: () => handleSaveSqlFile(activeTab),
                closeTab: () => handleCloseTab(activeTab.id),
                aiGenerate: () => {
                    setAiFixPrompt(null);
                    setIsAiModalOpen(true);
                },
                aiExplain: () => setIsAiExplainModalOpen(true),
                toggleBookmark: runBookmarkAction('toggle'),
                nextBookmark: runBookmarkAction('next'),
                previousBookmark: runBookmarkAction('previous'),
                clearBookmarks: runBookmarkAction('clear'),
                expandWildcards: () =>
                    runSqlEditorAction(editor, SQL_EDITOR_ACTIONS.expandWildcards),
                insertSemicolons: () =>
                    runSqlEditorAction(editor, SQL_EDITOR_ACTIONS.insertSemicolons),
                qualifyObjectNames: () =>
                    runSqlEditorAction(editor, SQL_EDITOR_ACTIONS.qualifyObjectNames),
                renameAlias: () => runSqlEditorAction(editor, SQL_EDITOR_ACTIONS.renameAlias),
            },
        });
    }, [
        activeConnectionId,
        activeDialect,
        activeTab,
        canSaveSqlFile,
        handleCloseTab,
        handleRunAll,
        handleRunButton,
        handleRunStatementAndAdvance,
        handleSaveSqlFile,
        isEditorOpen,
        runLabel,
        settings.aiEnabled,
        t,
    ]);

    const openExplainForQuery = useCallback(
        (query: string, tabId?: string) => {
            let queryToExplain = query;
            const params = extractQueryParams(queryToExplain, activeDialect);
            const targetTabId = tabId ?? activeTabIdRef.current;

            if (params.length > 0 && targetTabId) {
                const targetTab = tabsRef.current.find((tab) => tab.id === targetTabId);
                const storedParams = targetTab?.queryParams || {};
                const missingParams = params.filter(
                    (param) =>
                        storedParams[param] === undefined || storedParams[param].trim() === '',
                );

                if (missingParams.length > 0) {
                    setQueryParamsModal({
                        isOpen: true,
                        sql: queryToExplain,
                        parameters: params,
                        pendingPageNum: 1,
                        pendingTabId: targetTabId,
                        mode: 'explain',
                    });
                    return;
                }

                queryToExplain = interpolateQueryParams(
                    queryToExplain,
                    storedParams,
                    activeDialect,
                );
            }

            setVisualExplainQuery(queryToExplain);
            setIsVisualExplainOpen(true);
        },
        [activeDialect],
    );

    const handleExplainButton = useCallback(() => {
        if (!activeTab || !activeConnectionId) return;

        const editor = editorsRef.current[activeTab.id];
        if (!editor) {
            // No cursor context available (editor ref not mounted) — fall back to
            // the saved query text, same as before.
            const text = (activeTab.query ?? '').trim();
            if (!text) return;
            const explainable = getExplainableQueries(text, activeDialect);
            if (explainable.length === 0) {
                openExplainForQuery(text);
            } else if (explainable.length === 1) {
                openExplainForQuery(explainable[0].query);
            } else {
                setExplainSelectableQueries(explainable);
                setIsExplainSelectionOpen(true);
            }
            return;
        }

        const selection = editor.getSelection();
        if (selection && !selection.isEmpty()) {
            const selectedText = (editor.getModel()?.getValueInRange(selection) ?? '').trim();
            if (!selectedText) return;
            const explainable = getExplainableQueries(selectedText, activeDialect);
            if (explainable.length === 0) {
                // No explainable queries — open modal with full text so it shows the error
                openExplainForQuery(selectedText);
            } else if (explainable.length === 1) {
                openExplainForQuery(explainable[0].query);
            } else {
                setExplainSelectableQueries(explainable);
                setIsExplainSelectionOpen(true);
            }
            return;
        }

        if (settings.runStatementUnderCursor !== false) {
            // Explain needs the single statement, not the whole T-SQL batch.
            const statement = getStatementAtCursor(editor, activeDialect, splitStatements);
            if (!statement) return;
            if (!statement.isExplainable) {
                showAlert(t('editor.statementNotExplainable'), {kind: 'warning'});
                return;
            }
            openExplainForQuery(statement.text);
            return;
        }

        const fullText = editor.getValue();
        if (!fullText.trim()) return;
        const explainable = getExplainableQueries(fullText, activeDialect);
        if (explainable.length === 0) {
            openExplainForQuery(fullText);
        } else if (explainable.length === 1) {
            openExplainForQuery(explainable[0].query);
        } else {
            setExplainSelectableQueries(explainable);
            setIsExplainSelectionOpen(true);
        }
    }, [
        activeTab,
        activeConnectionId,
        activeDialect,
        openExplainForQuery,
        showAlert,
        t,
        settings.runStatementUnderCursor,
    ]);

    // Keep stable refs in sync for Monaco actions (closure-captured at mount time)
    runQueryRef.current = runQuery;
    runMultipleQueriesRef.current = runMultipleQueries;
    openExplainForQueryRef.current = openExplainForQuery;
    activeDialectRef.current = activeDialect;

    useEffect(() => {
        const canStrip = canStripSqlComments(activeDialect);
        for (const key of stripCommentsKeysRef.current.values()) key.set(canStrip);
    }, [activeDialect]);
    supportsExplainRef.current = driverSupportsExplain;
    supportsDmlPreviewRef.current = driverSupportsDmlPreview;

    // Global Ctrl/Command+F5 shortcut for Run (+Shift for Run All)
    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'F5') {
                e.preventDefault();
                if (e.shiftKey) handleRunAll();
                else handleRunButton();
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [handleRunButton, handleRunAll]);

    // Cmd/Ctrl+T: new console tab; Cmd/Ctrl+Right: next page; Cmd/Ctrl+Left: prev page
    useEffect(() => {
        const focused = isFocusedPane(explorerConnectionId, activeConnectionId);
        const handleKeyDown = (e: KeyboardEvent) => {
            if (!focused) return;

            const isTyping = isTypingTarget(e.target);

            if (matchesShortcut(e, 'close_tab')) {
                e.preventDefault();
                const currentTabId = activeTabIdRef.current;
                if (currentTabId) handleCloseTab(currentTabId);
                return;
            }

            if (matchesShortcut(e, 'reopen_closed_tab')) {
                e.preventDefault();
                reopenClosedTab();
                return;
            }

            if (matchesShortcut(e, 'new_tab')) {
                e.preventDefault();
                addTab({type: 'console'});
                return;
            }

            if (matchesShortcut(e, 'next_page')) {
                if (isTyping) return;
                const tab = tabsRef.current.find((t) => t.id === activeTabIdRef.current);
                // The pinned copy has no pages to fetch; paging would replace it with the live result.
                if (tab && isPinnedResultShown(tab.id)) return;
                if (tab?.result?.pagination?.has_more) {
                    e.preventDefault();
                    runQuery(undefined, (tab.result.pagination.page ?? 1) + 1);
                }
                return;
            }

            if (matchesShortcut(e, 'prev_page')) {
                if (isTyping) return;
                const tab = tabsRef.current.find((t) => t.id === activeTabIdRef.current);
                if (tab && isPinnedResultShown(tab.id)) return;
                if (tab?.result?.pagination && tab.result.pagination.page > 1) {
                    e.preventDefault();
                    runQuery(undefined, tab.result.pagination.page - 1);
                }
                return;
            }

            if (matchesShortcut(e, 'refresh_table')) {
                e.preventDefault();
                const tab = tabsRef.current.find((t) => t.id === activeTabIdRef.current);
                if (tab?.activeTable && !isPinnedResultShown(tab.id)) {
                    runQuery(tab.query, tab.page);
                }
                return;
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [
        explorerConnectionId,
        activeConnectionId,
        matchesShortcut,
        addTab,
        handleCloseTab,
        reopenClosedTab,
        runQuery,
    ]);

    const handleRefresh = useCallback(() => {
        const currentTab = tabsRef.current.find((t) => t.id === activeTabIdRef.current);
        if (currentTab?.activeTable && activeConnectionId)
            return runQuery(undefined, currentTab.page, currentTab.id, {
                background: !!currentTab.result,
            });
    }, [activeConnectionId, runQuery]);

    const refreshSchedule = useMemo(
        () => getAutoRefreshSchedule(activeTabId ?? ''),
        [activeTabId, getAutoRefreshSchedule],
    );
    const refreshBlockedByEdits =
        !!activeTab && (hasPendingTableEdits(activeTab) || showNewRowModal);
    // Row selection is index-based, so a refresh that brings in new rows would
    // move it onto other records. Pause automatic ticks while rows are selected.
    const refreshBlockedBySelection = !!activeTab?.selectedRows?.length;
    const refreshSnapshot = useAutoRefresh(
        activeTab?.autoRefreshIntervalMs ?? 0,
        activeTab?.type === 'table' &&
            activeTab.connectionId === activeConnectionId &&
            !detachedTabIds.has(activeTab.id),
        () =>
            activeTab
                ? runQuery(undefined, activeTab.page, activeTab.id, {
                      background: true,
                      automatic: true,
                  })
                : false,
        refreshSchedule,
        refreshBlockedByEdits ||
            refreshBlockedBySelection ||
            !!activeTab?.isLoading ||
            isCountLoading ||
            !activeTab?.result,
    );
    const handleEditingChange = useCallback(
        (editing: boolean) => {
            refreshSchedule.setEditing(editing || showNewRowModal);
        },
        [refreshSchedule, showNewRowModal],
    );

    useLayoutEffect(() => {
        // Paste, deletion and insertion can start without opening a cell editor.
        if (refreshBlockedByEdits) refreshSchedule.invalidate();
    }, [refreshBlockedByEdits, refreshSchedule]);

    useEffect(() => {
        if (
            activeTab?.type === 'table' &&
            activeTab.autoRefreshIntervalMs &&
            !activeTab.result &&
            !activeTab.error &&
            !activeTab.isLoading &&
            !refreshSchedule.getSnapshot().busy &&
            !refreshBlockedByEdits &&
            refreshSchedule.getSnapshot().lastCompletedAt === null
        ) {
            // Restored tabs have an interval but no runtime deadline or result.
            void runQuery(undefined, activeTab.page, activeTab.id);
        }
    }, [activeTab, refreshSchedule, refreshBlockedByEdits, runQuery]);

    const handleToolbarUpdate = useCallback(
        (
            filter: string,
            sort: string,
            limit: number | undefined,
            structured?: ToolbarStructuredFilters,
            // For callers that have set something up for the change that a declined
            // one must take down again, or that follow up once it is settled (the
            // toolbar puts the focus back on its presets button after a preset).
            onDeclined?: () => void,
            onAccepted?: () => void,
        ) => {
            const tabId = activeTabIdRef.current;
            if (!tabId) return;
            // A declined change turns the toolbar back to what is applied.
            const resetToolbar = () => {
                setToolbarResetTokens((tokens) => ({...tokens, [tabId]: (tokens[tabId] ?? 0) + 1}));
                onDeclined?.();
            };
            const apply = (discardConfirmed: boolean) => {
                layoutRestoreGenerationRef.current[tabId] =
                    (layoutRestoreGenerationRef.current[tabId] ?? 0) + 1;

                const takeChange = () => {
                    const currentTab = tabsRef.current.find((tb) => tb.id === tabId);
                    if (activeFilterHistoryScope && currentTab && currentTab.id === activeTab?.id) {
                        if (filter !== (currentTab.filterClause ?? '')) {
                            recordFilterHistory(activeFilterHistoryScope, 'where', filter);
                        }
                        if (sort !== (currentTab.sortClause ?? '')) {
                            recordFilterHistory(activeFilterHistoryScope, 'sort', sort);
                        }
                    }
                    updateTab(tabId, {
                        filterClause: filter,
                        sortClause: sort,
                        limitClause: limit,
                        ...(structured && {
                            structuredFilters: structured.filters,
                            filterCombinator: structured.combinator,
                        }),
                    });

                    if (
                        currentTab?.type === 'table' &&
                        currentTab.activeTable &&
                        rememberTableLayout &&
                        activeConnectionId
                    ) {
                        activeTableLayout.savePatch({
                            sortClause: sort,
                            ...(structured && {
                                structuredFilters: structured.filters,
                                filterCombinator: structured.combinator,
                            }),
                        });
                    }
                    onAccepted?.();
                };

                // Pass values directly to runQuery to avoid race conditions with ref updates
                runQuery(undefined, 1, tabId, {
                    filterOverride: filter,
                    sortOverride: sort,
                    // An empty box clears the cap: `undefined` would keep the tab's old
                    // limit, which is only replaced once the change is taken.
                    limitOverride: limit ?? 0,
                    discardConfirmed,
                    // The tab and the saved layout take the change only once the run is
                    // certain: a reload queued behind another query can still be declined
                    // when it starts, and must leave both as they were.
                    onAccepted: takeChange,
                    onDeclined: resetToolbar,
                });
            };
            // Ask first when edits are pending: a declined change leaves the tab, its
            // edits and the saved layout as they were.
            if (
                reloadDiscardsEdits(
                    tabsRef.current.find((t) => t.id === tabId),
                    {},
                )
            ) {
                setDiscardRequest({
                    proceed: () => apply(true),
                    cancel: resetToolbar,
                });
                return;
            }
            apply(false);
        },
        [
            updateTab,
            runQuery,
            rememberTableLayout,
            activeConnectionId,
            activeTableLayout,
            activeFilterHistoryScope,
            activeTab?.id,
        ],
    );

    const handleToolbarDraftEdit = useCallback(() => {
        const tabId = activeTabIdRef.current;
        if (!tabId) return;
        layoutRestoreGenerationRef.current[tabId] =
            (layoutRestoreGenerationRef.current[tabId] ?? 0) + 1;
    }, []);

    const handleResetTableLayout = useCallback(() => {
        const tabId = activeTabIdRef.current;
        if (!tabId) return;
        const currentTab = tabsRef.current.find((tb) => tb.id === tabId);
        const reset = () => {
            layoutRestoreGenerationRef.current[tabId] =
                (layoutRestoreGenerationRef.current[tabId] ?? 0) + 1;
            activeTableLayout.resetLayout();
            resultHiddenColumns.setHidden(NO_HIDDEN_COLUMNS);
            bumpTabLayoutVersion(tabId);
            updateTab(tabId, {
                filterClause: '',
                sortClause: '',
                structuredFilters: [],
                filterCombinator: 'AND',
            });
        };
        const hadQueryClauses = Boolean(currentTab?.filterClause || currentTab?.sortClause);
        if (hadQueryClauses || (!currentTab?.result && !currentTab?.isLoading)) {
            // Clearing the clauses reloads the rows, which may ask about unsaved edits:
            // the reset happens once that is settled, so a declined one changes nothing.
            void runQuery(undefined, 1, tabId, {
                filterOverride: '',
                sortOverride: '',
                limitOverride: currentTab?.limitClause,
                onAccepted: reset,
            });
        } else {
            // No clause to clear, so nothing is reloaded and nothing can be lost.
            reset();
        }
    }, [activeTableLayout, bumpTabLayoutVersion, resultHiddenColumns, updateTab, runQuery]);

    // Read-only helper for the filter value picker (issue #869) and the column
    // statistics popover (issues #1001, #1137): runs `task` for the active table
    // tab, queued behind the tab's other work. Aborting `signal` skips a task
    // that is still queued. A task already running is left to finish and its
    // result is dropped by the caller: `cancel_query` stops everything on the
    // connection, which could include another tab's query.
    const runOnActiveTableTab = useCallback(
        async <T,>(
            task: (tab: Tab, schema: string | null | undefined) => Promise<T>,
            signal?: AbortSignal,
        ): Promise<T | undefined> => {
            const tabId = activeTabIdRef.current;
            const currentTab = tabsRef.current.find((tb) => tb.id === tabId);
            if (!currentTab || currentTab.connectionId !== activeConnectionIdRef.current) {
                throw new Error('No active connection');
            }
            const connectionId = currentTab.connectionId;
            const schema = resolveTabQuerySchema(
                currentTab,
                isMultiDb,
                selectedDatabases,
                activeSchema,
            );
            const table = currentTab.activeTable;
            return getAutoRefreshSchedule(currentTab.id).run(async () => {
                const targetTab = tabsRef.current.find((tab) => tab.id === currentTab.id);
                if (
                    !targetTab ||
                    activeTabIdRef.current !== currentTab.id ||
                    activeConnectionIdRef.current !== connectionId ||
                    targetTab.connectionId !== connectionId ||
                    targetTab.activeTable !== table ||
                    resolveTabQuerySchema(targetTab, isMultiDb, selectedDatabases, activeSchema) !==
                        schema
                ) {
                    throw new Error('The table changed before the values query could run');
                }
                if (signal?.aborted) throw new Error('The values query was cancelled');
                return task(currentTab, schema);
            });
        },
        [activeSchema, getAutoRefreshSchedule, isMultiDb, selectedDatabases],
    );

    // Runs a read-only query on the tab's own session so it sees the same rows
    // as the grid.
    const runToolbarQuery = useCallback(
        async (sql: string, signal?: AbortSignal): Promise<QueryResult> => {
            const result = await runOnActiveTableTab(
                (tab, schema) =>
                    client.call('execute_query', {
                        connectionId: tab.connectionId,
                        query: sql,
                        sessionId: tab.id,
                        ...(tab.database ? {database: tab.database} : {}),
                        ...(schema ? {schema} : {}),
                    }),
                signal,
            );
            if (!result) throw new Error('The values query did not run');
            return result;
        },
        [client, runOnActiveTableTab],
    );

    // The plugin's own column statistics (issue #1137), in the tab's database.
    const fetchPluginColumnStats = useCallback<PluginColumnStatsFetcher>(
        async (request, signal) =>
            (await runOnActiveTableTab(
                (tab) =>
                    client.call('get_column_stats', {
                        connectionId: tab.connectionId,
                        request,
                        ...(tab.database ? {database: tab.database} : {}),
                    }),
                signal,
            )) ?? null,
        [client, runOnActiveTableTab],
    );

    const handleForeignKeyShowPanel = useCallback(
        (fk: ForeignKey, value: unknown) => {
            const currentTab = tabsRef.current.find((tb) => tb.id === activeTabIdRef.current);
            if (!currentTab || !activeConnectionId) return;

            const sourceType = getForeignKeySourceType(currentTab, fk);

            setActiveFkQuery({
                fk,
                value,
                sourceColumnType: sourceType,
            });
        },
        [activeConnectionId],
    );

    const handleForeignKeyNavigate = useCallback(
        (fk: ForeignKey, value: unknown) => {
            const currentTab = tabsRef.current.find((tb) => tb.id === activeTabIdRef.current);
            if (!currentTab || !activeConnectionId) return;

            const sourceType = getForeignKeySourceType(currentTab, fk);
            const filterClause = buildForeignKeyFilterClause(
                fk,
                value,
                activeCapabilities ?? activeDriver ?? null,
                sourceType,
            );

            // In the flat multi-database layout (MySQL) the source is the
            // database the shown result ran in: keep it, or the new tab would
            // fall back to the first selected database (#1674).
            const sourceSchema = isMultiDb
                ? (lastRunSchemaRef.current[currentTab.id] ??
                  resolveTabQuerySchema(currentTab, isMultiDb, selectedDatabases, activeSchema))
                : currentTab.schema;
            const targetSchema =
                activeCapabilities?.schemas || isMultiDb
                    ? getReferencedSchema(fk, sourceSchema)
                    : undefined;

            const newTabId = addTab({
                type: 'table',
                activeTable: fk.ref_table,
                schema: targetSchema,
                database: currentTab.database,
                title: currentTab.database
                    ? `${fk.ref_table} (${currentTab.database}${targetSchema ? `.${targetSchema}` : ''})`
                    : fk.ref_table,
                filterClause,
                // Reset clauses that may linger on an existing dedup'd tab
                sortClause: '',
                limitClause: undefined,
                // Drop any stale results so the new query renders fresh
                result: null,
            });
            if (!newTabId) return;

            updateTab(newTabId, {
                filterClause,
                sortClause: '',
                limitClause: undefined,
            });

            // Defer to next tick: addTab uses setTabs (async), and runQuery resolves
            // the target tab via tabsRef which is only refreshed by the
            // tabs-tracking effect after React commits. Running synchronously here
            // misses the freshly created tab and bails out early.
            setTimeout(() => {
                runQuery(undefined, 1, newTabId, {
                    filterOverride: filterClause,
                    sortOverride: '',
                });
            }, 0);
        },
        [
            activeConnectionId,
            activeDriver,
            activeCapabilities,
            isMultiDb,
            selectedDatabases,
            activeSchema,
            addTab,
            updateTab,
            runQuery,
        ],
    );

    // Filtering by a value from the grid (e.g. a top value in the column
    // statistics popover) remounts the grid: its key includes the filter, and
    // the loading state replaces it until the rows arrive. Focus drops to
    // <body> on the way, so the grid showing the new rows takes it back
    // (issue #1138). `staleResult` is the result the filter was picked from.
    const gridFocusRequestRef = useRef<{
        tabId: string;
        staleResult: QueryResult | null | undefined;
        sawLoading: boolean;
    } | null>(null);

    const handleFilterByValue = useCallback(
        (
            column: string,
            operator: CellValueFilterOperator,
            value: unknown,
            columnType?: string,
            cell?: {storedValue: unknown},
        ) => {
            const currentTab = tabsRef.current.find((tb) => tb.id === activeTabIdRef.current);
            if (!currentTab) return;
            const request = {
                tabId: currentTab.id,
                staleResult: currentTab.result,
                sawLoading: false,
            };
            gridFocusRequestRef.current = request;

            const sourceType =
                columnType || currentTab.columnMetadata?.find((c) => c.name === column)?.data_type;
            let filter: string;
            if (queryDocuments) {
                const rows = currentTab.result?.rows ?? [];
                const index = currentTab.result?.columns.indexOf(column) ?? -1;
                const typed = (text: unknown) => resolveTypedValue(rows, index, text, sourceType);
                let operand: unknown;
                if (cell) operand = cell.storedValue;
                else operand = Array.isArray(value) ? value.map(typed) : typed(value);
                filter = combineDocumentFilters(
                    currentTab.filterClause,
                    buildDocumentFilter(column, operator, operand),
                );
            } else {
                const driver = activeCapabilities ?? activeDriver ?? null;
                filter = combineFilterClauses(
                    currentTab.filterClause,
                    buildCellValueFilterClause(column, operator, value, driver, sourceType),
                    driver,
                );
            }
            handleToolbarUpdate(
                filter,
                currentTab.sortClause || '',
                currentTab.limitClause,
                undefined,
                // Declined: no filtered rows are coming, so no later result is theirs.
                () => {
                    if (gridFocusRequestRef.current === request) gridFocusRequestRef.current = null;
                },
            );
        },
        [activeDriver, activeCapabilities, queryDocuments, handleToolbarUpdate],
    );

    const activeResult = activeTab?.result;
    const activeIsLoading = !!activeTab?.isLoading;
    useEffect(() => {
        const request = gridFocusRequestRef.current;
        if (!request) return;
        if (request.tabId !== activeTabId) {
            gridFocusRequestRef.current = null;
            return;
        }
        // Wait for the filtered rows: the grid also remounts as soon as the
        // filter changes, still showing the old ones, before the loading state.
        if (activeIsLoading) {
            request.sawLoading = true;
            return;
        }
        if (!activeResult || activeResult === request.staleResult) {
            // The query finished without new rows (it failed): drop the request so
            // a later unrelated result does not steal focus.
            if (request.sawLoading) gridFocusRequestRef.current = null;
            return;
        }
        gridFocusRequestRef.current = null;
        // Leave focus alone if the user moved it while the query ran.
        const focused = document.activeElement;
        if (!focused || focused === document.body) {
            dataGridCommandTargetRef.current?.focus();
        }
    }, [activeTabId, activeResult, activeIsLoading]);

    // Where the column statistics come from (issue #1137): the plugin's own
    // RPC, the generic SQL, or nowhere (the menu entry is hidden).
    const activeDriverIsBuiltin = useMemo(
        () => !!activeDriver && findDriverManifest(activeDriver, allDrivers)?.is_builtin === true,
        [activeDriver, allDrivers],
    );
    const columnStatsSource = useMemo(
        () =>
            getColumnStatsSource(activeCapabilities, {
                builtin: activeDriverIsBuiltin,
            }),
        [activeCapabilities, activeDriverIsBuiltin],
    );

    // Column statistics popover (issue #1001): counts the rows matching the
    // tab's current filter, like the row count does (sort and LIMIT ignored).
    const handleLoadColumnStats = useCallback(
        async (
            column: string,
            support: ColumnStatsSupport,
            signal: AbortSignal,
        ): Promise<ColumnStats> => {
            const currentTab = tabsRef.current.find((tb) => tb.id === activeTabIdRef.current);
            if (!currentTab?.activeTable) throw new Error('No active table');
            const filter = currentTab.filterClause?.trim();
            const options = {
                table: currentTab.activeTable,
                schema: activeCapabilities?.schemas === true ? currentTab.schema : undefined,
                column,
                where: filter ? normalizeClauseQuotes(filter, activeCapabilities) : undefined,
                support,
            };
            if (columnStatsSource === 'plugin') {
                const stats = await loadPluginColumnStats(
                    fetchPluginColumnStats,
                    {
                        ...options,
                        dataType: currentTab.columnMetadata?.find((c) => c.name === column)
                            ?.data_type,
                    },
                    signal,
                );
                if (stats) return stats;
                // The plugin answered "method not found": only SQL engines can fall back.
                if (!speaksGenericSql(activeCapabilities)) {
                    throw new Error(t('dataGrid.columnStats.unavailable'));
                }
            }
            return loadColumnStats(
                runToolbarQuery,
                {...options, driver: activeCapabilities ?? activeDriver ?? null},
                signal,
            );
        },
        [
            activeCapabilities,
            activeDriver,
            columnStatsSource,
            fetchPluginColumnStats,
            runToolbarQuery,
            t,
        ],
    );

    const handleSort = useCallback(
        (
            colName: string,
            {additive, keyboardColumnIndex}: {additive: boolean; keyboardColumnIndex?: number} = {
                additive: false,
            },
        ) => {
            if (!activeTab) return;

            const currentSort = activeTab.sortClause || '';
            const defaultDir = settings.defaultSortDirection ?? 'asc';
            const newSort = updateSortClause(
                currentSort,
                colName,
                additive,
                defaultDir,
                activeCapabilities ?? activeDriver,
                activeTab.result?.columns ?? [],
            );
            if (newSort === currentSort) return;

            if (additive && keyboardColumnIndex !== undefined) {
                pendingSortFocusRef.current = {
                    tabId: activeTab.id,
                    sortClause: newSort,
                    columnIndex: keyboardColumnIndex,
                    columnName: colName,
                    staleResult: activeTab.result,
                    sawLoading: false,
                };
            } else {
                pendingSortFocusRef.current = null;
            }

            handleToolbarUpdate(activeTab.filterClause || '', newSort, activeTab.limitClause);
        },
        [
            activeTab,
            settings.defaultSortDirection,
            activeDriver,
            activeCapabilities,
            handleToolbarUpdate,
        ],
    );

    useLayoutEffect(() => {
        const pending = pendingSortFocusRef.current;
        if (!pending) return;
        if (pending.tabId !== activeTab?.id || pending.sortClause !== activeTab.sortClause) {
            pendingSortFocusRef.current = null;
            return;
        }
        if (activeTab.isLoading) {
            pending.sawLoading = true;
            return;
        }
        if (!activeTab.result || activeTab.result === pending.staleResult) {
            if (pending.sawLoading) pendingSortFocusRef.current = null;
            return;
        }
        pendingSortFocusRef.current = null;
        if (document.activeElement === document.body) {
            dataGridCommandTargetRef.current?.focusSortButton(
                pending.columnIndex,
                pending.columnName,
            );
        }
    }, [activeTab?.id, activeTab?.sortClause, activeTab?.result, activeTab?.isLoading]);

    const isBatchingGridEditRef = useRef(false);
    const batchBeforeSnapshotRef = useRef<GridPendingSnapshot | null>(null);

    const handleBeginBatchEdit = useCallback(() => {
        if (!activeTabIdRef.current) return;
        const currentTab = tabsRef.current.find((t) => t.id === activeTabIdRef.current);
        if (!currentTab) return;
        isBatchingGridEditRef.current = true;
        batchBeforeSnapshotRef.current = {
            pendingChanges: clonePendingChanges(currentTab.pendingChanges),
            pendingDeletions: clonePendingDeletions(currentTab.pendingDeletions),
            pendingInsertions: clonePendingInsertions(currentTab.pendingInsertions),
            pendingOriginalValues: clonePendingOriginalValues(currentTab.pendingOriginalValues),
        };
    }, []);

    const handleEndBatchEdit = useCallback(() => {
        if (!activeTabIdRef.current || !isBatchingGridEditRef.current) return;
        const tabId = activeTabIdRef.current;
        const beforeSnap = batchBeforeSnapshotRef.current;
        isBatchingGridEditRef.current = false;
        batchBeforeSnapshotRef.current = null;

        if (!beforeSnap) return;

        updateTab(tabId, (currentTab) => {
            const afterSnap: GridPendingSnapshot = {
                pendingChanges: currentTab.pendingChanges,
                pendingDeletions: currentTab.pendingDeletions,
                pendingInsertions: currentTab.pendingInsertions,
                pendingOriginalValues: currentTab.pendingOriginalValues,
            };
            const nextGridHistory = recordGridEdit(
                currentTab.gridHistory,
                beforeSnap,
                afterSnap,
                Date.now(),
                {coalesce: false},
            );
            return {
                ...currentTab,
                gridHistory: nextGridHistory,
            };
        });
    }, [updateTab]);

    const handlePendingChange = useCallback(
        (pkVal: unknown, colName: string, value: unknown) => {
            if (!activeTabIdRef.current) return;
            const tabId = activeTabIdRef.current;
            const isBatching = isBatchingGridEditRef.current;

            // Functional update: rapid successive calls (e.g. a multi-cell paste)
            // must each see the previous call's result, not a stale snapshot.
            updateTab(tabId, (currentTab) => {
                const beforeOriginals = currentTab.pendingOriginalValues;
                let nextOriginals = beforeOriginals;
                // One private copy for the whole edit: each row it stages (the
                // siblings of a 1:N join can be many) changes it in place.
                const next: NonNullable<Tab['pendingChanges']> = {
                    ...currentTab.pendingChanges,
                };
                const stage = (identity: unknown) => {
                    const pkKey = serializePkKey(identity as Record<string, unknown>);
                    const rowEntry = next[pkKey] || {
                        pkOriginalValue: identity,
                        changes: {},
                    };

                    // Computed properties preserve column names such as __proto__.
                    const newChanges = {...rowEntry.changes, [colName]: value};
                    if (value === undefined) delete newChanges[colName];

                    // If no changes left for this row, remove the row entry
                    if (Object.keys(newChanges).length === 0) {
                        delete next[pkKey];
                    } else {
                        next[pkKey] = {
                            ...rowEntry,
                            changes: newChanges,
                        };
                    }
                };

                stage(pkVal);

                // A 1:N join shows the same table row on several result rows:
                // stage the edit on every copy, so they all show the pending
                // value and a single UPDATE covers them.
                const joinState = joinEditRef.current;
                if (
                    joinState &&
                    currentTab.result &&
                    joinState.sources === currentTab.result.column_sources
                ) {
                    const pkObj = pkVal as Record<string, unknown>;
                    const siblings = findSiblingRowIdentities(
                        joinState.model,
                        currentTab.result.rows,
                        pkObj,
                        colName,
                    );
                    siblings.forEach(stage);
                    nextOriginals =
                        value === undefined
                            ? keepPendingOriginalValues(nextOriginals, next)
                            : capturePendingOriginalValueCopies(nextOriginals, {
                                  rowKeys: [pkObj, ...siblings].map(serializePkKey),
                                  pkVal: pkObj,
                                  colName,
                                  // By grid label: the driver's names can repeat.
                                  result: {
                                      columns: joinState.model.gridColumns,
                                      rows: currentTab.result.rows,
                                  },
                                  keyColumns: joinState.model.pkLabels,
                              });
                } else {
                    const pkObj = pkVal as Record<string, unknown>;
                    const pkKey = serializePkKey(pkObj);
                    if (value === undefined) {
                        nextOriginals = releasePendingOriginalValue(nextOriginals, pkKey, colName);
                    } else {
                        // Capture original column value when staging so refreshes or
                        // Skip resolution cannot overwrite the expected value later.
                        const keyCols = resolveRowIdentity(
                            currentTab.pkColumns,
                            currentTab.columnMetadata,
                            currentTab.result?.columns,
                            activeCapabilities ?? activeDriver,
                        )?.columns;
                        nextOriginals = capturePendingOriginalValue(nextOriginals, {
                            rowKey: pkKey,
                            pkVal: pkObj,
                            colName,
                            result: currentTab.result,
                            keyColumns: keyCols,
                        });
                    }
                    if (!next[pkKey]) {
                        nextOriginals = releasePendingOriginalValue(nextOriginals, pkKey);
                    }
                }

                const nextPendingChanges = Object.keys(next).length === 0 ? undefined : next;
                const nextGridHistory = isBatching
                    ? currentTab.gridHistory
                    : recordGridEdit(
                          currentTab.gridHistory,
                          {
                              pendingChanges: currentTab.pendingChanges,
                              pendingDeletions: currentTab.pendingDeletions,
                              pendingInsertions: currentTab.pendingInsertions,
                              pendingOriginalValues: beforeOriginals,
                          },
                          {
                              pendingChanges: nextPendingChanges,
                              pendingDeletions: currentTab.pendingDeletions,
                              pendingInsertions: currentTab.pendingInsertions,
                              pendingOriginalValues: nextOriginals,
                          },
                          Date.now(),
                      );

                return {
                    pendingChanges: nextPendingChanges,
                    pendingOriginalValues: nextOriginals,
                    gridHistory: nextGridHistory,
                };
            });
        },
        [updateTab, activeCapabilities, activeDriver],
    );

    const handleUndoGrid = useCallback(() => {
        if (!activeTabIdRef.current) return;
        const tabId = activeTabIdRef.current;
        updateTab(tabId, (currentTab) => {
            const step = undoGridEdit(currentTab.gridHistory ?? createGridHistory(), {
                pendingChanges: currentTab.pendingChanges,
                pendingDeletions: currentTab.pendingDeletions,
                pendingInsertions: currentTab.pendingInsertions,
                pendingOriginalValues: currentTab.pendingOriginalValues,
            });
            if (!step) return {};
            return {
                pendingChanges: step.pendingChanges,
                pendingDeletions: step.pendingDeletions,
                pendingInsertions: step.pendingInsertions,
                pendingOriginalValues: step.pendingOriginalValues,
                gridHistory: step.history,
            };
        });
    }, [updateTab]);

    const handleRedoGrid = useCallback(() => {
        if (!activeTabIdRef.current) return;
        const tabId = activeTabIdRef.current;
        updateTab(tabId, (currentTab) => {
            const step = redoGridEdit(currentTab.gridHistory ?? createGridHistory(), {
                pendingChanges: currentTab.pendingChanges,
                pendingDeletions: currentTab.pendingDeletions,
                pendingInsertions: currentTab.pendingInsertions,
                pendingOriginalValues: currentTab.pendingOriginalValues,
            });
            if (!step) return {};
            return {
                pendingChanges: step.pendingChanges,
                pendingDeletions: step.pendingDeletions,
                pendingInsertions: step.pendingInsertions,
                pendingOriginalValues: step.pendingOriginalValues,
                gridHistory: step.history,
            };
        });
    }, [updateTab]);

    const handleSelectionChange = useCallback(
        (indices: Set<number>) => {
            if (!activeTabIdRef.current) return;
            updateTab(activeTabIdRef.current, {selectedRows: Array.from(indices)});
        },
        [updateTab],
    );

    const handleEntryScrollTopChange = useCallback(
        (tabId: string, entryId: string, scrollTop: number) => {
            scrollTopByEntryKeyRef.current.set(`${tabId}:${entryId}`, scrollTop);
        },
        [],
    );

    const handleScrollTopChange = useCallback((scrollTop: number) => {
        if (!activeTabIdRef.current) return;
        // Kept in a plain ref, not tab state — see scrollTopByTabIdRef above.
        scrollTopByTabIdRef.current.set(activeTabIdRef.current, scrollTop);
    }, []);

    // See prevInsertionCountByTabIdRef above. Derived at render time, then
    // committed only after that render lands, so a discarded/retried render
    // can't desync the two.
    const activeTabInsertionCount = activeTab?.pendingInsertions
        ? Object.keys(activeTab.pendingInsertions).length
        : 0;
    const scrollToNewInsertion =
        !!activeTab &&
        activeTabInsertionCount > (prevInsertionCountByTabIdRef.current.get(activeTab.id) ?? 0);
    useEffect(() => {
        if (activeTab) {
            prevInsertionCountByTabIdRef.current.set(activeTab.id, activeTabInsertionCount);
        }
    }, [activeTab, activeTabInsertionCount]);

    const handleDeleteRows = useCallback(() => {
        if (!activeTab || !activeTab.selectedRows || activeTab.selectedRows.length === 0) return;

        const existingRowCount = activeTab.result?.rows.length || 0;
        const currentPendingInsertions = activeTab.pendingInsertions || {};
        const currentPendingDeletions = activeTab.pendingDeletions || {};

        const newPendingDeletions = {...currentPendingDeletions};
        const newPendingInsertions = {...currentPendingInsertions};

        // Separate selected rows into existing rows and new rows
        const insertionTempIds = Object.keys(currentPendingInsertions);

        activeTab.selectedRows.forEach((rowIndex) => {
            if (rowIndex < existingRowCount) {
                // Existing row - add to pending deletions
                if (activeTab.result && rowIdentity && rowIdentity.columns.length > 0) {
                    const pkCols = rowIdentity.columns;
                    const pkIndices = pkCols.map((c) => (gridColumnNames ?? []).indexOf(c));
                    if (pkIndices.every((i) => i !== -1)) {
                        const row = activeTab.result.rows[rowIndex];
                        if (row) {
                            const pkMapVal = buildPkMap(pkCols, row, pkIndices);
                            const pkKey = serializePkKey(pkMapVal);
                            newPendingDeletions[pkKey] = pkMapVal;
                        }
                    }
                }
            } else {
                // New row (insertion) - remove directly from pendingInsertions
                const insertionArrayIndex = rowIndex - existingRowCount;
                if (insertionArrayIndex >= 0 && insertionArrayIndex < insertionTempIds.length) {
                    const tempId = insertionTempIds[insertionArrayIndex];
                    delete newPendingInsertions[tempId];
                }
            }
        });

        const nextPendingDeletions =
            Object.keys(newPendingDeletions).length > 0 ? newPendingDeletions : undefined;
        const nextPendingInsertions =
            Object.keys(newPendingInsertions).length > 0 ? newPendingInsertions : undefined;

        const currentOriginals = activeTab.pendingOriginalValues;
        const nextGridHistory = recordGridEdit(
            activeTab.gridHistory,
            {
                pendingChanges: activeTab.pendingChanges,
                pendingDeletions: activeTab.pendingDeletions,
                pendingInsertions: activeTab.pendingInsertions,
                pendingOriginalValues: currentOriginals,
            },
            {
                pendingChanges: activeTab.pendingChanges,
                pendingDeletions: nextPendingDeletions,
                pendingInsertions: nextPendingInsertions,
                pendingOriginalValues: currentOriginals,
            },
            Date.now(),
            {coalesce: false},
        );

        updateActiveTab({
            pendingDeletions: nextPendingDeletions,
            pendingInsertions: nextPendingInsertions,
            gridHistory: nextGridHistory,
            selectedRows: [],
        });
    }, [activeTab, updateActiveTab, rowIdentity, gridColumnNames]);

    const handlePendingInsertionChange = useCallback(
        (tempId: string, colName: string, value: unknown) => {
            if (!activeTabIdRef.current) return;
            const tabId = activeTabIdRef.current;
            const isBatching = isBatchingGridEditRef.current;

            // Functional update: rapid successive calls (e.g. a multi-cell paste)
            // must each see the previous call's result, not a stale snapshot.
            updateTab(tabId, (currentTab) => {
                const currentPendingInsertions = currentTab.pendingInsertions || {};
                const insertion = currentPendingInsertions[tempId];
                if (!insertion) return {};

                const newData = {...insertion.data, [colName]: value};
                if (value === undefined) delete newData[colName];

                const nextPendingInsertions = {
                    ...currentPendingInsertions,
                    [tempId]: {
                        ...insertion,
                        data: newData,
                    },
                };

                const currentOriginals = currentTab.pendingOriginalValues;
                const nextGridHistory = isBatching
                    ? currentTab.gridHistory
                    : recordGridEdit(
                          currentTab.gridHistory,
                          {
                              pendingChanges: currentTab.pendingChanges,
                              pendingDeletions: currentTab.pendingDeletions,
                              pendingInsertions: currentTab.pendingInsertions,
                              pendingOriginalValues: currentOriginals,
                          },
                          {
                              pendingChanges: currentTab.pendingChanges,
                              pendingDeletions: currentTab.pendingDeletions,
                              pendingInsertions: nextPendingInsertions,
                              pendingOriginalValues: currentOriginals,
                          },
                          Date.now(),
                      );

                return {
                    pendingInsertions: nextPendingInsertions,
                    gridHistory: nextGridHistory,
                };
            });
        },
        [updateTab],
    );

    const handleDiscardInsertion = useCallback(
        (tempId: string) => {
            if (!activeTabIdRef.current) return;
            const tabId = activeTabIdRef.current;
            const isBatching = isBatchingGridEditRef.current;

            updateTab(tabId, (currentTab) => {
                if (!currentTab?.pendingInsertions) return {};

                const newPendingInsertions = {...currentTab.pendingInsertions};
                delete newPendingInsertions[tempId];
                const nextPendingInsertions =
                    Object.keys(newPendingInsertions).length > 0 ? newPendingInsertions : undefined;

                const currentOriginals = currentTab.pendingOriginalValues;
                const nextGridHistory = isBatching
                    ? currentTab.gridHistory
                    : recordGridEdit(
                          currentTab.gridHistory,
                          {
                              pendingChanges: currentTab.pendingChanges,
                              pendingDeletions: currentTab.pendingDeletions,
                              pendingInsertions: currentTab.pendingInsertions,
                              pendingOriginalValues: currentOriginals,
                          },
                          {
                              pendingChanges: currentTab.pendingChanges,
                              pendingDeletions: currentTab.pendingDeletions,
                              pendingInsertions: nextPendingInsertions,
                              pendingOriginalValues: currentOriginals,
                          },
                          Date.now(),
                          {coalesce: false},
                      );

                return {
                    pendingInsertions: nextPendingInsertions,
                    gridHistory: nextGridHistory,
                };
            });
        },
        [updateTab],
    );

    const handleRevertDeletion = useCallback(
        (pkVal: unknown) => {
            if (!activeTabIdRef.current) return;
            const tabId = activeTabIdRef.current;
            const isBatching = isBatchingGridEditRef.current;
            updateTab(tabId, (currentTab) => {
                if (!currentTab?.pendingDeletions) return {};

                const pkKey = serializePkKey(pkVal as Record<string, unknown>);
                const newPendingDeletions = {...currentTab.pendingDeletions};
                delete newPendingDeletions[pkKey];
                const nextPendingDeletions =
                    Object.keys(newPendingDeletions).length > 0 ? newPendingDeletions : undefined;

                const currentOriginals = currentTab.pendingOriginalValues;
                const nextGridHistory = isBatching
                    ? currentTab.gridHistory
                    : recordGridEdit(
                          currentTab.gridHistory,
                          {
                              pendingChanges: currentTab.pendingChanges,
                              pendingDeletions: currentTab.pendingDeletions,
                              pendingInsertions: currentTab.pendingInsertions,
                              pendingOriginalValues: currentOriginals,
                          },
                          {
                              pendingChanges: currentTab.pendingChanges,
                              pendingDeletions: nextPendingDeletions,
                              pendingInsertions: currentTab.pendingInsertions,
                              pendingOriginalValues: currentOriginals,
                          },
                          Date.now(),
                          {coalesce: false},
                      );

                return {
                    pendingDeletions: nextPendingDeletions,
                    gridHistory: nextGridHistory,
                };
            });
        },
        [updateTab],
    );

    const handleMarkForDeletion = useCallback(
        (pkVal: unknown) => {
            if (!activeTabIdRef.current) return;
            const tabId = activeTabIdRef.current;
            const isBatching = isBatchingGridEditRef.current;
            updateTab(tabId, (currentTab) => {
                const pkKey = serializePkKey(pkVal as Record<string, unknown>);
                const currentPendingDeletions = currentTab.pendingDeletions || {};
                const newPendingDeletions = {
                    ...currentPendingDeletions,
                    [pkKey]: pkVal,
                };

                const currentOriginals = currentTab.pendingOriginalValues;
                const nextGridHistory = isBatching
                    ? currentTab.gridHistory
                    : recordGridEdit(
                          currentTab.gridHistory,
                          {
                              pendingChanges: currentTab.pendingChanges,
                              pendingDeletions: currentTab.pendingDeletions,
                              pendingInsertions: currentTab.pendingInsertions,
                              pendingOriginalValues: currentOriginals,
                          },
                          {
                              pendingChanges: currentTab.pendingChanges,
                              pendingDeletions: newPendingDeletions,
                              pendingInsertions: currentTab.pendingInsertions,
                              pendingOriginalValues: currentOriginals,
                          },
                          Date.now(),
                          {coalesce: false},
                      );

                return {
                    pendingDeletions: newPendingDeletions,
                    gridHistory: nextGridHistory,
                };
            });
        },
        [updateTab],
    );

    const handleMarkMultipleForDeletion = useCallback(
        (pkVals: unknown[]) => {
            if (!activeTabIdRef.current) return;
            const tabId = activeTabIdRef.current;
            const isBatching = isBatchingGridEditRef.current;
            updateTab(tabId, (currentTab) => {
                const newPendingDeletions = {...(currentTab.pendingDeletions || {})};
                for (const pkVal of pkVals) {
                    newPendingDeletions[serializePkKey(pkVal as Record<string, unknown>)] = pkVal;
                }

                const currentOriginals = currentTab.pendingOriginalValues;
                const nextGridHistory = isBatching
                    ? currentTab.gridHistory
                    : recordGridEdit(
                          currentTab.gridHistory,
                          {
                              pendingChanges: currentTab.pendingChanges,
                              pendingDeletions: currentTab.pendingDeletions,
                              pendingInsertions: currentTab.pendingInsertions,
                              pendingOriginalValues: currentOriginals,
                          },
                          {
                              pendingChanges: currentTab.pendingChanges,
                              pendingDeletions: newPendingDeletions,
                              pendingInsertions: currentTab.pendingInsertions,
                              pendingOriginalValues: currentOriginals,
                          },
                          Date.now(),
                          {coalesce: false},
                      );

                return {
                    pendingDeletions: newPendingDeletions,
                    gridHistory: nextGridHistory,
                };
            });
        },
        [updateTab],
    );

    const handleDuplicateRow = useCallback(
        (rowData: Record<string, unknown>) => {
            if (!activeTabIdRef.current) return;
            const tabId = activeTabIdRef.current;
            updateTab(tabId, (currentTab) => {
                const autoIncrementCols = currentTab.autoIncrementColumns ?? [];
                const data: Record<string, unknown> = {...rowData};
                autoIncrementCols.forEach((col) => {
                    data[col] = null;
                });

                const tempId = generateTempId();
                const currentPendingInsertions = currentTab.pendingInsertions || {};
                const existingRowCount = currentTab.result?.rows.length || 0;
                const insertionCount = Object.keys(currentPendingInsertions).length;
                const displayIndex = existingRowCount + insertionCount;

                const newPendingInsertions = {
                    ...currentPendingInsertions,
                    [tempId]: {tempId, data, displayIndex},
                };

                const currentOriginals = currentTab.pendingOriginalValues;
                const nextGridHistory = recordGridEdit(
                    currentTab.gridHistory,
                    {
                        pendingChanges: currentTab.pendingChanges,
                        pendingDeletions: currentTab.pendingDeletions,
                        pendingInsertions: currentTab.pendingInsertions,
                        pendingOriginalValues: currentOriginals,
                    },
                    {
                        pendingChanges: currentTab.pendingChanges,
                        pendingDeletions: currentTab.pendingDeletions,
                        pendingInsertions: newPendingInsertions,
                        pendingOriginalValues: currentOriginals,
                    },
                    Date.now(),
                    {coalesce: false},
                );

                return {
                    pendingInsertions: newPendingInsertions,
                    gridHistory: nextGridHistory,
                };
            });
        },
        [updateTab],
    );

    const handleNewRow = useCallback(async () => {
        if (!activeTabIdRef.current || !activeConnectionId || !activeTab?.activeTable) {
            console.warn('Cannot create new row: missing required context', {
                tabId: activeTabIdRef.current,
                connectionId: activeConnectionId,
                table: activeTab?.activeTable,
            });
            return;
        }

        try {
            // Fetch table columns. Use the tab's own schema (not the connection-level
            // activeSchema) so a nested multi-db tab on a non-default schema fetches
            // columns from the right one.
            const tabSchema = activeTabQuerySchema;
            const columns = await client.call('get_columns', {
                connectionId: activeConnectionId,
                tableName: activeTab.activeTable,
                ...(tabSchema ? {schema: tabSchema} : {}),
                ...(activeTab.database ? {database: activeTab.database} : {}),
            });

            if (!columns || columns.length === 0) {
                throw new Error('No columns found for table');
            }

            // Generate temp ID and initialize data
            const tempId = generateTempId();
            const data = initializeNewRow(columns);

            const currentPendingInsertions = activeTab.pendingInsertions || {};
            const existingRowCount = activeTab.result?.rows.length || 0;
            const insertionCount = Object.keys(currentPendingInsertions).length;

            // displayIndex will be calculated in DataGrid (existingRowCount + insertionIndex)
            const displayIndex = existingRowCount + insertionCount;

            const newPendingInsertions = {
                ...currentPendingInsertions,
                [tempId]: {
                    tempId,
                    data,
                    displayIndex,
                },
            };

            const currentOriginals = activeTab.pendingOriginalValues;
            const nextGridHistory = recordGridEdit(
                activeTab.gridHistory,
                {
                    pendingChanges: activeTab.pendingChanges,
                    pendingDeletions: activeTab.pendingDeletions,
                    pendingInsertions: activeTab.pendingInsertions,
                    pendingOriginalValues: currentOriginals,
                },
                {
                    pendingChanges: activeTab.pendingChanges,
                    pendingDeletions: activeTab.pendingDeletions,
                    pendingInsertions: newPendingInsertions,
                    pendingOriginalValues: currentOriginals,
                },
                Date.now(),
                {coalesce: false},
            );

            const updates: Partial<Tab> = {
                pendingInsertions: newPendingInsertions,
                gridHistory: nextGridHistory,
            };

            // If activeTab.result is missing (e.g. empty table initially), initialize it
            // so DataGrid receives columns and can render the new row
            if (!activeTab.result) {
                updates.result = {
                    columns: columns.map((c) => c.name),
                    rows: [],
                    affected_rows: 0,
                    pagination: {
                        page: 1,
                        page_size: settings.resultPageSize || 100,
                        total_rows: null,
                        has_more: false,
                    },
                };
            } else if (!activeTab.result.columns || activeTab.result.columns.length === 0) {
                // If result exists but has no columns, update it with columns
                updates.result = {
                    ...activeTab.result,
                    columns: columns.map((c) => c.name),
                };
            }

            // Ensure pkColumns and autoIncrementColumns are set
            if (!activeTab.pkColumns || activeTab.pkColumns.length === 0) {
                const pks = columns.filter((c) => c.is_pk).map((c) => c.name);
                if (pks.length > 0) {
                    updates.pkColumns = pks;
                }
            }

            if (!activeTab.autoIncrementColumns) {
                const autoInc = columns.filter((c) => c.is_auto_increment).map((c) => c.name);
                updates.autoIncrementColumns = autoInc;
            }

            if (!activeTab.defaultValueColumns) {
                const defaultVal = columns
                    .filter((c) => c.default_value !== undefined && c.default_value !== null)
                    .map((c) => c.name);
                updates.defaultValueColumns = defaultVal;
            }

            if (!activeTab.nullableColumns) {
                const nullable = columns.filter((c) => c.is_nullable).map((c) => c.name);
                updates.nullableColumns = nullable;
            }

            if (!activeTab.columnMetadata) {
                updates.columnMetadata = columns;
            }

            updateTab(activeTabIdRef.current, updates);
        } catch (err) {
            console.error('Failed to create new row:', err);
            showAlert(t('editor.failedCreateRow') + String(err), {
                title: t('general.error'),
                kind: 'error',
            });
        }
    }, [
        client,
        activeConnectionId,
        activeTab,
        updateTab,
        t,
        settings.resultPageSize,
        activeTabQuerySchema,
        showAlert,
    ]);

    const handleSubmitChanges = useCallback(async () => {
        if (!activeTab || (!activeTab.activeTable && !joinEdit) || !activeConnectionId) return;
        // Grid edits would commit outside the tab's transaction: even ones
        // restored by Undo stay staged until the tab is back in auto-commit.
        if (gridEditsOutsideTransaction) return;

        const {pendingChanges, pendingDeletions, pendingInsertions, selectedRows} = activeTab;
        // A join result has no table of its own: its edits are UPDATEs on the
        // tables its columns come from, and it has no insertions or deletions.
        const activeTable = activeTab.activeTable ?? '';

        // A row identity is required for updates/deletions but not for
        // insertions-only. Keyless tables fall back to all-columns identity.
        const pkColumns = rowIdentity?.columns ?? null;
        const hasPkColumns = !!(pkColumns && pkColumns.length > 0);
        const isKeyless = rowIdentity?.isKeyless ?? false;
        const pendingRowUpdates: PendingRowSaveInput[] = [];
        const deletions: Record<string, unknown>[] = [];
        const insertions: {tempId: string; data: Record<string, unknown>}[] = [];

        // Filter pending changes by selected rows IF there is a selection AND applyToAll is false
        const hasSelection = !applyToAll && selectedRows && selectedRows.length > 0;
        const selectedPkSet = new Set<string>();

        if (hasSelection && activeTab.result && hasPkColumns && pkColumns) {
            const pkIndices = pkColumns.map((c) => (gridColumnNames ?? []).indexOf(c));
            if (pkIndices.every((i) => i !== -1)) {
                selectedRows.forEach((rowIndex) => {
                    const row = activeTab.result!.rows[rowIndex];
                    if (row)
                        selectedPkSet.add(serializePkKey(buildPkMap(pkColumns, row, pkIndices)));
                });
            }
        }

        if (hasPkColumns && pkColumns && pendingDeletions) {
            for (const [pkKey, pkVal] of Object.entries(pendingDeletions)) {
                // Apply filter if selection exists (and applyToAll is false)
                if (hasSelection && !selectedPkSet.has(pkKey)) continue;
                deletions.push(pkVal as Record<string, unknown>);
            }
        }

        const scheduledDeleteKeys = new Set(
            deletions.map((pk) => serializePkKey(pk as Record<string, unknown>)),
        );
        const tabOriginals = activeTab.pendingOriginalValues;

        if (hasPkColumns && pkColumns && pendingChanges) {
            const loadedRowByKey = new Map<string, unknown[]>();
            const resultColumns = gridColumnNames ?? [];
            if (activeTab.result) {
                const pkIndices = pkColumns.map((c) => resultColumns.indexOf(c));
                if (pkIndices.every((i) => i !== -1)) {
                    for (const row of activeTab.result.rows) {
                        const key = serializePkKey(buildPkMap(pkColumns, row, pkIndices));
                        if (!loadedRowByKey.has(key)) loadedRowByKey.set(key, row);
                    }
                }
            }

            for (const [pkKey, rowData] of Object.entries(pendingChanges)) {
                // Apply filter if selection exists (and applyToAll is false)
                if (hasSelection && !selectedPkSet.has(pkKey)) continue;

                const {pkOriginalValue, changes} = rowData;
                const pkVal = pkOriginalValue as Record<string, unknown>;
                const rowKey = serializePkKey(pkVal);
                // Do not send updates for rows scheduled for deletion in this same submission.
                if (scheduledDeleteKeys.has(pkKey) || scheduledDeleteKeys.has(rowKey)) {
                    continue;
                }
                const loadedRow = loadedRowByKey.get(rowKey);
                const cachedOriginals = tabOriginals?.[rowKey];
                const originalValues = cachedOriginals
                    ? cachedOriginals
                    : loadedRow && activeTab.result
                      ? buildRowOriginalValues(resultColumns, loadedRow, Object.keys(changes))
                      : {};
                pendingRowUpdates.push({
                    rowKey,
                    pkVal,
                    changes,
                    originalValues,
                });
            }
        }

        // Process insertions
        if (pendingInsertions && Object.keys(pendingInsertions).length > 0) {
            try {
                // Fetch columns for validation. Use the tab's own schema (not the
                // connection-level activeSchema) so a nested multi-db tab on a
                // non-default schema validates against the right columns.
                const tabSchema = activeTabQuerySchema;
                const columns = await client.call('get_columns', {
                    connectionId: activeConnectionId,
                    tableName: activeTable,
                    ...(tabSchema ? {schema: tabSchema} : {}),
                    ...(activeTab?.database ? {database: activeTab.database} : {}),
                });

                const selectedDisplayIndices = new Set<number>();

                if (hasSelection && selectedRows) {
                    // Convert selectedRows to displayIndices
                    // Insertion rows are displayed AFTER existing rows
                    selectedRows.forEach((rowIndex) => {
                        selectedDisplayIndices.add(rowIndex);
                    });
                }

                // Filter and validate insertions
                // Insertion rows have displayIndex = existingRowCount + insertionIndex
                const existingRowCount = activeTab.result?.rows.length || 0;
                let insertionIndex = 0;
                for (const [tempId, insertion] of Object.entries(pendingInsertions)) {
                    // Check if this insertion is selected (if filtering by selection)
                    const insertionDisplayIndex = existingRowCount + insertionIndex;
                    if (hasSelection && !selectedDisplayIndices.has(insertionDisplayIndex)) {
                        insertionIndex++;
                        continue;
                    }

                    // Validate insertion
                    const errors = validatePendingInsertion(insertion, columns);
                    if (Object.keys(errors).length > 0) {
                        // Skip invalid insertions (optionally show error to user)
                        console.warn(`Skipping invalid insertion ${tempId}:`, errors);
                        insertionIndex++;
                        continue;
                    }

                    // Convert to backend format (auto-increment columns are automatically excluded)
                    const backendData = insertionToBackendData(insertion, columns);

                    insertions.push({tempId, data: backendData});
                    insertionIndex++;
                }
            } catch (err) {
                console.error('Failed to process insertions:', err);
                showAlert(t('editor.failedProcessInsertions') + String(err), {
                    title: t('common.error'),
                    kind: 'error',
                });
                return;
            }
        }

        if (pendingRowUpdates.length === 0 && deletions.length === 0 && insertions.length === 0)
            return;

        const dataChangeScope = getTableDataChangeScope(
            activeCapabilities,
            isMultiDb ? activeTabQuerySchema : activeTab?.schema,
            activeSchema,
            activeTab?.database,
        );
        if (
            deletions.length > 0 &&
            !(await confirmDeleteImpact(activeTable, deletions, dataChangeScope))
        ) {
            return;
        }
        // The impact dialog waits on the user, who can edit, undo or roll back
        // the grid or switch tabs meanwhile. Submit only the edits the dialog
        // was shown for, from the tab it was shown on.
        if (
            deletions.length > 0 &&
            !pendingEditsUnchanged(
                {pendingChanges, pendingDeletions, pendingInsertions, selectedRows},
                tabsRef.current.find((t) => t.id === activeTab.id),
                activeTabIdRef.current === activeTab.id,
            )
        ) {
            return;
        }

        // Production safety: grid edits are writes, confirm before committing.
        if (!(await guardProductionWrite(activeConnectionId))) return;

        updateActiveTab({isLoading: true});

        try {
            const joinEdits: JoinStagedEdit[] = joinEdit
                ? pendingRowUpdates.flatMap(({pkVal, changes, originalValues}) =>
                      Object.entries(changes).map(([colName, newVal]) => ({
                          pkVal,
                          colName,
                          newVal,
                          originalValue: originalValues[colName],
                      })),
                  )
                : [];
            // A join result shows rows of several tables: they are saved table by
            // table, and the copies of a row that a 1:N join repeats once. Planned
            // before anything is written, because it throws on contradicting edits.
            const tableSaves: TableRowSaves[] = joinEdit
                ? planJoinTableSaves(joinEdit, joinEdits)
                : pendingRowUpdates.length > 0
                  ? [
                        {
                            table: activeTable,
                            columnsMeta: activeTab.columnMetadata,
                            rows: pendingRowUpdates,
                        },
                    ]
                  : [];

            const promises = [];

            // Deletions
            if (deletions.length > 0) {
                if (isKeyless) {
                    // Every grid row sharing an identity is marked for deletion
                    // together (pendingDeletions is keyed by the serialized identity),
                    // but drivers differ in how many duplicates one DELETE removes
                    // (MySQL appends LIMIT 1, PostgreSQL/SQLite sweep them all).
                    // Repeat each DELETE until the number of copies the grid showed is
                    // gone, and surface a clear error when the row no longer matches.
                    const countByKey = new Map<string, number>();
                    if (activeTab.result && pkColumns) {
                        const pkIndices = pkColumns.map((c) =>
                            activeTab.result!.columns.indexOf(c),
                        );
                        if (pkIndices.every((i) => i !== -1)) {
                            for (const row of activeTab.result.rows) {
                                const key = serializePkKey(buildPkMap(pkColumns, row, pkIndices));
                                countByKey.set(key, (countByKey.get(key) ?? 0) + 1);
                            }
                        }
                    }
                    promises.push(
                        ...deletions.map(async (pkMap) => {
                            let remaining = countByKey.get(serializePkKey(pkMap)) ?? 1;
                            while (remaining > 0) {
                                const affected = await client.call('delete_record', {
                                    connectionId: activeConnectionId,
                                    table: activeTable,
                                    pkMap,
                                    ...dataChangeScope,
                                });
                                if (affected === 0) {
                                    throw new Error(
                                        t('dataGrid.keylessDeleteNotFound', {
                                            defaultValue:
                                                'No row matched the original values while deleting. The table has no primary key and its data may have changed — refresh and retry.',
                                        }),
                                    );
                                }
                                remaining -= affected;
                            }
                        }),
                    );
                } else {
                    promises.push(
                        ...deletions.map((pkMap) =>
                            client.call('delete_record', {
                                connectionId: activeConnectionId,
                                table: activeTable,
                                pkMap,
                                ...dataChangeScope,
                            }),
                        ),
                    );
                }
            }

            // Insertions
            if (insertions.length > 0) {
                promises.push(
                    ...insertions.map((insertion) =>
                        client.call('insert_record', {
                            connectionId: activeConnectionId,
                            table: activeTable,
                            data: insertion.data,
                            ...dataChangeScope,
                        }),
                    ),
                );
            }

            await Promise.all(promises);

            const inspectServerRow = async (
                table: string,
                pkVal: Record<string, unknown>,
            ): Promise<InspectedServerRow | null> => {
                const sql = buildSelectRowByPkSql(
                    table,
                    pkVal,
                    activeCapabilities ?? activeDriver ?? undefined,
                    dataChangeScope.schema,
                );
                if (!sql) return null;
                try {
                    const res = await client.call('execute_query', {
                        connectionId: activeConnectionId,
                        query: sql,
                        limit: 1,
                        page: 1,
                        ...dataChangeScope,
                    });
                    if (res.rows.length === 0) {
                        return {deleted: true, row: null};
                    }
                    const serverRow = buildRowOriginalValues(res.columns, res.rows[0], res.columns);
                    return {deleted: false, row: serverRow};
                } catch {
                    return null;
                }
            };

            const batchResult: SaveGridEditsBatchResult = {
                savedRowKeys: [],
                conflicts: [],
                errors: [],
            };
            for (const {table, columnsMeta, rows} of tableSaves) {
                const saved = await saveGridEditsWithConflictHandling({
                    rows,
                    isKeyless,
                    capabilities: activeCapabilities,
                    columnsMeta,
                    runUpdate: (step) =>
                        client.call('update_record', {
                            connectionId: activeConnectionId,
                            table,
                            pkMap: step.pkMap,
                            colName: step.colName,
                            newVal: step.newVal,
                            ...(step.expectedValues ? {expectedValues: step.expectedValues} : {}),
                            ...dataChangeScope,
                        }),
                    inspectRow: (pkVal) => inspectServerRow(table, pkVal),
                });
                batchResult.savedRowKeys.push(...saved.savedRowKeys);
                batchResult.conflicts.push(
                    ...(joinEdit
                        ? saved.conflicts.map((conflict) => ({...conflict, table}))
                        : saved.conflicts),
                );
                batchResult.errors.push(...saved.errors);
            }

            // A join save drops what its model can't write (a table whose
            // structure could not be read again, a row with no key): that
            // stays pending instead of vanishing with the refresh.
            const hasKeptEdits =
                !!joinEdit && joinEdits.some((edit) => !resolveJoinChange(joinEdit, edit));

            // Remove processed changes from state; keep conflicting or errored rows pending
            let newPendingChanges = {...(pendingChanges || {})};
            const newPendingDeletions = {...(pendingDeletions || {})};
            const newPendingInsertions = {...(pendingInsertions || {})};
            let nextOriginals = tabOriginals;

            if (joinEdit) {
                // Per saved cell, on every result row that shows its table row
                // (also the ones outside the selection); what is still waiting,
                // in the same rows too, stays, with the values it was loaded with.
                const savedKeys = new Set(batchResult.savedRowKeys);
                newPendingChanges = removeJoinCellCopies(
                    joinEdit,
                    newPendingChanges,
                    getJoinRowCells(
                        tableSaves
                            .flatMap(({rows}) => rows)
                            .filter(({rowKey}) => savedKeys.has(rowKey)),
                    ),
                );
                const usedOriginals = {...nextOriginals};
                for (const {rowKey, originalValues} of pendingRowUpdates) {
                    usedOriginals[rowKey] = {...originalValues, ...usedOriginals[rowKey]};
                }
                nextOriginals = keepPendingOriginalValues(usedOriginals, newPendingChanges);
            } else {
                batchResult.savedRowKeys.forEach((rowKey) => {
                    delete newPendingChanges[rowKey];
                    nextOriginals = releasePendingOriginalValue(nextOriginals, rowKey);
                });
            }
            deletions.forEach((d) => {
                const key = serializePkKey(d as Record<string, unknown>);
                delete newPendingDeletions[key];
                delete newPendingChanges[key];
                nextOriginals = releasePendingOriginalValue(nextOriginals, key);
            });
            insertions.forEach((i) => delete newPendingInsertions[i.tempId]);

            // Cleanup empty change objects
            Object.keys(newPendingChanges).forEach((key) => {
                if (Object.keys(newPendingChanges[key]?.changes || {}).length === 0) {
                    delete newPendingChanges[key];
                    nextOriginals = releasePendingOriginalValue(nextOriginals, key);
                }
            });

            const remainingChanges =
                Object.keys(newPendingChanges).length > 0 ? newPendingChanges : undefined;
            const remainingDeletions =
                Object.keys(newPendingDeletions).length > 0 ? newPendingDeletions : undefined;
            const remainingInsertions =
                Object.keys(newPendingInsertions).length > 0 ? newPendingInsertions : undefined;

            // One alert: a second one would replace the first.
            const notices: string[] = [];
            if (batchResult.errors.length > 0) {
                notices.push(
                    t('dataGrid.updateFailed') +
                        batchResult.errors.map((err) => err.message).join('; '),
                );
            }
            if (hasKeptEdits) notices.push(t('editor.joinEditsKept'));
            if (notices.length > 0) {
                showAlert(notices.join('\n'), {
                    title: t('common.error'),
                    kind: batchResult.errors.length > 0 ? 'error' : 'warning',
                });
            }

            if (batchResult.conflicts.length > 0) {
                // A join's conflicts name table rows, not grid rows, and its
                // originals are already complete.
                const remainingOriginals = joinEdit
                    ? nextOriginals
                    : mergeConflictOriginals(nextOriginals, batchResult.conflicts);
                updateTab(activeTab.id, {
                    isLoading: false,
                    pendingChanges: remainingChanges,
                    pendingDeletions: remainingDeletions,
                    pendingInsertions: remainingInsertions,
                    pendingOriginalValues: remainingOriginals,
                });
                setGridConflictState({
                    batchId: ++conflictBatchSeqRef.current,
                    isOpen: true,
                    tabId: activeTab.id,
                    connectionId: activeConnectionId,
                    tableName: activeTable,
                    schema: dataChangeScope.schema,
                    database: dataChangeScope.database,
                    isKeyless,
                    joinModel: joinEdit ?? undefined,
                    savedCount:
                        batchResult.savedRowKeys.length + deletions.length + insertions.length,
                    conflicts: batchResult.conflicts,
                    busy: false,
                });
                return;
            }

            // Refresh query preserving remaining pending changes. Passing no `sql`
            // makes runQuery re-run the exact statement that produced the current
            // result (tracked internally), not the raw editor buffer — activeTab.query
            // may contain other statements too (e.g. cursor-driven Run on one of
            // several statements in the same tab), which would re-send all of
            // them together and fail as a single prepared statement. The tab id
            // keeps the refresh on the tab that submitted, even if the user
            // switched tabs while the writes ran.
            runQuery(undefined, activeTab.page, activeTab.id, {
                preservePendingChanges: {
                    pendingChanges: remainingChanges,
                    pendingDeletions: remainingDeletions,
                    pendingInsertions: remainingInsertions,
                    pendingOriginalValues: nextOriginals,
                },
            });
        } catch (e) {
            console.error('Batch update failed', e);
            updateActiveTab({isLoading: false});
            showAlert(
                e instanceof JoinUpdateConflictError
                    ? t('editor.joinEditsConflict', {table: e.table, column: e.column})
                    : t('dataGrid.updateFailed') + String(e),
                {
                    title: t('common.error'),
                    kind: 'error',
                },
            );
        }
    }, [
        client,
        activeTab,
        activeConnectionId,
        updateActiveTab,
        runQuery,
        t,
        applyToAll,
        activeSchema,
        activeTabQuerySchema,
        isMultiDb,
        activeCapabilities,
        showAlert,
        rowIdentity,
        joinEdit,
        gridColumnNames,
        guardProductionWrite,
        updateTab,
        activeDriver,
        gridEditsOutsideTransaction,
        confirmDeleteImpact,
    ]);

    const handleResolveGridConflicts = useCallback(
        async (resolutions: Record<string, RowConflictResolution>) => {
            const state = gridConflictState;
            if (!state) return;
            setGridConflictState((prev) => (prev ? {...prev, busy: true} : null));

            const scope = {
                ...(state.schema ? {schema: state.schema} : {}),
                ...(state.database ? {database: state.database} : {}),
            };
            const clearedRowKeys = new Set<string>();
            const failedErrors: string[] = [];

            const persistResolvedProgress = () => {
                const targetTab = tabsRef.current.find((candidate) => candidate.id === state.tabId);
                if (!targetTab) {
                    return {
                        targetTab: undefined,
                        remainingChanges: undefined,
                        remainingOriginals: undefined,
                    };
                }
                let nextOriginals = targetTab.pendingOriginalValues;
                let nextPending = {...(targetTab.pendingChanges || {})};
                if (state.joinModel) {
                    // A conflict is a table row: clear it on every result row.
                    nextPending = removeJoinCellCopies(
                        state.joinModel,
                        nextPending,
                        getJoinRowCells(
                            state.conflicts
                                .filter(({rowKey}) => clearedRowKeys.has(rowKey))
                                .map(({rowKey, allChanges}) => ({rowKey, changes: allChanges})),
                        ),
                    );
                    nextOriginals = keepPendingOriginalValues(nextOriginals, nextPending);
                } else {
                    for (const key of clearedRowKeys) {
                        delete nextPending[key];
                        nextOriginals = releasePendingOriginalValue(nextOriginals, key);
                    }
                }
                const remainingChanges =
                    Object.keys(nextPending).length > 0 ? nextPending : undefined;
                updateTab(state.tabId, {
                    pendingChanges: remainingChanges,
                    pendingOriginalValues: nextOriginals,
                });
                return {targetTab, remainingChanges, remainingOriginals: nextOriginals};
            };

            try {
                for (const conflict of state.conflicts) {
                    const action = resolutions[conflict.rowKey] ?? 'skip';
                    if (action === 'discard') {
                        clearedRowKeys.add(conflict.rowKey);
                    } else if (action === 'overwrite' && conflict.kind !== 'deleted') {
                        const steps = state.isKeyless
                            ? buildKeylessUpdatePlan(conflict.pkVal, conflict.allChanges).map(
                                  (s) => ({pkMap: s.pkMap, colName: s.colName, newVal: s.newVal}),
                              )
                            : Object.entries(conflict.allChanges).map(([colName, newVal]) => ({
                                  pkMap: conflict.pkVal,
                                  colName,
                                  newVal,
                              }));
                        let rowOk = true;
                        for (const step of steps) {
                            const affected = await client.call('update_record', {
                                connectionId: state.connectionId,
                                table: conflict.table ?? state.tableName,
                                pkMap: step.pkMap,
                                colName: step.colName,
                                newVal: step.newVal,
                                ...scope,
                            });
                            if (affected === 0) {
                                rowOk = false;
                                failedErrors.push(
                                    `${Object.values(conflict.pkVal).join(',')}: 0 rows affected`,
                                );
                                break;
                            }
                        }
                        if (rowOk) {
                            clearedRowKeys.add(conflict.rowKey);
                        }
                    }
                }

                const {targetTab, remainingChanges, remainingOriginals} = persistResolvedProgress();
                setGridConflictState(null);

                if (failedErrors.length > 0) {
                    showAlert(t('dataGrid.conflict.immediateZeroAffected'), {
                        title: t('common.error'),
                        kind: 'warning',
                    });
                }

                if (targetTab) {
                    runQuery(undefined, targetTab.page, targetTab.id, {
                        preservePendingChanges: {
                            pendingChanges: remainingChanges,
                            pendingDeletions: targetTab.pendingDeletions,
                            pendingInsertions: targetTab.pendingInsertions,
                            pendingOriginalValues: remainingOriginals,
                        },
                    });
                }
            } catch (e) {
                console.error('Conflict resolution failed:', e);
                persistResolvedProgress();
                setGridConflictState((prev) =>
                    prev
                        ? {
                              ...prev,
                              batchId: ++conflictBatchSeqRef.current,
                              conflicts: prev.conflicts.filter(
                                  (c) => !clearedRowKeys.has(c.rowKey),
                              ),
                              busy: false,
                          }
                        : null,
                );
                showAlert(t('dataGrid.updateFailed') + String(e), {
                    title: t('common.error'),
                    kind: 'error',
                });
            }
        },
        [gridConflictState, client, runQuery, showAlert, t, updateTab],
    );

    // Cmd/Ctrl+S: commit the active tab's pending grid changes (like TablePlus).
    useEffect(() => {
        const focused = isFocusedPane(explorerConnectionId, activeConnectionId);
        const handleKeyDown = (e: KeyboardEvent) => {
            if (!focused) return;
            if (matchesShortcut(e, 'save_grid_changes')) {
                e.preventDefault();
                const tab = tabsRef.current.find(
                    (candidate) => candidate.id === activeTabIdRef.current,
                );
                if (tab?.sourceFilePath) {
                    handleSaveSqlFile(tab);
                    return;
                }
                // The pin hides the live grid, so its edits would be written unseen.
                if (tab && isPinnedResultShown(tab.id)) return;
                if (hasPendingChanges) handleSubmitChanges();
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [
        explorerConnectionId,
        activeConnectionId,
        matchesShortcut,
        hasPendingChanges,
        handleSaveSqlFile,
        handleSubmitChanges,
    ]);

    const previewDmlChanges = useCallback(
        async (sql: string, tabId?: string) => {
            const targetTabId = tabId ?? activeTabIdRef.current;
            const targetTab = tabsRef.current.find((tab) => tab.id === targetTabId);
            const connectionId = targetTab?.connectionId ?? activeConnectionId;
            if (!connectionId || !sql.trim()) return;
            const schema =
                resolveTabQuerySchema(targetTab, isMultiDb, selectedDatabases, activeSchema) ??
                undefined;
            const database = targetTab?.database;
            const generation = ++dmlPreviewGenerationRef.current;
            setDmlPreview(null);
            setDmlPreviewError(null);
            setDmlPreviewTabId(targetTab?.id);
            setDmlPreviewLoading(true);
            setIsDmlPreviewOpen(true);
            try {
                const preview = await client.call('preview_dml_changes', {
                    connectionId,
                    sql,
                    schema,
                    database,
                    limit: 100,
                });
                if (generation !== dmlPreviewGenerationRef.current) return;
                setDmlPreview(preview);
            } catch (error) {
                if (generation !== dmlPreviewGenerationRef.current) return;
                setDmlPreviewError(toErrorMessage(error));
            }
            setDmlPreviewLoading(false);
        },
        [activeConnectionId, activeSchema, client, isMultiDb, selectedDatabases],
    );

    const requestDmlPreview = useCallback(
        (rawSql: string, tabId?: string) => {
            let sql = rawSql.trim();
            if (!sql) return;
            if (!canShowPreviewAction(activeCapabilities, sql)) {
                showAlert(t('editor.dmlPreview.notAvailable'), {kind: 'warning'});
                return;
            }
            const params = extractQueryParams(sql, activeDialect);
            const targetTabId = tabId ?? activeTabIdRef.current;
            if (params.length > 0 && targetTabId) {
                const targetTab = tabsRef.current.find((tab) => tab.id === targetTabId);
                const storedParams = targetTab?.queryParams || {};
                const missingParams = params.filter(
                    (param) =>
                        storedParams[param] === undefined || storedParams[param].trim() === '',
                );
                if (missingParams.length > 0) {
                    setQueryParamsModal({
                        isOpen: true,
                        sql,
                        parameters: params,
                        pendingPageNum: 1,
                        pendingTabId: targetTabId,
                        mode: 'preview',
                    });
                    return;
                }
                sql = interpolateQueryParams(sql, storedParams, activeDialect);
            }
            void previewDmlChanges(sql, tabId);
        },
        [activeCapabilities, activeDialect, previewDmlChanges, showAlert, t],
    );
    requestDmlPreviewRef.current = requestDmlPreview;

    const handleDmlPreviewAction = useCallback(() => {
        if (!activeTab || !activeConnectionId) return;
        const editor = editorsRef.current[activeTab.id];
        if (editor) {
            const selection = editor.getSelection();
            if (selection && !selection.isEmpty()) {
                const selectedText = (editor.getModel()?.getValueInRange(selection) ?? '').trim();
                if (selectedText) {
                    requestDmlPreview(selectedText, activeTab.id);
                    return;
                }
            }
            const statement = getStatementAtCursor(editor, activeDialect);
            if (statement?.text.trim()) {
                requestDmlPreview(statement.text, activeTab.id);
                return;
            }
        }
        const text = (activeTab.query ?? '').trim();
        if (text) requestDmlPreview(text, activeTab.id);
    }, [activeTab, activeConnectionId, activeDialect, requestDmlPreview]);

    const handleParamsSubmit = useCallback(
        (values: Record<string, string>) => {
            const {pendingTabId, mode, sql, pendingPageNum, pendingMultiQueries, pendingRun} =
                queryParamsModal;
            if (!pendingTabId) return;

            // Update tab with new params (merge with existing)
            const currentTab = tabsRef.current.find((t) => t.id === pendingTabId);
            const newParams = {...(currentTab?.queryParams || {}), ...values};

            updateTab(pendingTabId, {queryParams: newParams});

            // Close modal
            setQueryParamsModal((prev) => ({...prev, isOpen: false}));

            // If mode was run, execute query immediately
            if (mode === 'run') {
                if (pendingMultiQueries) {
                    runMultipleQueries(pendingMultiQueries, newParams);
                } else if (pendingRun?.fromEditor && pendingRun.onAccepted) {
                    // "Run statement and move to next" takes its reservation again.
                    runReserved(
                        sql,
                        pendingPageNum,
                        pendingTabId,
                        newParams,
                        pendingRun.onAccepted,
                        {
                            discardConfirmed: pendingRun.discardConfirmed,
                            onDeclined: pendingRun.onDeclined,
                        },
                    );
                } else {
                    runQuery(sql, pendingPageNum, pendingTabId, {
                        ...pendingRun,
                        paramsOverride: newParams,
                    });
                }
            } else if (mode === 'explain') {
                setVisualExplainQuery(interpolateQueryParams(sql, newParams, activeDialect));
                setIsVisualExplainOpen(true);
            } else if (mode === 'preview') {
                void previewDmlChanges(
                    interpolateQueryParams(sql, newParams, activeDialect),
                    pendingTabId,
                );
            }
        },
        [
            activeDialect,
            queryParamsModal,
            updateTab,
            runQuery,
            runReserved,
            runMultipleQueries,
            previewDmlChanges,
        ],
    );

    const handleEditParams = useCallback(() => {
        if (!activeTab || !activeTab.query) return;

        const params = extractQueryParams(activeTab.query, activeDialect);
        if (params.length === 0) return;

        setQueryParamsModal({
            isOpen: true,
            sql: activeTab.query,
            parameters: params,
            pendingPageNum: 1,
            pendingTabId: activeTab.id,
            mode: 'save',
        });
    }, [activeTab, activeDialect]);

    // Drives the Params button. Memoized because it lives in the render
    // path (a `disabled` prop) and would otherwise rescan the whole query
    // text (tokenizer + regex) on every keystroke.
    const hasQueryParams = useMemo(
        () => !!activeTab?.query && extractQueryParams(activeTab.query, activeDialect).length > 0,
        [activeTab?.query, activeDialect],
    );

    const handleRollbackChanges = useCallback(() => {
        if (!activeTab) return;
        const {selectedRows, result, pendingChanges, pendingDeletions, pendingInsertions} =
            activeTab;
        const pkColumns = rowIdentity?.columns ?? null;

        // If applyToAll is true OR no selection, rollback everything
        if (applyToAll || !selectedRows || selectedRows.length === 0) {
            const beforeSnap: GridPendingSnapshot = {
                pendingChanges,
                pendingDeletions,
                pendingInsertions,
                pendingOriginalValues: activeTab.pendingOriginalValues,
            };
            const nextGridHistory = recordGridEdit(
                activeTab.gridHistory,
                beforeSnap,
                undefined,
                Date.now(),
                {coalesce: false},
            );
            updateActiveTab({
                pendingChanges: undefined,
                pendingDeletions: undefined,
                pendingInsertions: undefined,
                pendingOriginalValues: undefined,
                gridHistory: nextGridHistory,
            });
            return;
        }

        // Filter rollback by selection
        const selectedPkSet = new Set<string>();
        const selectedDisplayIndices = new Set<number>();

        // Add all selected row indices to the set
        selectedRows.forEach((rowIndex) => {
            selectedDisplayIndices.add(rowIndex);
        });

        // For existing rows, also collect their PK values
        if (result && pkColumns && pkColumns.length > 0) {
            const pkIndices = pkColumns.map((c) => (gridColumnNames ?? result.columns).indexOf(c));
            if (pkIndices.every((i) => i !== -1)) {
                selectedRows.forEach((rowIndex) => {
                    const row = result.rows[rowIndex];
                    if (row)
                        selectedPkSet.add(serializePkKey(buildPkMap(pkColumns, row, pkIndices)));
                });
            }
        }

        const beforeOriginals = activeTab.pendingOriginalValues;
        const newPendingChanges = {...(pendingChanges || {})};
        const newPendingDeletions = {...(pendingDeletions || {})};
        const newPendingInsertions = {...(pendingInsertions || {})};
        let nextOriginals = beforeOriginals;

        // A join stages an edit on every result row that shows its table row:
        // rolling it back on one has to roll it back on all of them.
        const rolledBackCells = joinEdit
            ? joinWriteCells(
                  joinEdit,
                  [...selectedPkSet].flatMap((pk) => {
                      const entry = newPendingChanges[pk];
                      return entry
                          ? Object.entries(entry.changes).map(([colName, newVal]) => ({
                                pkVal: entry.pkOriginalValue as Record<string, unknown>,
                                colName,
                                newVal,
                            }))
                          : [];
                  }),
              )
            : null;

        // Rollback changes and deletions (for existing rows)
        selectedPkSet.forEach((pk) => {
            delete newPendingChanges[pk];
            delete newPendingDeletions[pk];
            nextOriginals = releasePendingOriginalValue(nextOriginals, pk);
        });
        const rolledBackPending =
            joinEdit && rolledBackCells
                ? removeJoinCellCopies(joinEdit, newPendingChanges, rolledBackCells)
                : newPendingChanges;
        if (joinEdit) {
            nextOriginals = keepPendingOriginalValues(nextOriginals, rolledBackPending);
        }

        // Rollback insertions (for new rows)
        // Insertion rows are displayed AFTER existing rows, so their displayIndex = existingRowCount + insertionIndex
        const existingRowCount = result?.rows.length || 0;
        let insertionIndex = 0;
        for (const tempId of Object.keys(newPendingInsertions)) {
            const insertionDisplayIndex = existingRowCount + insertionIndex;
            if (selectedDisplayIndices.has(insertionDisplayIndex)) {
                delete newPendingInsertions[tempId];
            }
            insertionIndex++;
        }

        const nextPendingChanges =
            Object.keys(rolledBackPending).length > 0 ? rolledBackPending : undefined;
        const nextPendingDeletions =
            Object.keys(newPendingDeletions).length > 0 ? newPendingDeletions : undefined;
        const nextPendingInsertions =
            Object.keys(newPendingInsertions).length > 0 ? newPendingInsertions : undefined;

        const beforeSnap: GridPendingSnapshot = {
            pendingChanges,
            pendingDeletions,
            pendingInsertions,
            pendingOriginalValues: beforeOriginals,
        };
        const afterSnap: GridPendingSnapshot = {
            pendingChanges: nextPendingChanges,
            pendingDeletions: nextPendingDeletions,
            pendingInsertions: nextPendingInsertions,
            pendingOriginalValues: nextOriginals,
        };
        const nextGridHistory = recordGridEdit(
            activeTab.gridHistory,
            beforeSnap,
            afterSnap,
            Date.now(),
            {coalesce: false},
        );

        updateActiveTab({
            pendingChanges: nextPendingChanges,
            pendingDeletions: nextPendingDeletions,
            pendingInsertions: nextPendingInsertions,
            pendingOriginalValues: nextOriginals,
            gridHistory: nextGridHistory,
        });
    }, [activeTab, updateActiveTab, applyToAll, rowIdentity, gridColumnNames, joinEdit]);

    const applyPendingLocation = useCallback(
        (
            editor: Parameters<OnMount>[0],
            tabId: string,
            location: {lineNumber: number; columnNumber: number},
        ) => {
            const model = editor.getModel();
            if (!model) return;
            const {lineNumber, columnNumber} = location;
            if (lineNumber >= 1 && lineNumber <= model.getLineCount()) {
                const utf16Column = charColumnToUtf16Column(
                    model.getLineContent(lineNumber),
                    columnNumber,
                );
                const column = Math.max(
                    1,
                    Math.min(utf16Column, model.getLineMaxColumn(lineNumber)),
                );
                editor.setPosition({lineNumber, column});
                editor.revealPositionInCenter({lineNumber, column});
                editor.focus();
            }
            updateTab(tabId, {pendingLocation: undefined});
        },
        [updateTab],
    );

    useEffect(() => {
        if (!activeTab?.pendingLocation) return;
        const editor = editorsRef.current[activeTab.id];
        if (!editor) return;
        applyPendingLocation(editor, activeTab.id, activeTab.pendingLocation);
    }, [activeTab?.id, activeTab?.pendingLocation, applyPendingLocation]);

    const handleEditorMount = (editor: Parameters<OnMount>[0], monaco: Monaco, tabId: string) => {
        editorsRef.current[tabId] = editor;
        setMonacoInstance(monaco);
        // Focus the editor when a console tab is opened (Ctrl+T / new console).
        // Background tabs mount too, and must not steal focus from the active one.
        const mountedTab = tabsRef.current.find((t) => t.id === tabId);
        if (mountedTab?.pendingLocation) {
            applyPendingLocation(editor, tabId, mountedTab.pendingLocation);
        } else if (mountedTab?.type === 'console' && tabId === activeTabIdRef.current) {
            editor.focus();
        }
        editor.addAction({
            id: 'run-selection',
            label: 'Execute Selection',
            contextMenuGroupId: 'navigation',
            contextMenuOrder: 1.5,
            run: (ed) => {
                const selection = ed.getSelection();
                const selectedText =
                    selection && !selection.isEmpty()
                        ? ed.getModel()?.getValueInRange(selection)
                        : undefined;
                const text = (selectedText || ed.getValue()).trim();
                if (!text) return;
                const queries = splitBatchQueries(text, activeDialectRef.current);
                if (queries.length > 1) {
                    runMultipleQueriesRef.current(queries);
                } else {
                    runQueryRef.current(queries[0] || text, 1);
                }
            },
        });
        editor.addAction({
            id: 'explain-selection',
            label: t('editor.visualExplain.contextMenuExplain'),
            contextMenuGroupId: 'navigation',
            contextMenuOrder: 1.6,
            run: (ed) => {
                if (!supportsExplainRef.current) return;
                const selection = ed.getSelection();
                const selectedText =
                    selection && !selection.isEmpty()
                        ? ed.getModel()?.getValueInRange(selection)
                        : undefined;
                const text = (selectedText || ed.getValue()).trim();
                if (!text) return;
                const explainable = getExplainableQueries(text, activeDialectRef.current);
                if (explainable.length === 0) {
                    openExplainForQueryRef.current(text);
                } else if (explainable.length === 1) {
                    openExplainForQueryRef.current(explainable[0].query);
                } else {
                    setExplainSelectableQueries(explainable);
                    setIsExplainSelectionOpen(true);
                }
            },
        });
        editor.addAction({
            id: 'preview-dml-changes',
            label: t('editor.dmlPreview.action'),
            contextMenuGroupId: 'navigation',
            contextMenuOrder: 1.55,
            run: (ed) => {
                if (!supportsDmlPreviewRef.current) {
                    showAlert(t('editor.dmlPreview.notAvailable'), {kind: 'warning'});
                    return;
                }
                const selection = ed.getSelection();
                const selectedText =
                    selection && !selection.isEmpty()
                        ? ed.getModel()?.getValueInRange(selection)
                        : undefined;
                const text = (selectedText || '').trim();
                if (text) {
                    requestDmlPreviewRef.current(text, tabId);
                    return;
                }
                const model = ed.getModel();
                const position = ed.getPosition();
                if (model && position) {
                    const statement = findStatementAtOffset(
                        splitBatches(model.getValue(), activeDialectRef.current),
                        model.getOffsetAt(position),
                    );
                    if (statement?.text.trim()) {
                        requestDmlPreviewRef.current(statement.text, tabId);
                        return;
                    }
                }
                const fallback = (ed.getValue() || '').trim();
                if (fallback) requestDmlPreviewRef.current(fallback, tabId);
            },
        });
        stripCommentsKeysRef.current.set(
            tabId,
            editor.createContextKey(
                'tabularisCanStripSqlComments',
                canStripSqlComments(activeDialectRef.current),
            ),
        );
        editor.onDidDispose(() => stripCommentsKeysRef.current.delete(tabId));
        editor.addAction({
            id: 'copy-sql-without-comments',
            label: t('editor.copyWithoutComments'),
            precondition: 'tabularisCanStripSqlComments',
            contextMenuGroupId: '9_cutcopypaste',
            contextMenuOrder: 3,
            run: async (ed) => {
                const selection = ed.getSelection();
                const model = ed.getModel();
                const source =
                    selection && !selection.isEmpty()
                        ? model?.getValueInRange(selection)
                        : ed.getValue();
                if (!source) return;
                const stripped = stripSqlComments(source, activeDialectRef.current);
                try {
                    await copyTextToClipboard(stripped);
                    showToast(t('common.copied'), {kind: 'success'});
                } catch (e) {
                    showAlert(t('common.error') + ': ' + e, {
                        title: t('common.error'),
                        kind: 'error',
                    });
                }
            },
        });
    };

    useSqlAutocompleteRegistration(activeConnectionId, {
        monaco: monacoInstance,
        schema: activeTabQuerySchema,
        database: activeTab?.database,
        enabled: !isNotebookTab && !isUsersTab && !isSessionsTab && !isPluginWorkspaceTab,
    });

    const sqlDiagnostics = useSqlDiagnosticsOptions(activeConnectionId, {
        schema: activeTabQuerySchema,
        database: activeTab?.database,
        enabled: !isNotebookTab && !isUsersTab && !isSessionsTab,
    });

    const sqlFormatMetadata = useMemo<SqlFormatMetadataOptions | undefined>(() => {
        if (
            !activeConnectionId ||
            isNotebookTab ||
            isUsersTab ||
            isSessionsTab ||
            isPluginWorkspaceTab
        ) {
            return undefined;
        }
        const schema = activeTabQuerySchema ?? null;
        const isNestedMultiDb = isSchemaBasedMultiDb(activeCapabilities, selectedDatabases);
        const database = isNestedMultiDb
            ? (activeTab?.database ?? activeDatabaseName ?? selectedDatabases[0] ?? null)
            : null;
        return {
            contextKey: JSON.stringify([activeConnectionId, database, schema]),
            capabilities: activeCapabilities,
            resolveRelation: async ({name, schema: explicitSchema}) => {
                const cols = await getTableColumns(
                    client,
                    activeConnectionId,
                    name,
                    explicitSchema ?? schema,
                    database,
                    0,
                );
                const invisible = cols.filter((c) => c.isInvisible).map((c) => c.label);
                return cols.length > 0
                    ? {
                          status: 'found',
                          columns: cols.map((c) => c.label),
                          ...(invisible.length > 0 ? {invisible} : {}),
                      }
                    : {status: 'unknown'};
            },
        };
    }, [
        activeCapabilities,
        activeConnectionId,
        activeDatabaseName,
        activeTab?.database,
        activeTabQuerySchema,
        client,
        isNotebookTab,
        isPluginWorkspaceTab,
        isSessionsTab,
        isUsersTab,
        selectedDatabases,
    ]);

    const inlineCompletion = useMemo(() => {
        if (
            !settings.aiEnabled ||
            !settings.aiInlineCompletionEnabled ||
            !activeConnectionId ||
            !activeTab
        )
            return undefined;
        const schema = activeTabQuerySchema;
        const database = activeTab.database ?? activeDatabaseName;
        // Only use already-loaded metadata for this tab's exact namespace.
        const cached = inlineTables(
            {
                tables,
                schemaDataMap,
                databaseDataMap,
                nestedDatabaseDataMap,
                activeCapabilities,
                activeSchema,
                activeDatabaseName,
            },
            schema,
            database,
        );
        return {
            key: JSON.stringify([activeConnectionId, activeTab.id, database, schema]),
            schema: inlineSchema(cached),
            dialect: activeDialect.dialect ?? 'generic',
        };
    }, [
        settings.aiEnabled,
        settings.aiInlineCompletionEnabled,
        activeConnectionId,
        activeTab,
        activeTabQuerySchema,
        activeSchema,
        activeDatabaseName,
        activeCapabilities,
        activeDialect.dialect,
        nestedDatabaseDataMap,
        schemaDataMap,
        databaseDataMap,
        tables,
    ]);

    // E2E: expose a submit-changes hook for tauri-wd tests. The WDIO
    // element.click() on the Submit button doesn't reliably trigger React's
    // onClick in WKWebView, so the test calls this directly. This mirrors
    // handleSubmitChanges: builds the update from the DataGrid's
    // pendingChanges and rowIdentity, calling update_record for each.
    (window as unknown as Record<string, unknown>).__e2e_submitChanges = handleSubmitChanges;

    useEffect(() => {
        const intent = parseEditorNavigationIntent(location.state, t('sidebar.newConsole'));
        if (activeConnectionId) {
            if (intent) {
                if (intent.targetConnectionId && intent.targetConnectionId !== activeConnectionId)
                    return;

                if (processingRef.current === intent.key) {
                    // If re-navigating to the same definition with readOnly, patch any
                    // existing tab that was opened without the flag (e.g. before the fix).
                    if (intent.execution.patchReadOnlyOnDuplicate) {
                        const existing = tabsRef.current.find(
                            (tab) =>
                                tab.connectionId === activeConnectionId &&
                                tab.title === intent.addTabInput.title,
                        );
                        if (existing) updateTab(existing.id, {readOnly: true});
                    }
                    return;
                }
                if (intent.requestId) {
                    const step = editorRequestStep(intent.requestId, tabsLoaded);
                    if (step === 'wait') return;
                    if (step === 'drop') {
                        navigate(location.pathname, {replace: true, state: {}});
                        return;
                    }
                    takeEditorRequest(intent.requestId);
                }
                processingRef.current = intent.key;

                executeEditorNavigationIntent(intent);

                navigate(location.pathname, {replace: true, state: {}});
                // Confirming lets the next request switch connection, which would
                // hold back a run that has not been started yet.
                const {requestId} = intent;
                const runs = Object.values(pendingExecutionsRef.current);
                if (requestId && !runs.some((run) => run.requestId === requestId)) {
                    confirmEditorRequest(requestId);
                }
                setTimeout(() => {
                    processingRef.current = null;
                }, 500);
            }
        }
    }, [
        location.state,
        location.pathname,
        activeConnectionId,
        updateTab,
        navigate,
        executeEditorNavigationIntent,
        tabsLoaded,
        t,
    ]);

    // Process pending executions when tabs are created/updated
    useEffect(() => {
        Object.keys(pendingExecutionsRef.current).forEach((tabId) => {
            const tab = tabs.find((t) => t.id === tabId);
            if (tab) {
                const {sql, page, readOnly, requestId} = pendingExecutionsRef.current[tabId];
                runAutoQuery(sql, page, tabId, readOnly);
                delete pendingExecutionsRef.current[tabId];
                if (requestId) confirmEditorRequest(requestId);
            }
        });
    }, [tabs, runAutoQuery]);

    const startResize = () => {
        isDragging.current = true;
        editorHeightRef.current = editorHeight;
        // `editorHeight` is clamped to the current window: only a real drag may
        // save, or a plain click would overwrite a height saved on a larger screen.
        let didResize = false;
        document.body.style.cursor = 'row-resize';
        const activeEditor = activeTab ? editorsRef.current[activeTab.id] : undefined;

        // Overlay prevents CodeMirror from capturing mouse events during drag
        const overlay = document.createElement('div');
        overlay.style.cssText = 'position:fixed;inset:0;z-index:9999;cursor:row-resize';
        document.body.appendChild(overlay);

        const root = editorRootRef.current;
        const panels = root
            ? root.querySelectorAll<HTMLElement>('[data-editor-panel]')
            : document.querySelectorAll<HTMLElement>('[data-editor-panel]');

        // Measure against this pane, not the window: in split view the editor
        // can start well below the titlebar and its height is the pane's
        const visiblePanel = Array.from(panels).find((el) => el.offsetParent !== null);
        const panelTop = visiblePanel?.getBoundingClientRect().top ?? 50;
        const paneBottom = root?.getBoundingClientRect().bottom ?? window.innerHeight;
        const maxHeight = paneBottom - panelTop - 150;

        const handleResize = (e: MouseEvent) => {
            if (!isDragging.current) return;
            const newHeight = e.clientY - panelTop;
            if (newHeight > 100 && newHeight < maxHeight) {
                editorHeightRef.current = newHeight;
                didResize = true;
                if (rafRef.current) cancelAnimationFrame(rafRef.current);
                rafRef.current = requestAnimationFrame(() => {
                    panels.forEach((el) => {
                        el.style.height = `${newHeight}px`;
                    });
                    activeEditor?.layout();
                });
            }
        };
        const stopResize = () => {
            isDragging.current = false;
            document.body.style.cursor = '';
            overlay.remove();
            if (rafRef.current) cancelAnimationFrame(rafRef.current);
            if (didResize) setEditorHeight(editorHeightRef.current);
            requestAnimationFrame(() => activeEditor?.layout());
            document.removeEventListener('mousemove', handleResize);
            document.removeEventListener('mouseup', stopResize);
        };
        document.addEventListener('mousemove', handleResize);
        document.addEventListener('mouseup', stopResize);
    };

    const cancelExport = useCallback(async () => {
        if (!activeConnectionId) return;
        try {
            await client.call('cancel_export', {connectionId: activeConnectionId});
            setExportState((prev) => ({
                ...prev,
                isOpen: false,
            }));
        } catch (e) {
            console.error('Failed to cancel export', e);
        }
    }, [activeConnectionId, client]);

    const closeExportModal = useCallback(() => {
        setExportState((prev) => ({...prev, isOpen: false}));
    }, []);

    const getShortenedBlobsWarning = (
        result: QueryResult,
        format: EditorExportFormat,
    ): string | undefined =>
        exportShortensBlobs(result.rows, format)
            ? t('editor.exportShortenedBlobsWarning')
            : undefined;

    const getLoadedRowsWarning = (
        result: QueryResult,
        format: EditorExportFormat,
    ): string | undefined => {
        const blobsWarning = getShortenedBlobsWarning(result, format);
        const limit = getLoadedRowsExportLimit(result);
        if (!limit) return blobsWarning;
        const loaded = limit.loadedRows.toLocaleString();
        const rowsWarning =
            limit.totalRows === null
                ? t('editor.exportLoadedRowsWarningUnknownTotal', {loaded})
                : t('editor.exportLoadedRowsWarning', {
                      loaded,
                      total: limit.totalRows.toLocaleString(),
                  });
        return blobsWarning ? `${rowsWarning} ${blobsWarning}` : rowsWarning;
    };

    const handleExportLoadedRows = async (result: QueryResult, format: ResultExportFormat) => {
        if (!activeTab) return;

        const extension = format === 'markdown' ? 'md' : format;
        try {
            const warningMessage = getLoadedRowsWarning(result, format);

            const fileName = buildExportFileName({
                tableName: activeTab.type === 'table' ? activeTab.activeTable : null,
                extension,
            });
            setExportState({
                isOpen: true,
                status: 'exporting',
                rowsProcessed: result.rows.length,
                fileName,
                errorMessage: undefined,
                warningMessage,
                cancellable: true,
            });
            setExportMenuOpen(false);

            const downloaded = await downloadTextFile(platform, {
                fileName,
                contents: formatResultForExport(result, format, csvDelimiter),
                mimeType: LOADED_ROWS_EXPORT_MIME_TYPES[format],
                filters: [
                    {
                        name: format === 'markdown' ? 'Markdown' : format.toUpperCase(),
                        extensions: [extension],
                    },
                ],
            });
            if (!downloaded) {
                setExportState((prev) => ({...prev, isOpen: false}));
                return;
            }

            setExportState((prev) => ({
                ...prev,
                status: 'completed',
            }));
        } catch (e) {
            setExportState((prev) => ({
                ...prev,
                status: 'error',
                errorMessage: String(e),
            }));
        }
    };

    // Excel is binary, so the loaded rows go to the backend, which writes them
    // with the same cell rules as the streaming export.
    const handleExportLoadedRowsXlsx = async (result: QueryResult) => {
        if (!activeTab) return;

        const {extension, filterName} = getExportFileType('xlsx');
        const warningMessage = getLoadedRowsWarning(result, 'xlsx');
        const fileName = buildExportFileName({
            tableName: activeTab.type === 'table' ? activeTab.activeTable : null,
            extension,
        });
        try {
            const usesNativeSaveTarget =
                platform.negotiation.environment === 'tauri' &&
                platform.supports('chooseSaveTarget');
            const target = usesNativeSaveTarget
                ? await platform.chooseSaveTarget({
                      suggestedName: fileName,
                      filters: [{name: filterName, extensions: [extension]}],
                  })
                : null;
            if (usesNativeSaveTarget && !target) return;

            // The backend writes the loaded rows in one blocking task that
            // `cancel_export` cannot stop, so the dialog offers no Cancel.
            setExportState({
                isOpen: true,
                status: 'exporting',
                rowsProcessed: result.rows.length,
                fileName,
                errorMessage: undefined,
                warningMessage,
                cancellable: false,
            });
            setExportMenuOpen(false);

            const generated = await client.call('export_rows_to_xlsx', {
                columns: result.columns,
                rows: result.rows,
                ...(target ? {filePath: target.reference} : {}),
            });
            await downloadGeneratedFile(client, platform, generated);

            setExportState((prev) => ({
                ...prev,
                status: 'completed',
            }));
        } catch (e) {
            // The save dialog can fail before the modal opens, so set the whole state.
            setExportMenuOpen(false);
            setExportState({
                isOpen: true,
                status: 'error',
                rowsProcessed: result.rows.length,
                fileName,
                errorMessage: String(e),
                warningMessage,
                cancellable: false,
            });
        }
    };

    const handleExportCommon = async (format: EditorExportFormat) => {
        if (!activeTab || !activeConnectionId || !activeExportResult) return;

        // After a remount only the editor buffer is left, which can hold other
        // statements than the one that ran.
        const shownStatementIsKnown = activeResultEntry
            ? !activeResultEntry.snapshot
            : (activeTab.type === 'table' && !!activeTab.activeTable) ||
              lastRunQueryRef.current[activeTab.id] !== undefined;
        const scope = resolveExportScope(
            activeExportResult,
            exportScope,
            canStreamActiveResult,
            format,
            activeDriverIsBuiltin && shownStatementIsKnown,
        );
        if (scope === 'loaded') {
            if (format === 'xlsx') {
                await handleExportLoadedRowsXlsx(activeExportResult);
            } else {
                await handleExportLoadedRows(activeExportResult, format);
            }
            return;
        }

        // SQL INSERT serialises client-side from the loaded rows, like NDJSON:
        // the backend exporter does not know the format.
        if (format === 'sql-insert') {
            if (!activeExportResult) return;
            await handleExportLoadedRows(activeExportResult, 'sql-insert');
            return;
        }

        const {extension, filterName} = getExportFileType(format);
        const effectiveSchema = activeCapabilities?.schemas === true ? activeTab.schema : undefined;
        const tabForQuery = {...activeTab, schema: effectiveSchema};
        // On a multi-result tab, re-run only the active statement.
        const query = activeResultEntry
            ? activeResultEntry.query
            : activeTab.type === 'table' && activeTab.activeTable
              ? reconstructTableQuery(tabForQuery, activeCapabilities ?? activeDriver ?? undefined)
              : // The editor buffer can hold several statements; export the one
                // whose result is shown.
                (lastRunQueryRef.current[activeTab.id] ??
                activeTab.lastRunQuery ??
                activeTab.query);

        if (!query || !query.trim()) return;

        const fileName = buildExportFileName({
            tableName: activeTab.type === 'table' ? activeTab.activeTable : null,
            extension,
        });
        let modalOpened = false;
        try {
            const filter = {
                name: filterName,
                extensions: [extension],
            };
            const usesNativeSaveTarget =
                platform.negotiation.environment === 'tauri' &&
                platform.supports('chooseSaveTarget');
            const target = usesNativeSaveTarget
                ? await platform.chooseSaveTarget({
                      suggestedName: fileName,
                      filters: [filter],
                  })
                : null;
            if (usesNativeSaveTarget && !target) return;

            setExportState({
                isOpen: true,
                status: 'exporting',
                rowsProcessed: 0,
                fileName,
                errorMessage: undefined,
                // A plugin sends shortened values to the backend as well.
                warningMessage: activeDriverIsBuiltin
                    ? undefined
                    : getShortenedBlobsWarning(activeExportResult, format),
                cancellable: true,
            });
            setExportMenuOpen(false);
            modalOpened = true;

            // On multi-database connections (e.g. MySQL) scope the export to the
            // selected database so the query runs against the database the user is
            // viewing rather than the connection's primary database. The tab may not
            // carry its own schema (e.g. a console query), so fall back to the active
            // database — mirroring how execute_query resolves the schema. A
            // schema-based multi-db tab (Postgres) carries its own `database`
            // field instead, since `schema` there is a real Postgres schema, not
            // the database name.
            const targetDatabase =
                resolveTabQuerySchema(activeTab, isMultiDb, selectedDatabases, activeSchema) ??
                undefined;
            const databaseParam = activeTab?.database
                ? {database: activeTab.database}
                : isMultiDatabaseCapable(activeCapabilities) && targetDatabase
                  ? {database: targetDatabase}
                  : {};

            const generated = await client.call(
                'export_query_to_file',
                {
                    connectionId: activeConnectionId,
                    query,
                    ...(target ? {filePath: target.reference} : {}),
                    format,
                    csvDelimiter: format === 'csv' ? csvDelimiter : undefined,
                    ...databaseParam,
                    sessionId:
                        activeTab && tabTransactions.has(activeTab.id) ? activeTab.id : undefined,
                },
                {deadlineMs: 6 * 60 * 60 * 1000},
            );
            await downloadGeneratedFile(client, platform, generated);

            // Success: update modal state instead of showing toast
            setExportState((prev) => ({
                ...prev,
                status: 'completed',
            }));
        } catch (e) {
            if (modalOpened) {
                // Keep isOpen as is: cancelling closes the modal, then the call fails.
                setExportState((prev) => ({
                    ...prev,
                    status: 'error',
                    errorMessage: String(e),
                }));
            } else {
                // The save dialog can fail before the modal opens, so set the whole state.
                setExportMenuOpen(false);
                setExportState({
                    isOpen: true,
                    status: 'error',
                    rowsProcessed: 0,
                    fileName,
                    errorMessage: String(e),
                    warningMessage: undefined,
                    cancellable: false,
                });
            }
        }
    };

    const handleExportCSV = () => handleExportCommon('csv');
    const handleExportJSON = () => handleExportCommon('json');
    const handleExportNDJSON = () => handleExportCommon('ndjson');
    const handleExportMarkdown = () => handleExportCommon('markdown');
    const handleExportHtml = () => handleExportCommon('html');
    const handleExportXlsx = () => handleExportCommon('xlsx');

    const handleRunDropdownToggle = useCallback(() => {
        if (!isRunDropdownOpen) {
            // Monaco Editor: split queries from editor
            if (activeTab?.type !== 'query_builder' && activeTab) {
                const editor = editorsRef.current[activeTab.id];
                if (editor) {
                    const selection = editor.getSelection();
                    const selectedText = selection
                        ? editor.getModel()?.getValueInRange(selection)
                        : undefined;

                    if (selectedText && selection && !selection.isEmpty()) {
                        const queries = splitBatchQueries(selectedText, activeDialect);
                        setSelectableQueries(queries);
                    } else {
                        const text = editor.getValue();
                        const queries = splitBatchQueries(text, activeDialect);
                        setSelectableQueries(queries);
                    }
                } else if (activeTab.query?.trim()) {
                    // Fallback: use saved query when editor ref is not available
                    const queries = splitBatchQueries(activeTab.query, activeDialect);
                    setSelectableQueries(queries);
                }
            }
        }
        setIsRunDropdownOpen((prev) => !prev);
    }, [isRunDropdownOpen, activeTab, activeDialect]);

    const commandPaletteScopeBridge = (
        <CommandPaletteScopeBridge
            scopeId={commandScopeId ?? ROOT_COMMAND_SCOPE_ID}
            openEditor={openEditorInScope}
            getEditorCommands={getEditorCommands}
            getResultCommands={getResultCommands}
        />
    );

    if (!activeTab) {
        return (
            <>
                {commandPaletteScopeBridge}
                <div className="flex flex-col h-full bg-base items-center justify-center text-muted">
                    <Database size={48} className="mb-4 opacity-20" />
                    {activeConnectionId ? (
                        <div className="text-center">
                            <p className="mb-4">{t('editor.noTabs')}</p>
                            <button
                                onClick={() => addTab({type: 'console'})}
                                data-new-console
                                className="px-4 py-2 bg-accent-primary hover:bg-accent-primary/90 text-inverse rounded transition-colors"
                            >
                                {t('editor.newConsole')}
                            </button>
                        </div>
                    ) : (
                        <p>{t('editor.noActiveSession')}</p>
                    )}
                </div>
            </>
        );
    }

    const activeConnection = connections.find((c) => c.id === activeConnectionId);
    const tabBarAccent = activeConnectionId
        ? getConnectionAccent(
              activeConnection,
              allDrivers.find((d) => d.id === activeDriver),
          )
        : null;
    // Active-tab accents (indicator line, loading bar, rename border) follow the
    // connection color when present, falling back to the default blue otherwise.
    const tabAccentColor = tabBarAccent ?? 'var(--accent-primary)';
    const tabTint = (percent: number) => tint(tabAccentColor, percent);
    // Visible only when the sidebar has no room for it; a split pane has it in its header.
    const showsTabPath = overlayTitleBar.enabled && commandScopeId === undefined;

    return (
        <div
            ref={editorRootRef}
            className={clsx(
                'relative flex flex-col h-full bg-base',
                verticalTabs && 'pl-56',
                dockAiPanel && 'pr-96',
            )}
        >
            {commandPaletteScopeBridge}
            {/* Tab Bar — tinted with the active connection's accent color */}
            <div
                className={clsx(
                    'flex bg-elevated shrink-0',
                    verticalTabs
                        ? 'absolute left-0 top-0 bottom-0 z-20 w-56 flex-col border-r border-default'
                        : 'items-center border-b border-default h-9',
                )}
                style={
                    tabBarAccent
                        ? {
                              // Vertical accent wash (stronger at top) + accent-tinted edge
                              // border so the bar reads as part of the active connection.
                              backgroundImage: `linear-gradient(${tabBarAccent}30, ${tabBarAccent}20)`,
                              ...(verticalTabs
                                  ? {borderRightColor: `${tabBarAccent}50`}
                                  : {borderBottomColor: `${tabBarAccent}50`}),
                          }
                        : undefined
                }
            >
                {!verticalTabs && (
                    <>
                        <button
                            onClick={() => scrollTabs('left')}
                            disabled={!canScrollLeft}
                            className="flex items-center justify-center w-7 h-full text-muted border-r border-default shrink-0 transition-colors disabled:opacity-30 disabled:cursor-not-allowed hover:enabled:text-primary hover:enabled:bg-surface-secondary"
                        >
                            <ChevronLeft size={14} />
                        </button>
                        <button
                            onClick={() => scrollTabs('right')}
                            disabled={!canScrollRight}
                            className="flex items-center justify-center w-7 h-full text-muted border-r border-default shrink-0 transition-colors disabled:opacity-30 disabled:cursor-not-allowed hover:enabled:text-primary hover:enabled:bg-surface-secondary"
                        >
                            <ChevronRight size={14} />
                        </button>
                    </>
                )}
                {/* No room beside vertical tabs, so it gets a row above them, level with the title bar. */}
                {showsTabPath && verticalTabs && (
                    <ActiveTabPath className="order-first h-title-bar shrink-0 border-b border-default px-3 leading-(--spacing-title-bar) empty:hidden group-has-[[data-sidebar-path]]/layout:hidden" />
                )}
                <div
                    {...(verticalTabs ? undefined : overlayTitleBar.dragRegion)}
                    ref={tabScrollRef}
                    onScroll={updateScrollArrows}
                    onDragOver={handleTabsContainerDragOver}
                    onDrop={handleTabsDrop}
                    className={clsx(
                        'flex flex-1 no-scrollbar relative',
                        verticalTabs
                            ? 'flex-col overflow-y-auto min-h-0'
                            : 'overflow-x-auto h-full',
                    )}
                >
                    {/* Always mounted, so a screen reader announces when the active tab opens a transaction. */}
                    <span role="status" className="sr-only">
                        {activeTabId && tabTransactions.has(activeTabId)
                            ? t('editor.transactionOpenHint')
                            : ''}
                    </span>
                    {tabs.map((tab, index) => (
                        <div
                            key={tab.id}
                            data-tab-id={tab.id}
                            draggable
                            onDragStart={(e) => handleTabDragStart(e, tab.id)}
                            onDragEnd={handleTabDragEnd}
                            onDragOver={handleTabDragOver(index)}
                            role="button"
                            tabIndex={0}
                            title={tabFullTitle(tab)}
                            aria-label={tabFullTitle(tab)}
                            aria-describedby={
                                [
                                    tab.pinned ? `${tabStripId}-pinned-${tab.id}` : null,
                                    tab.sourceFileDirty ? `${tabStripId}-dirty-${tab.id}` : null,
                                    tabTransactions.has(tab.id)
                                        ? `${tabStripId}-transaction-${tab.id}`
                                        : null,
                                ]
                                    .filter(Boolean)
                                    .join(' ') || undefined
                            }
                            aria-current={activeTabId === tab.id ? 'true' : undefined}
                            onClick={() => setActiveTabId(tab.id)}
                            onKeyDown={onActivationKey(() => setActiveTabId(tab.id))}
                            onContextMenu={(e) => handleTabContextMenu(e, tab.id)}
                            onAuxClick={(e) => {
                                if (e.button === 1) {
                                    e.preventDefault();
                                    handleCloseTab(tab.id);
                                }
                            }}
                            className={clsx(
                                'flex items-center gap-2 px-3 cursor-pointer text-xs transition-all duration-150 group relative select-none focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus',
                                verticalTabs
                                    ? 'h-8 w-full shrink-0 border-b border-default'
                                    : 'h-full border-r border-default min-w-[140px] max-w-[220px]',
                                activeTabId === tab.id
                                    ? 'bg-base text-primary font-medium'
                                    : 'text-muted hover:bg-[var(--tab-hover)] hover:text-secondary',
                                dragTabId === tab.id && 'opacity-40',
                            )}
                            style={
                                activeTabId === tab.id
                                    ? {
                                          // Active tab keeps the content background (so it reads as
                                          // connected to the pane below) but carries a soft accent
                                          // body, stronger at the top, tinted by the connection.
                                          backgroundImage: `linear-gradient(${tabTint(19)}, ${tabTint(13)})`,
                                      }
                                    : // Inactive tabs pick up a soft accent wash on hover instead of
                                      // a flat neutral grey, keeping the strip tied to the connection.
                                      ({'--tab-hover': `${tabTint(20)}`} as React.CSSProperties)
                            }
                        >
                            {activeTabId === tab.id && (
                                <div
                                    className={
                                        verticalTabs
                                            ? 'absolute top-0 bottom-0 left-0 w-[2px] rounded-r-sm'
                                            : 'absolute top-0 left-0 right-0 h-[2px] rounded-b-sm'
                                    }
                                    style={{
                                        backgroundColor: `${tabTint(80)}`,
                                        boxShadow: `0 0 5px ${tabTint(35)}`,
                                    }}
                                />
                            )}
                            {tab.isLoading ? (
                                // Running indicator: the type icon gives way to a spinner so
                                // the tab whose query is executing stands out even when it is
                                // not the active one.
                                <span
                                    className="flex shrink-0"
                                    title={t('editor.executingQuery')}
                                    aria-label={t('editor.executingQuery')}
                                    role="status"
                                >
                                    <Loader2
                                        size={12}
                                        className="animate-spin"
                                        style={{color: tabAccentColor}}
                                    />
                                </span>
                            ) : tab.type === 'table' ? (
                                <TableIcon size={12} className="text-accent shrink-0" />
                            ) : tab.type === 'query_builder' ? (
                                <Network size={12} className="text-accent-secondary shrink-0" />
                            ) : tab.type === 'notebook' ? (
                                <BookOpen size={12} className="text-accent-warning shrink-0" />
                            ) : tab.type === 'plugin-workspace' ? (
                                <Cloud size={12} className="text-accent shrink-0" />
                            ) : tab.type === 'users' ? (
                                <UsersRound size={12} className="text-accent-success shrink-0" />
                            ) : tab.type === 'sessions' ? (
                                <Activity size={12} className="text-accent shrink-0" />
                            ) : (
                                <FileCode size={12} className="text-accent-secondary shrink-0" />
                            )}
                            {editingTabId === tab.id ? (
                                <input
                                    autoCorrect="off"
                                    autoCapitalize="off"
                                    autoComplete="off"
                                    spellCheck={false}
                                    type="text"
                                    draggable={false}
                                    value={editingTabTitle}
                                    autoFocus
                                    onClick={(e) => e.stopPropagation()}
                                    onChange={(e) => setEditingTabTitle(e.target.value)}
                                    aria-label={t('editor.renameTab')}
                                    onBlur={commitTabRename}
                                    onKeyDown={(e) => {
                                        e.stopPropagation();
                                        if (e.key === 'Enter') commitTabRename();
                                        if (e.key === 'Escape') setEditingTabId(null);
                                    }}
                                    className="flex-1 min-w-0 bg-surface-secondary border rounded px-1 py-0.5 text-xs text-primary focus:outline-none"
                                    style={{borderColor: `${tabTint(50)}`}}
                                />
                            ) : (
                                <span
                                    className="truncate flex-1 flex items-center gap-1"
                                    onDoubleClick={
                                        canRenameTab(tab)
                                            ? (e) => {
                                                  e.stopPropagation();
                                                  startTabRename(tab.id);
                                              }
                                            : undefined
                                    }
                                >
                                    <span className="truncate" title={tab.sourceFilePath}>
                                        {getTabDisplayTitle(tab, tabs)}
                                        {tab.sourceFileDirty && (
                                            // The tab's aria-label replaces its text, so the marker
                                            // reaches screen readers as a description instead.
                                            <>
                                                <span aria-hidden="true"> •</span>
                                                <span
                                                    id={`${tabStripId}-dirty-${tab.id}`}
                                                    className="sr-only"
                                                >
                                                    {t('editor.sqlFileUnsavedChanges')}
                                                </span>
                                            </>
                                        )}
                                    </span>
                                    {consoleTarget(tab) && (
                                        <span className="text-muted truncate max-w-[65%] shrink-0">
                                            ({consoleTarget(tab)})
                                        </span>
                                    )}
                                    {tabTransactions.has(tab.id) && (
                                        // This tab is holding a pooled connection open, and its
                                        // uncommitted changes are invisible to every other tab.
                                        <span
                                            id={`${tabStripId}-transaction-${tab.id}`}
                                            className={`shrink-0 px-1 rounded text-[9px] font-semibold uppercase tracking-wide ${TONE_SOFT_BG_CLASS.warning} ${TONE_TEXT_CLASS.warning}`}
                                            title={transactionHint(tab.id)}
                                            aria-label={transactionHint(tab.id)}
                                        >
                                            {t('editor.transactionOpen')}
                                        </span>
                                    )}
                                </span>
                            )}
                            {tab.pinned && (
                                // The tab's aria-label replaces its text, so the pinned state
                                // reaches screen readers as a description instead.
                                <span className="flex shrink-0 text-muted">
                                    <Pin size={11} aria-hidden="true" />
                                    <span id={`${tabStripId}-pinned-${tab.id}`} className="sr-only">
                                        {t('editor.pinnedTab')}
                                    </span>
                                </span>
                            )}
                            <button
                                draggable={false}
                                onClick={(e) => {
                                    e.stopPropagation();
                                    handleCloseTab(tab.id);
                                }}
                                aria-label={t('editor.closeTab')}
                                className={clsx(
                                    'p-0.5 rounded hover:bg-surface-secondary hover:text-primary hover:scale-110 transition-all duration-150 shrink-0',
                                    activeTabId === tab.id
                                        ? 'opacity-100'
                                        : 'opacity-0 group-hover:opacity-100',
                                )}
                            >
                                <X size={12} />
                            </button>
                            {tab.isLoading && (
                                <div
                                    className="absolute bottom-0 left-0 h-0.5 w-full animate-pulse"
                                    style={{
                                        backgroundImage: `linear-gradient(90deg, transparent, ${tabAccentColor}, transparent)`,
                                    }}
                                />
                            )}
                        </div>
                    ))}
                    {dragTabId && dropIndicatorOffset !== null && (
                        <div
                            className={clsx(
                                'absolute pointer-events-none z-10',
                                verticalTabs ? 'left-0 right-0 h-0.5' : 'top-0 bottom-0 w-0.5',
                            )}
                            style={{
                                ...(verticalTabs
                                    ? {top: dropIndicatorOffset}
                                    : {left: dropIndicatorOffset}),
                                backgroundColor: tabAccentColor,
                            }}
                        />
                    )}
                    {showsTabPath && !verticalTabs && (
                        <ActiveTabPath className="flex-1 self-center px-3 text-center group-has-[[data-sidebar-path]]/layout:hidden" />
                    )}
                </div>
                {/* Beside the tabs when horizontal, a row above them when vertical. */}
                <div
                    className={
                        verticalTabs
                            ? 'order-first flex h-9 shrink-0 border-b border-default [&>:first-child]:border-l-0'
                            : 'contents'
                    }
                >
                    <button
                        onClick={() =>
                            addTab({
                                type: 'console',
                                ...(isMultiDb ? {schema: selectedDatabases[0]} : {}),
                            })
                        }
                        data-new-console
                        className="flex items-center justify-center w-9 h-full text-muted hover:text-primary hover:bg-surface-secondary border-l border-default transition-colors shrink-0"
                        title={t('editor.newConsole')}
                    >
                        <Plus size={16} />
                    </button>
                    <button
                        onClick={handleOpenSqlFile}
                        className="flex items-center justify-center w-9 h-full text-accent-info hover:text-primary hover:bg-surface-secondary border-l border-default transition-colors shrink-0"
                        title={t('editor.openSqlFile')}
                    >
                        <FolderOpen size={16} />
                    </button>
                    <button
                        onClick={() => addTab({type: 'query_builder'})}
                        className="flex items-center justify-center w-9 h-full text-accent-secondary hover:text-primary hover:bg-surface-secondary border-l border-default transition-colors shrink-0"
                        title={t('editor.newVisualQuery')}
                    >
                        <Network size={16} />
                    </button>
                    <button
                        onClick={async () => {
                            if (!activeConnectionId) return;
                            const title = 'Notebook';
                            const {notebookId} = await createNotebook(
                                title,
                                activeConnectionId,
                                client,
                            );
                            addTab({
                                type: 'notebook',
                                notebookId,
                                ...(isMultiDb ? {schema: selectedDatabases[0]} : {}),
                            });
                        }}
                        className="flex items-center justify-center w-9 h-full text-accent-warning hover:text-primary hover:bg-surface-secondary border-l border-default transition-colors shrink-0"
                        title={t('editor.newNotebook')}
                    >
                        <BookOpen size={16} />
                    </button>
                </div>
            </div>

            {/* Toolbar — hidden for full-height workspace, notebook and users tabs. A size container so buttons can
          collapse to icon-only in narrow split panes; the explicit z-index
          keeps its dropdowns above the editor and the table toolbar (z-30):
          the container creates a stacking context that would otherwise paint
          below later siblings. */}
            {!isNotebookTab && !isUsersTab && !isSessionsTab && !isPluginWorkspaceTab && (
                <div className="@container relative z-40 flex items-center py-2 pl-2 pr-3 border-b border-default bg-elevated gap-1.5 @[560px]:gap-2 h-[50px]">
                    {!activeTab.readOnly && activeTab.isLoading ? (
                        <button
                            onClick={stopQuery}
                            className="flex items-center gap-2 px-3 py-1.5 bg-accent-error hover:bg-accent-error/90 text-on-accent-error rounded text-sm font-medium shrink-0 whitespace-nowrap"
                        >
                            <Square size={16} fill="currentColor" /> {t('editor.stop')}
                        </button>
                    ) : !activeTab.readOnly ? (
                        <div
                            ref={runDropdownRef}
                            className="flex items-center rounded bg-accent-success relative shrink-0"
                        >
                            <button
                                onClick={handleRunButton}
                                disabled={!activeConnectionId}
                                aria-label={runButtonBase}
                                aria-keyshortcuts={isMac ? 'Meta+Enter' : 'Control+Enter'}
                                title={runTitle}
                                className={clsx(
                                    'flex items-center gap-2 px-3 py-1.5 text-on-accent-success text-sm font-medium disabled:opacity-50 hover:brightness-110',
                                    isTableTab ? 'rounded' : 'rounded-l',
                                )}
                            >
                                <Play size={16} fill="currentColor" /> {runLabel}
                            </button>
                            {!isTableTab && (
                                <>
                                    <div className="h-5 w-[1px] bg-on-accent-success/30"></div>
                                    <button
                                        onClick={handleRunDropdownToggle}
                                        disabled={!activeConnectionId}
                                        className="px-1.5 py-1.5 text-on-accent-success rounded-r hover:brightness-110 disabled:opacity-50"
                                    >
                                        <ChevronDown size={14} />
                                    </button>

                                    {isRunDropdownOpen && (
                                        <div className="absolute top-full left-0 mt-1 w-80 max-w-[calc(100cqw-1rem)] bg-surface-secondary border border-strong rounded shadow-xl z-50 flex flex-col py-1 max-h-80 overflow-y-auto">
                                            {dropdownQueries.length > 1 && (
                                                <button
                                                    onClick={() => {
                                                        handleRunAll();
                                                        setIsRunDropdownOpen(false);
                                                    }}
                                                    className="flex items-center gap-2 text-left px-4 py-2 text-xs font-medium text-secondary hover:text-primary hover:bg-surface-tertiary/50 border-b border-strong transition-colors"
                                                >
                                                    <Play
                                                        size={12}
                                                        fill="currentColor"
                                                        className="text-accent-success shrink-0"
                                                    />
                                                    {t('editor.runAll')} ({dropdownQueries.length})
                                                </button>
                                            )}
                                            {dropdownQueries.length === 0 ? (
                                                <div className="px-4 py-2 text-xs text-muted italic">
                                                    {t('editor.noValidQueries')}
                                                </div>
                                            ) : (
                                                dropdownQueries.map((q, i) => {
                                                    const label = statementLabel(q);
                                                    return (
                                                        <div
                                                            key={i}
                                                            className="flex items-center border-b border-strong/50 last:border-0 hover:bg-surface-tertiary/50 transition-colors group"
                                                        >
                                                            <button
                                                                onClick={() => {
                                                                    runQuery(q, 1);
                                                                    setIsRunDropdownOpen(false);
                                                                }}
                                                                className="text-left px-4 py-2 text-xs font-mono text-secondary hover:text-primary flex-1 truncate"
                                                                title={q}
                                                            >
                                                                {label}
                                                            </button>
                                                            <button
                                                                onClick={(e) => {
                                                                    e.stopPropagation();
                                                                    setIsRunDropdownOpen(false);
                                                                    setSaveQueryModal({
                                                                        isOpen: true,
                                                                        sql: q,
                                                                    });
                                                                }}
                                                                className="p-2 text-muted hover:text-primary hover:bg-surface transition-colors mr-1 rounded shrink-0 opacity-0 group-hover:opacity-100"
                                                                title={t('editor.saveThisQuery')}
                                                            >
                                                                <Save size={14} />
                                                            </button>
                                                        </div>
                                                    );
                                                })
                                            )}
                                        </div>
                                    )}
                                </>
                            )}
                        </div>
                    ) : null}

                    {/* Params Button */}
                    {!isTableTab && (
                        <button
                            onClick={handleEditParams}
                            disabled={!hasQueryParams}
                            className="flex items-center gap-2 px-2 @[640px]:px-3 py-1.5 bg-surface-secondary hover:bg-surface text-primary rounded text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed border border-strong shrink-0"
                            title={t('editor.queryParameters')}
                        >
                            <span className="font-mono text-xs font-bold border border-muted text-secondary rounded px-1.5 py-0.5">
                                P
                            </span>
                            <span className="hidden @[640px]:inline whitespace-nowrap">
                                {t('editor.parameters')}
                            </span>
                        </button>
                    )}

                    {/* Format SQL, with the SQL actions in its menu */}
                    {!isTableTab && (
                        <FormatSqlSplitButton
                            disabled={!activeTab?.query?.trim()}
                            formatShortcut={isMac ? 'Shift+⌥+F' : 'Shift+Alt+F'}
                            onFormat={() => {
                                const editor = editorsRef.current[activeTab.id];
                                if (editor) {
                                    editor.getAction('tabularis.formatSql')?.run();
                                }
                            }}
                            onSqlAction={(actionId) =>
                                runSqlEditorAction(editorsRef.current[activeTab.id], actionId)
                            }
                        />
                    )}

                    {activeTab.type === 'console' && (
                        <TransactionControls
                            mode={modeOf(activeTab)}
                            support={manualCommitSupport}
                            transaction={tabTransactions.get(activeTab.id)}
                            busy={tabIsRunning(activeTab)}
                            hasStagedGridEdits={!!hasPendingChanges}
                            onModeChange={(transactionMode) =>
                                updateTab(activeTab.id, {transactionMode})
                            }
                            onCommit={() => endTabTransaction(activeTab, 'commit_query_session')}
                            onRollback={() =>
                                endTabTransaction(activeTab, 'rollback_query_session')
                            }
                        />
                    )}

                    {!isTableTab && driverSupportsDmlPreview && (
                        <button
                            onClick={handleDmlPreviewAction}
                            disabled={!activeConnectionId || dmlPreviewLoading}
                            className="flex items-center gap-2 px-2 @[640px]:px-3 py-1.5 bg-surface-secondary hover:bg-surface text-primary rounded text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed border border-strong shrink-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                            title={t('editor.dmlPreview.action')}
                        >
                            <Eye size={16} />
                            <span className="hidden @[640px]:inline whitespace-nowrap">
                                {t('editor.dmlPreview.action')}
                            </span>
                        </button>
                    )}

                    {/* Save split button: main action saves the SQL file (or asks for a
            path on a console that has none), the chevron opens the other
            save destinations. */}
                    {!isTableTab && activeTab.type === 'console' && (
                        <div ref={saveMenuRef} className="relative shrink-0">
                            <div className="flex items-center rounded border border-strong bg-surface-secondary text-sm font-medium">
                                <button
                                    onClick={() => handleSaveSqlFile(activeTab)}
                                    disabled={!canSaveSqlFile(activeTab)}
                                    title={
                                        activeTab.sourceFilePath
                                            ? `${t('editor.saveSqlFile')} (${isMac ? '⌘S' : 'Ctrl+S'})\n${activeTab.sourceFilePath}`
                                            : t('editor.saveSqlFileAs')
                                    }
                                    className="flex items-center gap-2 px-2 @[640px]:px-3 py-1.5 rounded-l text-primary enabled:hover:bg-surface disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                                >
                                    <Save size={16} />
                                    <span className="hidden @[640px]:inline whitespace-nowrap">
                                        {t('editor.saveFile')}
                                    </span>
                                    {activeTab.sourceFileDirty && (
                                        <span
                                            className="w-1.5 h-1.5 rounded-full bg-accent-warning shrink-0"
                                            aria-hidden
                                        />
                                    )}
                                </button>
                                <div className="h-5 w-px bg-strong" />
                                <button
                                    onClick={() => setIsSaveMenuOpen((v) => !v)}
                                    aria-haspopup="menu"
                                    aria-expanded={isSaveMenuOpen}
                                    aria-label={t('editor.saveOptions')}
                                    title={t('editor.saveOptions')}
                                    className={clsx(
                                        'px-1.5 py-1.5 rounded-r text-primary hover:bg-surface transition-colors',
                                        isSaveMenuOpen && 'bg-surface',
                                    )}
                                >
                                    <ChevronDown
                                        size={14}
                                        className={clsx(
                                            'transition-transform opacity-70',
                                            isSaveMenuOpen && 'rotate-180',
                                        )}
                                    />
                                </button>
                            </div>
                            {isSaveMenuOpen && (
                                <div
                                    role="menu"
                                    className="absolute top-full left-0 mt-1 w-64 max-w-[calc(100cqw-1rem)] bg-surface-secondary border border-strong rounded shadow-xl z-50 flex flex-col py-1 overflow-hidden"
                                >
                                    <button
                                        role="menuitem"
                                        onClick={() => {
                                            setIsSaveMenuOpen(false);
                                            handleSaveSqlFile(activeTab);
                                        }}
                                        disabled={!canSaveSqlFile(activeTab)}
                                        className="flex items-center gap-2.5 text-left px-3 py-2 text-sm text-secondary enabled:hover:bg-surface-tertiary/50 enabled:hover:text-primary disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                                    >
                                        <Save size={14} className="shrink-0 opacity-80" />
                                        <span className="flex-1 min-w-0 flex flex-col">
                                            <span>{t('editor.saveFile')}</span>
                                            <span className="text-xs text-muted truncate">
                                                {activeTab.sourceFilePath
                                                    ? getSqlFileName(activeTab.sourceFilePath)
                                                    : t('editor.sqlFileNotSaved')}
                                            </span>
                                        </span>
                                        {activeTab.sourceFilePath && (
                                            <span className="text-xs text-muted">
                                                {isMac ? '⌘S' : 'Ctrl+S'}
                                            </span>
                                        )}
                                    </button>
                                    <button
                                        role="menuitem"
                                        onClick={() => {
                                            setIsSaveMenuOpen(false);
                                            handleSaveSqlFile(activeTab, true);
                                        }}
                                        className="flex items-center gap-2.5 text-left px-3 py-2 text-sm text-secondary hover:bg-surface-tertiary/50 hover:text-primary transition-colors"
                                    >
                                        <SaveAll size={14} className="shrink-0 opacity-80" />
                                        <span className="flex-1">{t('editor.saveFileAs')}</span>
                                        <span className="text-xs text-muted">.sql</span>
                                    </button>
                                    <div className="h-px bg-default my-1" />
                                    <button
                                        role="menuitem"
                                        onClick={() => {
                                            setIsSaveMenuOpen(false);
                                            setSaveQueryModal({
                                                isOpen: true,
                                                sql: activeTab.query ?? '',
                                            });
                                        }}
                                        disabled={!activeTab.query?.trim()}
                                        className="flex items-center gap-2.5 text-left px-3 py-2 text-sm text-secondary enabled:hover:bg-surface-tertiary/50 enabled:hover:text-primary disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                                    >
                                        <Bookmark size={14} className="shrink-0 opacity-80" />
                                        <span className="flex-1">
                                            {t('editor.addToSavedQueries')}
                                        </span>
                                    </button>
                                </div>
                            )}
                        </div>
                    )}

                    <div ref={exportMenuRef} className="relative ml-auto shrink-0">
                        <button
                            onClick={() => setExportMenuOpen(!exportMenuOpen)}
                            disabled={!canExportActiveResult}
                            aria-haspopup="menu"
                            aria-expanded={exportMenuOpen}
                            title={t('editor.export')}
                            className={clsx(
                                'flex items-center gap-2 px-2 @[640px]:px-3 py-1.5 rounded text-sm font-medium border transition-colors disabled:opacity-50 disabled:cursor-not-allowed',
                                exportMenuOpen
                                    ? 'bg-accent-primary/15 border-accent-primary/40 text-accent'
                                    : 'bg-surface-secondary enabled:hover:bg-accent-primary/15 enabled:hover:border-accent-primary/40 enabled:hover:text-accent text-primary border-strong',
                            )}
                        >
                            <Download size={16} />
                            <span className="hidden @[640px]:inline whitespace-nowrap">
                                {t('editor.export')}
                            </span>
                            <ChevronDown
                                size={14}
                                className={clsx(
                                    'transition-transform opacity-70',
                                    exportMenuOpen && 'rotate-180',
                                )}
                            />
                        </button>
                        {exportMenuOpen && (
                            <div
                                role="menu"
                                className="absolute top-full right-0 mt-1 min-w-44 w-max max-w-[calc(100cqw-1rem)] bg-elevated border border-strong rounded-md shadow-xl z-50 flex flex-col py-1 overflow-hidden"
                            >
                                {showExportScope && (
                                    <div
                                        role="group"
                                        aria-label={t('editor.exportScope')}
                                        className="flex gap-1 mx-2 mt-1 mb-1.5 p-0.5 rounded bg-surface-secondary border border-strong"
                                    >
                                        {(['all', 'loaded'] as const).map((scope) => (
                                            <button
                                                key={scope}
                                                type="button"
                                                role="menuitemradio"
                                                aria-checked={exportScope === scope}
                                                onClick={() =>
                                                    setExportScopeChoice({
                                                        result: new WeakRef(activeExportResult),
                                                        scope,
                                                    })
                                                }
                                                className={clsx(
                                                    'flex-1 px-2 py-1 rounded text-xs whitespace-nowrap transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus',
                                                    exportScope === scope
                                                        ? 'bg-accent-primary/15 text-accent'
                                                        : 'text-secondary hover:text-primary',
                                                )}
                                            >
                                                {scope === 'all'
                                                    ? t('editor.exportScopeAll')
                                                    : t('editor.exportScopeLoaded')}
                                            </button>
                                        ))}
                                    </div>
                                )}
                                <button
                                    type="button"
                                    role="menuitem"
                                    onClick={handleExportCSV}
                                    className="flex items-center gap-2.5 text-left px-3 py-2 text-sm text-secondary hover:bg-accent-primary/15 hover:text-accent transition-colors whitespace-nowrap focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
                                >
                                    <FileText size={14} className="shrink-0 opacity-80" />
                                    <span className="flex-1">CSV</span>
                                    <span className="text-xs text-muted">.csv</span>
                                </button>
                                <button
                                    type="button"
                                    role="menuitem"
                                    onClick={handleExportJSON}
                                    className="flex items-center gap-2.5 text-left px-3 py-2 text-sm text-secondary hover:bg-accent-primary/15 hover:text-accent transition-colors whitespace-nowrap focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
                                >
                                    <FileJson size={14} className="shrink-0 opacity-80" />
                                    <span className="flex-1">JSON</span>
                                    <span className="text-xs text-muted">.json</span>
                                </button>
                                <button
                                    type="button"
                                    role="menuitem"
                                    onClick={handleExportNDJSON}
                                    className="flex items-center gap-2.5 text-left px-3 py-2 text-sm text-secondary hover:bg-accent-primary/15 hover:text-accent transition-colors whitespace-nowrap focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
                                >
                                    <FileJson size={14} className="shrink-0 opacity-80" />
                                    <span className="flex-1">NDJSON</span>
                                    <span className="text-xs text-muted">.ndjson</span>
                                </button>
                                <button
                                    type="button"
                                    role="menuitem"
                                    onClick={handleExportMarkdown}
                                    className="flex items-center gap-2.5 text-left px-3 py-2 text-sm text-secondary hover:bg-accent-primary/15 hover:text-accent transition-colors whitespace-nowrap focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
                                >
                                    <FileText size={14} className="shrink-0 opacity-80" />
                                    <span className="flex-1">Markdown</span>
                                    <span className="text-xs text-muted">.md</span>
                                </button>
                                <button
                                    type="button"
                                    role="menuitem"
                                    onClick={handleExportHtml}
                                    className="flex items-center gap-2.5 text-left px-3 py-2 text-sm text-secondary hover:bg-accent-primary/15 hover:text-accent transition-colors whitespace-nowrap focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
                                >
                                    <FileCode size={14} className="shrink-0 opacity-80" />
                                    <span className="flex-1">HTML</span>
                                    <span className="text-xs text-muted">.html</span>
                                </button>
                                <button
                                    type="button"
                                    role="menuitem"
                                    onClick={handleExportXlsx}
                                    className="flex items-center gap-2.5 text-left px-3 py-2 text-sm text-secondary hover:bg-accent-primary/15 hover:text-accent transition-colors whitespace-nowrap focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
                                >
                                    <FileSpreadsheet size={14} className="shrink-0 opacity-80" />
                                    <span className="flex-1">Excel</span>
                                    <span className="text-xs text-muted">.xlsx</span>
                                </button>
                            </div>
                        )}
                    </div>
                    {!isTableTab && isMultiDb && activeTab.type !== 'query_builder' && (
                        <div ref={dbDropdownRef} className="relative ml-1 @[560px]:ml-2 shrink-0">
                            <button
                                onClick={() => setIsDbDropdownOpen((v) => !v)}
                                className="flex items-center gap-1.5 px-2 py-1 bg-surface-secondary border border-strong rounded text-xs text-primary hover:bg-surface transition-colors h-[30px]"
                                title={t('editor.activeDatabase')}
                            >
                                <Database size={12} className="text-muted shrink-0" />
                                <span className="max-w-[72px] @[640px]:max-w-[120px] truncate">
                                    {resolveFlatMultiDbTabDatabase(activeTab, selectedDatabases)}
                                </span>
                                <ChevronDown size={12} className="text-muted shrink-0" />
                            </button>
                            {isDbDropdownOpen && (
                                <div className="absolute top-full right-0 mt-1 min-w-[140px] max-w-[calc(100cqw-1rem)] max-h-[280px] overflow-y-auto bg-surface-secondary border border-strong rounded shadow-xl z-50 flex flex-col py-1">
                                    {selectedDatabases.map((db) => (
                                        <button
                                            key={db}
                                            onClick={() => {
                                                updateActiveTab(selectFlatMultiDbTabDatabase(db));
                                                setIsDbDropdownOpen(false);
                                            }}
                                            className={clsx(
                                                'text-left px-3 py-1.5 text-xs hover:bg-surface transition-colors flex items-center gap-2',
                                                resolveFlatMultiDbTabDatabase(
                                                    activeTab,
                                                    selectedDatabases,
                                                ) === db
                                                    ? 'text-primary font-medium'
                                                    : 'text-secondary',
                                            )}
                                        >
                                            <Database size={11} className="text-muted shrink-0" />
                                            <span className="truncate">{db}</span>
                                        </button>
                                    ))}
                                </div>
                            )}
                        </div>
                    )}
                </div>
            )}

            {/* Render all non-table tabs to prevent Monaco remounting */}
            {paneTabs.map((tab) => {
                if (tab.type === 'table') return null;

                const isActive = tab.id === activeTabId;

                if (tab.type === 'plugin-workspace') {
                    return (
                        <div
                            key={tab.id}
                            style={{display: isActive ? 'flex' : 'none'}}
                            className="flex flex-1 flex-col min-h-0 overflow-hidden"
                        >
                            <PluginWorkspaceView
                                tab={tab}
                                driver={activeDriver}
                                schema={activeSchema ?? null}
                                connectionName={activeConnectionName}
                                workspaceActive={isActive}
                            />
                        </div>
                    );
                }

                // Users tabs get full-height rendering (no SQL editor / results panel)
                if (tab.type === 'users') {
                    return (
                        <div
                            key={tab.id}
                            style={{display: isActive ? 'flex' : 'none'}}
                            className="flex-1 flex flex-col min-h-0 overflow-hidden"
                        >
                            <UserManagementView
                                connectionId={tab.connectionId}
                                isActive={isActive}
                            />
                        </div>
                    );
                }

                if (tab.type === 'sessions') {
                    const tabConnectionReadOnly =
                        connections.find((c) => c.id === tab.connectionId)?.params.read_only ===
                        true;
                    return (
                        <div
                            key={tab.id}
                            style={{display: isActive ? 'flex' : 'none'}}
                            className="flex-1 flex flex-col min-h-0 overflow-hidden"
                        >
                            <ServerSessionsView
                                connectionId={tab.connectionId}
                                isActive={isActive}
                                readOnly={driverReadonly || tabConnectionReadOnly}
                                supportsCancel={supportsServerSessionCancel(activeCapabilities)}
                                supportsBlockingChains={supportsServerSessionBlockingChains(
                                    activeCapabilities,
                                )}
                            />
                        </div>
                    );
                }

                // Notebook tabs get full-height rendering
                if (tab.type === 'notebook') {
                    return (
                        <div
                            key={tab.id}
                            style={{display: isActive ? 'flex' : 'none'}}
                            className="flex-1 flex flex-col min-h-0 overflow-hidden"
                        >
                            <NotebookView
                                tab={tab}
                                updateTab={updateTab}
                                connectionId={activeConnectionId || ''}
                                isPaneFocused={
                                    commandScopeId === undefined ||
                                    isFocusedPane(explorerConnectionId, activeConnectionId)
                                }
                                isActive={isActive}
                            />
                        </div>
                    );
                }

                const isVisible = isActive && !isTableTab && isEditorOpen;

                return (
                    <div
                        key={tab.id}
                        data-editor-panel
                        style={{
                            // With collapsed results the editor takes the remaining pane
                            // space (flex-1); a viewport-based height would overflow the
                            // pane in split view
                            height: isResultsCollapsed ? undefined : editorHeight,
                            display: isVisible ? 'block' : 'none',
                        }}
                        className={clsx('relative', isResultsCollapsed && 'flex-1 min-h-0')}
                    >
                        {tab.type === 'query_builder' ? (
                            <VisualQueryBuilder tab={tab} isVisible={isVisible} />
                        ) : (
                            <SqlEditorWrapper
                                height="100%"
                                initialValue={tab.query}
                                dialect={activeDialect}
                                foldPreview
                                statementOutline={isActive}
                                bookmarks={tab.type === 'console'}
                                cursorStatus
                                diagnostics={isActive ? sqlDiagnostics : undefined}
                                smells={isActive}
                                formatMetadata={isActive ? sqlFormatMetadata : undefined}
                                inlineCompletion={isActive ? inlineCompletion : undefined}
                                onChange={(val) => {
                                    // Debounced Monaco edits can arrive after this tab becomes
                                    // inactive. The callback belongs to the tab's stable id;
                                    // dropping it would lose the user's latest SQL on switch.
                                    updateTab(tab.id, {
                                        query: val,
                                        ...(tab.sourceFilePath
                                            ? {sourceFileDirty: isSqlFileDirty(tab, val)}
                                            : {}),
                                    });
                                }}
                                onRun={handleRunButton}
                                onRunAll={handleRunAll}
                                onRunStatementAndAdvance={handleRunStatementAndAdvance}
                                onRunStatement={
                                    settings.editorStatementRunButtons !== false && !tab.readOnly
                                        ? (sql) => runFromEditor(sql, tab.id)
                                        : undefined
                                }
                                onRunContextChange={isActive ? handleRunContextChange : undefined}
                                onEditSelectionWithAi={
                                    isActive && aiEditScope ? editSelectionWithAi : undefined
                                }
                                onMount={(editor, monaco) =>
                                    handleEditorMount(editor, monaco, tab.id)
                                }
                                editorKey={tab.id}
                                options={{
                                    padding: {top: 16, bottom: 40},
                                }}
                            />
                        )}

                        {/* Editor overlay buttons — bottom-right */}
                        {tab.type !== 'query_builder' && (
                            <div className="absolute bottom-2 right-6 z-10 flex items-center gap-1">
                                {/* Visual Explain — hidden for read-only definition tabs and drivers without EXPLAIN support */}
                                {!tab.readOnly && driverSupportsExplain && (
                                    <button
                                        onClick={handleExplainButton}
                                        disabled={!activeConnectionId || !tab.query?.trim()}
                                        className="flex items-center gap-1.5 px-2 py-1 rounded text-xs text-muted hover:text-accent-success bg-elevated/80 hover:bg-accent-success/20 border border-default hover:border-accent-success/40 transition-all disabled:opacity-30 disabled:pointer-events-none backdrop-blur-sm"
                                        title={t('editor.visualExplain.title')}
                                    >
                                        <Network size={12} />
                                        {t('editor.visualExplain.buttonShort')}
                                    </button>
                                )}
                                {/* AI dropdown — only if AI enabled */}
                                {settings.aiEnabled && (
                                    <AiDropdownButton
                                        onGenerate={() => {
                                            setAiFixPrompt(null);
                                            setIsAiModalOpen(true);
                                        }}
                                        onExplain={() => setIsAiExplainModalOpen(true)}
                                        onEditSelection={
                                            isActive && aiEditScope
                                                ? editSelectionWithAi
                                                : undefined
                                        }
                                        hasSelection={runContext.hasSingleSelection}
                                        disableAll={!activeConnectionId}
                                        disableExplain={!tab.query?.trim()}
                                    />
                                )}
                            </div>
                        )}
                    </div>
                );
            })}

            {/* Resize Bar & Results Panel */}
            {!isNotebookTab &&
            !isUsersTab &&
            !isSessionsTab &&
            !isPluginWorkspaceTab &&
            (isTableTab || !isResultsCollapsed) ? (
                <>
                    {isTableTab ? (
                        <TableToolbar
                            key={`${activeTab?.id}-${activeTabLayoutVersion}`}
                            initialFilter={activeTab?.filterClause}
                            initialSort={activeTab?.sortClause}
                            initialLimit={activeTab?.limitClause}
                            resetToken={toolbarResetTokens[activeTab?.id ?? ''] ?? 0}
                            placeholderColumn={placeholders.column}
                            placeholderSort={placeholders.sort}
                            queryStyle={queryDocuments ? 'document' : 'sql'}
                            defaultLimit={settings.resultPageSize || 100}
                            columnMetadata={activeTab?.columnMetadata}
                            tableName={activeTab?.activeTable}
                            filterHistoryScope={activeFilterHistoryScope}
                            onUpdate={handleToolbarUpdate}
                            onRefresh={handleRefresh}
                            refreshDisabled={
                                !!activeTab.isLoading ||
                                refreshBlockedByEdits ||
                                refreshSnapshot.editing
                            }
                            autoRefreshIntervalMs={activeTab.autoRefreshIntervalMs}
                            onAutoRefreshChange={(interval) => {
                                refreshSchedule.configure(interval);
                                updateTab(activeTab.id, {autoRefreshIntervalMs: interval});
                            }}
                            autoRefreshPaused={
                                !!activeTab.autoRefreshIntervalMs &&
                                (refreshBlockedByEdits ||
                                    refreshSnapshot.editing ||
                                    refreshBlockedBySelection)
                            }
                            autoRefreshPausedReason={
                                refreshBlockedByEdits || refreshSnapshot.editing
                                    ? 'editing'
                                    : 'selection'
                            }
                            tableSchema={activeTab.schema}
                            onRunQuery={runToolbarQuery}
                            initialStructuredFilters={activeTab.structuredFilters}
                            initialCombinator={activeTab.filterCombinator}
                            onDraftEdit={handleToolbarDraftEdit}
                            onResetLayout={handleResetTableLayout}
                            presetDatabase={activePresetsLocation.database}
                            presetSchema={activePresetsLocation.schema}
                            hasCustomLayout={
                                activeTableLayout.hasLayout ||
                                activeHiddenColumns.size > 0 ||
                                Boolean(activeTab.filterClause || activeTab.sortClause)
                            }
                        />
                    ) : (
                        <div
                            className={clsx(
                                'h-6 bg-elevated border-y border-default flex items-center justify-end px-2 relative',
                                isEditorOpen ? 'cursor-row-resize' : '',
                            )}
                        >
                            {isEditorOpen && (
                                // Mouse-only drag surface behind the buttons (no keyboard resize), hidden from assistive tech.
                                <div
                                    aria-hidden="true"
                                    onMouseDown={startResize}
                                    className="absolute inset-0"
                                />
                            )}
                            <div className="relative flex items-center gap-0.5">
                                {/* Detach results into a separate window */}
                                <button
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        handleDetachResults();
                                    }}
                                    // The detached window shows the live result, never the pin.
                                    disabled={
                                        detachedTabIds.has(activeTab.id) || !!pinnedResult?.showing
                                    }
                                    className="text-muted hover:text-secondary transition-colors p-1 hover:bg-surface-secondary rounded disabled:opacity-30 disabled:pointer-events-none"
                                    title={t('editor.results.detach')}
                                >
                                    <ExternalLink size={14} />
                                </button>
                                {/* Minimize (collapse the results panel) */}
                                <button
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        setIsResultsCollapsed(true);
                                    }}
                                    className="text-muted hover:text-secondary transition-colors p-1 hover:bg-surface-secondary rounded"
                                    title={t('editor.results.minimize')}
                                >
                                    <Minus size={14} />
                                </button>
                                {/* Maximize results (hide editor) / restore */}
                                <button
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        updateActiveTab({isEditorOpen: !isEditorOpen});
                                    }}
                                    className="text-muted hover:text-secondary transition-colors p-1 hover:bg-surface-secondary rounded"
                                    title={
                                        isEditorOpen
                                            ? t('editor.results.maximize')
                                            : t('editor.results.restore')
                                    }
                                >
                                    {isEditorOpen ? (
                                        <Maximize2 size={14} />
                                    ) : (
                                        <Minimize2 size={14} />
                                    )}
                                </button>
                                {/* Close (collapse the results panel, keeps the data) */}
                                <button
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        setIsResultsCollapsed(true);
                                    }}
                                    className="text-muted hover:text-accent-error transition-colors p-1 hover:bg-surface-secondary rounded"
                                    title={t('editor.results.close')}
                                >
                                    <X size={14} />
                                </button>
                            </div>
                        </div>
                    )}

                    {/* Results Panel */}
                    <div className="flex-1 overflow-hidden bg-elevated flex flex-col min-h-0">
                        {/* Above every live state, so the pin stays reachable after a
                            failed or running query. */}
                        {pinnedResult && (
                            <PinnedResultSwitch
                                showing={pinnedResult.showing}
                                capturedAt={pinnedResult.pinned.capturedAt}
                                onShow={(showing) => showPinnedResult(activeTab.id, showing)}
                            />
                        )}
                        {pinnedResult?.showing ? (
                            <PinnedResultView
                                // A new grid per tab and capture, so nothing opened in one pin stays beside another.
                                key={`${activeTab.id}:${pinnedResult.pinned.capturedAt}`}
                                pinned={pinnedResult.pinned}
                                replaceUnavailable={pinUnavailableMessage}
                                commandTargetRef={dataGridCommandTargetRef}
                                onReplace={handlePinResult}
                                onUnpin={() => unpinResult(activeTab.id)}
                                copyFormat={copyFormat}
                                csvDelimiter={csvDelimiter}
                                csvIncludeHeaders={csvIncludeHeaders}
                            />
                        ) : detachedTabIds.has(activeTab.id) ? (
                            <div className="flex flex-col items-center justify-center h-full text-muted gap-3">
                                <ExternalLink size={28} className="opacity-60" />
                                <p className="text-sm">{t('editor.results.detached')}</p>
                                <button
                                    onClick={() => handleReattachResults(activeTab.id)}
                                    className="flex items-center gap-1.5 px-3 py-1.5 text-xs text-secondary hover:text-primary bg-surface-secondary hover:bg-surface-tertiary border border-default rounded transition-colors"
                                >
                                    <Minimize2 size={14} />
                                    {t('editor.results.reattach')}
                                </button>
                            </div>
                        ) : activeTab.results && activeTab.results.length > 0 ? (
                            <MultiResultPanel
                                showTabsRef={showResultTabs}
                                commandTargetRef={dataGridCommandTargetRef}
                                getInitialScrollTop={(entryId) =>
                                    scrollTopByEntryKeyRef.current.get(`${activeTab.id}:${entryId}`)
                                }
                                onScrollTopChange={(entryId, scrollTop) =>
                                    handleEntryScrollTopChange(activeTab.id, entryId, scrollTop)
                                }
                                results={activeTab.results}
                                activeResultId={activeTab.activeResultId}
                                tabId={activeTab.id}
                                connectionId={activeConnectionId}
                                copyFormat={copyFormat}
                                csvDelimiter={csvDelimiter}
                                csvIncludeHeaders={csvIncludeHeaders}
                                onSelectResult={(entryId) =>
                                    updateTab(activeTab.id, {activeResultId: entryId})
                                }
                                onRerunEntry={(entryId) => runResultEntryPage(entryId, 1)}
                                onPageChange={runResultEntryPage}
                                onCopyAllRows={(entryId) => copyAllRows(fetchEntryAllRows(entryId))}
                                onCloseEntry={(entryId) => {
                                    scrollTopByEntryKeyRef.current.delete(
                                        `${activeTab.id}:${entryId}`,
                                    );
                                    const {results: newResults, nextActiveId} = removeResultEntry(
                                        activeTab.results!,
                                        entryId,
                                        activeTab.activeResultId,
                                    );
                                    if (newResults.length === 0) {
                                        updateTab(activeTab.id, {
                                            results: undefined,
                                            activeResultId: undefined,
                                        });
                                    } else {
                                        updateTab(activeTab.id, {
                                            results: newResults,
                                            activeResultId: nextActiveId,
                                        });
                                    }
                                }}
                                onCloseOtherEntries={(entryId) => {
                                    const {results: newResults, nextActiveId} = removeOtherEntries(
                                        activeTab.results!,
                                        entryId,
                                    );
                                    updateTab(activeTab.id, {
                                        results: newResults,
                                        activeResultId: nextActiveId,
                                    });
                                }}
                                onCloseEntriesToRight={(entryId) => {
                                    const {results: newResults, nextActiveId} =
                                        removeEntriesToRight(
                                            activeTab.results!,
                                            entryId,
                                            activeTab.activeResultId,
                                        );
                                    updateTab(activeTab.id, {
                                        results: newResults,
                                        activeResultId: nextActiveId,
                                    });
                                }}
                                onCloseEntriesToLeft={(entryId) => {
                                    const {results: newResults, nextActiveId} = removeEntriesToLeft(
                                        activeTab.results!,
                                        entryId,
                                        activeTab.activeResultId,
                                    );
                                    updateTab(activeTab.id, {
                                        results: newResults,
                                        activeResultId: nextActiveId,
                                    });
                                }}
                                onCloseAllEntries={() => {
                                    clearEntryScrollTops(activeTab.id);
                                    updateTab(activeTab.id, {
                                        results: undefined,
                                        activeResultId: undefined,
                                    });
                                }}
                                onRenameEntry={(entryId, label) => {
                                    updateTab(activeTab.id, {
                                        results: updateResultEntry(activeTab.results!, entryId, {
                                            label,
                                        }),
                                    });
                                }}
                            />
                        ) : activeTab.isLoading && !activeTab.isAutoRefreshing ? (
                            <div className="flex flex-col items-center justify-center h-full text-muted">
                                <div className="w-12 h-12 border-4 border-surface-secondary border-t-accent-primary rounded-full animate-spin mb-4"></div>
                                <p className="text-sm">{t('editor.executingQuery')}</p>
                            </div>
                        ) : activeTab.error ? (
                            <ErrorDisplay
                                error={activeTab.error}
                                t={t}
                                onFixWithAi={
                                    settings.aiEnabled &&
                                    activeConnectionId &&
                                    activeTab.query?.trim()
                                        ? () => {
                                              setAiFixPrompt(
                                                  buildFixQueryPrompt(
                                                      activeTab.query,
                                                      activeTab.error ?? '',
                                                  ),
                                              );
                                              setIsAiModalOpen(true);
                                          }
                                        : undefined
                                }
                            />
                        ) : shouldShowStatementSuccess(activeTab) ? (
                            // Non-SELECT statement (INSERT/UPDATE/DELETE/DDL): no result set,
                            // so surface an explicit success message instead of an empty grid.
                            // Table tabs stay in data mode even when an empty result omits
                            // columns, keeping the Add Row action available.
                            <div className="flex-1 min-h-0 flex flex-col items-center justify-center gap-2 text-center px-4">
                                <CheckCircle2 size={32} className="text-accent-success" />
                                <p className="text-sm font-medium text-primary">
                                    {t('editor.queryExecuted')}
                                </p>
                                <p className="text-xs text-secondary flex items-center gap-2">
                                    {activeTab.result.affected_rows > 0 && (
                                        <span>
                                            {t('editor.rowsAffected', {
                                                count: activeTab.result.affected_rows,
                                            })}
                                        </span>
                                    )}
                                    {activeTab.executionTime !== null && (
                                        <span className="text-muted font-mono">
                                            ({formatDuration(activeTab.executionTime)})
                                        </span>
                                    )}
                                </p>
                            </div>
                        ) : activeTab.result ||
                          (activeTab.pendingInsertions &&
                              Object.keys(activeTab.pendingInsertions).length > 0) ? (
                            <div className="flex-1 min-h-0 flex flex-col">
                                {activeTab.autoRefreshError && (
                                    <div
                                        role="alert"
                                        className="px-3 py-2 text-sm text-accent-error bg-elevated border-b border-default"
                                    >
                                        {t('toolbar.autoRefresh.failed', {
                                            error: activeTab.autoRefreshError,
                                        })}
                                    </div>
                                )}
                                {activeTab.result && (
                                    <div
                                        className={clsx(
                                            '@container min-w-0 p-2 bg-elevated text-xs text-secondary border-default flex flex-wrap justify-between items-center gap-2 shrink-0',
                                            resultToolbarsAtBottom
                                                ? 'order-2 border-t'
                                                : 'border-b',
                                        )}
                                    >
                                        <div className="flex items-center gap-2 @[480px]:gap-4 min-w-0">
                                            <span className="truncate whitespace-nowrap">
                                                <RowRangeLabel
                                                    pagination={activeTab.result.pagination}
                                                    rowCount={activeTab.result.rows.length}
                                                />
                                                {activeTab.result.columns.length > 0 && (
                                                    <span className="hidden @[400px]:inline text-muted">
                                                        {' · '}
                                                        {t('editor.columnsCount', {
                                                            count: activeTab.result.columns.length,
                                                        })}
                                                    </span>
                                                )}{' '}
                                                {activeTab.executionTime !== null && (
                                                    <span
                                                        className="hidden @[400px]:inline text-muted ml-2 font-mono"
                                                        title={
                                                            activeTab.result
                                                                ? (formatTimingTooltip(
                                                                      {
                                                                          serverTimeMs:
                                                                              activeTab.result
                                                                                  .server_time_ms,
                                                                          fetchTimeMs:
                                                                              activeTab.result
                                                                                  .fetch_time_ms,
                                                                          totalTimeMs:
                                                                              activeTab.executionTime,
                                                                      },
                                                                      timingLabels,
                                                                  ) ?? undefined)
                                                                : undefined
                                                        }
                                                    >
                                                        ({formatDuration(activeTab.executionTime)})
                                                    </span>
                                                )}
                                            </span>

                                            {!showNonGridResult && (
                                                <HiddenColumnsIndicator
                                                    columns={activeTab.result.columns}
                                                    hidden={activeHiddenColumns}
                                                    onChange={handleHiddenColumnsChange}
                                                />
                                            )}

                                            {activeTab.result.pagination?.has_more && (
                                                <span className="px-2 py-0.5 bg-accent-warning/15 text-accent-warning rounded text-[10px] font-semibold uppercase tracking-wide border border-accent-warning/50 whitespace-nowrap shrink-0">
                                                    {t('editor.autoPaginated')}
                                                </span>
                                            )}
                                        </div>

                                        {/* Shown for every grid result, not only table results, so
                                            a transposed tab can always switch back. */}
                                        {!showNonGridResult && (
                                            <button
                                                type="button"
                                                onClick={() =>
                                                    updateTab(activeTab.id, {
                                                        transposed: !activeTab.transposed,
                                                    })
                                                }
                                                aria-pressed={!!activeTab.transposed}
                                                aria-label={t('dataGrid.transpose')}
                                                title={
                                                    activeTab.transposed
                                                        ? t('dataGrid.untranspose')
                                                        : t('dataGrid.transpose')
                                                }
                                                className={`ml-auto flex items-center justify-center w-6 h-6 @max-[480px]:size-9 pointer-coarse:size-10 rounded shrink-0 transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus ${
                                                    activeTab.transposed
                                                        ? 'text-accent bg-accent-primary/15'
                                                        : 'text-secondary hover:text-primary hover:bg-surface-secondary'
                                                }`}
                                            >
                                                <TransposeIcon size={14} />
                                            </button>
                                        )}

                                        {resultViewEnabled && (
                                            <ResultViewToggle
                                                className={
                                                    showNonGridResult ? 'ml-auto' : undefined
                                                }
                                                views={resultViews}
                                                view={resultChart.view}
                                                onChange={resultChart.setView}
                                            />
                                        )}
                                        {canPinResult && (
                                            <PinResultButton
                                                replace={!!pinnedResult}
                                                label={
                                                    pinnedResult
                                                        ? t('editor.pinnedResult.replace')
                                                        : t('editor.pinnedResult.pin')
                                                }
                                                unavailable={pinUnavailableMessage}
                                                onPin={handlePinResult}
                                            />
                                        )}

                                        {/* Pagination Controls */}
                                        {(activeTab.result.pagination ||
                                            activeTab.pageSize === 0) && (
                                            <div className="flex max-w-full flex-wrap items-center gap-1 bg-surface-secondary rounded border border-strong shrink-0 @max-[480px]:[&_button]:min-h-9 @max-[480px]:[&_button]:min-w-8 pointer-coarse:[&_button]:min-h-10 pointer-coarse:[&_button]:min-w-9">
                                                <PageSizeSelector
                                                    value={
                                                        activeTab.result.pagination?.page_size ?? 0
                                                    }
                                                    defaultSize={
                                                        settings.resultPageSize &&
                                                        settings.resultPageSize > 0
                                                            ? settings.resultPageSize
                                                            : 100
                                                    }
                                                    disabled={!!activeTab.isLoading}
                                                    onChange={handlePageSizeChange}
                                                />
                                                {activeTab.result.pagination && (
                                                    <>
                                                        <button
                                                            disabled={
                                                                activeTab.result.pagination.page ===
                                                                    1 || activeTab.isLoading
                                                            }
                                                            onClick={() => runQuery(undefined, 1)}
                                                            className="p-1 hover:bg-surface-tertiary text-secondary hover:text-primary disabled:opacity-30 disabled:cursor-not-allowed border-l border-strong"
                                                            title={t('pagination.firstPage')}
                                                            aria-label={t('pagination.firstPage')}
                                                        >
                                                            <ChevronsLeft size={14} />
                                                        </button>
                                                        <button
                                                            disabled={
                                                                activeTab.result.pagination.page ===
                                                                    1 || activeTab.isLoading
                                                            }
                                                            onClick={() =>
                                                                runQuery(
                                                                    undefined,
                                                                    activeTab.result!.pagination!
                                                                        .page - 1,
                                                                )
                                                            }
                                                            className="p-1 hover:bg-surface-tertiary text-secondary hover:text-primary disabled:opacity-30 disabled:cursor-not-allowed border-l border-strong"
                                                            title={t('pagination.previousPage')}
                                                            aria-label={t(
                                                                'pagination.previousPage',
                                                            )}
                                                        >
                                                            <ChevronLeft size={14} />
                                                        </button>

                                                        <PageIndicator
                                                            page={activeTab.result.pagination.page}
                                                            totalPages={totalPageCount(
                                                                activeTab.result.pagination
                                                                    .total_rows,
                                                                activeTab.result.pagination
                                                                    .page_size,
                                                            )}
                                                            disabled={!!activeTab.isLoading}
                                                            onPageChange={(nextPage) =>
                                                                runQuery(undefined, nextPage)
                                                            }
                                                        />

                                                        {activeTab.result.pagination.total_rows ===
                                                        null ? (
                                                            <button
                                                                disabled={
                                                                    isCountLoading ||
                                                                    activeTab.isLoading
                                                                }
                                                                onClick={() => loadCount()}
                                                                className="p-1 hover:bg-surface-tertiary text-secondary hover:text-primary disabled:opacity-30 disabled:cursor-not-allowed border-l border-strong"
                                                                title={t('editor.loadRowCount')}
                                                            >
                                                                {isCountLoading ? (
                                                                    <Loader2
                                                                        size={14}
                                                                        className="animate-spin"
                                                                    />
                                                                ) : (
                                                                    <Hash size={14} />
                                                                )}
                                                            </button>
                                                        ) : (
                                                            <span className="hidden @[440px]:inline px-2 py-1 text-secondary text-xs font-medium border-l border-strong whitespace-nowrap">
                                                                {t('editor.rowCount', {
                                                                    total: activeTab.result.pagination.total_rows.toLocaleString(),
                                                                })}
                                                            </span>
                                                        )}

                                                        <button
                                                            disabled={
                                                                !activeTab.result.pagination
                                                                    .has_more || activeTab.isLoading
                                                            }
                                                            onClick={() =>
                                                                runQuery(
                                                                    undefined,
                                                                    activeTab.result!.pagination!
                                                                        .page + 1,
                                                                )
                                                            }
                                                            className="p-1 hover:bg-surface-tertiary text-secondary hover:text-primary disabled:opacity-30 disabled:cursor-not-allowed border-l border-strong"
                                                            title={t('pagination.nextPage')}
                                                            aria-label={t('pagination.nextPage')}
                                                        >
                                                            <ChevronRight size={14} />
                                                        </button>
                                                        <button
                                                            disabled={
                                                                activeTab.result.pagination
                                                                    .total_rows === null ||
                                                                activeTab.isLoading
                                                            }
                                                            onClick={() =>
                                                                runQuery(
                                                                    undefined,
                                                                    Math.ceil(
                                                                        activeTab.result!
                                                                            .pagination!
                                                                            .total_rows! /
                                                                            activeTab.result!
                                                                                .pagination!
                                                                                .page_size,
                                                                    ),
                                                                )
                                                            }
                                                            className="p-1 hover:bg-surface-tertiary text-secondary hover:text-primary disabled:opacity-30 disabled:cursor-not-allowed border-l border-strong"
                                                            title={t('pagination.lastPage')}
                                                            aria-label={t('pagination.lastPage')}
                                                        >
                                                            <ChevronsRight size={14} />
                                                        </button>
                                                    </>
                                                )}
                                            </div>
                                        )}
                                    </div>
                                )}

                                {/* Data Manipulation Toolbar (next to the header, on the grid's side) */}
                                {showDataToolbar && (
                                    <div
                                        className={clsx(
                                            '@container p-1 px-2 bg-elevated border-default flex items-center gap-2 flex-wrap',
                                            resultToolbarsAtBottom
                                                ? 'order-1 border-t'
                                                : 'border-b',
                                        )}
                                    >
                                        {gridEditsOutsideTransaction && (
                                            <span className="text-xs text-muted">
                                                {t('editor.transaction.gridReadOnly')}
                                            </span>
                                        )}
                                        {showRowTools &&
                                            !driverReadonly &&
                                            !gridEditsOutsideTransaction && (
                                                <div className="flex items-center gap-1">
                                                    <button
                                                        onClick={handleNewRow}
                                                        disabled={!!activeTab.materialized}
                                                        className="flex items-center justify-center w-7 h-7 text-secondary hover:text-accent-success hover:bg-surface-secondary rounded transition-colors disabled:opacity-30"
                                                        title={t('editor.newRow')}
                                                    >
                                                        <Plus size={16} />
                                                    </button>
                                                    <button
                                                        onClick={handleDeleteRows}
                                                        disabled={
                                                            !!activeTab.materialized ||
                                                            !activeTab.selectedRows ||
                                                            activeTab.selectedRows.length === 0
                                                        }
                                                        className="flex items-center justify-center w-7 h-7 text-secondary hover:text-accent-error hover:bg-surface-secondary rounded transition-colors disabled:opacity-30"
                                                        title={t('dataGrid.deleteRow')}
                                                    >
                                                        <Minus size={16} />
                                                    </button>
                                                </div>
                                            )}

                                        {showRowTools && (
                                            <div className="w-[1px] h-4 bg-surface-secondary mx-1"></div>
                                        )}

                                        {showRowTools && (
                                            <div className="flex items-center gap-1 text-secondary">
                                                <Copy size={13} className="shrink-0" />
                                                <Select
                                                    variant="inline"
                                                    value={copyFormat}
                                                    onChange={(value) =>
                                                        setCopyFormat(value as CopyFormat)
                                                    }
                                                    ariaLabel={t('settings.copyFormat')}
                                                    searchable={false}
                                                    options={COPY_FORMAT_OPTIONS}
                                                    labels={COPY_FORMAT_LABELS}
                                                    className="w-auto shrink-0"
                                                    triggerClassName="uppercase tracking-wide"
                                                />
                                                {copyFormat === 'csv' && (
                                                    <Select
                                                        variant="inline"
                                                        value={csvDelimiter}
                                                        onChange={setCsvDelimiter}
                                                        ariaLabel={t('settings.csvDelimiter')}
                                                        searchable={false}
                                                        options={CSV_DELIMITER_OPTIONS}
                                                        labels={{
                                                            ',': t('settings.delimiterComma'),
                                                            ';': t('settings.delimiterSemicolon'),
                                                            '\t': t('settings.delimiterTab'),
                                                            '|': t('settings.delimiterPipe'),
                                                        }}
                                                        className="w-auto shrink-0"
                                                        triggerClassName="tracking-wide"
                                                    />
                                                )}
                                                {(copyFormat === 'csv' ||
                                                    copyFormat === 'markdown') && (
                                                    <label
                                                        className="flex items-center gap-1 cursor-pointer select-none text-[11px] text-secondary hover:text-primary"
                                                        title={t('settings.csvIncludeHeaders')}
                                                    >
                                                        <input
                                                            type="checkbox"
                                                            checked={csvIncludeHeaders}
                                                            onChange={(e) =>
                                                                setCsvIncludeHeaders(
                                                                    e.target.checked,
                                                                )
                                                            }
                                                            className="w-3 h-3 cursor-pointer accent-accent-primary"
                                                        />
                                                        <span className="hidden @[440px]:inline font-medium tracking-wide whitespace-nowrap">
                                                            {t('settings.csvHeaders')}
                                                        </span>
                                                    </label>
                                                )}
                                            </div>
                                        )}

                                        {/* Separator */}
                                        {showRowTools && showPendingChangesBar && (
                                            <div className="w-[1px] h-4 bg-surface-secondary mx-1"></div>
                                        )}

                                        {showPendingChangesBar && (
                                            <div className="ml-auto flex max-w-full flex-wrap items-center my-1 bg-surface-secondary/30 border border-default rounded-xl @max-[480px]:[&_button]:min-h-10 pointer-coarse:[&_button]:min-h-11">
                                                {hasPendingChanges && (
                                                    <>
                                                        <label className="flex items-center gap-2 px-2.5 @[560px]:px-4 py-2 cursor-pointer select-none group hover:bg-surface-secondary transition-colors">
                                                            <input
                                                                type="checkbox"
                                                                checked={applyToAll}
                                                                onChange={(e) =>
                                                                    setApplyToAll(e.target.checked)
                                                                }
                                                                className="w-4 h-4 cursor-pointer accent-primary"
                                                            />
                                                            <span className="text-sm text-primary font-medium whitespace-nowrap">
                                                                {t('editor.applyToAll')}
                                                            </span>
                                                        </label>
                                                        <div className="w-px self-stretch bg-default"></div>
                                                        {!gridEditsOutsideTransaction && (
                                                            <>
                                                                <button
                                                                    onClick={handleSubmitChanges}
                                                                    disabled={
                                                                        !applyToAll &&
                                                                        !selectionHasPending
                                                                    }
                                                                    className="flex items-center gap-1.5 px-2.5 @[560px]:px-4 py-2 text-accent-success hover:bg-surface-secondary transition-colors text-sm font-medium disabled:opacity-40 disabled:hover:bg-transparent disabled:cursor-not-allowed cursor-pointer"
                                                                    aria-label={t(
                                                                        'editor.submitChanges',
                                                                    )}
                                                                    title={t(
                                                                        'editor.submitChanges',
                                                                    )}
                                                                >
                                                                    <Check size={15} />
                                                                    <span className="hidden @[480px]:inline">
                                                                        {t('editor.submit')}
                                                                    </span>
                                                                </button>
                                                                <div className="w-px self-stretch bg-default"></div>
                                                            </>
                                                        )}
                                                        <button
                                                            onClick={handleRollbackChanges}
                                                            disabled={
                                                                !applyToAll && !selectionHasPending
                                                            }
                                                            className="flex items-center gap-1.5 px-2.5 @[560px]:px-4 py-2 text-secondary hover:text-primary hover:bg-surface-secondary transition-colors text-sm font-medium disabled:opacity-40 disabled:hover:bg-transparent disabled:cursor-not-allowed cursor-pointer"
                                                            aria-label={t('editor.rollbackChanges')}
                                                            title={t('editor.rollbackChanges')}
                                                        >
                                                            <ArrowLeftToLine size={15} />
                                                            <span className="hidden @[480px]:inline">
                                                                {t('editor.rollback')}
                                                            </span>
                                                        </button>
                                                        <div className="w-px self-stretch bg-default"></div>
                                                    </>
                                                )}
                                                <button
                                                    onClick={handleUndoGrid}
                                                    disabled={!canUndoGrid(activeTab.gridHistory)}
                                                    className="flex items-center gap-1.5 px-2.5 @[560px]:px-4 py-2 text-secondary hover:text-primary hover:bg-surface-secondary transition-colors text-sm font-medium disabled:opacity-40 disabled:hover:bg-transparent disabled:cursor-not-allowed cursor-pointer"
                                                    title={t('editor.undoGridEdit')}
                                                >
                                                    <Undo2 size={15} />
                                                    <span className="hidden @[480px]:inline">
                                                        {t('editor.undo')}
                                                    </span>
                                                </button>
                                                <div className="w-px self-stretch bg-default"></div>
                                                <button
                                                    onClick={handleRedoGrid}
                                                    disabled={!canRedoGrid(activeTab.gridHistory)}
                                                    className="flex items-center gap-1.5 px-2.5 @[560px]:px-4 py-2 text-secondary hover:text-primary hover:bg-surface-secondary transition-colors text-sm font-medium disabled:opacity-40 disabled:hover:bg-transparent disabled:cursor-not-allowed cursor-pointer"
                                                    title={t('editor.redoGridEdit')}
                                                >
                                                    <Redo2 size={15} />
                                                    <span className="hidden @[480px]:inline">
                                                        {t('editor.redo')}
                                                    </span>
                                                </button>
                                                {hasPendingChanges && (
                                                    <>
                                                        <div className="w-px self-stretch bg-default"></div>
                                                        <span className="px-2.5 @[560px]:px-4 py-2 text-sm font-medium text-accent select-none hover:bg-surface-secondary transition-colors whitespace-nowrap">
                                                            {t('editor.pendingCount', {
                                                                count:
                                                                    Object.keys(
                                                                        activeTab.pendingChanges ||
                                                                            {},
                                                                    ).length +
                                                                    Object.keys(
                                                                        activeTab.pendingDeletions ||
                                                                            {},
                                                                    ).length +
                                                                    Object.keys(
                                                                        activeTab.pendingInsertions ||
                                                                            {},
                                                                    ).length,
                                                            })}
                                                        </span>
                                                    </>
                                                )}
                                            </div>
                                        )}
                                    </div>
                                )}

                                <div className="flex-1 min-h-0 overflow-hidden flex flex-col">
                                    {showResultMap && activeTab.result ? (
                                        <LazyResultMap
                                            result={activeTab.result}
                                            columns={resultChart.mapColumns}
                                            onColumnsChange={resultChart.setMapColumns}
                                            onShowRow={(rowIndex) => {
                                                resultChart.setView('grid');
                                                revealGridRow(rowIndex);
                                            }}
                                            onShowGrid={() => resultChart.setView('grid')}
                                            isRefreshing={!!activeTab.isLoading}
                                            tableName={activeTab.activeTable}
                                            connectionId={activeConnectionId}
                                        />
                                    ) : showResultChart && activeTab.result ? (
                                        <LazyResultChart
                                            result={activeTab.result}
                                            config={resultChart.config}
                                            onConfigChange={resultChart.setConfig}
                                            onShowGrid={() => resultChart.setView('grid')}
                                            isRefreshing={!!activeTab.isLoading}
                                            tableName={activeTab.activeTable}
                                            connectionId={activeConnectionId}
                                        />
                                    ) : showDocumentView && activeTab.result ? (
                                        <div className="flex-1 min-h-0 overflow-hidden">
                                            <DocumentView
                                                key={activeTab.id}
                                                columns={activeTab.result.columns}
                                                rows={activeTab.result.rows}
                                                keyColumns={rowIdentity?.columns}
                                                tableName={activeTab.activeTable}
                                                connectionId={activeConnectionId}
                                            />
                                        </div>
                                    ) : (
                                        <div className="flex-1 min-h-0 overflow-hidden">
                                            <OrderedDataGrid
                                                ref={dataGridCommandTargetRef}
                                                revealRowRequest={revealRow}
                                                onRevealRowHandled={clearRevealRow}
                                                key={`${activeTab.id}-${activeTab.sortClause || 'none'}-${activeTab.filterClause || 'none'}-${activeTab.type === 'table' ? 'table' : activeTab.result?.rows.length || 0}`}
                                                columns={gridColumnNames || []}
                                                data={activeTab.result?.rows || []}
                                                extendedJson={isDocumentDriver}
                                                tableName={activeTab.activeTable}
                                                columnLocks={joinColumnLocks}
                                                joinEdit={joinEditBinding ?? undefined}
                                                pkColumns={rowIdentity?.columns ?? null}
                                                isKeyless={rowIdentity?.isKeyless}
                                                autoIncrementColumns={
                                                    joinEdit
                                                        ? NO_COLUMNS
                                                        : activeTab.autoIncrementColumns
                                                }
                                                defaultValueColumns={
                                                    joinEdit
                                                        ? NO_COLUMNS
                                                        : activeTab.defaultValueColumns
                                                }
                                                nullableColumns={
                                                    joinEdit
                                                        ? joinEditNullableColumns
                                                        : activeTab.nullableColumns
                                                }
                                                columnMetadata={
                                                    joinEdit
                                                        ? joinEdit.columnMetadata
                                                        : activeTab.columnMetadata
                                                }
                                                foreignKeys={
                                                    joinEdit ? undefined : activeTab.foreignKeys
                                                }
                                                columnForeignKeys={columnForeignKeys}
                                                onForeignKeyNavigate={handleForeignKeyNavigate}
                                                onForeignKeyShowPanel={handleForeignKeyShowPanel}
                                                onForeignKeyHidePanel={() => setActiveFkQuery(null)}
                                                onFilterByValue={
                                                    activeTab.type === 'table'
                                                        ? handleFilterByValue
                                                        : undefined
                                                }
                                                onLoadColumnStats={
                                                    activeTab.type === 'table' && columnStatsSource
                                                        ? handleLoadColumnStats
                                                        : undefined
                                                }
                                                connectionId={activeConnectionId}
                                                schema={activeTabQuerySchema}
                                                database={activeTab.database}
                                                onRefresh={handleRefresh}
                                                onEditingChange={handleEditingChange}
                                                pendingChanges={activeTab.pendingChanges}
                                                pendingDeletions={activeTab.pendingDeletions}
                                                pendingInsertions={activeTab.pendingInsertions}
                                                onPendingChange={handlePendingChange}
                                                onPendingInsertionChange={
                                                    joinEdit
                                                        ? undefined
                                                        : handlePendingInsertionChange
                                                }
                                                onDiscardInsertion={
                                                    joinEdit ? undefined : handleDiscardInsertion
                                                }
                                                onRevertDeletion={
                                                    joinEdit ? undefined : handleRevertDeletion
                                                }
                                                onMarkForDeletion={
                                                    joinEdit ? undefined : handleMarkForDeletion
                                                }
                                                onMarkMultipleForDeletion={
                                                    joinEdit
                                                        ? undefined
                                                        : handleMarkMultipleForDeletion
                                                }
                                                onDuplicateRow={
                                                    joinEdit ? undefined : handleDuplicateRow
                                                }
                                                selectedRows={selectedRowIndices}
                                                onSelectionChange={handleSelectionChange}
                                                copyFormat={copyFormat}
                                                csvDelimiter={csvDelimiter}
                                                csvIncludeHeaders={csvIncludeHeaders}
                                                transposed={!!activeTab.transposed}
                                                conditionalFormatting={activeTab.type === 'table'}
                                                sortClause={activeTab.sortClause}
                                                onSort={
                                                    activeTab.type === 'table' &&
                                                    (activeTab.result?.rows.length ?? 0) > 0
                                                        ? handleSort
                                                        : undefined
                                                }
                                                readonly={
                                                    driverReadonly ||
                                                    !!activeTab.materialized ||
                                                    gridEditsOutsideTransaction
                                                }
                                                totalRows={activeTab.result?.pagination?.total_rows}
                                                hasMore={activeTab.result?.pagination?.has_more}
                                                onCopyAllRows={() =>
                                                    copyAllRows(fetchTabAllRows(activeTab.id))
                                                }
                                                initialScrollTop={scrollTopByTabIdRef.current.get(
                                                    activeTab.id,
                                                )}
                                                onScrollTopChange={handleScrollTopChange}
                                                scrollToNewInsertion={scrollToNewInsertion}
                                                onUndo={handleUndoGrid}
                                                onRedo={handleRedoGrid}
                                                canUndo={canUndoGrid(activeTab.gridHistory)}
                                                canRedo={canRedoGrid(activeTab.gridHistory)}
                                                onBeginBatchEdit={handleBeginBatchEdit}
                                                onEndBatchEdit={handleEndBatchEdit}
                                                hiddenColumns={activeHiddenColumns}
                                                onHiddenColumnsChange={handleHiddenColumnsChange}
                                                savedColumnWidths={
                                                    isTableTab && rememberTableLayout
                                                        ? activeTableLayout.layout?.columnWidths
                                                        : undefined
                                                }
                                                onColumnWidthChange={
                                                    isTableTab && rememberTableLayout
                                                        ? handleTableColumnWidthChange
                                                        : undefined
                                                }
                                                onColumnWidthsReset={
                                                    isTableTab && rememberTableLayout
                                                        ? handleTableColumnWidthsReset
                                                        : undefined
                                                }
                                                onResetLayout={
                                                    isTableTab ? handleResetTableLayout : undefined
                                                }
                                                layoutResetVersion={activeTabLayoutVersion}
                                                columnOrder={resultColumnOrder.order}
                                                onColumnOrderChange={resultColumnOrder.setOrder}
                                                dateTimeColumns={resultDateTimeColumns.dateTime}
                                                onDateTimeColumnsChange={
                                                    resultDateTimeColumns.setDateTime
                                                }
                                            />
                                        </div>
                                    )}
                                    {activeFkQuery && activeConnectionId && (
                                        <RelatedRecordsPanel
                                            activeFkQuery={activeFkQuery}
                                            connectionId={activeConnectionId}
                                            driver={activeDriver}
                                            capabilities={activeCapabilities}
                                            schema={activeTabResultSchema}
                                            database={
                                                activeTab?.database ??
                                                activeDatabaseName ??
                                                undefined
                                            }
                                            onClose={() => setActiveFkQuery(null)}
                                            onNavigateToTab={handleForeignKeyNavigate}
                                        />
                                    )}
                                </div>
                            </div>
                        ) : (
                            <div className="flex items-center justify-center h-full text-surface-tertiary text-sm">
                                {activeTab.type === 'table'
                                    ? t('editor.tableRunPrompt')
                                    : t('editor.executePrompt')}
                            </div>
                        )}
                    </div>
                </>
            ) : isPluginWorkspaceTab || isSessionsTab ? null : (
                // Show Results Button (when collapsed)
                <div className="h-10 bg-elevated border-t border-default flex items-center justify-end px-2">
                    <button
                        onClick={() => setIsResultsCollapsed(false)}
                        className="text-muted hover:text-secondary transition-colors p-1 hover:bg-surface-secondary rounded"
                        title="Show Results Panel"
                    >
                        <ChevronUp size={16} />
                    </button>
                </div>
            )}

            {activeTab.activeTable && (
                <NewRowModal
                    isOpen={showNewRowModal}
                    onClose={() => setShowNewRowModal(false)}
                    tableName={activeTab.activeTable}
                    onSaveSuccess={handleRefresh}
                />
            )}
            <QuerySelectionModal
                isOpen={isQuerySelectionModalOpen}
                queries={selectableQueries}
                onSelect={(q) => {
                    runQuery(q, 1);
                    setIsQuerySelectionModalOpen(false);
                }}
                onRunAll={(queries) => {
                    runMultipleQueries(queries);
                    setIsQuerySelectionModalOpen(false);
                }}
                onRunSelected={(queries) => {
                    runMultipleQueries(queries);
                    setIsQuerySelectionModalOpen(false);
                }}
                onClose={() => setIsQuerySelectionModalOpen(false)}
            />
            <ConfirmModal
                isOpen={!!dangerousQuery}
                confirmationId={dangerousQuery?.confirmationId}
                onClose={() => resolveDangerousQuery(false)}
                onConfirm={() => resolveDangerousQuery(true)}
                title={t(
                    dangerousQuery
                        ? DANGEROUS_QUERY_I18N[dangerousQuery.kind].title
                        : 'editor.dangerousQueryTitle',
                )}
                message={t(
                    dangerousQuery
                        ? DANGEROUS_QUERY_I18N[dangerousQuery.kind].message
                        : 'editor.dangerousQueryMessage',
                )}
                sql={dangerousQuery?.sql}
                confirmLabel={t('editor.dangerousQueryConfirm')}
                variant="danger"
                confirmDelaySeconds={settings.safetyConfirmationDelayEnabled ? 5 : undefined}
            />
            <TabSwitcherModal
                isOpen={tabSwitcher.isOpen}
                tabs={tabSwitcher.tabs}
                activeTabId={activeTabId}
                onSelect={tabSwitcher.select}
                onClose={(tabId) => handleCloseTab(tabId)}
                onDismiss={tabSwitcher.dismiss}
            />
            {saveQueryModal.isOpen && (
                <QueryModal
                    isOpen={saveQueryModal.isOpen}
                    onClose={() => setSaveQueryModal({...saveQueryModal, isOpen: false})}
                    initialSql={saveQueryModal.sql}
                    initialDatabase={resolveHistoryDatabase(
                        {database: activeTab?.database, schema: activeTab?.schema},
                        isMultiDb,
                        activeDatabaseName,
                        activeTabQuerySchema,
                    )}
                    databases={isMultiDb ? selectedDatabases : undefined}
                    onSave={async (name, sql, database) =>
                        await saveQuery(
                            name,
                            sql,
                            database ??
                                resolveHistoryDatabase(
                                    {database: activeTab?.database, schema: activeTab?.schema},
                                    isMultiDb,
                                    activeDatabaseName,
                                    activeTabQuerySchema,
                                ),
                        )
                    }
                    title={t('editor.saveQuery')}
                />
            )}
            {aiSelection && activeConnectionId && (
                <AiSqlEditPanel
                    key={aiSelection.id}
                    selection={aiSelection}
                    result={aiChartResult}
                    onShowChart={(config) => {
                        const chart = activeResultEntry ? entryChart : resultChart;
                        chart.setConfig(config);
                        chart.setView('chart');
                        showResultTabs.current?.();
                        setIsResultsCollapsed(false);
                    }}
                    docked={dockAiPanel}
                    connectionId={activeConnectionId}
                    database={aiEditDatabase}
                    schema={activeTabQuerySchema ?? undefined}
                    syntax={activeDialect}
                    onClose={() => setAiSelection(null)}
                />
            )}
            <AiQueryModal
                isOpen={isAiModalOpen}
                onClose={() => setIsAiModalOpen(false)}
                connectionId={activeConnectionId ?? undefined}
                schema={activeTabQuerySchema ?? undefined}
                database={activeTab?.database}
                initialPrompt={aiFixPrompt ?? undefined}
                onInsert={(q) => {
                    updateActiveTab({query: q});
                    // A fix is only inserted so the user can review it before running.
                    if (aiFixPrompt !== null) return;
                    // AI-generated SQL uses the same production-first safety pipeline.
                    void runQuery(q, 1);
                }}
            />
            <AiExplainModal
                isOpen={isAiExplainModalOpen}
                onClose={() => setIsAiExplainModalOpen(false)}
                query={activeTab.query}
            />
            <VisualExplainModal
                isOpen={isVisualExplainOpen}
                onClose={() => {
                    setIsVisualExplainOpen(false);
                    setVisualExplainQuery(null);
                }}
                query={visualExplainQuery ?? activeTab?.query ?? ''}
                connectionId={activeConnectionId ?? ''}
                schema={activeTabQuerySchema ?? undefined}
                database={activeTab?.database}
            />
            <ExplainSelectionModal
                isOpen={isExplainSelectionOpen}
                queries={explainSelectableQueries}
                onSelect={(q) => {
                    setIsExplainSelectionOpen(false);
                    openExplainForQuery(q);
                }}
                onClose={() => setIsExplainSelectionOpen(false)}
            />
            <GridEditConflictModal
                key={gridConflictState?.batchId ?? 0}
                batchId={gridConflictState?.batchId}
                isOpen={gridConflictState?.isOpen ?? false}
                conflicts={gridConflictState?.conflicts ?? []}
                savedCount={gridConflictState?.savedCount ?? 0}
                busy={gridConflictState?.busy ?? false}
                onClose={() => {
                    const state = gridConflictState;
                    setGridConflictState(null);
                    if (state && state.savedCount > 0) {
                        const targetTab = tabsRef.current.find(
                            (candidate) => candidate.id === state.tabId,
                        );
                        if (targetTab) {
                            runQuery(undefined, targetTab.page, targetTab.id, {
                                preservePendingChanges: {
                                    pendingChanges: targetTab.pendingChanges,
                                    pendingDeletions: targetTab.pendingDeletions,
                                    pendingInsertions: targetTab.pendingInsertions,
                                    pendingOriginalValues: targetTab.pendingOriginalValues,
                                },
                            });
                        }
                    }
                }}
                onResolve={handleResolveGridConflicts}
            />
            <DeleteImpactModal {...deleteImpactModalProps} />
            <DmlPreviewModal
                isOpen={isDmlPreviewOpen}
                onClose={() => {
                    dmlPreviewGenerationRef.current++;
                    setIsDmlPreviewOpen(false);
                    setDmlPreviewLoading(false);
                }}
                preview={dmlPreview}
                error={dmlPreviewError}
                loading={dmlPreviewLoading}
                onRunStatement={(sql) => {
                    setIsDmlPreviewOpen(false);
                    void runQuery(sql, 1, dmlPreviewTabId);
                }}
            />
            {tabContextMenu &&
                (() => {
                    const contextTab = tabs.find((t) => t.id === tabContextMenu.tabId);
                    const moveGap = (direction: 'left' | 'right') =>
                        contextTab
                            ? getAdjacentTabGap(
                                  tabs,
                                  contextTab.connectionId,
                                  contextTab.id,
                                  direction,
                              )
                            : null;
                    const leftGap = moveGap('left');
                    const rightGap = moveGap('right');
                    return (
                        <ContextMenu
                            x={tabContextMenu.x}
                            y={tabContextMenu.y}
                            onClose={() => setTabContextMenu(null)}
                            items={[
                                ...(contextTab?.type === 'console'
                                    ? [
                                          {
                                              label: t('editor.saveFile'),
                                              icon: Save,
                                              disabled: !canSaveSqlFile(contextTab),
                                              action: () => handleSaveSqlFile(contextTab),
                                          },
                                          {
                                              label: t('editor.saveFileAs'),
                                              icon: SaveAll,
                                              action: () => handleSaveSqlFile(contextTab, true),
                                          },
                                          {separator: true},
                                      ]
                                    : []),
                                ...(canRenameTab(contextTab)
                                    ? [
                                          {
                                              label: t('editor.renameTab'),
                                              icon: Pencil,
                                              action: () => startTabRename(tabContextMenu.tabId),
                                          },
                                      ]
                                    : []),
                                ...(![
                                    'console',
                                    'notebook',
                                    'query_builder',
                                    'users',
                                    'sessions',
                                    'plugin-workspace',
                                ].includes(contextTab?.type ?? '')
                                    ? [
                                          {
                                              label: t('editor.convertToConsole'),
                                              icon: FileCode,
                                              action: () =>
                                                  handleConvertToConsole(tabContextMenu.tabId),
                                          },
                                      ]
                                    : []),
                                ...(contextTab && canDuplicateTab(contextTab.type)
                                    ? [
                                          {
                                              label: t('editor.duplicateTab'),
                                              icon: Copy,
                                              action: () =>
                                                  handleDuplicateTab(tabContextMenu.tabId),
                                          },
                                      ]
                                    : []),
                                ...(contextTab
                                    ? [
                                          {
                                              label: contextTab.pinned
                                                  ? t('editor.unpinTab')
                                                  : t('editor.pinTab'),
                                              icon: contextTab.pinned ? PinOff : Pin,
                                              action: () =>
                                                  setTabPinned(contextTab.id, !contextTab.pinned),
                                          },
                                      ]
                                    : []),
                                {
                                    label: t('editor.reopenClosedTab'),
                                    icon: Undo2,
                                    disabled: !canReopenClosedTab,
                                    action: () => reopenClosedTab(),
                                },
                                {separator: true},
                                {
                                    label: t('editor.moveTabLeft'),
                                    icon: ArrowLeft,
                                    disabled: leftGap === null,
                                    action: () => {
                                        if (leftGap !== null)
                                            reorderTab(tabContextMenu.tabId, leftGap);
                                    },
                                },
                                {
                                    label: t('editor.moveTabRight'),
                                    icon: ArrowRight,
                                    disabled: rightGap === null,
                                    action: () => {
                                        if (rightGap !== null)
                                            reorderTab(tabContextMenu.tabId, rightGap);
                                    },
                                },
                                {separator: true},
                                {
                                    label: t('editor.closeTab'),
                                    icon: X,
                                    action: () => handleCloseTab(tabContextMenu.tabId),
                                },
                                {
                                    label: t('editor.closeOthers'),
                                    icon: XCircle,
                                    action: () => handleCloseOtherTabs(tabContextMenu.tabId),
                                },
                                {
                                    label: t('editor.closeRight'),
                                    icon: ArrowRightToLine,
                                    action: () => handleCloseTabsToRight(tabContextMenu.tabId),
                                },
                                {
                                    label: t('editor.closeLeft'),
                                    icon: ArrowLeftToLine,
                                    action: () => handleCloseTabsToLeft(tabContextMenu.tabId),
                                },
                                {
                                    label: t('editor.closeAll'),
                                    icon: Trash2,
                                    danger: true,
                                    action: handleCloseAllTabs,
                                },
                            ]}
                        />
                    );
                })()}
            <ConfirmModal
                isOpen={!!discardRequest}
                onClose={() => {
                    const request = discardRequest;
                    setDiscardRequest(null);
                    request?.cancel?.();
                }}
                title={t('editor.discardTableEditsTitle')}
                message={t('editor.discardTableEditsMessage')}
                confirmLabel={t('editor.discardTableEdits')}
                onConfirm={() => {
                    const request = discardRequest;
                    setDiscardRequest(null);
                    request?.proceed();
                }}
                variant="warning"
                initialFocus="cancel"
            />
            <ConfirmModal
                isOpen={hasPendingSqlFileClose}
                onClose={cancelPendingTabClosure}
                title={t('editor.unsavedSqlFileTitle')}
                message={t('editor.unsavedSqlFileMessage')}
                confirmLabel={t('editor.discardSqlFileChanges')}
                onConfirm={confirmPendingTabClosure}
                variant="warning"
            />
            <ErrorModal
                isOpen={errorModal.isOpen}
                onClose={() => setErrorModal({isOpen: false, message: ''})}
                message={errorModal.message}
            />
            <ExportProgressModal
                isOpen={exportState.isOpen}
                status={exportState.status}
                rowsProcessed={exportState.rowsProcessed}
                fileName={exportState.fileName}
                errorMessage={exportState.errorMessage}
                warningMessage={exportState.warningMessage}
                onCancel={exportState.cancellable ? cancelExport : undefined}
                onClose={closeExportModal}
            />
            <LinkedFileConflictModal
                isOpen={linkedConflict !== null && linkedConflictTab !== undefined}
                kind={linkedConflict?.kind ?? 'modified'}
                fileName={linkedConflictTab?.title ?? ''}
                busy={isResolvingLinkedConflict}
                onClose={() => setLinkedConflict(null)}
                onOverwrite={() => void resolveLinkedConflict('overwrite')}
                onReload={() => void resolveLinkedConflict('reload')}
                onSaveAs={() => {
                    const tab = linkedConflictTab;
                    setLinkedConflict(null);
                    if (tab) void handleSaveSqlFile(tab, true);
                }}
            />
            <QueryParamsModal
                isOpen={queryParamsModal.isOpen}
                onClose={() => {
                    // Closing it drops a run that was waiting for its values.
                    if (queryParamsModal.mode === 'run')
                        queryParamsModal.pendingRun?.onDeclined?.();
                    setQueryParamsModal((prev) => ({...prev, isOpen: false}));
                }}
                onSubmit={handleParamsSubmit}
                parameters={queryParamsModal.parameters}
                initialValues={
                    tabsRef.current.find((t) => t.id === queryParamsModal.pendingTabId)
                        ?.queryParams || {}
                }
                mode={queryParamsModal.mode}
            />
        </div>
    );
};
