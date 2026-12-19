import {SlotAnchor} from '@/components/ui/SlotAnchor';
import {useState, useEffect, useRef, useCallback, useMemo} from 'react';
import {clearAutocompleteCache} from '@/utils/autocomplete';
import {copyTextToClipboard} from '@/utils/clipboard';
import {useNavigate} from 'react-router-dom';
import {useTranslation} from 'react-i18next';
import {quoteIdentifier} from '@/utils/identifiers';
import {buildDropTableSql} from '@/utils/dropTable';
import {formatObjectNameForCopy, type ObjectNameCopyFormat} from '@/utils/objectNameCopy';
import {isPostgresDriver, triggerFunctionName} from '@/utils/triggerSql';
import {
    ArrowRightLeft,
    Database,
    Plus,
    FileCode,
    Play,
    Edit,
    Trash2,
    PanelLeftClose,
    Network,
    PlaySquare,
    Hash,
    FileText,
    NotebookPen,
    Copy,
    ClipboardList,
    Loader2,
    Download,
    Upload,
    ChevronDown,
    RefreshCw,
    AlertCircle,
    ChevronRight,
    Settings2,
    Check,
    CheckSquare,
    Square,
    Search,
    X,
    Star,
    FileInput,
    Layers,
    Clock,
    Clipboard,
    BookOpen,
    FolderTree,
    UsersRound,
    Activity,
    Folder,
    FolderOpen,
    FolderPlus,
    Pencil,
    FolderInput,
    Pin,
    PinOff,
    History,
    FileDown,
    FileUp,
    Sparkles,
    Type,
} from 'lucide-react';
import {bindPlatformConfirm} from '@/platform/dialogs';
import {saveSqlFile} from '@/utils/sqlFileTransfer';
import {toErrorMessage} from '@/utils/errors';
import {useAlert} from '@/hooks/useAlert';
import {useToast} from '@/hooks/useToast';
import {getSavedQueryCopyName} from '@/utils/savedQueryNames';
import {getSavedQueryExportFileName} from '@/utils/sqlFile';
import {formatSavedQueriesAsSql} from '@/utils/savedQueryExport';
import {useEscapeKey} from '@/hooks/useEscapeKey';
import {useSettings} from '@/hooks/useSettings';
import {useDatabase} from '@/hooks/useDatabase';
import {useEditor} from '@/hooks/useEditor';
import {useSavedQueries} from '@/hooks/useSavedQueries';
import {useQueryHistory} from '@/hooks/useQueryHistory';
import type {SavedQuery, SavedQueryFolder} from '@/contexts/SavedQueriesContext';
import {
    groupQueriesByFolder,
    getQueryFolderName,
    getFolderErrorMessage,
} from '@/utils/savedQueryFolders';
import type {QueryHistoryEntry} from '@/types/queryHistory';
import type {NotebookMetadata} from '@/types/notebook';
import {ContextMenu, type ContextMenuItem} from '@/components/ui/ContextMenu';
import {SchemaModal} from '@/components/modals/SchemaModal';
import {SchemaNotesModal} from '@/components/modals/SchemaNotesModal';
import {CreateTableModal} from '@/components/modals/CreateTableModal';
import {CreateContainerModal} from '@/components/modals/CreateContainerModal';
import {QueryModal} from '@/components/modals/QueryModal';
import {SavedQueryFolderModal} from '@/components/modals/SavedQueryFolderModal';
import {MoveSavedQueryModal} from '@/components/modals/MoveSavedQueryModal';
import {SavedQueryHistoryModal} from '@/components/modals/SavedQueryHistoryModal';
import {ModifyColumnModal} from '@/components/modals/ModifyColumnModal';
import {SchemaObjectDetailsModal} from '@/components/modals/SchemaObjectDetailsModal';
import type {SchemaObjectDetails} from '@/types/schemaObjectDetails';
import {CreateIndexModal} from '@/components/modals/CreateIndexModal';
import {CreateForeignKeyModal} from '@/components/modals/CreateForeignKeyModal';
import {GenerateSQLModal} from '@/components/modals/GenerateSQLModal';
import {GenerateTestRowsModal} from '@/components/modals/GenerateTestRowsModal';
import {DumpDatabaseModal} from '@/components/modals/DumpDatabaseModal';
import {ImportDatabaseModal} from '@/components/modals/ImportDatabaseModal';
import {TableTransferModal} from '@/components/modals/TableTransferModal';
import {useTableTransferCapabilities} from '@/hooks/useTableTransferCapabilities';
import {canTransferFrom} from '@/utils/tableRowTransfer';
import {ExportTableModal} from '@/components/modals/ExportTableModal';
import {ImportTableModal} from '@/components/modals/ImportTableModal';
import {ClipboardImportModal} from '@/components/modals/ClipboardImportModal';
import {ViewEditorModal} from '@/components/modals/ViewEditorModal';
import {TriggerEditorModal} from '@/components/modals/TriggerEditorModal';
import type {DatabaseSqlCapabilities} from '@/types/plugins';
import {databaseImportFilters} from '@/utils/databaseTransfers';
import {ConfirmModal} from '@/components/modals/ConfirmModal';
import {RunRoutineModal} from '@/components/modals/RunRoutineModal';
import {DebugRoutineModal} from '@/components/modals/DebugRoutineModal';
import {Accordion} from './sidebar/Accordion';
import {MetadataErrorIndicator} from './sidebar/MetadataErrorIndicator';
import {SidebarTableItem} from './sidebar/SidebarTableItem';
import {TableFilterInput} from './sidebar/TableFilterInput';
import {buildTableItemSelector} from '@/utils/sidebarTableItem';
import {fuzzyFilter} from '@/utils/fuzzy';
import {formatHistoryEntryDetails} from '@/utils/queryHistoryDetails';
import {SidebarViewItem} from './sidebar/SidebarViewItem';
import {SidebarRoutineItem} from './sidebar/SidebarRoutineItem';
import {SidebarRoutineGroupHeader} from './sidebar/SidebarRoutineGroupHeader';
import {SidebarSchemaItem} from './sidebar/SidebarSchemaItem';
import {SidebarDatabaseItem} from './sidebar/SidebarDatabaseItem';
import {SidebarNestedDatabaseItem} from './sidebar/SidebarNestedDatabaseItem';
import {SidebarTriggerItem} from './sidebar/SidebarTriggerItem';
import {QueryHistorySection} from './sidebar/QueryHistorySection';
import {SidebarPinnedGroup} from './sidebar/SidebarPinnedGroup';
import {useExplorerPins} from '@/hooks/useExplorerPins';
import {useTableDecorations} from '@/hooks/useTableDecorations';
import {resolvePins, type PinnedObject} from '@/utils/explorerPins';
import {NotebooksSection} from './sidebar/NotebooksSection';
import {LinkedFoldersSection} from './sidebar/LinkedFoldersSection';
import {
    buildOpenLinkedFileIndex,
    createLinkedFileTab,
    findOpenLinkedFileTab,
    getLinkedFolderErrorKey,
    readLinkedSqlFile,
} from '@/utils/linkedFolders';
import {
    renameNotebook,
    isNotebookDeleting,
    deleteNotebook,
    listNotebooks,
    NOTEBOOKS_CHANGED_EVENT,
} from '@/utils/notebookStore';
import {useConnectionLayoutContext} from '@/hooks/useConnectionLayoutContext';
import {useCopyFeedback} from '@/hooks/useCopyFeedback';
import {useDrivers} from '@/hooks/useDrivers';
import {useDatabaseObjectNavigation} from '@/hooks/useDatabaseObjectNavigation';
import {getConnectionAccent} from '@/utils/driverUI';
import type {TableColumn} from '@/types/schema';
import type {ContextMenuData} from '@/types/sidebar';
import type {TableTarget} from '@/types/databaseObjects';
import type {RoutineInfo, TriggerInfo} from '@/contexts/DatabaseContext';
import {groupRoutinesByType, routineLabel} from '@/utils/routines';
import {formatObjectCount} from '@/utils/schema';
import {groupByDate, formatHistoryTime} from '@/utils/dateGroups';
import {SqlHighlight} from '@/components/ui/SqlHighlight';
import {SqlMatchExcerpt} from '@/components/ui/SqlMatchExcerpt';
import {getSavedQueryExcerpt, matchesSavedQuery} from '@/utils/savedQuerySearch';
import {
    isMultiDatabaseCapable,
    isSchemaBasedMultiDb,
    usesMultiDatabaseLayout,
    reconcileDatabaseSelection,
    selectFlatMultiDbTabDatabase,
} from '@/utils/database';
import {
    supportsManageTables,
    supportsTableExport,
    supportsTableImport,
    supportsTransactionalBatch,
} from '@/utils/driverCapabilities';
import {
    appendCreatedName,
    selectionAfterCreate,
    supportsCreateDatabase,
    supportsCreateSchema,
} from '@/utils/createContainer';
import {newConsoleForDatabase} from '@/utils/newConsole';
import {openEditor} from '@/utils/editorNavigation';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {useSecondaryWindows} from '@/hooks/useSecondaryWindows';
import {usePlatformCapabilities} from '@/hooks/usePlatformCapabilities';
import {useRegisterTableTransferCommands} from '@/hooks/useTableTransferCommands';
import type {TableTransferCommands} from '@/utils/tableTransferCommands';
import type {ChosenInputFile} from '@/platform/capabilities';
import {
    DEFAULT_CREATE_TABLE_TARGET,
    getClipboardImportTarget,
    getCreateTableRefreshPlan,
    resolveCreateTableSchema,
    type CreateTableTarget,
} from '@/utils/createTable';

export type SidebarTab = 'structure' | 'favorites' | 'history' | 'notebooks' | 'sqlFiles';

interface ExplorerSidebarProps {
    sidebarWidth: number;
    startResize: (e: React.MouseEvent) => void;
    onCollapse: () => void;
    sidebarTab: SidebarTab;
    onSidebarTabChange: (tab: SidebarTab) => void;
}

export const ExplorerSidebar = ({
    sidebarWidth,
    startResize,
    onCollapse,
    sidebarTab,
    onSidebarTabChange,
}: ExplorerSidebarProps) => {
    const client = useTabularisClient();
    const platform = usePlatformCapabilities();
    const ask = bindPlatformConfirm(platform);
    const {openSchemaDiagram} = useSecondaryWindows();
    const {t} = useTranslation();
    const {settings} = useSettings();
    const {
        activeConnectionId,
        activeDriver,
        activeCapabilities,
        activeTable,
        setActiveTable,
        tables,
        views,
        routines,
        triggers,
        routineError,
        isLoadingTables,
        refreshTables,
        refreshViews,
        refreshRoutines,
        refreshTriggers,
        activeConnectionName,
        activeDatabaseName,
        schemas,
        isLoadingSchemas,
        schemaDataMap,
        activeSchema,
        loadSchemaData,
        refreshSchemaData,
        selectedSchemas,
        setSelectedSchemas,
        refreshSchemas,
        needsSchemaSelection,
        selectedDatabases,
        setSelectedDatabases,
        setDefaultDatabase,
        refreshDatabaseSelection,
        databaseDataMap,
        loadDatabaseData,
        refreshDatabaseData,
        nestedDatabaseDataMap,
        loadNestedSchemas,
        setSelectedSchemasForDatabase,
        loadNestedSchemaData,
        refreshNestedSchemaData,
        connectionDataMap,
        connections,
        connect,
    } = useDatabase();
    const {allDrivers} = useDrivers();
    const {tabs, activeTab, openNotebook, updateTab, closeTab, addTab, setActiveTabId} =
        useEditor();

    // Opens (or focuses) the users & privileges tab of the active connection.
    const openUserManagement = () => {
        if (!activeConnectionId) return;
        const existing = tabs.find(
            (tab) => tab.type === 'users' && tab.connectionId === activeConnectionId,
        );
        if (existing) {
            setActiveTabId(existing.id);
        } else {
            addTab({
                type: 'users',
                title: t('userManagement.tabTitle'),
                connectionId: activeConnectionId!,
            });
        }
    };

    const openServerSessions = () => {
        if (!activeConnectionId) return;
        const existing = tabs.find(
            (tab) => tab.type === 'sessions' && tab.connectionId === activeConnectionId,
        );
        if (existing) {
            setActiveTabId(existing.id);
        } else {
            addTab({
                type: 'sessions',
                title: t('serverSessions.tabTitle'),
                connectionId: activeConnectionId!,
            });
        }
    };

    // Accent color for a connection, matching the tinted editor tab bar / split
    // panel headers. Falls back to the driver manifest color.
    const accentForConnection = (connId: string) => {
        const conn = connections.find((c) => c.id === connId);
        const driverId = conn?.params.driver ?? connectionDataMap[connId]?.driver;
        return getConnectionAccent(
            conn,
            allDrivers.find((d) => d.id === driverId),
        );
    };

    const schemaLoadError =
        activeCapabilities?.schemas === true && schemas.length === 0 && activeConnectionId
            ? connectionDataMap[activeConnectionId]?.error
            : undefined;
    const {
        queries,
        folders,
        deleteQuery,
        updateQuery,
        saveQuery,
        createFolder,
        renameFolder,
        deleteFolder,
        moveQuery,
        getQueryVersions,
        restoreQueryVersion,
    } = useSavedQueries();
    const {
        entries: historyEntries,
        isLoading: isHistoryLoading,
        isPaused: isHistoryPaused,
        togglePaused: toggleHistoryPaused,
        deleteEntry: deleteHistoryEntry,
        clearHistory,
        recoveryNotice: historyRecoveryNotice,
        dismissRecoveryNotice: dismissHistoryRecoveryNotice,
    } = useQueryHistory();
    const {showAlert} = useAlert();
    const {showToast} = useToast();
    const {pinsFor, isPinned: isObjectPinned, togglePin} = useExplorerPins(activeConnectionId);
    const navigate = useNavigate();
    const objectNavigation = useDatabaseObjectNavigation(
        activeConnectionId,
        activeCapabilities ?? activeDriver,
    );
    const [schemaVersion, setSchemaVersion] = useState(0);
    // A bump says the schema changed: a key, an index or a column created or
    // dropped here, or DDL run from a SQL console (`schema-changed`, below).
    // Completion must not go on serving the columns and foreign keys it cached
    // before. Only a new version clears, not mounting and not the explorer
    // moving to another connection.
    const clearedSchemaVersion = useRef(schemaVersion);
    useEffect(() => {
        if (clearedSchemaVersion.current === schemaVersion) return;
        clearedSchemaVersion.current = schemaVersion;
        if (activeConnectionId) clearAutocompleteCache(activeConnectionId);
    }, [schemaVersion, activeConnectionId]);
    const sidebarBodyRef = useRef<HTMLDivElement>(null);
    const [schemaErrorExpanded, setSchemaErrorExpanded] = useState(false);
    const {copied: schemaErrorCopied, copy: copySchemaError} = useCopyFeedback(1500);

    const {splitView, isSplitVisible, explorerConnectionId, setExplorerConnectionId} =
        useConnectionLayoutContext();

    const [contextMenu, setContextMenu] = useState<{
        connectionId: string | null;
        x: number;
        y: number;
        type: string;
        id: string;
        label: string;
        data?: ContextMenuData;
    } | null>(null);
    const [objectDetails, setObjectDetails] = useState<SchemaObjectDetails | null>(null);
    const [schemaModal, setSchemaModal] = useState<TableTarget | null>(null);
    const [schemaNotesModal, setSchemaNotesModal] = useState<TableTarget | null>(null);
    const [runRoutineModal, setRunRoutineModal] = useState<{
        routine: RoutineInfo;
        schema?: string;
        database?: string;
    } | null>(null);
    const [routineDropConfirm, setRoutineDropConfirm] = useState<{
        name: string;
        routineType: string;
        schema?: string;
        database?: string;
        identityArgs?: string | null;
    } | null>(null);
    const [debugRoutine, setDebugRoutine] = useState<{
        routine: RoutineInfo;
        schema: string;
        database: string;
    } | null>(null);
    const [isCreateTableModalOpen, setIsCreateTableModalOpen] = useState(false);
    const [createContainer, setCreateContainer] = useState<
        {kind: 'database'} | {kind: 'schema'; database?: string; selected: string[]} | null
    >(null);
    const [createTableTarget, setCreateTableTarget] = useState<CreateTableTarget>(
        DEFAULT_CREATE_TABLE_TARGET,
    );
    const [isClipboardImportOpen, setIsClipboardImportOpen] = useState(false);
    // Schema of the table whose menu opened the import; undefined means the active schema.
    const [clipboardImportSchema, setClipboardImportSchema] = useState<string>();
    const [modifyColumnModal, setModifyColumnModal] = useState<{
        isOpen: boolean;
        tableName: string;
        column: TableColumn | null;
        schema?: string;
        database?: string;
    }>({isOpen: false, tableName: '', column: null});
    const [createIndexModal, setCreateIndexModal] = useState<{
        isOpen: boolean;
        tableName: string;
        schema?: string;
        database?: string;
    }>({isOpen: false, tableName: ''});
    const [createForeignKeyModal, setCreateForeignKeyModal] = useState<{
        isOpen: boolean;
        tableName: string;
        schema?: string;
        database?: string;
    }>({isOpen: false, tableName: ''});
    const [generateSQLModal, setGenerateSQLModal] = useState<TableTarget | null>(null);
    const setSidebarTab = onSidebarTabChange;
    const [historyToFavoriteSQL, setHistoryToFavoriteSQL] = useState<string | null>(null);
    const [historyToFavoriteDB, setHistoryToFavoriteDB] = useState<string | null>(null);
    const [historyDeleteConfirm, setHistoryDeleteConfirm] = useState<string | null>(null);
    const [historyClearConfirm, setHistoryClearConfirm] = useState(false);
    const [favoriteDeleteConfirm, setFavoriteDeleteConfirm] = useState<string | null>(null);
    const [folderModal, setFolderModal] = useState<{folder: SavedQueryFolder | null} | null>(null);
    const [folderDeleteConfirm, setFolderDeleteConfirm] = useState<SavedQueryFolder | null>(null);
    const [moveQueryTarget, setMoveQueryTarget] = useState<SavedQuery | null>(null);
    const [historyQueryTarget, setHistoryQueryTarget] = useState<SavedQuery | null>(null);
    const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(new Set());

    const exportSavedQueries = async (toExport: SavedQuery[], title: string) => {
        if (toExport.length === 0) return;
        try {
            const saved = await saveSqlFile(platform, client, {
                query: formatSavedQueriesAsSql(toExport, folders),
                title,
                saveAs: true,
                filters: [{name: t('editor.sqlFileFilter'), extensions: ['sql', 'psql', 'pgsql']}],
            });
            if (!saved) return;
            showToast(t('editor.sqlFileSaved'), {kind: 'success'});
        } catch (error) {
            showToast(`${t('common.error')}: ${toErrorMessage(error)}`, {kind: 'error'});
        }
    };
    const [tableFilter, setTableFilter] = useState('');
    const [favoritesFilter, setFavoritesFilter] = useState('');
    const [favoritesNamesOnly, setFavoritesNamesOnly] = useState(false);
    const [refreshingMatView, setRefreshingMatView] = useState<string | null>(null);
    const [selectedFavoriteId, setSelectedFavoriteId] = useState<string | null>(null);
    const [tablesOpen, setTablesOpen] = useState(true);
    const [viewsOpen, setViewsOpen] = useState(true);
    const [routinesOpen, setRoutinesOpen] = useState(false);
    const [triggersOpenFlat, setTriggersOpenFlat] = useState(false);
    const [triggerFilterFlat, setTriggerFilterFlat] = useState('');
    const [functionsOpen, setFunctionsOpen] = useState(true);
    const [proceduresOpen, setProceduresOpen] = useState(true);
    const [activeView, setActiveView] = useState<string | null>(null);
    const [queryModal, setQueryModal] = useState<{
        isOpen: boolean;
        query?: SavedQuery;
    }>({isOpen: false});
    const [dumpModal, setDumpModal] = useState<{database: string; schema?: string} | null>(null);
    const tableTransferCapabilities = useTableTransferCapabilities();
    const [transferModal, setTransferModal] = useState<{
        table: string;
        schema?: string;
        database?: string;
    } | null>(null);
    const [importModal, setImportModal] = useState<{
        inputFile: ChosenInputFile;
        database: string;
        schema?: string;
    } | null>(null);
    const [exportTableModal, setExportTableModal] = useState<{
        table: string;
        schema?: string;
        database?: string;
    } | null>(null);
    const [generateTestRowsModal, setGenerateTestRowsModal] = useState<{
        connectionId: string;
        table: string;
        schema?: string;
        database?: string;
    } | null>(null);
    useEffect(() => {
        setGenerateTestRowsModal((prev) =>
            prev && prev.connectionId !== activeConnectionId ? null : prev,
        );
    }, [activeConnectionId]);
    const [importTableModal, setImportTableModal] = useState<{
        inputFile: ChosenInputFile;
        database?: string;
        schema?: string;
        /** Picked from a database of the nested (schema-based multi-db) tree. */
        nested: boolean;
    } | null>(null);
    const [pendingImport, setPendingImport] = useState<{
        inputFile: ChosenInputFile;
        database: string;
        schema?: string;
    } | null>(null);
    const [isActionsDropdownOpen, setIsActionsDropdownOpen] = useState(false);
    const [isSchemaFilterOpen, setIsSchemaFilterOpen] = useState(false);
    const [pendingSchemaSelection, setPendingSchemaSelection] = useState<Set<string>>(new Set());
    const [dbFilter, setDbFilter] = useState('');
    const [isDbManagerOpen, setIsDbManagerOpen] = useState(false);
    const [pendingDbSelection, setPendingDbSelection] = useState<Set<string>>(new Set());
    const [allAvailableDatabases, setAllAvailableDatabases] = useState<string[]>([]);
    const [isLoadingAllDbs, setIsLoadingAllDbs] = useState(false);
    const closeActionsDropdown = useCallback(() => setIsActionsDropdownOpen(false), []);
    const closeSchemaFilter = useCallback(() => setIsSchemaFilterOpen(false), []);
    const closeDbManager = useCallback(() => setIsDbManagerOpen(false), []);
    useEscapeKey(isActionsDropdownOpen, closeActionsDropdown);
    useEscapeKey(isSchemaFilterOpen, closeSchemaFilter);
    useEscapeKey(isDbManagerOpen, closeDbManager);
    const [isRefreshingDbList, setIsRefreshingDbList] = useState(false);
    // Guards against toast spam on rapid repeated clicks: isRefreshingDbList only
    // blocks calls that overlap in flight, so several quick, individually-fast
    // round trips could each complete and each show their own toast. This adds
    // a short cooldown after a call finishes.
    const lastDbListRefreshAtRef = useRef(0);
    const [viewEditorModal, setViewEditorModal] = useState<{
        isOpen: boolean;
        viewName?: string;
        isNewView?: boolean;
        schema?: string;
        database?: string;
    }>({isOpen: false});

    const [triggerEditorModal, setTriggerEditorModal] = useState<{
        isOpen: boolean;
        triggerName?: string;
        tableName?: string;
        schema?: string;
        database?: string;
        isNewTrigger?: boolean;
    }>({isOpen: false});

    // E2E: expose a hook to open the trigger editor for an existing trigger
    // (tauri-wd can't trigger the right-click context menu).
    (window as unknown as Record<string, unknown>).__e2e_open_trigger_editor = (
        triggerName: string,
        tableName: string,
        schema?: string,
        database?: string,
    ) => {
        setTriggerEditorModal({
            isOpen: true,
            triggerName,
            tableName,
            schema,
            database,
            isNewTrigger: false,
        });
    };

    const groupedRoutines = routines
        ? groupRoutinesByType(routines)
        : {procedures: [], functions: []};

    const openCreateTableModal = (target: CreateTableTarget) => {
        setCreateTableTarget(target);
        setIsCreateTableModalOpen(true);
    };

    const refreshAfterCreateTable = async (target: CreateTableTarget) => {
        const refreshPlan = getCreateTableRefreshPlan(target);

        if (refreshPlan.scope === 'nested') {
            await refreshNestedSchemaData(refreshPlan.database, refreshPlan.schema);
        } else if (refreshPlan.scope === 'schema') {
            await refreshSchemaData(refreshPlan.schema);
        } else if (refreshPlan.scope === 'database') {
            await refreshDatabaseData(refreshPlan.schema);
        } else if (refreshTables) {
            await refreshTables();
        }
        setSchemaVersion((v) => v + 1);
    };

    const handleCreateContainerSuccess = async (name: string) => {
        if (!createContainer || !activeConnectionId) return;
        if (createContainer.kind === 'database') {
            const allDatabasesMode = connectionDataMap[activeConnectionId]?.allDatabasesMode;
            if (allDatabasesMode) {
                await refreshDatabaseSelection(activeConnectionId, {notifyWhenUnchanged: false});
            } else {
                setSelectedDatabases(appendCreatedName(selectedDatabases, name));
            }
            return;
        }

        // Empty `selected` is the first-connect picker — do not persist a singleton.
        const next = selectionAfterCreate(createContainer.selected, name);
        if (createContainer.database) {
            await loadNestedSchemas(createContainer.database, undefined, true);
            if (next) {
                await setSelectedSchemasForDatabase(createContainer.database, next);
            }
        } else {
            await refreshSchemas();
            if (next) {
                await setSelectedSchemas(next);
            } else {
                setPendingSchemaSelection((prev) => new Set(prev).add(name));
            }
        }
    };

    /**
     * Views and triggers share the same schema/database ambiguity as
     * create-table: a nested multi-db tab's modal carries a real `database`,
     * a flat (schema-less) multi-db tab's modal reuses the `schema` field to
     * carry a *database* name (see the `onCreateView`/`onCreateTable` pair a
     * few lines below each other at the SidebarDatabaseItem call sites), and
     * a genuinely schema-based single connection's modal has a real `schema`.
     * `activeCapabilities?.schemas` disambiguates the latter two, since each
     * is only ever reachable from the sidebar branch gated on that same flag.
     * Falls back to `fallback` (the modal's own top-level refresh) when
     * neither is set, matching each caller's pre-existing behavior.
     */
    const refreshObjectScope = (
        schema: string | undefined,
        database: string | undefined,
        fallback: () => void,
    ) => {
        if (database) {
            refreshNestedSchemaData(database, schema ?? 'public');
        } else if (schema && activeCapabilities?.schemas === true) {
            refreshSchemaData(schema);
        } else if (schema) {
            refreshDatabaseData(schema);
        } else {
            fallback();
        }
    };

    /** Table navigation goes through `objectNavigation`; this only opens consoles. */
    const runQuery = (
        sql: string,
        queryName?: string,
        preventAutoRun: boolean = false,
        schema?: string,
        database?: string,
    ) => {
        openEditor(navigate, {
            kind: 'console',
            initialQuery: sql,
            queryName,
            preventAutoRun,
            schema,
            database,
            targetConnectionId: activeConnectionId ?? undefined,
        });
    };

    // Notebook count for the tab badge — kept in sync with the active connection
    // and refreshed whenever notebooks change (save/rename/delete/import).
    const [notebookCount, setNotebookCount] = useState(0);
    useEffect(() => {
        if (!activeConnectionId) {
            setNotebookCount(0);
            return;
        }
        let cancelled = false;
        const refresh = () => {
            listNotebooks(activeConnectionId, client)
                .then((nbs) => {
                    if (!cancelled) setNotebookCount(nbs.length);
                })
                .catch(() => {
                    if (!cancelled) setNotebookCount(0);
                });
        };
        refresh();
        window.addEventListener(NOTEBOOKS_CHANGED_EVENT, refresh);
        return () => {
            cancelled = true;
            window.removeEventListener(NOTEBOOKS_CHANGED_EVENT, refresh);
        };
    }, [activeConnectionId, client]);

    // DDL run from a SQL console can add a column or index to a table that is
    // already expanded. The provider reloads the object lists on `schema-changed`;
    // bumping the version makes expanded tables re-read their columns, keys and
    // indexes as well (#1787). The sidebar can show several connections, so any
    // connection's change bumps it: the cost is one metadata re-read per DDL.
    useEffect(() => {
        const unlisten = client.subscribe('schema-changed', () => {
            setSchemaVersion((v) => v + 1);
        });
        return () => {
            unlisten.then((fn) => fn());
        };
    }, [client]);

    // The Notebooks section only lists the active connection's notebooks, so all
    // actions stay within activeConnectionId.
    const handleOpenNotebook = (nb: NotebookMetadata) => {
        if (!activeConnectionId || isNotebookDeleting(nb.id)) return;
        openNotebook(activeConnectionId, nb.id, nb.title);
        navigate('/editor');
    };

    // A linked file already open (same canonical path) is focused, never re-read
    // over its tab, so unsaved edits survive a second click.
    const handleOpenLinkedFile = async (
        folderId: string,
        relativePath: string,
        location?: {lineNumber: number; columnNumber: number},
    ) => {
        if (!activeConnectionId) {
            showAlert(t('linkedFolders.needsConnection'), {kind: 'info'});
            return;
        }
        try {
            const file = await readLinkedSqlFile(client, folderId, relativePath);
            const existing = findOpenLinkedFileTab(tabs, file.path);
            if (existing) {
                setActiveTabId(existing.id);
                if (location) {
                    updateTab(existing.id, {pendingLocation: location});
                }
            } else {
                addTab({
                    ...createLinkedFileTab(folderId, relativePath, file),
                    ...(location ? {pendingLocation: location} : {}),
                });
            }
            navigate('/editor');
        } catch (error) {
            const key = getLinkedFolderErrorKey(error);
            showAlert(`${t('editor.openSqlFileError')}: ${key ? t(key) : String(error)}`, {
                title: t('common.error'),
                kind: 'error',
            });
        }
    };

    const handleRenameNotebook = async (notebookId: string, title: string) => {
        if (!activeConnectionId || isNotebookDeleting(notebookId)) return;
        await renameNotebook(notebookId, activeConnectionId, title, client);
        const open = tabs.find((tb) => tb.notebookId === notebookId);
        if (open) updateTab(open.id, {title});
    };

    const handleDeleteNotebook = async (notebookId: string) => {
        if (!activeConnectionId) return;
        await deleteNotebook(notebookId, activeConnectionId, client);
        const open = tabs.find((tb) => tb.notebookId === notebookId);
        if (open) closeTab(open.id);
    };

    useEffect(() => {
        const handler = () => {
            if (activeConnectionId && activeCapabilities?.no_connection_required !== true) {
                setClipboardImportSchema(undefined);
                setIsClipboardImportOpen(true);
            }
        };
        window.addEventListener('tabularis:paste-import', handler);
        return () => window.removeEventListener('tabularis:paste-import', handler);
    }, [activeConnectionId, activeCapabilities]);

    // Focus the first visible "Filter tables…" input (flat / per-schema / per-db
    // layouts) when the focus_table_filter shortcut fires.
    useEffect(() => {
        const handler = () => {
            const input =
                sidebarBodyRef.current?.querySelector<HTMLInputElement>('[data-table-filter]');
            input?.focus();
            input?.select();
        };
        window.addEventListener('tabularis:focus-table-filter', handler);
        return () => window.removeEventListener('tabularis:focus-table-filter', handler);
    }, []);

    const handleTableClick = (tableName: string, schema?: string) => {
        setActiveTable(tableName, schema);
    };

    const handleOpenTable = (tableName: string, schema?: string) => {
        if (schema) {
            setActiveTable(tableName, schema);
        }
        objectNavigation?.open(tableName, schema);
    };

    const handleViewClick = (viewName: string) => {
        setActiveView(viewName);
    };

    const handleOpenView = (viewName: string, schema?: string, materialized = false) => {
        objectNavigation?.open(viewName, schema, {materialized});
    };

    const createViewDefinitionContextItems = useCallback(
        (
            viewName: string,
            schema?: string,
            materialized = false,
            database?: string,
        ): ContextMenuItem[] => {
            const supported = materialized
                ? activeCapabilities?.materialized_views === true
                : activeCapabilities?.views !== false;
            if (!supported || !activeConnectionId) {
                return [];
            }

            const failPrefix = materialized
                ? t('views.failGetDefinition')
                : t('sidebar.failGetViewDefinition');

            const fetchDefinition = () =>
                client.call(
                    materialized ? 'get_materialized_view_definition' : 'get_view_definition',
                    {
                        connectionId: activeConnectionId!,
                        viewName,
                        ...(schema ? {schema} : {}),
                        ...(database ? {database} : {}),
                    },
                );

            return [
                {
                    label: t('sidebar.showDefinition'),
                    icon: FileText,
                    action: async () => {
                        try {
                            const definition = await fetchDefinition();
                            objectNavigation?.openDefinition(
                                definition,
                                `${viewName} Definition`,
                                schema,
                                true,
                            );
                        } catch (e) {
                            console.error(e);
                            showAlert(failPrefix + String(e), {kind: 'error'});
                        }
                    },
                },
                {
                    label: t('sidebar.copyDdl'),
                    icon: Copy,
                    action: async () => {
                        try {
                            const definition = await fetchDefinition();
                            await copyTextToClipboard(definition);
                            showAlert(t('common.copied'), {kind: 'info'});
                        } catch (e) {
                            console.error(e);
                            showAlert(failPrefix + String(e), {kind: 'error'});
                        }
                    },
                },
            ];
        },
        [client, activeCapabilities, activeConnectionId, objectNavigation, showAlert, t],
    );

    const createCopyNameItem = (name: string, schema?: string): ContextMenuItem => {
        const copyName = (format: ObjectNameCopyFormat) => async () => {
            try {
                await copyTextToClipboard(
                    formatObjectNameForCopy(
                        name,
                        format,
                        activeCapabilities ?? activeDriver,
                        schema,
                    ),
                );
                showAlert(t('common.copied'), {kind: 'info'});
            } catch (error) {
                console.error('Failed to copy object name:', error);
                showAlert(t('common.error'), {kind: 'error'});
            }
        };

        return {
            label: t('sidebar.copyName'),
            icon: Copy,
            submenu: [
                {label: t('sidebar.plainName'), action: copyName('name')},
                {label: t('sidebar.quotedName'), action: copyName('quoted')},
                ...(schema
                    ? [{label: t('sidebar.qualifiedName'), action: copyName('qualified')}]
                    : []),
            ],
        };
    };

    // Multi-database: open table/view without qualified prefix — backend uses USE <db> for isolation
    const handleOpenDatabaseTable = (tableName: string, database?: string) => {
        if (database) setActiveTable(tableName, database);
        objectNavigation?.open(tableName, database, {
            qualifySchema: false,
            title: database ? `${tableName} (${database})` : tableName,
        });
    };

    const handleOpenDatabaseView = (viewName: string, database?: string) => {
        objectNavigation?.open(viewName, database, {
            qualifySchema: false,
            title: database ? `${viewName} (${database})` : viewName,
        });
    };

    // Nested (schema-based multi-db, e.g. Postgres browsing several databases
    // on one connection): unlike the flat multi-db case above, both a real
    // schema AND a database are needed, so the object is qualified by schema
    // as usual and the pool is separately routed by `database`.
    const handleOpenNestedTable = (tableName: string, schema: string, database: string) => {
        setActiveTable(tableName, schema);
        objectNavigation?.open(
            tableName,
            schema,
            {title: `${tableName} (${database}.${schema})`},
            database,
        );
    };

    // E2E: expose a hook to open a nested-database table directly (tauri-wd
    // can't trigger React's onDoubleClick via dispatchEvent in WKWebView).
    (window as unknown as Record<string, unknown>).__e2e_openTable = (
        tableName: string,
        schema: string,
        database: string,
    ) => {
        handleOpenNestedTable(tableName, schema, database);
        return true;
    };

    const handleOpenNestedView = (
        viewName: string,
        schema: string,
        database: string,
        materialized = false,
    ) => {
        objectNavigation?.open(
            viewName,
            schema,
            {materialized, title: `${viewName} (${database}.${schema})`},
            database,
        );
    };

    // Shared by the single-schema tree and the nested multi-db tree (via
    // SidebarSchemaItem, which passes its own `database` prop straight
    // through — undefined for a plain single-database connection). The
    // nested tree otherwise has no way to open an ad-hoc console against a
    // database with no existing table/routine to anchor a context-menu
    // action on (#822 follow-up) — the flat schema-less multi-db path
    // already gets this via the console's own database-selector dropdown,
    // which is deliberately hidden for a schema-based driver like Postgres.
    const handleNewSchemaConsole = (schema: string, database?: string) => {
        runQuery('', database ? `${database}.${schema}` : schema, true, schema, database);
    };

    // The nested tree's own per-database action (unlike the header button it
    // replaces — see isNestedMultiDb — this always has the right database and
    // schema, since both come from the specific row the user clicked, not
    // top-level connection state that a nested connection never populates).
    const handleViewNestedERDiagram = async (database: string, schema?: string) => {
        try {
            await openSchemaDiagram({
                connectionId: activeConnectionId || '',
                connectionName: activeConnectionName || 'Unknown',
                databaseName: database,
                ...(schema ? {schema} : {}),
                database,
            });
        } catch (e) {
            console.error('Failed to open ER Diagram window:', e);
        }
    };

    const handleNestedRoutineDoubleClick = (
        routine: RoutineInfo,
        schema: string,
        database: string,
    ) => {
        objectNavigation?.openRoutineDefinition(routine, schema, database);
    };

    const handleNestedTriggerDoubleClick = (
        trigger: TriggerInfo,
        schema: string,
        database: string,
    ) => {
        objectNavigation?.openTriggerDefinition(trigger, schema, database);
    };

    const handleRoutineDoubleClick = (routine: RoutineInfo, schema?: string) => {
        objectNavigation?.openRoutineDefinition(routine, schema);
    };

    const handleNewRoutine = async (routineType: string, schema?: string) => {
        const targetSchema = schema ?? activeSchema ?? undefined;
        try {
            const template = await client.call('get_routine_create_template', {
                connectionId: activeConnectionId!,
                routineType,
                ...(targetSchema ? {schema: targetSchema} : {}),
            });
            const tabName =
                routineType === 'FUNCTION' ? t('routines.newFunction') : t('routines.newProcedure');
            runQuery(template, tabName, true, targetSchema);
        } catch (e) {
            console.error(e);
            showAlert(t('routines.templateError') + String(e), {kind: 'error'});
        }
    };

    const handleDropRoutine = async () => {
        if (!routineDropConfirm) return;
        const {name, routineType, schema, database, identityArgs} = routineDropConfirm;
        setRoutineDropConfirm(null);
        try {
            await client.call('drop_routine', {
                connectionId: activeConnectionId!,
                routineName: name,
                routineType,
                ...(schema ? {schema} : {}),
                ...(database ? {database} : {}),
                // Named, this drops the overload that was clicked. Unnamed, the driver
                // refuses as soon as the name has more than one, which is what it used
                // to do for every overloaded routine (#893).
                ...(identityArgs != null ? {identityArgs} : {}),
            });
            showAlert(t('routines.dropSuccess', {name: routineLabel(name, identityArgs)}), {
                kind: 'info',
            });
            refreshObjectScope(schema, database, () => {
                if (refreshRoutines) refreshRoutines();
            });
        } catch (e) {
            console.error(e);
            showAlert(t('routines.dropError') + String(e), {kind: 'error'});
        }
    };

    const handleTriggerDoubleClick = (trigger: TriggerInfo, schema?: string) => {
        objectNavigation?.openTriggerDefinition(trigger, schema);
    };

    const schemaMenuDatabase = (data: ContextMenuData | undefined): string | undefined => {
        if (!data || !('database' in data) || typeof data.database !== 'string') return undefined;
        return data.database;
    };

    const currentDefaultSchema = (database?: string) =>
        database ? nestedDatabaseDataMap[database]?.activeSchema : activeSchema;

    const retargetActiveTab = (name: string, database?: string) => {
        // Split view can show another connection beside the active tab.
        if (!activeTab || activeTab.connectionId !== activeConnectionId) return;
        const adoptsDefault =
            activeTab.type === 'console' ||
            activeTab.type === 'notebook' ||
            activeTab.type === 'query_builder';
        if (!adoptsDefault) return;
        // The rows on the tab were read under its previous target. Drop them
        // with the pending edits so a later submit cannot write them there.
        const droppedGrid = {
            pendingChanges: undefined,
            pendingDeletions: undefined,
            pendingInsertions: undefined,
            result: undefined,
        };
        if (usesMultiDatabaseLayout(activeCapabilities, selectedDatabases)) {
            if (!selectedDatabases.includes(name)) return;
            updateTab(activeTab.id, {...selectFlatMultiDbTabDatabase(name), ...droppedGrid});
            return;
        }
        if (activeCapabilities?.schemas === true) {
            updateTab(activeTab.id, {
                ...(database ? {schema: name, database} : {schema: name}),
                ...droppedGrid,
            });
        }
    };

    const handleSetDefaultDatabase = (name: string | null, database?: string) => {
        setDefaultDatabase(name, database);
        if (name) retargetActiveTab(name, database);
    };

    const handleContextMenu = (
        e: React.MouseEvent,
        type: string,
        id: string,
        label: string,
        data?: ContextMenuData,
    ) => {
        e.preventDefault();
        setContextMenu({
            connectionId: activeConnectionId,
            x: e.clientX,
            y: e.clientY,
            type,
            id,
            label,
            data,
        });
    };

    // "+" on a schema's or database's Routines header; that schema becomes the routine's target.
    const openNewRoutineMenu =
        activeCapabilities?.routine_management === true
            ? (e: React.MouseEvent, schema: string) =>
                  handleContextMenu(e, 'routines-new', 'routines-new', t('routines.newRoutine'), {
                      schema,
                  })
            : undefined;

    const sqlCapabilitiesCacheRef = useRef<{
        connectionId: string;
        capabilities: DatabaseSqlCapabilities | null;
    } | null>(null);
    useEffect(() => {
        if (!activeConnectionId) {
            sqlCapabilitiesCacheRef.current = null;
            return;
        }
        const connectionId = activeConnectionId;
        let cancelled = false;
        void Promise.resolve()
            .then(() => client.call('get_database_sql_capabilities', {connectionId}))
            .then((capabilities) => {
                if (!cancelled) {
                    sqlCapabilitiesCacheRef.current = {connectionId, capabilities};
                }
            })
            .catch(() => {
                if (!cancelled) {
                    sqlCapabilitiesCacheRef.current = {connectionId, capabilities: null};
                }
            });
        return () => {
            cancelled = true;
        };
    }, [activeConnectionId, client]);

    const handleImportDatabase = async (database?: string, schema?: string) => {
        const cached =
            sqlCapabilitiesCacheRef.current?.connectionId === activeConnectionId
                ? sqlCapabilitiesCacheRef.current.capabilities
                : null;
        const inputFile = await platform.chooseInputFile({
            filters: databaseImportFilters(cached),
        });
        if (inputFile) {
            setPendingImport({
                inputFile,
                schema,
                database: database ?? activeDatabaseName ?? '',
            });
        }
    };

    // "Import table from SQL": the file is validated against this connection
    // before anything runs, so any .sql file can be picked here.
    const handleImportTable = async (database?: string, schema?: string, nested = false) => {
        const inputFile = await platform.chooseInputFile({
            filters: [{name: 'SQL File', extensions: ['sql']}],
        });
        if (inputFile) {
            setImportTableModal({inputFile, database, schema, nested});
        }
    };

    const isMultiDb = usesMultiDatabaseLayout(activeCapabilities, selectedDatabases);
    const canCreateDatabase = supportsCreateDatabase(activeCapabilities);
    const canCreateSchema = supportsCreateSchema(activeCapabilities);
    // The nested schema-based multi-db tree (Postgres) also has its own
    // per-database action icons (SidebarNestedDatabaseItem), same as the flat
    // multi-db case below — but the header actions dropdown's gate only ever
    // checked the flat case, so it stayed visible for a nested connection
    // too, using activeDatabaseName/activeSchema (the connection's top-level
    // fields, which a nested connection never populates) instead of whichever
    // database the user actually has open. Confirmed live: clicking "View ER
    // Diagram" there opened a diagram with no schema and no tables.
    const isNestedMultiDb = isSchemaBasedMultiDb(activeCapabilities, selectedDatabases);

    // Command palette entries (#709) for the selected sidebar node: export
    // the selected table, import into its database (and schema). The nested
    // multi-database tree keeps them in its own menus, since the selected
    // table there does not say which database it belongs to.
    const importTableRef = useRef(handleImportTable);
    importTableRef.current = handleImportTable;
    const tableTransferCommands = useMemo<TableTransferCommands>(() => {
        if (!activeConnectionId || isNestedMultiDb) return {};
        const database = isMultiDb ? (activeSchema ?? undefined) : activeDatabaseName || undefined;
        const schema = isMultiDb ? undefined : (activeSchema ?? undefined);
        if (isMultiDb && !database) return {};
        const target = [database, schema].filter(Boolean).join('.');
        return {
            exportTable:
                activeTable && supportsTableExport(activeCapabilities)
                    ? {
                          description: target ? `${target}.${activeTable}` : activeTable,
                          run: () => setExportTableModal({table: activeTable, schema, database}),
                      }
                    : undefined,
            importTable: supportsTableImport(activeCapabilities)
                ? {
                      description: target || undefined,
                      run: () => {
                          void importTableRef.current(database, schema);
                      },
                  }
                : undefined,
        };
    }, [
        activeCapabilities,
        activeConnectionId,
        activeDatabaseName,
        activeSchema,
        activeTable,
        isMultiDb,
        isNestedMultiDb,
    ]);
    useRegisterTableTransferCommands(activeConnectionId, tableTransferCommands);

    useEffect(() => {
        if (!activeTable) return;
        const container = sidebarBodyRef.current;
        if (!container) return;

        const selector = buildTableItemSelector(activeTable, activeSchema);
        // The target database/schema may have just been expanded and its tables
        // loaded asynchronously, so the item might not be in the DOM on the first
        // tick. Retry across frames until it appears; without this an upward scroll
        // to a freshly expanded section silently does nothing.
        let frame = 0;
        let rafId = requestAnimationFrame(function tryScroll() {
            const el = container.querySelector<HTMLElement>(selector);
            if (el) {
                el.scrollIntoView({block: 'nearest', behavior: 'smooth'});
                return;
            }
            if (frame++ < 120) {
                rafId = requestAnimationFrame(tryScroll);
            }
        });
        return () => cancelAnimationFrame(rafId);
    }, [activeTable, activeSchema]);

    const flatTableDecorations = useTableDecorations({
        connectionId: activeConnectionId,
        driver: activeDriver,
        database: activeDatabaseName,
        schema: activeSchema,
        tables,
    });

    const renderFlatTable = (table: (typeof tables)[number]) => (
        <SidebarTableItem
            key={table.name}
            table={table}
            activeTable={activeTable}
            onTableClick={handleTableClick}
            onTableDoubleClick={handleOpenTable}
            onContextMenu={handleContextMenu}
            connectionId={activeConnectionId!}
            driver={activeDriver!}
            capabilities={activeCapabilities}
            canManage={supportsManageTables(activeCapabilities)}
            decoration={flatTableDecorations.get(table.name) ?? null}
            onAddColumn={(t_name) =>
                setModifyColumnModal({
                    isOpen: true,
                    tableName: t_name,
                    column: null,
                })
            }
            onEditColumn={(t_name, c) =>
                setModifyColumnModal({
                    isOpen: true,
                    tableName: t_name,
                    column: c,
                })
            }
            onAddIndex={(t_name) =>
                setCreateIndexModal({
                    isOpen: true,
                    tableName: t_name,
                })
            }
            onDropIndex={async (t_name, name) => {
                if (
                    await ask(t('sidebar.deleteIndexConfirm', {name}), {
                        title: t('sidebar.deleteIndex'),
                        kind: 'warning',
                    })
                ) {
                    try {
                        await client.call('drop_index_action', {
                            connectionId: activeConnectionId!,
                            table: t_name,
                            indexName: name,
                        });
                        setSchemaVersion((v) => v + 1);
                    } catch (e) {
                        showAlert(t('sidebar.failDeleteIndex') + toErrorMessage(e), {
                            title: t('common.error'),
                            kind: 'error',
                        });
                    }
                }
            }}
            onAddForeignKey={(t_name) =>
                setCreateForeignKeyModal({
                    isOpen: true,
                    tableName: t_name,
                })
            }
            onDropForeignKey={async (t_name, name) => {
                if (
                    await ask(t('sidebar.deleteFkConfirm', {name}), {
                        title: t('sidebar.deleteFk'),
                        kind: 'warning',
                    })
                ) {
                    try {
                        await client.call('drop_foreign_key_action', {
                            connectionId: activeConnectionId!,
                            table: t_name,
                            fkName: name,
                        });
                        setSchemaVersion((v) => v + 1);
                    } catch (e) {
                        showAlert(toErrorMessage(e), {
                            title: t('common.error'),
                            kind: 'error',
                        });
                    }
                }
            }}
            schemaVersion={schemaVersion}
        />
    );

    const renderFlatView = (view: (typeof views)[number]) => (
        <SidebarViewItem
            key={view.name}
            view={view}
            activeView={activeView}
            onViewClick={handleViewClick}
            onViewDoubleClick={handleOpenView}
            onContextMenu={handleContextMenu}
            connectionId={activeConnectionId!}
            driver={activeDriver!}
            capabilities={activeCapabilities}
        />
    );

    // Flat layout (#1306): its items pass neither a schema nor a database, so its pins
    // use that scope too. The same items render in the Pinned group and in their lists.
    const renderFlatPinnedGroup = () => {
        const byName = (object: {name: string}) => object.name;
        const pinned = pinsFor(undefined, undefined);
        const pinnedTables = resolvePins(
            pinned,
            'table',
            fuzzyFilter(tables, tableFilter, byName),
            byName,
        );
        const pinnedViews = resolvePins(
            pinned,
            'view',
            fuzzyFilter(views, tableFilter, byName),
            byName,
        );
        if (pinnedTables.length + pinnedViews.length === 0) return null;
        return (
            <SidebarPinnedGroup>
                {pinnedTables.map((table) => renderFlatTable(table))}
                {pinnedViews.map((view) => renderFlatView(view))}
            </SidebarPinnedGroup>
        );
    };

    const renderObjectMenuPlugins = () => {
        if (
            !activeConnectionId ||
            !activeDriver ||
            contextMenu?.connectionId !== activeConnectionId ||
            (contextMenu.type !== 'view' && contextMenu.type !== 'table')
        )
            return null;

        const target =
            contextMenu.data && 'tableName' in contextMenu.data ? contextMenu.data : null;
        // Flat multi-database trees pass the clicked database as the schema.
        // Nested trees supply both qualifiers. Never forward a local file path.
        const schema = target?.schema ?? activeSchema ?? null;
        const database =
            !activeCapabilities || activeCapabilities.file_based || activeCapabilities.folder_based
                ? null
                : (target?.database ?? (isMultiDb ? schema : activeDatabaseName)) || null;
        const context = {
            connectionId: activeConnectionId,
            driver: activeDriver,
            schema,
            database,
            objectName: contextMenu.id,
            onClose: () => setContextMenu(null),
        };
        const className = 'border-t border-default mt-1 pt-1';
        return contextMenu.type === 'view' ? (
            <SlotAnchor
                name="explorer.view.context-menu.items"
                context={{...context, objectType: 'view'}}
                className={className}
            />
        ) : (
            <SlotAnchor
                name="explorer.table.context-menu.items"
                context={{...context, objectType: 'table'}}
                className={className}
            />
        );
    };

    // Pin / Unpin in the table and view context menus, scoped like the item's own data.
    const pinMenuItem = (
        object: PinnedObject,
        database?: string | null,
        schema?: string | null,
    ) => {
        const pinned = isObjectPinned(object, database, schema);
        return {
            label: pinned ? t('sidebar.unpin') : t('sidebar.pin'),
            icon: pinned ? PinOff : Pin,
            disabled: !activeConnectionId,
            action: () => togglePin(object, database, schema),
        };
    };

    return (
        <>
            <aside
                className="bg-base border-r border-default flex flex-col relative shrink-0"
                style={{width: sidebarWidth}}
            >
                {/* Resize Handle */}
                {/* Mouse-only drag handle (no keyboard resize available), hidden from assistive tech. */}
                <div
                    aria-hidden="true"
                    onMouseDown={startResize}
                    className="absolute right-0 top-0 bottom-0 w-1 cursor-col-resize hover:bg-accent-primary/50 z-30 transition-colors"
                />

                {/* Tab switcher for split view */}
                {splitView && isSplitVisible && (
                    <div className="flex items-center gap-1 px-3 py-1.5 border-b border-default">
                        {splitView.connectionIds.map((connId) => {
                            const name = connectionDataMap[connId]?.connectionName ?? connId;
                            const isActive = explorerConnectionId === connId;
                            const accent = accentForConnection(connId);
                            return (
                                <button
                                    key={connId}
                                    onClick={() => setExplorerConnectionId(connId)}
                                    className="text-xs px-2 py-0.5 rounded border transition-colors"
                                    style={
                                        isActive
                                            ? {
                                                  backgroundColor: `${accent}33`,
                                                  borderColor: `${accent}66`,
                                                  color: accent,
                                              }
                                            : {
                                                  backgroundColor: `${accent}14`,
                                                  borderColor: 'transparent',
                                                  color: `${accent}80`,
                                              }
                                    }
                                >
                                    {name}
                                </button>
                            );
                        })}
                    </div>
                )}

                <div className="p-4 border-b border-default font-semibold text-sm text-primary flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                        <Database size={16} className="text-accent shrink-0" />
                        <div className="flex flex-col min-w-0">
                            <span>{t('sidebar.explorer')}</span>
                            {activeConnectionName && (
                                <span className="text-xs font-normal text-muted truncate">
                                    {activeConnectionName}
                                </span>
                            )}
                        </div>
                    </div>
                    <div className="flex items-center gap-1">
                        {/* Global actions — hidden in multi-database mode (actions move to each database node) and for API-based plugins */}
                        {!isMultiDb &&
                            !isNestedMultiDb &&
                            activeCapabilities?.no_connection_required !== true &&
                            (sidebarWidth < 200 ? (
                                <div className="relative">
                                    <button
                                        onClick={() =>
                                            setIsActionsDropdownOpen(!isActionsDropdownOpen)
                                        }
                                        className="text-muted hover:text-secondary transition-colors p-1 hover:bg-surface-secondary rounded"
                                        title={t('sidebar.actions')}
                                    >
                                        <ChevronDown size={16} />
                                    </button>
                                    {isActionsDropdownOpen && (
                                        <>
                                            <div
                                                role="presentation"
                                                className="fixed inset-0 z-40"
                                                onClick={closeActionsDropdown}
                                            />
                                            <div className="absolute left-0 top-8 bg-elevated border border-default rounded-lg shadow-lg z-40 py-1 min-w-[200px]">
                                                <button
                                                    onClick={() => {
                                                        handleImportDatabase();
                                                        setIsActionsDropdownOpen(false);
                                                    }}
                                                    className="w-full flex items-center gap-3 px-3 py-2 text-sm text-secondary hover:bg-surface-secondary hover:text-primary transition-colors text-left whitespace-nowrap"
                                                >
                                                    <Upload
                                                        size={16}
                                                        className="text-accent-success shrink-0"
                                                    />
                                                    <span>{t('dump.importDatabase')}</span>
                                                </button>
                                                {supportsTableImport(activeCapabilities) && (
                                                    <button
                                                        onClick={() => {
                                                            handleImportTable(
                                                                activeDatabaseName || undefined,
                                                                activeSchema ?? undefined,
                                                            );
                                                            setIsActionsDropdownOpen(false);
                                                        }}
                                                        className="w-full flex items-center gap-3 px-3 py-2 text-sm text-secondary hover:bg-surface-secondary hover:text-primary transition-colors text-left whitespace-nowrap"
                                                    >
                                                        <FileUp
                                                            size={16}
                                                            className="text-accent-success shrink-0"
                                                        />
                                                        <span>{t('tableTransfer.importMenu')}</span>
                                                    </button>
                                                )}
                                                <button
                                                    onClick={() => {
                                                        setDumpModal({
                                                            database: activeDatabaseName ?? '',
                                                        });
                                                        setIsActionsDropdownOpen(false);
                                                    }}
                                                    className="w-full flex items-center gap-3 px-3 py-2 text-sm text-secondary hover:bg-surface-secondary hover:text-primary transition-colors text-left whitespace-nowrap"
                                                >
                                                    <Download
                                                        size={16}
                                                        className="text-accent shrink-0"
                                                    />
                                                    <span>{t('dump.dumpDatabase')}</span>
                                                </button>
                                                <button
                                                    onClick={async () => {
                                                        try {
                                                            await openSchemaDiagram({
                                                                connectionId:
                                                                    activeConnectionId || '',
                                                                connectionName:
                                                                    activeConnectionName ||
                                                                    'Unknown',
                                                                databaseName:
                                                                    activeDatabaseName || 'Unknown',
                                                                ...(activeSchema
                                                                    ? {schema: activeSchema}
                                                                    : {}),
                                                            });
                                                        } catch (e) {
                                                            console.error(
                                                                'Failed to open ER Diagram window:',
                                                                e,
                                                            );
                                                        }
                                                        setIsActionsDropdownOpen(false);
                                                    }}
                                                    className="w-full flex items-center gap-3 px-3 py-2 text-sm text-secondary hover:bg-surface-secondary hover:text-primary transition-colors text-left whitespace-nowrap"
                                                >
                                                    <Network
                                                        size={16}
                                                        className="rotate-90 text-accent-warning shrink-0"
                                                    />
                                                    <span>View Schema Diagram</span>
                                                </button>
                                                {activeCapabilities?.user_management === true && (
                                                    <button
                                                        onClick={() => {
                                                            openUserManagement();
                                                            setIsActionsDropdownOpen(false);
                                                        }}
                                                        className="w-full flex items-center gap-3 px-3 py-2 text-sm text-secondary hover:bg-surface-secondary hover:text-primary transition-colors text-left whitespace-nowrap"
                                                    >
                                                        <UsersRound
                                                            size={16}
                                                            className="text-accent-success shrink-0"
                                                        />
                                                        <span>{t('userManagement.tabTitle')}</span>
                                                    </button>
                                                )}
                                                {activeCapabilities?.server_sessions === true && (
                                                    <button
                                                        type="button"
                                                        onClick={() => {
                                                            openServerSessions();
                                                            setIsActionsDropdownOpen(false);
                                                        }}
                                                        className="w-full flex items-center gap-3 px-3 py-2 text-sm text-secondary hover:bg-surface-secondary hover:text-primary transition-colors text-left whitespace-nowrap focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                                                    >
                                                        <Activity
                                                            size={16}
                                                            className="text-accent shrink-0"
                                                        />
                                                        <span>{t('serverSessions.tabTitle')}</span>
                                                    </button>
                                                )}
                                            </div>
                                        </>
                                    )}
                                </div>
                            ) : (
                                <>
                                    <button
                                        onClick={() => handleImportDatabase()}
                                        className="text-muted hover:text-accent-success transition-colors p-1 hover:bg-surface-secondary rounded"
                                        title={t('dump.importDatabase')}
                                    >
                                        <Upload size={16} />
                                    </button>
                                    {supportsTableImport(activeCapabilities) && (
                                        <button
                                            onClick={() =>
                                                handleImportTable(
                                                    activeDatabaseName || undefined,
                                                    activeSchema ?? undefined,
                                                )
                                            }
                                            className="text-muted hover:text-accent-success transition-colors p-1 hover:bg-surface-secondary rounded"
                                            title={t('tableTransfer.importMenu')}
                                            aria-label={t('tableTransfer.importMenu')}
                                        >
                                            <FileUp size={16} />
                                        </button>
                                    )}
                                    <button
                                        onClick={() =>
                                            setDumpModal({database: activeDatabaseName ?? ''})
                                        }
                                        className="text-muted hover:text-accent transition-colors p-1 hover:bg-surface-secondary rounded"
                                        title={t('dump.dumpDatabase')}
                                    >
                                        <Download size={16} />
                                    </button>
                                    <button
                                        onClick={async () => {
                                            try {
                                                await openSchemaDiagram({
                                                    connectionId: activeConnectionId || '',
                                                    connectionName:
                                                        activeConnectionName || 'Unknown',
                                                    databaseName: activeDatabaseName || 'Unknown',
                                                    ...(activeSchema ? {schema: activeSchema} : {}),
                                                });
                                            } catch (e) {
                                                console.error(
                                                    'Failed to open ER Diagram window:',
                                                    e,
                                                );
                                            }
                                        }}
                                        className="text-muted hover:text-accent-warning transition-colors p-1 hover:bg-surface-secondary rounded"
                                        title="View Schema Diagram"
                                    >
                                        <Network size={16} className="rotate-90" />
                                    </button>
                                    {activeCapabilities?.user_management === true && (
                                        <button
                                            onClick={openUserManagement}
                                            className="text-muted hover:text-accent-success transition-colors p-1 hover:bg-surface-secondary rounded"
                                            title={t('userManagement.tabTitle')}
                                        >
                                            <UsersRound size={16} />
                                        </button>
                                    )}
                                    {activeCapabilities?.server_sessions === true && (
                                        <button
                                            type="button"
                                            onClick={openServerSessions}
                                            className="text-muted hover:text-accent transition-colors p-1 hover:bg-surface-secondary rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                                            title={t('serverSessions.tabTitle')}
                                            aria-label={t('serverSessions.tabTitle')}
                                        >
                                            <Activity size={16} />
                                        </button>
                                    )}
                                </>
                            ))}
                        {/* User management is server-level, so unlike the per-database
                actions above it stays available in multi-database mode. */}
                        {isMultiDb && activeCapabilities?.user_management === true && (
                            <button
                                onClick={openUserManagement}
                                className="text-muted hover:text-accent-success transition-colors p-1 hover:bg-surface-secondary rounded"
                                title={t('userManagement.tabTitle')}
                            >
                                <UsersRound size={16} />
                            </button>
                        )}
                        {(isMultiDb || isNestedMultiDb) &&
                            activeCapabilities?.server_sessions === true && (
                                <button
                                    type="button"
                                    onClick={openServerSessions}
                                    className="text-muted hover:text-accent transition-colors p-1 hover:bg-surface-secondary rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                                    title={t('serverSessions.tabTitle')}
                                    aria-label={t('serverSessions.tabTitle')}
                                >
                                    <Activity size={16} />
                                </button>
                            )}
                        <button
                            onClick={onCollapse}
                            className="text-muted hover:text-secondary transition-colors p-1 hover:bg-surface-secondary rounded"
                            title="Collapse Explorer"
                        >
                            <PanelLeftClose size={16} />
                        </button>
                    </div>
                </div>

                <SlotAnchor
                    name="explorer.connection.actions"
                    context={{
                        connectionId: activeConnectionId,
                        connectionName: activeConnectionName ?? null,
                        driver: activeDriver,
                        schema: activeSchema,
                    }}
                    className="shrink-0 min-w-0 flex flex-col gap-2 px-3 py-2 border-b border-default"
                />

                {/* Tab bar */}
                <div className="flex items-center border-b border-default bg-base px-1">
                    {[
                        {id: 'structure' as const, icon: Layers, label: t('sidebar.structure')},
                        {
                            id: 'favorites' as const,
                            icon: Star,
                            label: t('sidebar.favorites'),
                            count: queries.length,
                        },
                        {
                            id: 'history' as const,
                            icon: Clock,
                            label: t('sidebar.queryHistory'),
                            count: historyEntries.length,
                        },
                        {
                            id: 'notebooks' as const,
                            icon: BookOpen,
                            label: t('sidebar.notebooks.tab'),
                            count: notebookCount,
                        },
                        {
                            id: 'sqlFiles' as const,
                            icon: FolderTree,
                            label: t('linkedFolders.tab'),
                        },
                    ].map((tab) => {
                        const isActive = sidebarTab === tab.id;
                        return (
                            <button
                                key={tab.id}
                                onClick={() => setSidebarTab(tab.id)}
                                className={`flex items-center justify-center gap-1.5 px-2 py-2 text-xs font-medium transition-colors relative min-w-0 ${
                                    isActive
                                        ? 'flex-1 text-primary'
                                        : 'shrink-0 text-muted hover:text-secondary'
                                }`}
                                title={`${tab.label}${tab.count !== undefined && tab.count > 0 ? ` (${tab.count})` : ''}`}
                                aria-label={tab.label}
                            >
                                <tab.icon size={14} className="shrink-0" />
                                {isActive && <span className="truncate">{tab.label}</span>}
                                {tab.count !== undefined && tab.count > 0 && (
                                    <span className="shrink-0 rounded-full bg-overlay px-1.5 text-[10px] leading-[1.4] text-muted">
                                        {tab.count}
                                    </span>
                                )}
                                {isActive && (
                                    <div className="absolute bottom-0 left-1 right-1 h-0.5 bg-accent-primary rounded-full" />
                                )}
                            </button>
                        );
                    })}
                </div>

                <div ref={sidebarBodyRef} className="flex-1 overflow-y-auto py-2">
                    {/* Favorites tab */}
                    {sidebarTab === 'favorites' && (
                        <div className="animate-fade-in">
                            {(() => {
                                const sorted = [...queries].sort((a, b) => {
                                    if (!a.updated_at && !b.updated_at) return 0;
                                    if (!a.updated_at) return 1;
                                    if (!b.updated_at) return -1;
                                    return b.updated_at.localeCompare(a.updated_at);
                                });
                                const filteredQueries = favoritesFilter.trim()
                                    ? sorted.filter((q) =>
                                          matchesSavedQuery(q, favoritesFilter, favoritesNamesOnly),
                                      )
                                    : sorted;
                                const isSearching = favoritesFilter.trim() !== '';
                                const folderGroups = groupQueriesByFolder(filteredQueries, folders);
                                const groupedFavorites = groupByDate(
                                    isSearching ? filteredQueries : folderGroups.unfiled,
                                    (q) => q.updated_at ?? '1970-01-01',
                                    settings.displayTimezone,
                                );
                                const hasFolders = folders.length > 0;

                                const renderQueryRow = (
                                    q: SavedQuery,
                                    showLocation: boolean,
                                    indented = false,
                                ) => {
                                    const excerpt = favoritesNamesOnly
                                        ? null
                                        : getSavedQueryExcerpt(q.sql, favoritesFilter);
                                    return (
                                        <button
                                            type="button"
                                            key={q.id}
                                            aria-pressed={selectedFavoriteId === q.id}
                                            onClick={() => setSelectedFavoriteId(q.id)}
                                            onDoubleClick={() =>
                                                runQuery(
                                                    q.sql,
                                                    q.name,
                                                    false,
                                                    undefined,
                                                    q.database ?? undefined,
                                                )
                                            }
                                            onKeyDown={(e) => {
                                                // Enter runs the query like a double click; Space keeps selecting it.
                                                if (e.key === 'Enter') {
                                                    e.preventDefault();
                                                    setSelectedFavoriteId(q.id);
                                                    runQuery(
                                                        q.sql,
                                                        q.name,
                                                        false,
                                                        undefined,
                                                        q.database ?? undefined,
                                                    );
                                                }
                                            }}
                                            onContextMenu={(e) =>
                                                handleContextMenu(e, 'query', q.id, q.name, q)
                                            }
                                            className={`block w-full text-left ${indented ? 'pl-6' : 'pl-3'} pr-3 py-1.5 cursor-pointer group transition-colors border-b border-default/30 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus ${
                                                selectedFavoriteId === q.id
                                                    ? 'bg-surface-secondary'
                                                    : 'hover:bg-surface-secondary'
                                            }`}
                                            title={q.database ? `[${q.database}] ${q.sql}` : q.sql}
                                        >
                                            <div className="flex items-center justify-between gap-2 mb-1">
                                                <span className="text-[13px] font-semibold text-primary truncate tracking-tight">
                                                    {q.name}
                                                </span>
                                                <div className="flex items-center gap-1.5 text-[10px] text-muted shrink-0">
                                                    {showLocation && hasFolders && (
                                                        <span className="flex items-center gap-0.5">
                                                            <Folder size={9} className="shrink-0" />
                                                            <span className="truncate max-w-[80px]">
                                                                {getQueryFolderName(q, folders) ??
                                                                    t('sidebar.unfiled')}
                                                            </span>
                                                        </span>
                                                    )}
                                                    {q.database && (
                                                        <span className="flex items-center gap-0.5">
                                                            <Database
                                                                size={9}
                                                                className="shrink-0"
                                                            />
                                                            <span className="truncate max-w-[80px]">
                                                                {q.database}
                                                            </span>
                                                        </span>
                                                    )}
                                                    {q.updated_at && (
                                                        <span>
                                                            {formatHistoryTime(
                                                                q.updated_at,
                                                                settings.displayTimezone,
                                                            )}
                                                        </span>
                                                    )}
                                                </div>
                                            </div>
                                            {excerpt ? (
                                                <SqlMatchExcerpt excerpt={excerpt} />
                                            ) : (
                                                <SqlHighlight sql={q.sql} />
                                            )}
                                        </button>
                                    );
                                };

                                const renderFolder = ({
                                    folder,
                                    queries: folderQueries,
                                }: {
                                    folder: SavedQueryFolder;
                                    queries: SavedQuery[];
                                }) => {
                                    const isCollapsed = collapsedFolders.has(folder.id);
                                    const allFolderQueries = sorted.filter(
                                        (q) => q.folder_id === folder.id,
                                    );
                                    const FolderIcon = isCollapsed ? Folder : FolderOpen;
                                    const actionClass =
                                        'p-1 rounded text-muted hover:text-primary hover:bg-surface-hover opacity-0 group-hover/folder:opacity-100 focus-visible:opacity-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus';
                                    return (
                                        <div key={folder.id}>
                                            <div className="group/folder flex items-center hover:bg-surface-secondary border-b border-default/30">
                                                <button
                                                    type="button"
                                                    aria-expanded={!isCollapsed}
                                                    onClick={() =>
                                                        setCollapsedFolders((prev) => {
                                                            const next = new Set(prev);
                                                            if (next.has(folder.id))
                                                                next.delete(folder.id);
                                                            else next.add(folder.id);
                                                            return next;
                                                        })
                                                    }
                                                    className="flex flex-1 min-w-0 items-center gap-1.5 pl-3 py-1.5 text-left focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
                                                >
                                                    {isCollapsed ? (
                                                        <ChevronRight
                                                            size={12}
                                                            className="shrink-0 text-muted"
                                                        />
                                                    ) : (
                                                        <ChevronDown
                                                            size={12}
                                                            className="shrink-0 text-muted"
                                                        />
                                                    )}
                                                    <FolderIcon
                                                        size={13}
                                                        className="shrink-0 text-accent"
                                                    />
                                                    <span className="text-[13px] font-semibold text-primary truncate">
                                                        {folder.name}
                                                    </span>
                                                    <span className="text-[10px] text-muted shrink-0">
                                                        {folderQueries.length}
                                                    </span>
                                                </button>
                                                <button
                                                    type="button"
                                                    title={t('sidebar.exportFolder')}
                                                    aria-label={`${t('sidebar.exportFolder')}: ${folder.name}`}
                                                    disabled={allFolderQueries.length === 0}
                                                    onClick={() =>
                                                        void exportSavedQueries(
                                                            allFolderQueries,
                                                            getSavedQueryExportFileName(
                                                                folder.name,
                                                            ),
                                                        )
                                                    }
                                                    className={`${actionClass} disabled:hidden`}
                                                >
                                                    <Download size={11} />
                                                </button>
                                                <button
                                                    type="button"
                                                    title={t('sidebar.renameFolder')}
                                                    aria-label={`${t('sidebar.renameFolder')}: ${folder.name}`}
                                                    onClick={() => setFolderModal({folder})}
                                                    className={actionClass}
                                                >
                                                    <Pencil size={11} />
                                                </button>
                                                <button
                                                    type="button"
                                                    title={t('sidebar.deleteFolder')}
                                                    aria-label={`${t('sidebar.deleteFolder')}: ${folder.name}`}
                                                    onClick={() => {
                                                        if (folderQueries.length > 0) {
                                                            showToast(
                                                                t('sidebar.folderNotEmpty', {
                                                                    name: folder.name,
                                                                }),
                                                                {kind: 'error'},
                                                            );
                                                        } else {
                                                            setFolderDeleteConfirm(folder);
                                                        }
                                                    }}
                                                    className={`${actionClass} mr-2`}
                                                >
                                                    <Trash2 size={11} />
                                                </button>
                                            </div>
                                            {!isCollapsed &&
                                                folderQueries.map((q) =>
                                                    renderQueryRow(q, false, true),
                                                )}
                                        </div>
                                    );
                                };

                                return queries.length === 0 && !hasFolders ? (
                                    <div className="text-center p-4 text-xs text-muted italic">
                                        {t('sidebar.noSavedQueries')}
                                    </div>
                                ) : (
                                    <div>
                                        <div className="px-2 pb-1.5 flex items-center gap-1">
                                            <div className="relative flex-1">
                                                <Search
                                                    size={12}
                                                    className="absolute left-2 top-1/2 -translate-y-1/2 text-muted"
                                                />
                                                <input
                                                    autoCorrect="off"
                                                    autoCapitalize="off"
                                                    autoComplete="off"
                                                    spellCheck={false}
                                                    type="text"
                                                    value={favoritesFilter}
                                                    onChange={(e) =>
                                                        setFavoritesFilter(e.target.value)
                                                    }
                                                    placeholder={t('sidebar.searchFavorites')}
                                                    className="w-full pl-6 pr-2 py-1 text-xs bg-surface-secondary border border-default rounded text-primary placeholder:text-muted focus:outline-none focus:border-focus/50"
                                                />
                                            </div>
                                            <button
                                                type="button"
                                                title={t('sidebar.favoritesNamesOnly')}
                                                aria-label={t('sidebar.favoritesNamesOnly')}
                                                aria-pressed={favoritesNamesOnly}
                                                onClick={() =>
                                                    setFavoritesNamesOnly((prev) => !prev)
                                                }
                                                className={`p-1.5 rounded hover:text-primary hover:bg-surface-secondary focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus ${
                                                    favoritesNamesOnly
                                                        ? 'text-primary bg-surface-secondary'
                                                        : 'text-muted'
                                                }`}
                                            >
                                                <Type size={14} />
                                            </button>
                                            <button
                                                type="button"
                                                title={t('sidebar.newFolder')}
                                                aria-label={t('sidebar.newFolder')}
                                                onClick={() => setFolderModal({folder: null})}
                                                className="p-1.5 rounded text-muted hover:text-primary hover:bg-surface-secondary focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus"
                                            >
                                                <FolderPlus size={14} />
                                            </button>
                                            <button
                                                type="button"
                                                title={t('sidebar.exportAllQueries')}
                                                aria-label={t('sidebar.exportAllQueries')}
                                                disabled={queries.length === 0}
                                                onClick={() =>
                                                    void exportSavedQueries(
                                                        sorted,
                                                        'saved-queries.sql',
                                                    )
                                                }
                                                className="p-1.5 rounded text-muted hover:text-primary hover:bg-surface-secondary disabled:opacity-40 disabled:pointer-events-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus"
                                            >
                                                <Download size={14} />
                                            </button>
                                        </div>
                                        {isSearching && (
                                            <div className="px-3 pb-1 text-[10px] text-muted">
                                                {filteredQueries.length} / {queries.length}
                                            </div>
                                        )}
                                        {!isSearching && folderGroups.folders.map(renderFolder)}
                                        {!isSearching &&
                                            hasFolders &&
                                            folderGroups.unfiled.length > 0 && (
                                                <div className="px-3 py-1 text-[10px] font-semibold uppercase text-muted tracking-wider border-b border-default/30">
                                                    {t('sidebar.unfiled')}
                                                </div>
                                            )}
                                        {groupedFavorites.length === 0
                                            ? isSearching && (
                                                  <div className="text-center p-2 text-xs text-muted italic">
                                                      {t('sidebar.noFavoritesSearchResults')}
                                                  </div>
                                              )
                                            : groupedFavorites.map(([groupKey, items]) => (
                                                  <div key={groupKey}>
                                                      <div className="px-3 py-1 text-[10px] font-semibold uppercase text-muted tracking-wider">
                                                          {t(`sidebar.${groupKey}`)}
                                                      </div>
                                                      {items.map((q) =>
                                                          renderQueryRow(q, isSearching),
                                                      )}
                                                  </div>
                                              ))}
                                    </div>
                                );
                            })()}
                        </div>
                    )}

                    {/* History tab */}
                    {sidebarTab === 'history' && (
                        <div className="animate-fade-in">
                            <QueryHistorySection
                                connectionId={activeConnectionId}
                                dialect={activeCapabilities?.sql_dialect ?? activeDriver ?? null}
                                entries={historyEntries}
                                isLoading={isHistoryLoading}
                                isPaused={isHistoryPaused}
                                onTogglePaused={toggleHistoryPaused}
                                recoveryNotice={historyRecoveryNotice}
                                onDismissRecoveryNotice={dismissHistoryRecoveryNotice}
                                onDoubleClick={(entry) => {
                                    runQuery(
                                        entry.sql,
                                        undefined,
                                        false,
                                        undefined,
                                        entry.database ?? undefined,
                                    );
                                }}
                                onContextMenu={(e, entry) => {
                                    handleContextMenu(
                                        e,
                                        'history',
                                        entry.id,
                                        entry.sql,
                                        entry as unknown as ContextMenuData,
                                    );
                                }}
                                onClearAll={() => setHistoryClearConfirm(true)}
                            />
                        </div>
                    )}

                    {/* Notebooks tab — saved notebooks for the active connection */}
                    {sidebarTab === 'notebooks' && (
                        <NotebooksSection
                            connectionId={activeConnectionId}
                            openNotebookIds={
                                new Set(
                                    tabs
                                        .filter((tb) => tb.notebookId)
                                        .map((tb) => tb.notebookId as string),
                                )
                            }
                            onOpen={handleOpenNotebook}
                            onRename={handleRenameNotebook}
                            onDelete={handleDeleteNotebook}
                        />
                    )}

                    {sidebarTab === 'structure' && (
                        <SlotAnchor
                            name="explorer.services"
                            context={{
                                connectionId: activeConnectionId,
                                connectionName: activeConnectionName ?? null,
                                driver: activeDriver,
                                schema: activeSchema,
                            }}
                        />
                    )}

                    {/* SQL Files tab: explicitly linked local folders of scripts */}
                    {sidebarTab === 'sqlFiles' && (
                        <LinkedFoldersSection
                            openFiles={buildOpenLinkedFileIndex(tabs)}
                            onOpenFile={handleOpenLinkedFile}
                        />
                    )}

                    {/* Structure tab */}
                    {sidebarTab === 'structure' &&
                        (isLoadingTables || isLoadingSchemas ? (
                            <div className="flex items-center justify-center h-20 text-muted gap-2">
                                <Loader2 size={16} className="animate-spin" />
                                <span className="text-sm">{t('sidebar.loadingSchema')}</span>
                            </div>
                        ) : (
                            <>
                                {/* Schema fetch failed: surface the error instead of a silently empty tree */}
                                {schemaLoadError ? (
                                    <div className="flex flex-col items-center gap-2 px-4 py-6 text-center">
                                        <AlertCircle size={18} className="text-accent-error" />
                                        <span className="text-sm font-medium text-accent-error">
                                            {t('sidebar.schemaLoadError')}
                                        </span>
                                        <span className="text-xs text-muted break-words line-clamp-2">
                                            {schemaLoadError.split('\n\n')[0]}
                                        </span>
                                        <button
                                            onClick={() => setSchemaErrorExpanded((v) => !v)}
                                            className="flex items-center gap-1 text-xs text-muted hover:text-secondary transition-colors"
                                        >
                                            {schemaErrorExpanded ? (
                                                <ChevronDown size={12} />
                                            ) : (
                                                <ChevronRight size={12} />
                                            )}
                                            {t('sidebar.errorDetails')}
                                        </button>
                                        {schemaErrorExpanded && (
                                            <div className="relative w-full">
                                                <pre className="text-xs text-muted bg-surface-secondary rounded p-2 pr-8 text-left whitespace-pre-wrap break-words max-h-40 overflow-auto select-text">
                                                    {schemaLoadError}
                                                </pre>
                                                <button
                                                    onClick={() => copySchemaError(schemaLoadError)}
                                                    title={t('sidebar.copyError')}
                                                    className="absolute top-1.5 right-1.5 p-1 rounded hover:bg-surface-tertiary text-muted hover:text-secondary transition-colors"
                                                >
                                                    {schemaErrorCopied ? (
                                                        <Check
                                                            size={12}
                                                            className="text-accent-success"
                                                        />
                                                    ) : (
                                                        <Copy size={12} />
                                                    )}
                                                </button>
                                            </div>
                                        )}
                                        <button
                                            onClick={() => {
                                                if (activeConnectionId) connect(activeConnectionId);
                                            }}
                                            className="mt-1 flex items-center gap-1.5 px-3 py-1 rounded text-xs font-medium bg-surface-secondary text-secondary hover:bg-surface-tertiary transition-colors"
                                        >
                                            <RefreshCw size={12} />
                                            {t('sidebar.retry')}
                                        </button>
                                    </div>
                                ) : /* Schema-capable driver: Schema tree layout */
                                activeCapabilities?.schemas === true && schemas.length > 0 ? (
                                    /* Postgres schema layout (unchanged) */
                                    <div>
                                        {needsSchemaSelection ? (
                                            /* Schema picker (first connect, no saved preference) */
                                            <div className="px-3 py-2">
                                                <div className="flex items-center justify-between mb-2">
                                                    <div className="text-xs font-semibold uppercase text-muted tracking-wider">
                                                        {t('sidebar.schemas')}
                                                    </div>
                                                    {canCreateSchema && (
                                                        <button
                                                            type="button"
                                                            onClick={() =>
                                                                setCreateContainer({
                                                                    kind: 'schema',
                                                                    selected: selectedSchemas,
                                                                })
                                                            }
                                                            className="p-1 rounded text-muted hover:text-primary hover:bg-surface-secondary transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                                                            title={t('sidebar.newSchema')}
                                                            aria-label={t('sidebar.newSchema')}
                                                        >
                                                            <Plus size={14} />
                                                        </button>
                                                    )}
                                                </div>
                                                <div className="text-xs text-secondary mb-2">
                                                    {t('sidebar.selectSchemasHint')}
                                                </div>
                                                <div className="border border-default rounded-lg overflow-hidden mb-2">
                                                    <div className="max-h-[200px] overflow-y-auto py-1">
                                                        {schemas.map((schemaName) => {
                                                            const isSelected =
                                                                pendingSchemaSelection.has(
                                                                    schemaName,
                                                                );
                                                            return (
                                                                <button
                                                                    type="button"
                                                                    key={schemaName}
                                                                    aria-pressed={isSelected}
                                                                    onClick={() => {
                                                                        const next = new Set(
                                                                            pendingSchemaSelection,
                                                                        );
                                                                        if (isSelected) {
                                                                            next.delete(schemaName);
                                                                        } else {
                                                                            next.add(schemaName);
                                                                        }
                                                                        setPendingSchemaSelection(
                                                                            next,
                                                                        );
                                                                    }}
                                                                    className={`flex w-full text-left items-center gap-2 px-3 py-1.5 cursor-pointer transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus ${
                                                                        isSelected
                                                                            ? 'text-primary hover:bg-surface-secondary'
                                                                            : 'text-muted hover:bg-surface-secondary'
                                                                    }`}
                                                                >
                                                                    <div
                                                                        className={`w-4 h-4 flex items-center justify-center shrink-0 ${
                                                                            isSelected
                                                                                ? 'text-accent'
                                                                                : 'text-muted'
                                                                        }`}
                                                                    >
                                                                        {isSelected ? (
                                                                            <CheckSquare
                                                                                size={14}
                                                                            />
                                                                        ) : (
                                                                            <Square size={14} />
                                                                        )}
                                                                    </div>
                                                                    <span className="text-sm truncate select-none">
                                                                        {schemaName}
                                                                    </span>
                                                                </button>
                                                            );
                                                        })}
                                                    </div>
                                                </div>
                                                <div className="flex items-center gap-2">
                                                    <button
                                                        onClick={() => {
                                                            if (
                                                                pendingSchemaSelection.size ===
                                                                schemas.length
                                                            ) {
                                                                setPendingSchemaSelection(
                                                                    new Set(),
                                                                );
                                                            } else {
                                                                setPendingSchemaSelection(
                                                                    new Set(schemas),
                                                                );
                                                            }
                                                        }}
                                                        className="text-xs text-accent hover:underline"
                                                    >
                                                        {pendingSchemaSelection.size ===
                                                        schemas.length
                                                            ? t('sidebar.deselectAll')
                                                            : t('sidebar.selectAll')}
                                                    </button>
                                                    <button
                                                        onClick={() => {
                                                            if (pendingSchemaSelection.size > 0) {
                                                                setSelectedSchemas(
                                                                    Array.from(
                                                                        pendingSchemaSelection,
                                                                    ),
                                                                );
                                                                setPendingSchemaSelection(
                                                                    new Set(),
                                                                );
                                                            }
                                                        }}
                                                        disabled={pendingSchemaSelection.size === 0}
                                                        className={`ml-auto flex items-center gap-1 px-3 py-1 rounded text-xs font-medium transition-colors ${
                                                            pendingSchemaSelection.size > 0
                                                                ? 'bg-accent-primary text-inverse hover:bg-accent-primary/90'
                                                                : 'bg-surface-secondary text-muted cursor-not-allowed'
                                                        }`}
                                                    >
                                                        <Check size={12} />
                                                        {t('sidebar.confirmSelection')}
                                                    </button>
                                                </div>
                                            </div>
                                        ) : (
                                            <>
                                                {/* Schema selection header */}
                                                <div className="flex items-center justify-between px-3 py-1.5">
                                                    <span className="text-xs font-semibold uppercase text-muted tracking-wider">
                                                        {t('sidebar.schemas')} (
                                                        {selectedSchemas.length}/{schemas.length})
                                                    </span>
                                                    <div className="flex items-center">
                                                        {canCreateSchema && (
                                                            <button
                                                                type="button"
                                                                onClick={() =>
                                                                    setCreateContainer({
                                                                        kind: 'schema',
                                                                        selected: selectedSchemas,
                                                                    })
                                                                }
                                                                className="p-1 rounded text-muted hover:text-primary hover:bg-surface-secondary transition-colors mr-0.5 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                                                                title={t('sidebar.newSchema')}
                                                                aria-label={t('sidebar.newSchema')}
                                                            >
                                                                <Plus size={14} />
                                                            </button>
                                                        )}
                                                        <div className="relative">
                                                            <button
                                                                onClick={() => {
                                                                    setPendingSchemaSelection(
                                                                        new Set(selectedSchemas),
                                                                    );
                                                                    setIsSchemaFilterOpen(
                                                                        !isSchemaFilterOpen,
                                                                    );
                                                                }}
                                                                className={`p-1 rounded transition-colors mr-1.5 ${
                                                                    selectedSchemas.length <
                                                                    schemas.length
                                                                        ? 'text-accent bg-accent-primary/10'
                                                                        : 'text-muted hover:text-secondary hover:bg-surface-secondary'
                                                                }`}
                                                                title={t('sidebar.editSchemas')}
                                                            >
                                                                <Settings2 size={14} />
                                                            </button>
                                                            {isSchemaFilterOpen && (
                                                                <>
                                                                    <div
                                                                        role="presentation"
                                                                        className="fixed inset-0 z-40"
                                                                        onClick={closeSchemaFilter}
                                                                    />
                                                                    <div className="absolute right-0 top-8 bg-elevated border border-default rounded-lg shadow-lg z-40 py-2 min-w-[200px] max-h-[300px] flex flex-col">
                                                                        <div className="flex items-center justify-between px-3 pb-2 border-b border-default">
                                                                            <span className="text-xs font-semibold text-secondary">
                                                                                {t(
                                                                                    'sidebar.editSchemas',
                                                                                )}
                                                                            </span>
                                                                            <button
                                                                                onClick={() => {
                                                                                    if (
                                                                                        pendingSchemaSelection.size ===
                                                                                        schemas.length
                                                                                    ) {
                                                                                        setPendingSchemaSelection(
                                                                                            new Set(),
                                                                                        );
                                                                                    } else {
                                                                                        setPendingSchemaSelection(
                                                                                            new Set(
                                                                                                schemas,
                                                                                            ),
                                                                                        );
                                                                                    }
                                                                                }}
                                                                                className="text-xs text-accent hover:underline"
                                                                            >
                                                                                {pendingSchemaSelection.size ===
                                                                                schemas.length
                                                                                    ? t(
                                                                                          'sidebar.deselectAll',
                                                                                      )
                                                                                    : t(
                                                                                          'sidebar.selectAll',
                                                                                      )}
                                                                            </button>
                                                                        </div>
                                                                        <div className="overflow-y-auto py-1">
                                                                            {schemas.map(
                                                                                (schemaName) => {
                                                                                    const isSelected =
                                                                                        pendingSchemaSelection.has(
                                                                                            schemaName,
                                                                                        );
                                                                                    return (
                                                                                        <button
                                                                                            type="button"
                                                                                            key={
                                                                                                schemaName
                                                                                            }
                                                                                            aria-pressed={
                                                                                                isSelected
                                                                                            }
                                                                                            onClick={() => {
                                                                                                const next =
                                                                                                    new Set(
                                                                                                        pendingSchemaSelection,
                                                                                                    );
                                                                                                if (
                                                                                                    isSelected
                                                                                                ) {
                                                                                                    next.delete(
                                                                                                        schemaName,
                                                                                                    );
                                                                                                } else {
                                                                                                    next.add(
                                                                                                        schemaName,
                                                                                                    );
                                                                                                }
                                                                                                setPendingSchemaSelection(
                                                                                                    next,
                                                                                                );
                                                                                            }}
                                                                                            className={`flex w-full text-left items-center gap-2 px-3 py-1.5 cursor-pointer transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus ${
                                                                                                isSelected
                                                                                                    ? 'text-primary hover:bg-surface-secondary'
                                                                                                    : 'text-muted hover:bg-surface-secondary'
                                                                                            }`}
                                                                                        >
                                                                                            <div
                                                                                                className={`w-4 h-4 flex items-center justify-center shrink-0 ${
                                                                                                    isSelected
                                                                                                        ? 'text-accent'
                                                                                                        : 'text-muted'
                                                                                                }`}
                                                                                            >
                                                                                                {isSelected ? (
                                                                                                    <CheckSquare
                                                                                                        size={
                                                                                                            14
                                                                                                        }
                                                                                                    />
                                                                                                ) : (
                                                                                                    <Square
                                                                                                        size={
                                                                                                            14
                                                                                                        }
                                                                                                    />
                                                                                                )}
                                                                                            </div>
                                                                                            <span className="text-sm truncate select-none">
                                                                                                {
                                                                                                    schemaName
                                                                                                }
                                                                                            </span>
                                                                                        </button>
                                                                                    );
                                                                                },
                                                                            )}
                                                                        </div>
                                                                        <div className="px-3 pt-2 border-t border-default">
                                                                            <button
                                                                                onClick={() => {
                                                                                    if (
                                                                                        pendingSchemaSelection.size >
                                                                                        0
                                                                                    ) {
                                                                                        setSelectedSchemas(
                                                                                            Array.from(
                                                                                                pendingSchemaSelection,
                                                                                            ),
                                                                                        );
                                                                                    }
                                                                                    setIsSchemaFilterOpen(
                                                                                        false,
                                                                                    );
                                                                                }}
                                                                                disabled={
                                                                                    pendingSchemaSelection.size ===
                                                                                    0
                                                                                }
                                                                                className={`w-full flex items-center justify-center gap-1 px-3 py-1 rounded text-xs font-medium transition-colors ${
                                                                                    pendingSchemaSelection.size >
                                                                                    0
                                                                                        ? 'bg-accent-primary text-inverse hover:bg-accent-primary/90'
                                                                                        : 'bg-surface-secondary text-muted cursor-not-allowed'
                                                                                }`}
                                                                            >
                                                                                <Check size={12} />
                                                                                {t(
                                                                                    'sidebar.confirmSelection',
                                                                                )}
                                                                            </button>
                                                                        </div>
                                                                    </div>
                                                                </>
                                                            )}
                                                        </div>
                                                    </div>
                                                </div>
                                                {selectedSchemas.map((schemaName) => (
                                                    <SidebarSchemaItem
                                                        key={schemaName}
                                                        schemaName={schemaName}
                                                        schemaData={schemaDataMap[schemaName]}
                                                        activeTable={activeTable}
                                                        activeSchema={activeSchema}
                                                        connectionId={activeConnectionId!}
                                                        driver={activeDriver!}
                                                        schemaVersion={schemaVersion}
                                                        onLoadSchema={loadSchemaData}
                                                        onRefreshSchema={refreshSchemaData}
                                                        onNewConsole={handleNewSchemaConsole}
                                                        onTableClick={(name, schema) =>
                                                            handleTableClick(name, schema)
                                                        }
                                                        onTableDoubleClick={(name, schema) =>
                                                            handleOpenTable(name, schema)
                                                        }
                                                        onViewClick={handleViewClick}
                                                        onViewDoubleClick={(
                                                            name,
                                                            schema,
                                                            materialized,
                                                        ) =>
                                                            handleOpenView(
                                                                name,
                                                                schema,
                                                                materialized,
                                                            )
                                                        }
                                                        onRoutineDoubleClick={(routine, schema) =>
                                                            handleRoutineDoubleClick(
                                                                routine,
                                                                schema,
                                                            )
                                                        }
                                                        onTriggerDoubleClick={(trigger, schema) =>
                                                            handleTriggerDoubleClick(
                                                                trigger,
                                                                schema,
                                                            )
                                                        }
                                                        onContextMenu={handleContextMenu}
                                                        onAddColumn={(t_name) =>
                                                            setModifyColumnModal({
                                                                isOpen: true,
                                                                tableName: t_name,
                                                                column: null,
                                                                schema: schemaName,
                                                            })
                                                        }
                                                        onEditColumn={(t_name, c) =>
                                                            setModifyColumnModal({
                                                                isOpen: true,
                                                                tableName: t_name,
                                                                column: c,
                                                                schema: schemaName,
                                                            })
                                                        }
                                                        onAddIndex={(t_name) =>
                                                            setCreateIndexModal({
                                                                isOpen: true,
                                                                tableName: t_name,
                                                                schema: schemaName,
                                                            })
                                                        }
                                                        onDropIndex={async (t_name, name) => {
                                                            if (
                                                                await ask(
                                                                    t(
                                                                        'sidebar.deleteIndexConfirm',
                                                                        {name},
                                                                    ),
                                                                    {
                                                                        title: t(
                                                                            'sidebar.deleteIndex',
                                                                        ),
                                                                        kind: 'warning',
                                                                    },
                                                                )
                                                            ) {
                                                                try {
                                                                    await client.call(
                                                                        'drop_index_action',
                                                                        {
                                                                            connectionId:
                                                                                activeConnectionId!,
                                                                            table: t_name,
                                                                            indexName: name,
                                                                            ...(schemaName
                                                                                ? {
                                                                                      schema: schemaName,
                                                                                  }
                                                                                : {}),
                                                                        },
                                                                    );
                                                                    setSchemaVersion((v) => v + 1);
                                                                } catch (e) {
                                                                    showAlert(
                                                                        t(
                                                                            'sidebar.failDeleteIndex',
                                                                        ) + toErrorMessage(e),
                                                                        {
                                                                            title: t(
                                                                                'common.error',
                                                                            ),
                                                                            kind: 'error',
                                                                        },
                                                                    );
                                                                }
                                                            }
                                                        }}
                                                        onAddForeignKey={(t_name) =>
                                                            setCreateForeignKeyModal({
                                                                isOpen: true,
                                                                tableName: t_name,
                                                                schema: schemaName,
                                                            })
                                                        }
                                                        onDropForeignKey={async (t_name, name) => {
                                                            if (
                                                                await ask(
                                                                    t('sidebar.deleteFkConfirm', {
                                                                        name,
                                                                    }),
                                                                    {
                                                                        title: t(
                                                                            'sidebar.deleteFk',
                                                                        ),
                                                                        kind: 'warning',
                                                                    },
                                                                )
                                                            ) {
                                                                try {
                                                                    await client.call(
                                                                        'drop_foreign_key_action',
                                                                        {
                                                                            connectionId:
                                                                                activeConnectionId!,
                                                                            table: t_name,
                                                                            fkName: name,
                                                                            ...(schemaName
                                                                                ? {
                                                                                      schema: schemaName,
                                                                                  }
                                                                                : {}),
                                                                        },
                                                                    );
                                                                    setSchemaVersion((v) => v + 1);
                                                                } catch (e) {
                                                                    showAlert(toErrorMessage(e), {
                                                                        title: t('common.error'),
                                                                        kind: 'error',
                                                                    });
                                                                }
                                                            }
                                                        }}
                                                        onCreateTable={() =>
                                                            openCreateTableModal({
                                                                kind: 'schema',
                                                                schema: schemaName,
                                                            })
                                                        }
                                                        onCreateView={() =>
                                                            setViewEditorModal({
                                                                isOpen: true,
                                                                isNewView: true,
                                                                schema: schemaName,
                                                            })
                                                        }
                                                        onCreateTrigger={(schema) =>
                                                            setTriggerEditorModal({
                                                                isOpen: true,
                                                                isNewTrigger: true,
                                                                schema,
                                                            })
                                                        }
                                                        onCreateRoutine={openNewRoutineMenu}
                                                        onSetDefaultSchema={(schema) =>
                                                            handleSetDefaultDatabase(schema)
                                                        }
                                                        showTriggers={
                                                            activeCapabilities?.triggers === true
                                                        }
                                                        refreshingMatView={refreshingMatView}
                                                    />
                                                ))}
                                            </>
                                        )}
                                    </div>
                                ) : usesMultiDatabaseLayout(
                                      activeCapabilities,
                                      selectedDatabases,
                                  ) ? (
                                    /* Multi-database MySQL layout */
                                    <div>
                                        {/* Database header: label + manage button */}
                                        <div className="flex items-center justify-between px-3 py-1.5">
                                            <span className="text-xs font-semibold uppercase text-muted tracking-wider">
                                                {t('sidebar.databases')} ({selectedDatabases.length}
                                                )
                                            </span>
                                            <div className="flex items-center gap-1">
                                                {canCreateDatabase && (
                                                    <button
                                                        type="button"
                                                        onClick={() =>
                                                            setCreateContainer({kind: 'database'})
                                                        }
                                                        className="p-1 rounded text-muted hover:text-primary hover:bg-surface-secondary transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                                                        title={t('sidebar.newDatabase')}
                                                        aria-label={t('sidebar.newDatabase')}
                                                    >
                                                        <Plus size={14} />
                                                    </button>
                                                )}
                                                <div className="relative">
                                                    <button
                                                        onClick={async () => {
                                                            if (!isDbManagerOpen) {
                                                                setPendingDbSelection(
                                                                    new Set(selectedDatabases),
                                                                );
                                                                setIsLoadingAllDbs(true);
                                                                try {
                                                                    const all = await client.call(
                                                                        'get_available_databases',
                                                                        {
                                                                            connectionId:
                                                                                activeConnectionId!,
                                                                        },
                                                                    );
                                                                    setAllAvailableDatabases(all);
                                                                    // A database dropped on the server has no row to
                                                                    // untick: drop it from the pending set too (#518).
                                                                    setPendingDbSelection(
                                                                        new Set(
                                                                            reconcileDatabaseSelection(
                                                                                selectedDatabases,
                                                                                all,
                                                                            ).selection,
                                                                        ),
                                                                    );
                                                                } catch (e) {
                                                                    console.error(
                                                                        'Failed to load available databases:',
                                                                        e,
                                                                    );
                                                                } finally {
                                                                    setIsLoadingAllDbs(false);
                                                                }
                                                            }
                                                            setIsDbManagerOpen(!isDbManagerOpen);
                                                        }}
                                                        className={`p-1 rounded transition-colors ${
                                                            selectedDatabases.length <
                                                                allAvailableDatabases.length &&
                                                            allAvailableDatabases.length > 0
                                                                ? 'text-accent bg-accent-primary/10'
                                                                : 'text-muted hover:text-secondary hover:bg-surface-secondary'
                                                        }`}
                                                        title={t('sidebar.manageDatabases')}
                                                    >
                                                        <Settings2 size={14} />
                                                    </button>
                                                    {isDbManagerOpen && (
                                                        <>
                                                            <div
                                                                role="presentation"
                                                                className="fixed inset-0 z-40"
                                                                onClick={closeDbManager}
                                                            />
                                                            <div className="absolute right-0 top-8 bg-elevated border border-default rounded-lg shadow-lg z-40 py-2 min-w-[200px] max-h-[320px] flex flex-col">
                                                                <div className="flex items-center justify-between px-3 pb-2 border-b border-default">
                                                                    <span className="text-xs font-semibold text-secondary">
                                                                        {t(
                                                                            'sidebar.manageDatabases',
                                                                        )}
                                                                    </span>
                                                                    <button
                                                                        onClick={() => {
                                                                            if (
                                                                                pendingDbSelection.size ===
                                                                                allAvailableDatabases.length
                                                                            ) {
                                                                                setPendingDbSelection(
                                                                                    new Set(),
                                                                                );
                                                                            } else {
                                                                                setPendingDbSelection(
                                                                                    new Set(
                                                                                        allAvailableDatabases,
                                                                                    ),
                                                                                );
                                                                            }
                                                                        }}
                                                                        className="text-xs text-accent hover:underline"
                                                                    >
                                                                        {pendingDbSelection.size ===
                                                                        allAvailableDatabases.length
                                                                            ? t(
                                                                                  'sidebar.deselectAll',
                                                                              )
                                                                            : t(
                                                                                  'sidebar.selectAll',
                                                                              )}
                                                                    </button>
                                                                </div>
                                                                <div className="overflow-y-auto py-1 flex-1">
                                                                    {isLoadingAllDbs ? (
                                                                        <div className="flex items-center gap-2 px-3 py-2 text-xs text-muted">
                                                                            <Loader2
                                                                                size={12}
                                                                                className="animate-spin"
                                                                            />
                                                                            {t(
                                                                                'sidebar.loadingSchema',
                                                                            )}
                                                                        </div>
                                                                    ) : (
                                                                        allAvailableDatabases.map(
                                                                            (dbName) => {
                                                                                const isSelected =
                                                                                    pendingDbSelection.has(
                                                                                        dbName,
                                                                                    );
                                                                                return (
                                                                                    <button
                                                                                        type="button"
                                                                                        key={dbName}
                                                                                        aria-pressed={
                                                                                            isSelected
                                                                                        }
                                                                                        onClick={() => {
                                                                                            const next =
                                                                                                new Set(
                                                                                                    pendingDbSelection,
                                                                                                );
                                                                                            if (
                                                                                                isSelected
                                                                                            ) {
                                                                                                next.delete(
                                                                                                    dbName,
                                                                                                );
                                                                                            } else {
                                                                                                next.add(
                                                                                                    dbName,
                                                                                                );
                                                                                            }
                                                                                            setPendingDbSelection(
                                                                                                next,
                                                                                            );
                                                                                        }}
                                                                                        className={`flex w-full text-left items-center gap-2 px-3 py-1.5 cursor-pointer transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus ${
                                                                                            isSelected
                                                                                                ? 'text-primary hover:bg-surface-secondary'
                                                                                                : 'text-muted hover:bg-surface-secondary'
                                                                                        }`}
                                                                                    >
                                                                                        <div
                                                                                            className={`w-4 h-4 flex items-center justify-center shrink-0 ${isSelected ? 'text-accent' : 'text-muted'}`}
                                                                                        >
                                                                                            {isSelected ? (
                                                                                                <CheckSquare
                                                                                                    size={
                                                                                                        14
                                                                                                    }
                                                                                                />
                                                                                            ) : (
                                                                                                <Square
                                                                                                    size={
                                                                                                        14
                                                                                                    }
                                                                                                />
                                                                                            )}
                                                                                        </div>
                                                                                        <span className="text-sm truncate select-none">
                                                                                            {dbName}
                                                                                        </span>
                                                                                    </button>
                                                                                );
                                                                            },
                                                                        )
                                                                    )}
                                                                </div>
                                                                <div className="px-3 pt-2 border-t border-default">
                                                                    <button
                                                                        onClick={() => {
                                                                            if (
                                                                                pendingDbSelection.size >
                                                                                0
                                                                            ) {
                                                                                setSelectedDatabases(
                                                                                    Array.from(
                                                                                        pendingDbSelection,
                                                                                    ),
                                                                                );
                                                                            }
                                                                            setIsDbManagerOpen(
                                                                                false,
                                                                            );
                                                                        }}
                                                                        disabled={
                                                                            pendingDbSelection.size ===
                                                                            0
                                                                        }
                                                                        className={`w-full flex items-center justify-center gap-1 px-3 py-1 rounded text-xs font-medium transition-colors ${
                                                                            pendingDbSelection.size >
                                                                            0
                                                                                ? 'bg-accent-primary text-inverse hover:bg-accent-primary/90'
                                                                                : 'bg-surface-secondary text-muted cursor-not-allowed'
                                                                        }`}
                                                                    >
                                                                        <Check size={12} />
                                                                        {t(
                                                                            'sidebar.confirmSelection',
                                                                        )}
                                                                    </button>
                                                                </div>
                                                            </div>
                                                        </>
                                                    )}
                                                </div>
                                                <button
                                                    onClick={async () => {
                                                        const DB_LIST_REFRESH_COOLDOWN_MS = 1500;
                                                        if (
                                                            isRefreshingDbList ||
                                                            Date.now() -
                                                                lastDbListRefreshAtRef.current <
                                                                DB_LIST_REFRESH_COOLDOWN_MS
                                                        ) {
                                                            return;
                                                        }
                                                        setIsRefreshingDbList(true);
                                                        try {
                                                            await refreshDatabaseSelection(
                                                                activeConnectionId!,
                                                            );
                                                        } finally {
                                                            lastDbListRefreshAtRef.current =
                                                                Date.now();
                                                            setIsRefreshingDbList(false);
                                                        }
                                                    }}
                                                    disabled={isRefreshingDbList}
                                                    className="p-1 rounded transition-colors text-accent-success hover:bg-accent-success/10 disabled:opacity-50 disabled:cursor-not-allowed"
                                                    title={t('sidebar.refreshDatabaseList')}
                                                >
                                                    {isRefreshingDbList ? (
                                                        <Loader2
                                                            size={14}
                                                            className="animate-spin"
                                                        />
                                                    ) : (
                                                        <RefreshCw size={14} />
                                                    )}
                                                </button>
                                            </div>
                                        </div>

                                        {/* Database filter input */}
                                        <div className="px-3 pb-1.5">
                                            <div className="relative flex items-center">
                                                <Search
                                                    size={11}
                                                    className="absolute left-2 text-muted pointer-events-none"
                                                />
                                                <input
                                                    autoCorrect="off"
                                                    autoCapitalize="off"
                                                    autoComplete="off"
                                                    spellCheck={false}
                                                    type="text"
                                                    value={dbFilter}
                                                    onChange={(e) => setDbFilter(e.target.value)}
                                                    placeholder={t('sidebar.filterDatabases')}
                                                    className="w-full bg-surface-secondary text-xs text-secondary placeholder:text-muted rounded pl-6 pr-6 py-1 border border-default focus:outline-none focus:border-focus/50"
                                                />
                                                {dbFilter && (
                                                    <button
                                                        onClick={() => setDbFilter('')}
                                                        className="absolute right-1.5 text-muted hover:text-primary"
                                                    >
                                                        <X size={11} />
                                                    </button>
                                                )}
                                            </div>
                                        </div>

                                        {(dbFilter
                                            ? selectedDatabases.filter((db) =>
                                                  db.toLowerCase().includes(dbFilter.toLowerCase()),
                                              )
                                            : selectedDatabases
                                        ).map((dbName) => (
                                            <SidebarDatabaseItem
                                                key={dbName}
                                                databaseName={dbName}
                                                databaseData={databaseDataMap[dbName]}
                                                activeTable={activeTable}
                                                activeSchema={activeSchema}
                                                connectionId={activeConnectionId!}
                                                driver={activeDriver!}
                                                schemaVersion={schemaVersion}
                                                onLoadDatabase={loadDatabaseData}
                                                onRefreshDatabase={refreshDatabaseData}
                                                onTableClick={(name, db) =>
                                                    handleTableClick(name, db)
                                                }
                                                onTableDoubleClick={(name, db) =>
                                                    handleOpenDatabaseTable(name, db)
                                                }
                                                onViewClick={handleViewClick}
                                                onViewDoubleClick={(name, db) =>
                                                    handleOpenDatabaseView(name, db)
                                                }
                                                onRoutineDoubleClick={(routine, db) =>
                                                    handleRoutineDoubleClick(routine, db)
                                                }
                                                onTriggerDoubleClick={(trigger, db) =>
                                                    handleTriggerDoubleClick(trigger, db)
                                                }
                                                onContextMenu={handleContextMenu}
                                                onAddColumn={(t_name) =>
                                                    setModifyColumnModal({
                                                        isOpen: true,
                                                        tableName: t_name,
                                                        column: null,
                                                        schema: dbName,
                                                    })
                                                }
                                                onEditColumn={(t_name, c) =>
                                                    setModifyColumnModal({
                                                        isOpen: true,
                                                        tableName: t_name,
                                                        column: c,
                                                        schema: dbName,
                                                    })
                                                }
                                                onAddIndex={(t_name) =>
                                                    setCreateIndexModal({
                                                        isOpen: true,
                                                        tableName: t_name,
                                                        schema: dbName,
                                                    })
                                                }
                                                onDropIndex={async (t_name, name) => {
                                                    if (
                                                        await ask(
                                                            t('sidebar.deleteIndexConfirm', {name}),
                                                            {
                                                                title: t('sidebar.deleteIndex'),
                                                                kind: 'warning',
                                                            },
                                                        )
                                                    ) {
                                                        try {
                                                            await client.call('drop_index_action', {
                                                                connectionId: activeConnectionId!,
                                                                table: t_name,
                                                                indexName: name,
                                                                schema: dbName,
                                                            });
                                                            setSchemaVersion((v) => v + 1);
                                                        } catch (e) {
                                                            showAlert(
                                                                t('sidebar.failDeleteIndex') +
                                                                    toErrorMessage(e),
                                                                {
                                                                    title: t('common.error'),
                                                                    kind: 'error',
                                                                },
                                                            );
                                                        }
                                                    }
                                                }}
                                                onAddForeignKey={(t_name) =>
                                                    setCreateForeignKeyModal({
                                                        isOpen: true,
                                                        tableName: t_name,
                                                        schema: dbName,
                                                    })
                                                }
                                                onDropForeignKey={async (t_name, name) => {
                                                    if (
                                                        await ask(
                                                            t('sidebar.deleteFkConfirm', {name}),
                                                            {
                                                                title: t('sidebar.deleteFk'),
                                                                kind: 'warning',
                                                            },
                                                        )
                                                    ) {
                                                        try {
                                                            await client.call(
                                                                'drop_foreign_key_action',
                                                                {
                                                                    connectionId:
                                                                        activeConnectionId!,
                                                                    table: t_name,
                                                                    fkName: name,
                                                                    schema: dbName,
                                                                },
                                                            );
                                                            setSchemaVersion((v) => v + 1);
                                                        } catch (e) {
                                                            showAlert(toErrorMessage(e), {
                                                                title: t('common.error'),
                                                                kind: 'error',
                                                            });
                                                        }
                                                    }
                                                }}
                                                capabilities={activeCapabilities}
                                                onCreateTable={() =>
                                                    openCreateTableModal({
                                                        kind: 'database',
                                                        schema: dbName,
                                                    })
                                                }
                                                onCreateView={() =>
                                                    setViewEditorModal({
                                                        isOpen: true,
                                                        isNewView: true,
                                                        schema: dbName,
                                                    })
                                                }
                                                onCreateTrigger={(schema) =>
                                                    setTriggerEditorModal({
                                                        isOpen: true,
                                                        isNewTrigger: true,
                                                        schema,
                                                    })
                                                }
                                                onCreateRoutine={openNewRoutineMenu}
                                                onSetDefaultDatabase={(database) =>
                                                    handleSetDefaultDatabase(database)
                                                }
                                                onDump={
                                                    activeCapabilities?.no_connection_required !==
                                                    true
                                                        ? (db) => setDumpModal({database: db})
                                                        : undefined
                                                }
                                                onImport={
                                                    activeCapabilities?.no_connection_required !==
                                                    true
                                                        ? (db) => handleImportDatabase(db)
                                                        : undefined
                                                }
                                                onViewDiagram={
                                                    activeCapabilities?.no_connection_required !==
                                                    true
                                                        ? async (db) => {
                                                              try {
                                                                  await openSchemaDiagram({
                                                                      connectionId:
                                                                          activeConnectionId || '',
                                                                      connectionName:
                                                                          activeConnectionName ||
                                                                          'Unknown',
                                                                      databaseName: db,
                                                                  });
                                                              } catch (e) {
                                                                  console.error(
                                                                      'Failed to open ER Diagram window:',
                                                                      e,
                                                                  );
                                                              }
                                                          }
                                                        : undefined
                                                }
                                            />
                                        ))}
                                    </div>
                                ) : isSchemaBasedMultiDb(activeCapabilities, selectedDatabases) ? (
                                    /* Nested database -> schema -> table layout (PostgreSQL browsing several databases) */
                                    <div>
                                        <div className="flex items-center justify-between px-3 py-1.5">
                                            <span className="text-xs font-semibold uppercase text-muted tracking-wider">
                                                {t('sidebar.databases')} ({selectedDatabases.length}
                                                )
                                            </span>
                                            {canCreateDatabase && (
                                                <button
                                                    type="button"
                                                    onClick={() =>
                                                        setCreateContainer({kind: 'database'})
                                                    }
                                                    className="p-1 rounded text-muted hover:text-primary hover:bg-surface-secondary transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                                                    title={t('sidebar.newDatabase')}
                                                    aria-label={t('sidebar.newDatabase')}
                                                >
                                                    <Plus size={14} />
                                                </button>
                                            )}
                                        </div>

                                        <div className="px-3 pb-1.5">
                                            <div className="relative flex items-center">
                                                <Search
                                                    size={11}
                                                    className="absolute left-2 text-muted pointer-events-none"
                                                />
                                                <input
                                                    autoCorrect="off"
                                                    autoCapitalize="off"
                                                    autoComplete="off"
                                                    spellCheck={false}
                                                    type="text"
                                                    value={dbFilter}
                                                    onChange={(e) => setDbFilter(e.target.value)}
                                                    placeholder={t('sidebar.filterDatabases')}
                                                    className="w-full bg-surface-secondary text-xs text-secondary placeholder:text-muted rounded pl-6 pr-6 py-1 border border-default focus:outline-none focus:border-focus/50"
                                                />
                                                {dbFilter && (
                                                    <button
                                                        onClick={() => setDbFilter('')}
                                                        className="absolute right-1.5 text-muted hover:text-primary"
                                                    >
                                                        <X size={11} />
                                                    </button>
                                                )}
                                            </div>
                                        </div>

                                        {(dbFilter
                                            ? selectedDatabases.filter((db) =>
                                                  db.toLowerCase().includes(dbFilter.toLowerCase()),
                                              )
                                            : selectedDatabases
                                        ).map((dbName) => (
                                            <SidebarNestedDatabaseItem
                                                key={dbName}
                                                databaseName={dbName}
                                                nestedData={nestedDatabaseDataMap[dbName]}
                                                activeTable={activeTable}
                                                connectionId={activeConnectionId!}
                                                driver={activeDriver!}
                                                schemaVersion={schemaVersion}
                                                onLoadSchemas={(database, force) =>
                                                    loadNestedSchemas(database, undefined, force)
                                                }
                                                onSetSelectedSchemas={setSelectedSchemasForDatabase}
                                                onLoadSchemaData={loadNestedSchemaData}
                                                onRefreshSchemaData={refreshNestedSchemaData}
                                                onNewConsole={handleNewSchemaConsole}
                                                onTableClick={(name, schema) =>
                                                    handleTableClick(name, schema)
                                                }
                                                onTableDoubleClick={handleOpenNestedTable}
                                                onViewClick={handleViewClick}
                                                onViewDoubleClick={handleOpenNestedView}
                                                onRoutineDoubleClick={
                                                    handleNestedRoutineDoubleClick
                                                }
                                                onTriggerDoubleClick={
                                                    handleNestedTriggerDoubleClick
                                                }
                                                onContextMenu={handleContextMenu}
                                                onAddColumn={(t_name, schema, database) =>
                                                    setModifyColumnModal({
                                                        isOpen: true,
                                                        tableName: t_name,
                                                        column: null,
                                                        schema,
                                                        database,
                                                    })
                                                }
                                                onDump={
                                                    activeCapabilities?.no_connection_required !==
                                                    true
                                                        ? (database, schema) =>
                                                              setDumpModal({database, schema})
                                                        : undefined
                                                }
                                                onImport={
                                                    activeCapabilities?.no_connection_required !==
                                                    true
                                                        ? (database, schema) =>
                                                              handleImportDatabase(database, schema)
                                                        : undefined
                                                }
                                                onImportTable={
                                                    supportsTableImport(activeCapabilities)
                                                        ? (database, schema) =>
                                                              handleImportTable(
                                                                  database,
                                                                  schema,
                                                                  true,
                                                              )
                                                        : undefined
                                                }
                                                onViewERDiagram={handleViewNestedERDiagram}
                                                onEditColumn={(t_name, c, schema, database) =>
                                                    setModifyColumnModal({
                                                        isOpen: true,
                                                        tableName: t_name,
                                                        column: c,
                                                        schema,
                                                        database,
                                                    })
                                                }
                                                onAddIndex={(t_name, schema, database) =>
                                                    setCreateIndexModal({
                                                        isOpen: true,
                                                        tableName: t_name,
                                                        schema,
                                                        database,
                                                    })
                                                }
                                                onDropIndex={async (
                                                    t_name,
                                                    name,
                                                    schema,
                                                    database,
                                                ) => {
                                                    if (
                                                        await ask(
                                                            t('sidebar.deleteIndexConfirm', {name}),
                                                            {
                                                                title: t('sidebar.deleteIndex'),
                                                                kind: 'warning',
                                                            },
                                                        )
                                                    ) {
                                                        try {
                                                            await client.call('drop_index_action', {
                                                                connectionId: activeConnectionId!,
                                                                table: t_name,
                                                                indexName: name,
                                                                schema,
                                                                database,
                                                            });
                                                            setSchemaVersion((v) => v + 1);
                                                        } catch (e) {
                                                            showAlert(
                                                                t('sidebar.failDeleteIndex') +
                                                                    toErrorMessage(e),
                                                                {
                                                                    title: t('common.error'),
                                                                    kind: 'error',
                                                                },
                                                            );
                                                        }
                                                    }
                                                }}
                                                onAddForeignKey={(t_name, schema, database) =>
                                                    setCreateForeignKeyModal({
                                                        isOpen: true,
                                                        tableName: t_name,
                                                        schema,
                                                        database,
                                                    })
                                                }
                                                onDropForeignKey={async (
                                                    t_name,
                                                    name,
                                                    schema,
                                                    database,
                                                ) => {
                                                    if (
                                                        await ask(
                                                            t('sidebar.deleteFkConfirm', {name}),
                                                            {
                                                                title: t('sidebar.deleteFk'),
                                                                kind: 'warning',
                                                            },
                                                        )
                                                    ) {
                                                        try {
                                                            await client.call(
                                                                'drop_foreign_key_action',
                                                                {
                                                                    connectionId:
                                                                        activeConnectionId!,
                                                                    table: t_name,
                                                                    fkName: name,
                                                                    schema,
                                                                    database,
                                                                },
                                                            );
                                                            setSchemaVersion((v) => v + 1);
                                                        } catch (e) {
                                                            showAlert(toErrorMessage(e), {
                                                                title: t('common.error'),
                                                                kind: 'error',
                                                            });
                                                        }
                                                    }
                                                }}
                                                onCreateTable={(schema, database) =>
                                                    openCreateTableModal({
                                                        kind: 'nested',
                                                        schema,
                                                        database,
                                                    })
                                                }
                                                onCreateView={(schema, database) =>
                                                    setViewEditorModal({
                                                        isOpen: true,
                                                        isNewView: true,
                                                        schema,
                                                        database,
                                                    })
                                                }
                                                onCreateTrigger={(schema, database) =>
                                                    setTriggerEditorModal({
                                                        isOpen: true,
                                                        isNewTrigger: true,
                                                        schema,
                                                        database,
                                                    })
                                                }
                                                onCreateSchema={
                                                    canCreateSchema
                                                        ? () =>
                                                              setCreateContainer({
                                                                  kind: 'schema',
                                                                  database: dbName,
                                                                  selected:
                                                                      nestedDatabaseDataMap[dbName]
                                                                          ?.selectedSchemas ?? [],
                                                              })
                                                        : undefined
                                                }
                                                onSetDefaultSchema={(schema) =>
                                                    handleSetDefaultDatabase(schema, dbName)
                                                }
                                                showTriggers={activeCapabilities?.triggers === true}
                                            />
                                        ))}
                                    </div>
                                ) : (
                                    <>
                                        {/* MySQL/SQLite: Flat layout */}
                                        {(() => {
                                            const dbLabel =
                                                isMultiDatabaseCapable(activeCapabilities) &&
                                                selectedDatabases.length === 1
                                                    ? selectedDatabases[0]
                                                    : activeDatabaseName;
                                            return dbLabel ? (
                                                <div className="flex items-center gap-1.5 px-3 py-1.5 border-b border-default">
                                                    <Database
                                                        size={14}
                                                        className="text-accent shrink-0"
                                                    />
                                                    <span className="text-sm font-medium text-secondary truncate">
                                                        {dbLabel}
                                                    </span>
                                                </div>
                                            ) : null;
                                        })()}
                                        <div className="flex items-center justify-between px-3 py-1">
                                            <span className="text-[10px] text-muted opacity-80 uppercase tracking-wider">
                                                {t('sidebar.objectSummary')}
                                            </span>
                                            <span className="text-[10px] text-muted opacity-60">
                                                {formatObjectCount(
                                                    tables.length,
                                                    views.length,
                                                    routines.length,
                                                    triggers.length,
                                                )}
                                            </span>
                                        </div>

                                        {renderFlatPinnedGroup()}

                                        {/* Tables */}
                                        <Accordion
                                            title={`${t('sidebar.tables')} (${tables.length})`}
                                            isOpen={tablesOpen}
                                            onToggle={() => setTablesOpen(!tablesOpen)}
                                            actions={
                                                <div className="flex items-center gap-1 mr-2.5">
                                                    <button
                                                        onClick={(e) => {
                                                            e.stopPropagation();
                                                            if (refreshTables) refreshTables();
                                                        }}
                                                        className="p-1 rounded hover:bg-surface-secondary text-muted hover:text-primary transition-colors"
                                                        title={
                                                            t('sidebar.refreshTables') ||
                                                            'Refresh Tables'
                                                        }
                                                    >
                                                        <RefreshCw size={14} />
                                                    </button>
                                                    {supportsManageTables(activeCapabilities) && (
                                                        <button
                                                            onClick={(e) => {
                                                                e.stopPropagation();
                                                                openCreateTableModal({
                                                                    kind: 'connection',
                                                                    schema: null,
                                                                });
                                                            }}
                                                            className="p-1 rounded hover:bg-surface-secondary text-muted hover:text-primary transition-colors"
                                                            title="Create New Table"
                                                        >
                                                            <Plus size={14} />
                                                        </button>
                                                    )}
                                                </div>
                                            }
                                        >
                                            {(() => {
                                                const filteredTables = fuzzyFilter(
                                                    tables,
                                                    tableFilter,
                                                    (tbl) => tbl.name,
                                                );
                                                return (
                                                    <>
                                                        {tables.length > 0 && (
                                                            <TableFilterInput
                                                                value={tableFilter}
                                                                onChange={setTableFilter}
                                                                hasMatch={filteredTables.length > 0}
                                                                onOpenFirstMatch={() =>
                                                                    handleOpenTable(
                                                                        filteredTables[0].name,
                                                                    )
                                                                }
                                                            />
                                                        )}
                                                        {filteredTables.length === 0 ? (
                                                            <div className="text-center p-2 text-xs text-muted italic">
                                                                {tableFilter
                                                                    ? t('sidebar.noTablesMatch')
                                                                    : t('sidebar.noTables')}
                                                            </div>
                                                        ) : (
                                                            <div>
                                                                {filteredTables.map((table) =>
                                                                    renderFlatTable(table),
                                                                )}
                                                            </div>
                                                        )}
                                                    </>
                                                );
                                            })()}
                                        </Accordion>

                                        {/* Views */}
                                        {activeCapabilities?.views !== false && (
                                            <Accordion
                                                title={`${t('sidebar.views')} (${views.length})`}
                                                isOpen={viewsOpen}
                                                onToggle={() => setViewsOpen(!viewsOpen)}
                                                actions={
                                                    <div className="flex items-center gap-1 mr-2.5">
                                                        <button
                                                            onClick={(e) => {
                                                                e.stopPropagation();
                                                                if (refreshViews) refreshViews();
                                                            }}
                                                            className="p-1 rounded hover:bg-surface-secondary text-muted hover:text-primary transition-colors"
                                                            title={
                                                                t('sidebar.refreshViews') ||
                                                                'Refresh Views'
                                                            }
                                                        >
                                                            <RefreshCw size={14} />
                                                        </button>
                                                        <button
                                                            onClick={(e) => {
                                                                e.stopPropagation();
                                                                setViewEditorModal({
                                                                    isOpen: true,
                                                                    isNewView: true,
                                                                });
                                                            }}
                                                            className="p-1 rounded hover:bg-surface-secondary text-muted hover:text-primary transition-colors"
                                                            title={
                                                                t('sidebar.createView') ||
                                                                'Create New View'
                                                            }
                                                        >
                                                            <Plus size={14} />
                                                        </button>
                                                    </div>
                                                }
                                            >
                                                {views.length === 0 ? (
                                                    <div className="text-center p-2 text-xs text-muted italic">
                                                        {t('sidebar.noViews')}
                                                    </div>
                                                ) : (
                                                    <div>
                                                        {views.map((view) => renderFlatView(view))}
                                                    </div>
                                                )}
                                            </Accordion>
                                        )}

                                        {/* Triggers (flat layout) */}
                                        {activeCapabilities?.triggers === true && (
                                            <Accordion
                                                title={`${t('sidebar.triggers')} (${triggers.length})`}
                                                isOpen={triggersOpenFlat}
                                                onToggle={() =>
                                                    setTriggersOpenFlat(!triggersOpenFlat)
                                                }
                                                actions={
                                                    <div className="flex items-center gap-1 mr-2.5">
                                                        <button
                                                            onClick={(e) => {
                                                                e.stopPropagation();
                                                                if (refreshTriggers)
                                                                    refreshTriggers();
                                                            }}
                                                            className="p-1 rounded hover:bg-surface-secondary text-muted hover:text-primary transition-colors"
                                                            title={
                                                                t('sidebar.refreshTriggers') ||
                                                                'Refresh Triggers'
                                                            }
                                                        >
                                                            <RefreshCw size={14} />
                                                        </button>
                                                        <button
                                                            onClick={(e) => {
                                                                e.stopPropagation();
                                                                setTriggerEditorModal({
                                                                    isOpen: true,
                                                                    isNewTrigger: true,
                                                                });
                                                            }}
                                                            className="p-1 rounded hover:bg-surface-secondary text-muted hover:text-primary transition-colors"
                                                            title={
                                                                t('sidebar.createTrigger') ||
                                                                'Create New Trigger'
                                                            }
                                                        >
                                                            <Plus size={14} />
                                                        </button>
                                                    </div>
                                                }
                                            >
                                                {triggers.length > 0 && (
                                                    <div className="px-2 py-1">
                                                        <div className="relative flex items-center">
                                                            <Search
                                                                size={11}
                                                                className="absolute left-2 text-muted pointer-events-none"
                                                            />
                                                            <input
                                                                autoCorrect="off"
                                                                autoCapitalize="off"
                                                                autoComplete="off"
                                                                spellCheck={false}
                                                                type="text"
                                                                value={triggerFilterFlat}
                                                                onChange={(e) =>
                                                                    setTriggerFilterFlat(
                                                                        e.target.value,
                                                                    )
                                                                }
                                                                placeholder={t(
                                                                    'sidebar.filterTriggers',
                                                                )}
                                                                className="w-full bg-surface-secondary text-xs text-secondary placeholder:text-muted rounded pl-6 pr-6 py-1 border border-default focus:outline-none focus:border-focus/50"
                                                                onClick={(e) => e.stopPropagation()}
                                                            />
                                                            {triggerFilterFlat && (
                                                                <button
                                                                    onClick={(e) => {
                                                                        e.stopPropagation();
                                                                        setTriggerFilterFlat('');
                                                                    }}
                                                                    className="absolute right-1.5 text-muted hover:text-primary"
                                                                >
                                                                    <X size={11} />
                                                                </button>
                                                            )}
                                                        </div>
                                                    </div>
                                                )}
                                                {(() => {
                                                    const filtered = fuzzyFilter(
                                                        triggers,
                                                        triggerFilterFlat,
                                                        (tr) => tr.name,
                                                    );
                                                    return filtered.length === 0 ? (
                                                        <div className="text-center p-2 text-xs text-muted italic">
                                                            {triggerFilterFlat
                                                                ? t('sidebar.noTriggersMatch')
                                                                : t('sidebar.noTriggers')}
                                                        </div>
                                                    ) : (
                                                        <div>
                                                            {filtered.map((trigger) => (
                                                                <SidebarTriggerItem
                                                                    key={trigger.name}
                                                                    trigger={trigger}
                                                                    connectionId={
                                                                        activeConnectionId!
                                                                    }
                                                                    onContextMenu={
                                                                        handleContextMenu
                                                                    }
                                                                    onDoubleClick={
                                                                        handleTriggerDoubleClick
                                                                    }
                                                                />
                                                            ))}
                                                        </div>
                                                    );
                                                })()}
                                            </Accordion>
                                        )}

                                        {/* Routines */}
                                        {activeCapabilities?.routines === true && (
                                            <Accordion
                                                title={`${t('sidebar.routines')} (${routines.length})`}
                                                isOpen={routinesOpen}
                                                onToggle={() => setRoutinesOpen(!routinesOpen)}
                                                actions={
                                                    <div className="flex items-center gap-1 mr-2.5">
                                                        {routineError && (
                                                            <MetadataErrorIndicator
                                                                error={routineError}
                                                                title={t(
                                                                    'sidebar.routineMetadataErrorTitle',
                                                                )}
                                                            />
                                                        )}
                                                        <button
                                                            onClick={(e) => {
                                                                e.stopPropagation();
                                                                if (refreshRoutines)
                                                                    refreshRoutines();
                                                            }}
                                                            className="p-1 rounded hover:bg-surface-secondary text-muted hover:text-primary transition-colors"
                                                            title={
                                                                t('sidebar.refreshRoutines') ||
                                                                'Refresh Routines'
                                                            }
                                                        >
                                                            <RefreshCw size={14} />
                                                        </button>
                                                        {activeCapabilities?.routine_management ===
                                                            true && (
                                                            <button
                                                                onClick={(e) => {
                                                                    e.stopPropagation();
                                                                    handleContextMenu(
                                                                        e,
                                                                        'routines-new',
                                                                        'routines-new',
                                                                        t('routines.newRoutine'),
                                                                    );
                                                                }}
                                                                className="p-1 rounded hover:bg-surface-secondary text-muted hover:text-primary transition-colors"
                                                                title={t('routines.newRoutine')}
                                                            >
                                                                <Plus size={14} />
                                                            </button>
                                                        )}
                                                    </div>
                                                }
                                            >
                                                {routines.length === 0 ? (
                                                    <div className="text-center p-2 text-xs text-muted italic">
                                                        {t('sidebar.noRoutines')}
                                                    </div>
                                                ) : (
                                                    <div className="flex flex-col">
                                                        {/* Functions */}
                                                        {groupedRoutines.functions.length > 0 && (
                                                            <div className="mb-2">
                                                                <SidebarRoutineGroupHeader
                                                                    label={t('sidebar.functions')}
                                                                    count={
                                                                        groupedRoutines.functions
                                                                            .length
                                                                    }
                                                                    isOpen={functionsOpen}
                                                                    onToggle={() =>
                                                                        setFunctionsOpen(
                                                                            !functionsOpen,
                                                                        )
                                                                    }
                                                                />
                                                                {functionsOpen &&
                                                                    groupedRoutines.functions.map(
                                                                        (routine) => (
                                                                            <SidebarRoutineItem
                                                                                key={routineLabel(
                                                                                    routine.name,
                                                                                    routine.identity_args,
                                                                                )}
                                                                                routine={routine}
                                                                                connectionId={
                                                                                    activeConnectionId!
                                                                                }
                                                                                onContextMenu={
                                                                                    handleContextMenu
                                                                                }
                                                                                onDoubleClick={
                                                                                    handleRoutineDoubleClick
                                                                                }
                                                                            />
                                                                        ),
                                                                    )}
                                                            </div>
                                                        )}

                                                        {/* Procedures */}
                                                        {groupedRoutines.procedures.length > 0 && (
                                                            <div>
                                                                <SidebarRoutineGroupHeader
                                                                    label={t('sidebar.procedures')}
                                                                    count={
                                                                        groupedRoutines.procedures
                                                                            .length
                                                                    }
                                                                    isOpen={proceduresOpen}
                                                                    onToggle={() =>
                                                                        setProceduresOpen(
                                                                            !proceduresOpen,
                                                                        )
                                                                    }
                                                                />
                                                                {proceduresOpen &&
                                                                    groupedRoutines.procedures.map(
                                                                        (routine) => (
                                                                            <SidebarRoutineItem
                                                                                key={routineLabel(
                                                                                    routine.name,
                                                                                    routine.identity_args,
                                                                                )}
                                                                                routine={routine}
                                                                                connectionId={
                                                                                    activeConnectionId!
                                                                                }
                                                                                onContextMenu={
                                                                                    handleContextMenu
                                                                                }
                                                                                onDoubleClick={
                                                                                    handleRoutineDoubleClick
                                                                                }
                                                                            />
                                                                        ),
                                                                    )}
                                                            </div>
                                                        )}
                                                    </div>
                                                )}
                                            </Accordion>
                                        )}
                                    </>
                                )}
                            </>
                        ))}
                </div>
            </aside>

            {/* Context Menu */}
            {contextMenu && (
                <ContextMenu
                    x={contextMenu.x}
                    y={contextMenu.y}
                    boundaryRight={64 + sidebarWidth}
                    onClose={() => setContextMenu(null)}
                    items={
                        contextMenu.type === 'table'
                            ? (() => {
                                  const ctxSchema =
                                      contextMenu.data && 'schema' in contextMenu.data
                                          ? contextMenu.data.schema
                                          : undefined;
                                  const ctxDatabase =
                                      (contextMenu.data && 'database' in contextMenu.data
                                          ? contextMenu.data.database
                                          : undefined) ?? undefined;
                                  return [
                                      {
                                          label: t('sidebar.showData'),
                                          icon: PlaySquare,
                                          action: () => {
                                              objectNavigation?.open(
                                                  contextMenu.id,
                                                  ctxSchema,
                                                  undefined,
                                                  ctxDatabase,
                                              );
                                          },
                                      },
                                      pinMenuItem(
                                          {kind: 'table', name: contextMenu.id},
                                          ctxDatabase,
                                          ctxSchema,
                                      ),
                                      {
                                          label: t('sidebar.newConsole'),
                                          icon: FileCode,
                                          action: () => {
                                              objectNavigation?.newConsole(
                                                  contextMenu.id,
                                                  ctxSchema,
                                                  ctxDatabase,
                                              );
                                          },
                                      },
                                      {
                                          label: t('sidebar.countRows'),
                                          icon: Hash,
                                          action: () => {
                                              objectNavigation?.count(
                                                  contextMenu.id,
                                                  ctxSchema,
                                                  undefined,
                                                  ctxDatabase,
                                              );
                                          },
                                      },
                                      {
                                          label: t('sidebar.viewSchema'),
                                          icon: FileText,
                                          disabled: !activeConnectionId,
                                          action: () => {
                                              if (!activeConnectionId) return;
                                              setSchemaModal({
                                                  connectionId: activeConnectionId!,
                                                  tableName: contextMenu.id,
                                                  schema: ctxSchema ?? activeSchema ?? undefined,
                                              });
                                          },
                                      },
                                      {
                                          label: t('sidebar.schemaNotes'),
                                          icon: NotebookPen,
                                          disabled: !activeConnectionId,
                                          action: () => {
                                              if (!activeConnectionId) return;
                                              setSchemaNotesModal({
                                                  connectionId: activeConnectionId,
                                                  tableName: contextMenu.id,
                                                  schema: ctxSchema ?? activeSchema ?? undefined,
                                                  database: ctxDatabase,
                                              });
                                          },
                                      },
                                      activeCapabilities?.no_connection_required !== true
                                          ? {
                                                label: t('sidebar.viewERDiagram'),
                                                icon: Network,
                                                action: async () => {
                                                    try {
                                                        await openSchemaDiagram({
                                                            connectionId: activeConnectionId || '',
                                                            connectionName:
                                                                activeConnectionName || 'Unknown',
                                                            databaseName:
                                                                ctxDatabase ||
                                                                activeDatabaseName ||
                                                                'Unknown',
                                                            focusTable: contextMenu.id,
                                                            ...(ctxSchema
                                                                ? {schema: ctxSchema}
                                                                : {}),
                                                            ...(ctxDatabase
                                                                ? {database: ctxDatabase}
                                                                : {}),
                                                        });
                                                    } catch (e) {
                                                        console.error(
                                                            'Failed to open ER Diagram window:',
                                                            e,
                                                        );
                                                    }
                                                },
                                            }
                                          : null,
                                      supportsManageTables(activeCapabilities)
                                          ? {
                                                label: t('sidebar.generateSQL'),
                                                icon: FileCode,
                                                disabled: !activeConnectionId,
                                                action: () => {
                                                    if (!activeConnectionId) return;
                                                    setGenerateSQLModal({
                                                        connectionId: activeConnectionId!,
                                                        tableName: contextMenu.id,
                                                        schema:
                                                            ctxSchema ?? activeSchema ?? undefined,
                                                        database: ctxDatabase,
                                                    });
                                                },
                                            }
                                          : null,
                                      supportsManageTables(activeCapabilities)
                                          ? {
                                                label: t('clipboardImport.contextMenuLabel'),
                                                icon: Clipboard,
                                                action: () => {
                                                    setClipboardImportSchema(ctxSchema);
                                                    setIsClipboardImportOpen(true);
                                                },
                                            }
                                          : null,
                                      supportsManageTables(activeCapabilities) &&
                                      supportsTransactionalBatch(activeCapabilities)
                                          ? {
                                                label: t('testRows.contextMenuLabel'),
                                                icon: Sparkles,
                                                disabled: !activeConnectionId,
                                                action: () => {
                                                    if (!activeConnectionId) return;
                                                    setGenerateTestRowsModal({
                                                        connectionId: activeConnectionId,
                                                        table: contextMenu.id,
                                                        schema:
                                                            ctxSchema ?? activeSchema ?? undefined,
                                                        database: ctxDatabase,
                                                    });
                                                },
                                            }
                                          : null,
                                      tableTransferCapabilities &&
                                      canTransferFrom(
                                          tableTransferCapabilities.pairs,
                                          activeDriver ?? '',
                                      )
                                          ? {
                                                label: t('tableRowTransfer.contextMenuLabel'),
                                                icon: ArrowRightLeft,
                                                action: () =>
                                                    setTransferModal({
                                                        table: contextMenu.id,
                                                        schema:
                                                            ctxSchema ?? activeSchema ?? undefined,
                                                        database: ctxDatabase,
                                                    }),
                                            }
                                          : null,
                                      supportsTableExport(activeCapabilities)
                                          ? {
                                                label: t('tableTransfer.exportMenu'),
                                                icon: FileDown,
                                                disabled: !activeConnectionId,
                                                action: () =>
                                                    setExportTableModal({
                                                        table: contextMenu.id,
                                                        schema:
                                                            ctxSchema ?? activeSchema ?? undefined,
                                                        database: ctxDatabase,
                                                    }),
                                            }
                                          : null,
                                      createCopyNameItem(contextMenu.id, ctxSchema),
                                      supportsManageTables(activeCapabilities)
                                          ? {
                                                label: t('sidebar.addColumn'),
                                                icon: Plus,
                                                action: () =>
                                                    setModifyColumnModal({
                                                        isOpen: true,
                                                        tableName: contextMenu.id,
                                                        column: null,
                                                        schema: ctxSchema,
                                                        database: ctxDatabase,
                                                    }),
                                            }
                                          : null,
                                      supportsManageTables(activeCapabilities)
                                          ? {
                                                label: t('sidebar.deleteTable'),
                                                icon: Trash2,
                                                danger: true,
                                                action: async () => {
                                                    if (!activeConnectionId) return;
                                                    if (
                                                        await ask(
                                                            t('sidebar.deleteTableConfirm', {
                                                                table: contextMenu.id,
                                                            }),
                                                            {
                                                                title: t('sidebar.deleteTable'),
                                                                kind: 'warning',
                                                            },
                                                        )
                                                    ) {
                                                        try {
                                                            const dropSql = await buildDropTableSql(
                                                                activeCapabilities,
                                                                () =>
                                                                    client.call(
                                                                        'get_drop_table_sql',
                                                                        {
                                                                            connectionId:
                                                                                activeConnectionId,
                                                                            table: contextMenu.id,
                                                                            ...(ctxSchema
                                                                                ? {
                                                                                      schema: ctxSchema,
                                                                                  }
                                                                                : {}),
                                                                            ...(ctxDatabase
                                                                                ? {
                                                                                      database:
                                                                                          ctxDatabase,
                                                                                  }
                                                                                : {}),
                                                                        },
                                                                    ),
                                                                contextMenu.id,
                                                                activeCapabilities ?? activeDriver,
                                                                ctxSchema,
                                                            );
                                                            await client.call('execute_query', {
                                                                connectionId: activeConnectionId,
                                                                query: dropSql,
                                                                ...(ctxSchema
                                                                    ? {schema: ctxSchema}
                                                                    : {}),
                                                                ...(ctxDatabase
                                                                    ? {database: ctxDatabase}
                                                                    : {}),
                                                            });
                                                            // A nested multi-db table's drop must refresh that
                                                            // database's own schema data — the generic
                                                            // connection-level refreshTables() calls get_tables
                                                            // with no database override, which for a multi-db
                                                            // opt-in connection sends the raw unresolved
                                                            // selection to the plugin and (pre-driver.rs fix)
                                                            // crashed the whole sidebar with "dbname not found".
                                                            if (ctxDatabase) {
                                                                await refreshNestedSchemaData(
                                                                    ctxDatabase,
                                                                    ctxSchema ?? 'public',
                                                                );
                                                            } else if (refreshTables) {
                                                                refreshTables();
                                                            }
                                                        } catch (e) {
                                                            console.error(e);
                                                            showAlert(
                                                                t('sidebar.failDeleteTable') +
                                                                    String(e),
                                                                {kind: 'error'},
                                                            );
                                                        }
                                                    }
                                                },
                                            }
                                          : null,
                                  ].filter(Boolean) as ContextMenuItem[];
                              })()
                            : contextMenu.type === 'index'
                              ? ([
                                    {
                                        label: t('objectDetails.viewDetails'),
                                        icon: FileText,
                                        action: () => {
                                            if (
                                                contextMenu.data &&
                                                'objectDetails' in contextMenu.data &&
                                                contextMenu.data.objectDetails
                                            ) {
                                                setObjectDetails(contextMenu.data.objectDetails);
                                            }
                                        },
                                    },
                                    {
                                        label: t('sidebar.copyName'),
                                        icon: Copy,
                                        action: async () => {
                                            try {
                                                await copyTextToClipboard(contextMenu.id);
                                                showAlert(t('common.copied'), {kind: 'info'});
                                            } catch (error) {
                                                console.error('Failed to copy index name:', error);
                                                showAlert(t('common.error'), {kind: 'error'});
                                            }
                                        },
                                    },
                                    supportsManageTables(activeCapabilities)
                                        ? {
                                              label: t('sidebar.deleteIndex'),
                                              icon: Trash2,
                                              danger: true,
                                              action: async () => {
                                                  if (
                                                      contextMenu.data &&
                                                      'tableName' in contextMenu.data
                                                  ) {
                                                      const t_name = contextMenu.data.tableName;
                                                      const ctxSchema =
                                                          'schema' in contextMenu.data
                                                              ? contextMenu.data.schema
                                                              : undefined;
                                                      const ctxDatabase =
                                                          ('database' in contextMenu.data
                                                              ? contextMenu.data.database
                                                              : undefined) ?? undefined;
                                                      if (
                                                          await ask(
                                                              t('sidebar.deleteIndexConfirm', {
                                                                  name: contextMenu.id,
                                                              }),
                                                              {
                                                                  title: t('sidebar.deleteIndex'),
                                                                  kind: 'warning',
                                                              },
                                                          )
                                                      ) {
                                                          try {
                                                              await client.call(
                                                                  'drop_index_action',
                                                                  {
                                                                      connectionId:
                                                                          activeConnectionId!,
                                                                      table: t_name,
                                                                      indexName: contextMenu.id,
                                                                      ...(ctxSchema
                                                                          ? {schema: ctxSchema}
                                                                          : {}),
                                                                      ...(ctxDatabase
                                                                          ? {database: ctxDatabase}
                                                                          : {}),
                                                                  },
                                                              );
                                                              setSchemaVersion((v) => v + 1);
                                                          } catch (e) {
                                                              showAlert(
                                                                  t('sidebar.failDeleteIndex') +
                                                                      String(e),
                                                                  {
                                                                      title: t('common.error'),
                                                                      kind: 'error',
                                                                  },
                                                              );
                                                          }
                                                      }
                                                  }
                                              },
                                          }
                                        : null,
                                ].filter(Boolean) as ContextMenuItem[])
                              : contextMenu.type === 'foreign_key'
                                ? ([
                                      {
                                          label: t('objectDetails.viewDetails'),
                                          icon: FileText,
                                          action: () => {
                                              if (
                                                  contextMenu.data &&
                                                  'objectDetails' in contextMenu.data &&
                                                  contextMenu.data.objectDetails
                                              ) {
                                                  setObjectDetails(contextMenu.data.objectDetails);
                                              }
                                          },
                                      },
                                      {
                                          label: t('sidebar.copyName'),
                                          icon: Copy,
                                          action: () =>
                                              navigator.clipboard.writeText(contextMenu.id),
                                      },
                                      supportsManageTables(activeCapabilities)
                                          ? {
                                                label: t('sidebar.deleteFk'),
                                                icon: Trash2,
                                                danger: true,
                                                action: async () => {
                                                    if (
                                                        contextMenu.data &&
                                                        'tableName' in contextMenu.data
                                                    ) {
                                                        const t_name = contextMenu.data.tableName;
                                                        const ctxSchema =
                                                            'schema' in contextMenu.data
                                                                ? contextMenu.data.schema
                                                                : undefined;
                                                        const ctxDatabase =
                                                            ('database' in contextMenu.data
                                                                ? contextMenu.data.database
                                                                : undefined) ?? undefined;
                                                        if (
                                                            await ask(
                                                                t('sidebar.deleteFkConfirm', {
                                                                    name: contextMenu.id,
                                                                }),
                                                                {
                                                                    title: t('sidebar.deleteFk'),
                                                                    kind: 'warning',
                                                                },
                                                            )
                                                        ) {
                                                            try {
                                                                await client.call(
                                                                    'drop_foreign_key_action',
                                                                    {
                                                                        connectionId:
                                                                            activeConnectionId!,
                                                                        table: t_name,
                                                                        fkName: contextMenu.id,
                                                                        ...(ctxSchema
                                                                            ? {schema: ctxSchema}
                                                                            : {}),
                                                                        ...(ctxDatabase
                                                                            ? {
                                                                                  database:
                                                                                      ctxDatabase,
                                                                              }
                                                                            : {}),
                                                                    },
                                                                );
                                                                setSchemaVersion((v) => v + 1);
                                                            } catch (e) {
                                                                showAlert(String(e), {
                                                                    kind: 'error',
                                                                });
                                                            }
                                                        }
                                                    }
                                                },
                                            }
                                          : null,
                                  ].filter(Boolean) as ContextMenuItem[])
                                : contextMenu.type === 'folder_indexes'
                                  ? supportsManageTables(activeCapabilities)
                                      ? [
                                            {
                                                label: t('sidebar.addIndex'),
                                                icon: Plus,
                                                action: () => {
                                                    if (
                                                        contextMenu.data &&
                                                        'tableName' in contextMenu.data
                                                    ) {
                                                        const folderSchema =
                                                            'schema' in contextMenu.data
                                                                ? contextMenu.data.schema
                                                                : undefined;
                                                        const folderDatabase =
                                                            ('database' in contextMenu.data
                                                                ? contextMenu.data.database
                                                                : undefined) ?? undefined;
                                                        setCreateIndexModal({
                                                            isOpen: true,
                                                            tableName: contextMenu.data.tableName,
                                                            schema: folderSchema,
                                                            database: folderDatabase,
                                                        });
                                                    }
                                                },
                                            },
                                        ]
                                      : []
                                  : contextMenu.type === 'folder_fks'
                                    ? supportsManageTables(activeCapabilities)
                                        ? [
                                              {
                                                  label: t('sidebar.addFk'),
                                                  icon: Plus,
                                                  action: () => {
                                                      if (
                                                          contextMenu.data &&
                                                          'tableName' in contextMenu.data
                                                      ) {
                                                          const folderSchema =
                                                              'schema' in contextMenu.data
                                                                  ? contextMenu.data.schema
                                                                  : undefined;
                                                          const folderDatabase =
                                                              ('database' in contextMenu.data
                                                                  ? contextMenu.data.database
                                                                  : undefined) ?? undefined;
                                                          setCreateForeignKeyModal({
                                                              isOpen: true,
                                                              tableName: contextMenu.data.tableName,
                                                              schema: folderSchema,
                                                              database: folderDatabase,
                                                          });
                                                      }
                                                  },
                                              },
                                          ]
                                        : []
                                    : contextMenu.type === 'view'
                                      ? (() => {
                                            const viewCtxSchema =
                                                contextMenu.data && 'schema' in contextMenu.data
                                                    ? contextMenu.data.schema
                                                    : undefined;
                                            const viewCtxDatabase =
                                                (contextMenu.data && 'database' in contextMenu.data
                                                    ? contextMenu.data.database
                                                    : undefined) ?? undefined;
                                            return [
                                                {
                                                    label: t('sidebar.showData'),
                                                    icon: PlaySquare,
                                                    action: () => {
                                                        objectNavigation?.open(
                                                            contextMenu.id,
                                                            viewCtxSchema,
                                                            undefined,
                                                            viewCtxDatabase,
                                                        );
                                                    },
                                                },
                                                pinMenuItem(
                                                    {kind: 'view', name: contextMenu.id},
                                                    viewCtxDatabase,
                                                    viewCtxSchema,
                                                ),
                                                {
                                                    label: t('sidebar.countRows'),
                                                    icon: Hash,
                                                    action: () => {
                                                        objectNavigation?.count(
                                                            contextMenu.id,
                                                            viewCtxSchema,
                                                            undefined,
                                                            viewCtxDatabase,
                                                        );
                                                    },
                                                },
                                                ...createViewDefinitionContextItems(
                                                    contextMenu.id,
                                                    viewCtxSchema,
                                                    false,
                                                ),
                                                {
                                                    label: t('sidebar.editView'),
                                                    icon: Edit,
                                                    action: () => {
                                                        setViewEditorModal({
                                                            isOpen: true,
                                                            viewName: contextMenu.id,
                                                            isNewView: false,
                                                            schema: viewCtxSchema,
                                                            database: viewCtxDatabase,
                                                        });
                                                    },
                                                },
                                                createCopyNameItem(contextMenu.id, viewCtxSchema),
                                                {
                                                    label: t('sidebar.dropView'),
                                                    icon: Trash2,
                                                    danger: true,
                                                    action: async () => {
                                                        if (
                                                            await ask(
                                                                t('sidebar.dropViewConfirm', {
                                                                    view: contextMenu.id,
                                                                }),
                                                                {
                                                                    title: t('sidebar.dropView'),
                                                                    kind: 'warning',
                                                                },
                                                            )
                                                        ) {
                                                            try {
                                                                await client.call('drop_view', {
                                                                    connectionId:
                                                                        activeConnectionId!,
                                                                    viewName: contextMenu.id,
                                                                    ...((viewCtxSchema ??
                                                                    activeSchema)
                                                                        ? {
                                                                              schema:
                                                                                  viewCtxSchema ??
                                                                                  activeSchema ??
                                                                                  undefined,
                                                                          }
                                                                        : {}),
                                                                    ...(viewCtxDatabase
                                                                        ? {
                                                                              database:
                                                                                  viewCtxDatabase,
                                                                          }
                                                                        : {}),
                                                                });
                                                                refreshObjectScope(
                                                                    viewCtxSchema ??
                                                                        activeSchema ??
                                                                        undefined,
                                                                    viewCtxDatabase,
                                                                    () => {
                                                                        if (refreshViews)
                                                                            refreshViews();
                                                                    },
                                                                );
                                                            } catch (e) {
                                                                console.error(e);
                                                                showAlert(
                                                                    t('sidebar.failDropView') +
                                                                        String(e),
                                                                    {kind: 'error'},
                                                                );
                                                            }
                                                        }
                                                    },
                                                },
                                            ];
                                        })()
                                      : contextMenu.type === 'materialized_view'
                                        ? (() => {
                                              const mvCtxSchema =
                                                  contextMenu.data && 'schema' in contextMenu.data
                                                      ? contextMenu.data.schema
                                                      : undefined;
                                              const mvCtxDatabase =
                                                  (contextMenu.data &&
                                                  'database' in contextMenu.data
                                                      ? contextMenu.data.database
                                                      : undefined) ?? undefined;
                                              return [
                                                  {
                                                      label: t('sidebar.showData'),
                                                      icon: PlaySquare,
                                                      action: () => {
                                                          objectNavigation?.open(
                                                              contextMenu.id,
                                                              mvCtxSchema,
                                                              {materialized: true},
                                                              mvCtxDatabase,
                                                          );
                                                      },
                                                  },
                                                  pinMenuItem(
                                                      {kind: 'view', name: contextMenu.id},
                                                      mvCtxDatabase,
                                                      mvCtxSchema,
                                                  ),
                                                  {
                                                      label: t('sidebar.countRows'),
                                                      icon: Hash,
                                                      action: () => {
                                                          objectNavigation?.count(
                                                              contextMenu.id,
                                                              mvCtxSchema,
                                                              undefined,
                                                              mvCtxDatabase,
                                                          );
                                                      },
                                                  },
                                                  {
                                                      label: t('sidebar.refreshMaterializedView'),
                                                      icon: RefreshCw,
                                                      action: async () => {
                                                          const mvName = contextMenu.id;
                                                          setRefreshingMatView(mvName);
                                                          try {
                                                              await client.call(
                                                                  'refresh_materialized_view',
                                                                  {
                                                                      connectionId:
                                                                          activeConnectionId!,
                                                                      viewName: mvName,
                                                                      ...(mvCtxSchema
                                                                          ? {schema: mvCtxSchema}
                                                                          : {}),
                                                                      ...(mvCtxDatabase
                                                                          ? {
                                                                                database:
                                                                                    mvCtxDatabase,
                                                                            }
                                                                          : {}),
                                                                  },
                                                              );
                                                              showAlert(
                                                                  t('views.refreshSuccess', {
                                                                      view: mvName,
                                                                  }),
                                                                  {kind: 'info'},
                                                              );
                                                          } catch (e) {
                                                              console.error(e);
                                                              showAlert(
                                                                  t('views.refreshError') +
                                                                      String(e),
                                                                  {kind: 'error'},
                                                              );
                                                          } finally {
                                                              setRefreshingMatView(null);
                                                          }
                                                      },
                                                  },
                                                  ...createViewDefinitionContextItems(
                                                      contextMenu.id,
                                                      mvCtxSchema,
                                                      true,
                                                      mvCtxDatabase,
                                                  ),
                                                  createCopyNameItem(contextMenu.id, mvCtxSchema),
                                              ];
                                          })()
                                        : contextMenu.type === 'routine'
                                          ? (() => {
                                                const routineData =
                                                    contextMenu.data &&
                                                    'routine_type' in contextMenu.data
                                                        ? (contextMenu.data as RoutineInfo & {
                                                              schema?: string;
                                                              database?: string;
                                                          })
                                                        : null;
                                                const routineType =
                                                    routineData?.routine_type ?? 'PROCEDURE';
                                                const routineSchema =
                                                    routineData?.schema ??
                                                    activeSchema ??
                                                    undefined;
                                                const routineDatabase =
                                                    routineData?.database ?? undefined;
                                                const canManageRoutines =
                                                    activeCapabilities?.routine_management === true;
                                                return [
                                                    activeCapabilities?.routine_debug === 1 &&
                                                    !activeCapabilities.readonly &&
                                                    routineData &&
                                                    routineSchema &&
                                                    (routineDatabase || activeDatabaseName)
                                                        ? {
                                                              label: t('routineDebug.title'),
                                                              icon: Play,
                                                              action: () =>
                                                                  setDebugRoutine({
                                                                      routine: routineData,
                                                                      schema: routineSchema,
                                                                      database:
                                                                          routineDatabase ||
                                                                          activeDatabaseName ||
                                                                          '',
                                                                  }),
                                                          }
                                                        : null,
                                                    canManageRoutines
                                                        ? {
                                                              label: t('routines.menuRun'),
                                                              icon: Play,
                                                              action: () => {
                                                                  if (routineData) {
                                                                      setRunRoutineModal({
                                                                          routine: routineData,
                                                                          schema: routineSchema,
                                                                          database: routineDatabase,
                                                                      });
                                                                  }
                                                              },
                                                          }
                                                        : null,
                                                    {
                                                        label: t('sidebar.viewDefinition'),
                                                        icon: FileText,
                                                        action: () => {
                                                            objectNavigation?.openRoutineDefinition(
                                                                routineData ?? {
                                                                    name: contextMenu.id,
                                                                    routine_type: routineType,
                                                                },
                                                                routineSchema,
                                                                routineDatabase,
                                                            );
                                                            /* The fallback carries no signature, and
                                       cannot: it is built from a name alone. It
                                       is only reached when the menu was opened
                                       without the row's data. */
                                                        },
                                                    },
                                                    canManageRoutines
                                                        ? {
                                                              label: t('routines.menuEdit'),
                                                              icon: Edit,
                                                              action: async () => {
                                                                  try {
                                                                      const script =
                                                                          await client.call(
                                                                              'get_routine_edit_script',
                                                                              {
                                                                                  connectionId:
                                                                                      activeConnectionId!,
                                                                                  routineName:
                                                                                      contextMenu.id,
                                                                                  routineType:
                                                                                      routineType,
                                                                                  ...(routineSchema
                                                                                      ? {
                                                                                            schema: routineSchema,
                                                                                        }
                                                                                      : {}),
                                                                                  ...(routineDatabase
                                                                                      ? {
                                                                                            database:
                                                                                                routineDatabase,
                                                                                        }
                                                                                      : {}),
                                                                                  ...(routineData?.identity_args !=
                                                                                  null
                                                                                      ? {
                                                                                            identityArgs:
                                                                                                routineData.identity_args,
                                                                                        }
                                                                                      : {}),
                                                                              },
                                                                          );
                                                                      runQuery(
                                                                          script,
                                                                          `${contextMenu.id} Edit`,
                                                                          true,
                                                                          routineSchema,
                                                                          routineDatabase,
                                                                      );
                                                                  } catch (e) {
                                                                      console.error(e);
                                                                      showAlert(
                                                                          t(
                                                                              'sidebar.failGetRoutineDefinition',
                                                                          ) + String(e),
                                                                          {kind: 'error'},
                                                                      );
                                                                  }
                                                              },
                                                          }
                                                        : null,
                                                    canManageRoutines
                                                        ? {
                                                              label: t('routines.menuDrop'),
                                                              icon: Trash2,
                                                              danger: true,
                                                              action: () => {
                                                                  setRoutineDropConfirm({
                                                                      name: contextMenu.id,
                                                                      routineType,
                                                                      schema: routineSchema,
                                                                      database: routineDatabase,
                                                                      identityArgs:
                                                                          routineData?.identity_args,
                                                                  });
                                                              },
                                                          }
                                                        : null,
                                                    {
                                                        label: t('sidebar.copyName'),
                                                        icon: Copy,
                                                        action: () =>
                                                            navigator.clipboard.writeText(
                                                                contextMenu.id,
                                                            ),
                                                    },
                                                ].filter(Boolean) as ContextMenuItem[];
                                            })()
                                          : contextMenu.type === 'routines-new'
                                            ? (() => {
                                                  // Set when opened from a schema/database header; the flat layout uses the active schema.
                                                  const routineSchema = (
                                                      contextMenu.data as
                                                          {schema?: string} | undefined
                                                  )?.schema;
                                                  return [
                                                      {
                                                          label: t('routines.newProcedure'),
                                                          icon: FileCode,
                                                          action: () =>
                                                              handleNewRoutine(
                                                                  'PROCEDURE',
                                                                  routineSchema,
                                                              ),
                                                      },
                                                      {
                                                          label: t('routines.newFunction'),
                                                          icon: FileCode,
                                                          action: () =>
                                                              handleNewRoutine(
                                                                  'FUNCTION',
                                                                  routineSchema,
                                                              ),
                                                      },
                                                  ];
                                              })()
                                            : contextMenu.type === 'trigger'
                                              ? (() => {
                                                    const triggerData =
                                                        contextMenu.data &&
                                                        'table_name' in contextMenu.data
                                                            ? (contextMenu.data as unknown as TriggerInfo & {
                                                                  schema?: string;
                                                                  database?: string;
                                                              })
                                                            : null;
                                                    const triggerSchema =
                                                        triggerData?.schema ??
                                                        activeSchema ??
                                                        undefined;
                                                    const triggerDatabase =
                                                        triggerData?.database ?? undefined;
                                                    return [
                                                        {
                                                            label: t(
                                                                'sidebar.viewTriggerDefinition',
                                                            ),
                                                            icon: FileText,
                                                            disabled: !triggerData,
                                                            action: () => {
                                                                if (!triggerData) return;
                                                                objectNavigation?.openTriggerDefinition(
                                                                    triggerData,
                                                                    triggerSchema,
                                                                    triggerDatabase,
                                                                );
                                                            },
                                                        },
                                                        {
                                                            label: t('sidebar.editTrigger'),
                                                            icon: Edit,
                                                            action: () => {
                                                                setTriggerEditorModal({
                                                                    isOpen: true,
                                                                    triggerName: contextMenu.id,
                                                                    tableName:
                                                                        triggerData?.table_name,
                                                                    schema: triggerSchema,
                                                                    database: triggerDatabase,
                                                                    isNewTrigger: false,
                                                                });
                                                            },
                                                        },
                                                        {
                                                            label: t('sidebar.copyName'),
                                                            icon: Copy,
                                                            action: () =>
                                                                navigator.clipboard.writeText(
                                                                    contextMenu.id,
                                                                ),
                                                        },
                                                        {
                                                            label: t('sidebar.dropTrigger'),
                                                            icon: Trash2,
                                                            danger: true,
                                                            action: async () => {
                                                                if (
                                                                    await ask(
                                                                        t(
                                                                            'sidebar.dropTriggerConfirm',
                                                                            {
                                                                                trigger:
                                                                                    contextMenu.id,
                                                                            },
                                                                        ),
                                                                        {
                                                                            title: t(
                                                                                'sidebar.dropTrigger',
                                                                            ),
                                                                            kind: 'warning',
                                                                        },
                                                                    )
                                                                ) {
                                                                    try {
                                                                        await client.call(
                                                                            'drop_trigger',
                                                                            {
                                                                                connectionId:
                                                                                    activeConnectionId!,
                                                                                triggerName:
                                                                                    contextMenu.id,
                                                                                tableName:
                                                                                    triggerData?.table_name ??
                                                                                    '',
                                                                                ...(triggerSchema
                                                                                    ? {
                                                                                          schema: triggerSchema,
                                                                                      }
                                                                                    : {}),
                                                                                ...(triggerDatabase
                                                                                    ? {
                                                                                          database:
                                                                                              triggerDatabase,
                                                                                      }
                                                                                    : {}),
                                                                            },
                                                                        );
                                                                        // PostgreSQL only: TriggerEditorModal's own create flow
                                                                        // (issue #837) always pairs a trigger with a dedicated
                                                                        // function named after it. Best-effort clean it up too —
                                                                        // IF EXISTS with no CASCADE means this silently no-ops
                                                                        // (and the catch below swallows it) if the function was
                                                                        // hand-written, shared with another trigger, or already
                                                                        // gone; it must never block the trigger drop itself.
                                                                        if (
                                                                            isPostgresDriver(
                                                                                activeDriver ??
                                                                                    undefined,
                                                                            )
                                                                        ) {
                                                                            const q = (
                                                                                id: string,
                                                                            ) =>
                                                                                quoteIdentifier(
                                                                                    id,
                                                                                    activeCapabilities ??
                                                                                        activeDriver,
                                                                                );
                                                                            const fnPrefix =
                                                                                triggerSchema
                                                                                    ? `${q(triggerSchema)}.`
                                                                                    : '';
                                                                            client
                                                                                .call(
                                                                                    'execute_query',
                                                                                    {
                                                                                        connectionId:
                                                                                            activeConnectionId!,
                                                                                        query: `DROP FUNCTION IF EXISTS ${fnPrefix}${q(triggerFunctionName(String(contextMenu.id), triggerData?.table_name))}()`,
                                                                                        ...(triggerSchema
                                                                                            ? {
                                                                                                  schema: triggerSchema,
                                                                                              }
                                                                                            : {}),
                                                                                        ...(triggerDatabase
                                                                                            ? {
                                                                                                  database:
                                                                                                      triggerDatabase,
                                                                                              }
                                                                                            : {}),
                                                                                    },
                                                                                )
                                                                                .catch(() => {});
                                                                        }
                                                                        refreshObjectScope(
                                                                            triggerSchema,
                                                                            triggerDatabase,
                                                                            () => {
                                                                                if (refreshTriggers)
                                                                                    refreshTriggers();
                                                                            },
                                                                        );
                                                                    } catch (e) {
                                                                        console.error(e);
                                                                        showAlert(
                                                                            t(
                                                                                'sidebar.failDropTrigger',
                                                                            ) + String(e),
                                                                            {kind: 'error'},
                                                                        );
                                                                    }
                                                                }
                                                            },
                                                        },
                                                    ];
                                                })()
                                              : contextMenu.type === 'schema'
                                                ? [
                                                      {
                                                          label: t(
                                                              currentDefaultSchema(
                                                                  schemaMenuDatabase(
                                                                      contextMenu.data,
                                                                  ),
                                                              ) === contextMenu.id
                                                                  ? 'sidebar.clearDefaultSchema'
                                                                  : 'sidebar.setDefaultSchema',
                                                          ),
                                                          icon: Star,
                                                          action: () => {
                                                              const database = schemaMenuDatabase(
                                                                  contextMenu.data,
                                                              );
                                                              handleSetDefaultDatabase(
                                                                  currentDefaultSchema(database) ===
                                                                      contextMenu.id
                                                                      ? null
                                                                      : contextMenu.id,
                                                                  database,
                                                              );
                                                          },
                                                      },
                                                  ]
                                                : contextMenu.type === 'database'
                                                  ? [
                                                      {
                                                          label: t(
                                                              activeSchema === contextMenu.id
                                                                  ? 'sidebar.clearDefaultDatabase'
                                                                  : 'sidebar.setDefaultDatabase',
                                                          ),
                                                          icon: Star,
                                                          action: () =>
                                                              handleSetDefaultDatabase(
                                                                  activeSchema === contextMenu.id
                                                                      ? null
                                                                      : contextMenu.id,
                                                              ),
                                                      },
                                                      {
                                                          label: t('sidebar.newConsole'),
                                                          icon: FileCode,
                                                          action: () => {
                                                              const spec = newConsoleForDatabase(
                                                                  contextMenu.id,
                                                              );
                                                              runQuery(
                                                                  spec.sql,
                                                                  spec.title,
                                                                  true,
                                                                  spec.schema,
                                                              );
                                                          },
                                                      },
                                                      {
                                                          label: t('dump.importDatabase'),
                                                          icon: Upload,
                                                          action: () =>
                                                              handleImportDatabase(contextMenu.id),
                                                      },
                                                      ...(supportsTableImport(activeCapabilities)
                                                          ? [
                                                                {
                                                                    label: t(
                                                                        'tableTransfer.importMenu',
                                                                    ),
                                                                    icon: FileUp,
                                                                    action: () =>
                                                                        handleImportTable(
                                                                            contextMenu.id,
                                                                        ),
                                                                },
                                                            ]
                                                          : []),
                                                      {
                                                          label: t('dump.dumpDatabase'),
                                                          icon: Download,
                                                          action: () =>
                                                              setDumpModal({
                                                                  database: contextMenu.id,
                                                              }),
                                                      },
                                                      {
                                                          label: t('sidebar.viewERDiagram'),
                                                          icon: Network,
                                                          action: async () => {
                                                              try {
                                                                  await openSchemaDiagram({
                                                                      connectionId:
                                                                          activeConnectionId || '',
                                                                      connectionName:
                                                                          activeConnectionName ||
                                                                          'Unknown',
                                                                      databaseName: contextMenu.id,
                                                                  });
                                                              } catch (e) {
                                                                  console.error(
                                                                      'Failed to open ER Diagram window:',
                                                                      e,
                                                                  );
                                                              }
                                                          },
                                                      },
                                                      {
                                                          label: t('sidebar.refreshTables'),
                                                          icon: RefreshCw,
                                                          action: () =>
                                                              refreshDatabaseData(contextMenu.id),
                                                      },
                                                  ]
                                                : contextMenu.type === 'history'
                                                  ? (() => {
                                                        const historyEntry =
                                                            contextMenu.data as unknown as QueryHistoryEntry;
                                                        return [
                                                            {
                                                                label: t('sidebar.copyQuery'),
                                                                icon: Copy,
                                                                action: () =>
                                                                    navigator.clipboard.writeText(
                                                                        historyEntry.sql,
                                                                    ),
                                                            },
                                                            {
                                                                label: t('sidebar.copyDetails'),
                                                                icon: ClipboardList,
                                                                action: () =>
                                                                    navigator.clipboard.writeText(
                                                                        formatHistoryEntryDetails(
                                                                            historyEntry,
                                                                            {
                                                                                database: t(
                                                                                    'sidebar.historyDetails.database',
                                                                                ),
                                                                                executed: t(
                                                                                    'sidebar.historyDetails.executed',
                                                                                ),
                                                                                duration: t(
                                                                                    'sidebar.historyDetails.duration',
                                                                                ),
                                                                                rowsAffected: t(
                                                                                    'sidebar.historyDetails.rowsAffected',
                                                                                ),
                                                                                status: t(
                                                                                    'sidebar.historyDetails.status',
                                                                                ),
                                                                                success: t(
                                                                                    'sidebar.historyDetails.success',
                                                                                ),
                                                                                error: t(
                                                                                    'sidebar.historyDetails.error',
                                                                                ),
                                                                            },
                                                                            settings.displayTimezone,
                                                                        ),
                                                                    ),
                                                            },
                                                            {
                                                                label: t('sidebar.insertToEditor'),
                                                                icon: FileInput,
                                                                action: () =>
                                                                    runQuery(
                                                                        historyEntry.sql,
                                                                        undefined,
                                                                        true,
                                                                        undefined,
                                                                        historyEntry.database ??
                                                                            undefined,
                                                                    ),
                                                            },
                                                            {
                                                                label: t('sidebar.runQuery'),
                                                                icon: Play,
                                                                action: () =>
                                                                    runQuery(
                                                                        historyEntry.sql,
                                                                        undefined,
                                                                        false,
                                                                        undefined,
                                                                        historyEntry.database ??
                                                                            undefined,
                                                                    ),
                                                            },
                                                            {
                                                                label: t('sidebar.openInNewTab'),
                                                                icon: Plus,
                                                                action: () =>
                                                                    runQuery(
                                                                        historyEntry.sql,
                                                                        undefined,
                                                                        true,
                                                                        undefined,
                                                                        historyEntry.database ??
                                                                            undefined,
                                                                    ),
                                                            },
                                                            {
                                                                label: t('sidebar.addToFavorites'),
                                                                icon: Star,
                                                                action: () => {
                                                                    setQueryModal({isOpen: true});
                                                                    // Pre-fill the modal with history SQL via a small timeout
                                                                    // so the modal mounts first, then we set the initial values
                                                                    setHistoryToFavoriteSQL(
                                                                        historyEntry.sql,
                                                                    );
                                                                    setHistoryToFavoriteDB(
                                                                        historyEntry.database ??
                                                                            null,
                                                                    );
                                                                },
                                                            },
                                                            {separator: true},
                                                            {
                                                                label: t('sidebar.delete'),
                                                                icon: Trash2,
                                                                danger: true,
                                                                action: () =>
                                                                    setHistoryDeleteConfirm(
                                                                        historyEntry.id,
                                                                    ),
                                                            },
                                                            {
                                                                label: t('sidebar.clearAllHistory'),
                                                                icon: Trash2,
                                                                danger: true,
                                                                action: () =>
                                                                    setHistoryClearConfirm(true),
                                                            },
                                                        ] as ContextMenuItem[];
                                                    })()
                                                  : [
                                                        // Saved Query Actions (Default fallback)
                                                        {
                                                            label: t('sidebar.execute'),
                                                            icon: Play,
                                                            action: () => {
                                                                if (
                                                                    contextMenu.data &&
                                                                    'sql' in contextMenu.data
                                                                ) {
                                                                    const sq =
                                                                        contextMenu.data as SavedQuery;
                                                                    // Pass sq.database as the 5th arg (database), not
                                                                    // the 4th (schema) — these are different fields in
                                                                    // runQuery(sql, queryName, preventAutoRun, schema,
                                                                    // database). Passing it as schema caused replay to
                                                                    // run against the default database instead of the
                                                                    // saved one.
                                                                    runQuery(
                                                                        sq.sql,
                                                                        sq.name,
                                                                        false,
                                                                        undefined,
                                                                        sq.database ?? undefined,
                                                                    );
                                                                }
                                                            },
                                                        },
                                                        {
                                                            label: t('sidebar.openInEditor'),
                                                            icon: FileInput,
                                                            action: () => {
                                                                if (
                                                                    contextMenu.data &&
                                                                    'sql' in contextMenu.data
                                                                ) {
                                                                    const sq =
                                                                        contextMenu.data as SavedQuery;
                                                                    runQuery(
                                                                        sq.sql,
                                                                        sq.name,
                                                                        true,
                                                                        undefined,
                                                                        sq.database ?? undefined,
                                                                    );
                                                                }
                                                            },
                                                        },
                                                        {
                                                            label: t('sidebar.copyQuery'),
                                                            icon: Copy,
                                                            action: async () => {
                                                                if (
                                                                    !contextMenu.data ||
                                                                    !('sql' in contextMenu.data)
                                                                )
                                                                    return;
                                                                try {
                                                                    await copyTextToClipboard(
                                                                        (
                                                                            contextMenu.data as SavedQuery
                                                                        ).sql,
                                                                    );
                                                                    showToast(t('common.copied'), {
                                                                        kind: 'success',
                                                                    });
                                                                } catch (error) {
                                                                    showToast(
                                                                        `${t('common.error')}: ${toErrorMessage(error)}`,
                                                                        {kind: 'error'},
                                                                    );
                                                                }
                                                            },
                                                        },
                                                        {
                                                            label: t('sidebar.exportAsSql'),
                                                            icon: Download,
                                                            action: async () => {
                                                                if (
                                                                    !contextMenu.data ||
                                                                    !('sql' in contextMenu.data)
                                                                )
                                                                    return;
                                                                const sq =
                                                                    contextMenu.data as SavedQuery;
                                                                try {
                                                                    const saved = await saveSqlFile(
                                                                        platform,
                                                                        client,
                                                                        {
                                                                            query: sq.sql,
                                                                            title: getSavedQueryExportFileName(
                                                                                sq.name,
                                                                            ),
                                                                            saveAs: true,
                                                                            filters: [
                                                                                {
                                                                                    name: t(
                                                                                        'editor.sqlFileFilter',
                                                                                    ),
                                                                                    extensions: [
                                                                                        'sql',
                                                                                        'psql',
                                                                                        'pgsql',
                                                                                    ],
                                                                                },
                                                                            ],
                                                                        },
                                                                    );
                                                                    if (!saved) return;
                                                                    showToast(
                                                                        t('editor.sqlFileSaved'),
                                                                        {kind: 'success'},
                                                                    );
                                                                } catch (error) {
                                                                    showToast(
                                                                        `${t('common.error')}: ${toErrorMessage(error)}`,
                                                                        {kind: 'error'},
                                                                    );
                                                                }
                                                            },
                                                        },
                                                        {
                                                            label: t('connections.duplicate'),
                                                            icon: Copy,
                                                            action: async () => {
                                                                if (
                                                                    !contextMenu.data ||
                                                                    !('sql' in contextMenu.data)
                                                                )
                                                                    return;
                                                                const sq =
                                                                    contextMenu.data as SavedQuery;
                                                                const copyName =
                                                                    getSavedQueryCopyName(
                                                                        sq.name,
                                                                        queries.map(
                                                                            (query) => query.name,
                                                                        ),
                                                                    );
                                                                try {
                                                                    await saveQuery(
                                                                        copyName,
                                                                        sq.sql,
                                                                        sq.database,
                                                                    );
                                                                } catch (error) {
                                                                    showToast(
                                                                        `${t('common.error')}: ${toErrorMessage(error)}`,
                                                                        {kind: 'error'},
                                                                    );
                                                                }
                                                            },
                                                        },
                                                        {
                                                            label: t('sidebar.edit'),
                                                            icon: Edit,
                                                            action: () => {
                                                                if (
                                                                    contextMenu.data &&
                                                                    'sql' in contextMenu.data
                                                                ) {
                                                                    setQueryModal({
                                                                        isOpen: true,
                                                                        query: contextMenu.data as SavedQuery,
                                                                    });
                                                                }
                                                            },
                                                        },
                                                        {
                                                            label: t('sidebar.versionHistory'),
                                                            icon: History,
                                                            action: () => {
                                                                if (
                                                                    contextMenu.data &&
                                                                    'sql' in contextMenu.data
                                                                ) {
                                                                    setHistoryQueryTarget(
                                                                        contextMenu.data as SavedQuery,
                                                                    );
                                                                }
                                                            },
                                                        },
                                                        {
                                                            label: t('sidebar.moveToFolder'),
                                                            icon: FolderInput,
                                                            action: () => {
                                                                if (
                                                                    contextMenu.data &&
                                                                    'sql' in contextMenu.data
                                                                ) {
                                                                    setMoveQueryTarget(
                                                                        contextMenu.data as SavedQuery,
                                                                    );
                                                                }
                                                            },
                                                        },
                                                        {
                                                            label: t('sidebar.delete'),
                                                            icon: Trash2,
                                                            danger: true,
                                                            action: () => {
                                                                setFavoriteDeleteConfirm(
                                                                    contextMenu.id,
                                                                );
                                                            },
                                                        },
                                                    ]
                    }
                >
                    {renderObjectMenuPlugins()}
                </ContextMenu>
            )}

            {schemaModal && (
                <SchemaModal
                    isOpen={true}
                    target={schemaModal}
                    onClose={() => setSchemaModal(null)}
                />
            )}

            {schemaNotesModal && (
                <SchemaNotesModal
                    isOpen={true}
                    target={schemaNotesModal}
                    connectionName={activeConnectionName || schemaNotesModal.connectionId}
                    onClose={() => setSchemaNotesModal(null)}
                />
            )}

            {isCreateTableModalOpen && (
                <CreateTableModal
                    isOpen={isCreateTableModalOpen}
                    onClose={() => setIsCreateTableModalOpen(false)}
                    onSuccess={() => refreshAfterCreateTable(createTableTarget)}
                    schema={createTableTarget.schema}
                    database={
                        createTableTarget.kind === 'nested' ? createTableTarget.database : undefined
                    }
                />
            )}

            {createContainer && (
                <CreateContainerModal
                    isOpen
                    kind={createContainer.kind}
                    database={
                        createContainer.kind === 'schema' ? createContainer.database : undefined
                    }
                    onClose={() => setCreateContainer(null)}
                    onSuccess={handleCreateContainerSuccess}
                />
            )}

            {isClipboardImportOpen && (
                <ClipboardImportModal
                    isOpen={isClipboardImportOpen}
                    schema={clipboardImportSchema}
                    onClose={() => setIsClipboardImportOpen(false)}
                    onSuccess={() =>
                        refreshAfterCreateTable(
                            getClipboardImportTarget(
                                resolveCreateTableSchema(clipboardImportSchema, activeSchema),
                                {
                                    schemaLayout:
                                        activeCapabilities?.schemas === true && schemas.length > 0,
                                    multiDatabaseLayout: isMultiDb,
                                },
                            ),
                        )
                    }
                />
            )}

            {queryModal.isOpen && (
                <QueryModal
                    isOpen={queryModal.isOpen}
                    onClose={() => {
                        setQueryModal({isOpen: false});
                        setHistoryToFavoriteSQL(null);
                        setHistoryToFavoriteDB(null);
                    }}
                    title={queryModal.query ? 'Edit Query' : 'Save Query'}
                    initialName={queryModal.query?.name ?? ''}
                    initialSql={queryModal.query?.sql ?? historyToFavoriteSQL ?? ''}
                    initialDatabase={queryModal.query?.database ?? historyToFavoriteDB}
                    databases={isMultiDb ? selectedDatabases : undefined}
                    onSave={async (name: string, sql: string, database?: string | null) => {
                        if (queryModal.query) {
                            await updateQuery(queryModal.query.id, name, sql, database);
                        } else if (historyToFavoriteSQL) {
                            await saveQuery(name, sql, database ?? historyToFavoriteDB);
                        }
                        setHistoryToFavoriteSQL(null);
                        setHistoryToFavoriteDB(null);
                    }}
                />
            )}

            {modifyColumnModal.isOpen && activeConnectionId && (
                <ModifyColumnModal
                    isOpen={modifyColumnModal.isOpen}
                    onClose={() => setModifyColumnModal({...modifyColumnModal, isOpen: false})}
                    onSuccess={() => setSchemaVersion((v) => v + 1)}
                    connectionId={activeConnectionId}
                    tableName={modifyColumnModal.tableName}
                    driver={activeDriver || 'sqlite'}
                    column={modifyColumnModal.column}
                    schema={modifyColumnModal.schema}
                    database={modifyColumnModal.database}
                />
            )}

            {objectDetails && (
                <SchemaObjectDetailsModal
                    isOpen={true}
                    onClose={() => setObjectDetails(null)}
                    details={objectDetails}
                />
            )}
            {createIndexModal.isOpen && activeConnectionId && (
                <CreateIndexModal
                    isOpen={createIndexModal.isOpen}
                    onClose={() => setCreateIndexModal({...createIndexModal, isOpen: false})}
                    onSuccess={() => setSchemaVersion((v) => v + 1)}
                    connectionId={activeConnectionId}
                    tableName={createIndexModal.tableName}
                    driver={activeDriver || 'sqlite'}
                    schema={createIndexModal.schema}
                    database={createIndexModal.database}
                />
            )}

            {createForeignKeyModal.isOpen && activeConnectionId && (
                <CreateForeignKeyModal
                    isOpen={createForeignKeyModal.isOpen}
                    onClose={() =>
                        setCreateForeignKeyModal({...createForeignKeyModal, isOpen: false})
                    }
                    onSuccess={() => setSchemaVersion((v) => v + 1)}
                    connectionId={activeConnectionId}
                    tableName={createForeignKeyModal.tableName}
                    driver={activeDriver || 'sqlite'}
                    schema={createForeignKeyModal.schema}
                    database={createForeignKeyModal.database}
                />
            )}

            {generateSQLModal && (
                <GenerateSQLModal
                    isOpen={true}
                    target={generateSQLModal}
                    onClose={() => setGenerateSQLModal(null)}
                />
            )}

            {dumpModal && activeConnectionId && (
                <DumpDatabaseModal
                    isOpen={true}
                    onClose={() => setDumpModal(null)}
                    connectionId={activeConnectionId}
                    databaseName={dumpModal.database || activeDatabaseName || 'Database'}
                    tables={(dumpModal.schema && dumpModal.database
                        ? // Nested schema-based multi-db (Postgres): pass an empty list;
                          // DumpDatabaseModal reads from nestedDatabaseDataMap itself.
                          []
                        : activeCapabilities?.schemas && activeSchema
                          ? (schemaDataMap[activeSchema]?.tables ?? [])
                          : (databaseDataMap[dumpModal.database]?.tables ?? tables)
                    ).map((t) => t.name)}
                    schema={dumpModal.schema}
                    database={dumpModal.schema ? dumpModal.database : undefined}
                />
            )}

            {transferModal && activeConnectionId && (
                <TableTransferModal
                    isOpen={true}
                    onClose={() => setTransferModal(null)}
                    sourceConnectionId={activeConnectionId}
                    sourceTable={transferModal.table}
                    sourceSchema={transferModal.schema}
                    sourceDatabase={transferModal.database}
                />
            )}

            {importModal && activeConnectionId && (
                <ImportDatabaseModal
                    isOpen={true}
                    onClose={() => setImportModal(null)}
                    connectionId={activeConnectionId}
                    databaseName={importModal.database || activeDatabaseName || 'Database'}
                    targetDatabase={importModal.database || activeDatabaseName || undefined}
                    inputFile={importModal.inputFile}
                    schema={importModal.schema}
                    onSuccess={() => {
                        // Same nested-vs-generic distinction as the drop-table handler
                        // above. `importModal.database` is always populated (it falls
                        // back to activeDatabaseName for a plain single-db import), so
                        // `schema` — only ever set by the nested multi-db tree's own
                        // Import button (SidebarNestedDatabaseItem) — is the reliable
                        // signal that this import targeted a database inside the nested
                        // tree, not the connection's primary database.
                        if (importModal.schema) {
                            refreshNestedSchemaData(importModal.database, importModal.schema);
                        } else if (refreshTables) {
                            refreshTables();
                        }
                    }}
                />
            )}

            {exportTableModal && activeConnectionId && (
                <ExportTableModal
                    isOpen={true}
                    onClose={() => setExportTableModal(null)}
                    connectionId={activeConnectionId}
                    table={exportTableModal.table}
                    schema={exportTableModal.schema}
                    database={exportTableModal.database}
                />
            )}

            {generateTestRowsModal && generateTestRowsModal.connectionId === activeConnectionId && (
                <GenerateTestRowsModal
                    isOpen={true}
                    onClose={() => setGenerateTestRowsModal(null)}
                    connectionId={generateTestRowsModal.connectionId}
                    tableName={generateTestRowsModal.table}
                    schema={generateTestRowsModal.schema}
                    database={generateTestRowsModal.database}
                />
            )}

            {importTableModal && activeConnectionId && (
                <ImportTableModal
                    isOpen={true}
                    onClose={() => setImportTableModal(null)}
                    connectionId={activeConnectionId}
                    connectionName={activeConnectionName || activeConnectionId}
                    inputFile={importTableModal.inputFile}
                    database={importTableModal.database}
                    schema={importTableModal.schema}
                    schemaEditable={activeCapabilities?.schemas === true}
                    onSuccess={(result, schema, database) => {
                        if (importTableModal.nested && database) {
                            refreshNestedSchemaData(database, schema ?? 'public');
                            setActiveTable(result.table, schema);
                        } else if (isMultiDb && database) {
                            refreshDatabaseData(database);
                            setActiveTable(result.table, database);
                        } else if (schema && activeCapabilities?.schemas === true) {
                            refreshSchemaData(schema);
                            setActiveTable(result.table, schema);
                        } else {
                            if (refreshTables) refreshTables();
                            setActiveTable(result.table, schema);
                        }
                    }}
                />
            )}

            {viewEditorModal.isOpen && activeConnectionId && (
                <ViewEditorModal
                    isOpen={viewEditorModal.isOpen}
                    onClose={() => setViewEditorModal({isOpen: false})}
                    connectionId={activeConnectionId}
                    viewName={viewEditorModal.viewName}
                    isNewView={viewEditorModal.isNewView}
                    schema={viewEditorModal.schema}
                    database={viewEditorModal.database}
                    onSuccess={() => {
                        refreshObjectScope(viewEditorModal.schema, viewEditorModal.database, () => {
                            if (refreshViews) refreshViews();
                        });
                    }}
                />
            )}

            {triggerEditorModal.isOpen && activeConnectionId && (
                <TriggerEditorModal
                    isOpen={triggerEditorModal.isOpen}
                    onClose={() => setTriggerEditorModal({isOpen: false})}
                    connectionId={activeConnectionId}
                    triggerName={triggerEditorModal.triggerName}
                    tableName={triggerEditorModal.tableName}
                    schema={triggerEditorModal.schema}
                    database={triggerEditorModal.database}
                    driver={activeDriver ?? undefined}
                    capabilities={activeCapabilities}
                    isNewTrigger={triggerEditorModal.isNewTrigger}
                    onSuccess={() => {
                        refreshObjectScope(
                            triggerEditorModal.schema,
                            triggerEditorModal.database,
                            () => {
                                if (refreshTriggers) refreshTriggers();
                            },
                        );
                    }}
                />
            )}

            <SavedQueryFolderModal
                isOpen={folderModal !== null}
                onClose={() => setFolderModal(null)}
                folders={folders}
                folder={folderModal?.folder ?? null}
                onSubmit={(name) =>
                    folderModal?.folder
                        ? renameFolder(folderModal.folder.id, name)
                        : createFolder(name)
                }
            />

            <MoveSavedQueryModal
                isOpen={moveQueryTarget !== null}
                onClose={() => setMoveQueryTarget(null)}
                query={moveQueryTarget}
                folders={folders}
                onMove={moveQuery}
            />

            <SavedQueryHistoryModal
                isOpen={historyQueryTarget !== null}
                onClose={() => setHistoryQueryTarget(null)}
                query={historyQueryTarget}
                loadVersions={getQueryVersions}
                onRestore={restoreQueryVersion}
            />

            <ConfirmModal
                isOpen={folderDeleteConfirm !== null}
                onClose={() => setFolderDeleteConfirm(null)}
                title={t('sidebar.confirmDeleteFolderTitle')}
                message={t('sidebar.confirmDeleteFolder', {name: folderDeleteConfirm?.name ?? ''})}
                onConfirm={async () => {
                    const target = folderDeleteConfirm;
                    setFolderDeleteConfirm(null);
                    if (!target) return;
                    try {
                        await deleteFolder(target.id);
                    } catch (error) {
                        showToast(
                            `${t('sidebar.folderActionFailed')}: ${getFolderErrorMessage(error, t)}`,
                            {kind: 'error'},
                        );
                    }
                }}
            />

            <ConfirmModal
                isOpen={pendingImport !== null}
                onClose={() => setPendingImport(null)}
                title={t('dump.importDatabase')}
                message={t('dump.confirmImport', {
                    file: pendingImport?.inputFile.name ?? '',
                })}
                variant="warning"
                onConfirm={() => {
                    if (pendingImport) setImportModal(pendingImport);
                    setPendingImport(null);
                }}
            />

            {/* Delete favorite confirmation */}
            <ConfirmModal
                isOpen={favoriteDeleteConfirm !== null}
                onClose={() => setFavoriteDeleteConfirm(null)}
                title={t('sidebar.confirmDeleteTitle')}
                message={t('sidebar.confirmDeleteQuery', {
                    name: queries.find((q) => q.id === favoriteDeleteConfirm)?.name ?? '',
                })}
                onConfirm={() => {
                    if (favoriteDeleteConfirm) {
                        deleteQuery(favoriteDeleteConfirm);
                    }
                    setFavoriteDeleteConfirm(null);
                }}
            />

            {/* Delete single history entry confirmation */}
            <ConfirmModal
                isOpen={historyDeleteConfirm !== null}
                onClose={() => setHistoryDeleteConfirm(null)}
                title={t('sidebar.confirmDeleteTitle')}
                message={t('sidebar.confirmDeleteHistoryEntry')}
                onConfirm={() => {
                    if (historyDeleteConfirm) {
                        deleteHistoryEntry(historyDeleteConfirm);
                    }
                    setHistoryDeleteConfirm(null);
                }}
            />

            {/* Clear all history confirmation */}
            <ConfirmModal
                isOpen={historyClearConfirm}
                onClose={() => setHistoryClearConfirm(false)}
                title={t('sidebar.confirmClearHistoryTitle')}
                message={t('sidebar.confirmClearHistory')}
                onConfirm={() => {
                    clearHistory();
                    setHistoryClearConfirm(false);
                }}
            />

            {/* Run routine with parameters */}
            {debugRoutine && activeConnectionId && (
                <DebugRoutineModal
                    key={`${activeConnectionId}:${debugRoutine.routine.name}:${debugRoutine.routine.identity_args ?? ''}`}
                    connectionId={activeConnectionId}
                    {...debugRoutine}
                    onClose={() => setDebugRoutine(null)}
                />
            )}
            {runRoutineModal && activeConnectionId && (
                <RunRoutineModal
                    isOpen={true}
                    onClose={() => setRunRoutineModal(null)}
                    connectionId={activeConnectionId}
                    routine={runRoutineModal.routine}
                    schema={runRoutineModal.schema}
                    database={runRoutineModal.database}
                    onRun={(sql) => {
                        runQuery(
                            sql,
                            `${t('routines.runTabPrefix')} ${runRoutineModal.routine.name}`,
                            true,
                            runRoutineModal.schema,
                            runRoutineModal.database,
                        );
                    }}
                />
            )}

            {/* Drop routine confirmation */}
            <ConfirmModal
                isOpen={routineDropConfirm !== null}
                onClose={() => setRoutineDropConfirm(null)}
                title={t('routines.dropConfirmTitle')}
                message={t('routines.dropConfirmMessage', {
                    // The signature, or two overloads of one name ask the same question.
                    name: routineDropConfirm
                        ? routineLabel(routineDropConfirm.name, routineDropConfirm.identityArgs)
                        : '',
                })}
                onConfirm={handleDropRoutine}
            />
        </>
    );
};
