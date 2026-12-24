import {
    useState,
    useCallback,
    useContext,
    useRef,
    useEffect,
    useLayoutEffect,
    useMemo,
    useSyncExternalStore,
} from 'react';
import {flushSync} from 'react-dom';
import {useTranslation} from 'react-i18next';
import {BookOpen, Loader2} from 'lucide-react';
import type {QueryResult, Tab} from '@/types/editor';
import type {
    NotebookCell,
    NotebookCellType,
    NotebookParam,
    NotebookState,
    NotebookViewMode,
    RunAllResult,
} from '@/types/notebook';
import {
    updateCellInCells,
    addCellToCells,
    duplicateCellToEnd,
    removeCellFromCells,
    clearCellOutputs,
    hasCellOutputs,
    isCellOutputOutdated,
    outputConnectionId,
} from '@/utils/notebook';
import {
    findCellsWithOutdatedInputs,
    findCellsWithPartialInputs,
    referencedCellIds,
} from '@/utils/notebookDependencies';
import {isPartialResult} from '@/utils/notebookRowCountCheck';
import {
    computeAutoScrollSpeed,
    createCellDragPreview,
    moveCell,
    reorderCells,
} from '@/utils/notebookDnd';
import {
    chooseNotebookImport,
    downloadNotebook,
    downloadNotebookHtml,
    downloadNotebookMarkdown,
    downloadNotebookIpynb,
    downloadNotebookSql,
} from '@/utils/notebookTransfer';
import {isTypingTarget} from '@/utils/keyboardEvents';
import {flushPendingEditorChanges} from '@/utils/pendingEditorChanges';
import {
    acquireNotebookRun,
    checkNotebookInputs,
    createRunAllResult,
    executeNotebookPlan,
    type CellRunOutcome,
} from '@/utils/notebookRunAll';
import {
    buildNotebookExecutionPlan,
    isEffectFreeNotebookQuery,
    runnableCellBounds,
    type NotebookRunRequest,
} from '@/utils/notebookExecutionPlan';
import {extractCellReferences, resolveQueryVariables} from '@/utils/notebookVariables';
import {checkAliasChange, referenceSuggestions} from '@/utils/notebookAlias';
import {
    cellConnectionId,
    connectionSettings,
    createConnectionTarget,
    otherConnectionTarget,
    wasReadWithOldSettings,
    withoutOutputFromOtherConnections,
} from '@/utils/notebookCellConnection';
import {
    createNewParamDraft,
    resolveParams,
    supportsTypedParams,
    type ParamDrafts,
    type ParamError,
} from '@/utils/notebookParams';
import {addHistoryEntry, createHistoryEntry} from '@/utils/notebookHistory';
import {
    createHistory,
    recordEdit,
    undo as undoHistory,
    redo as redoHistory,
    jumpTo as jumpToHistory,
    timeline as historyTimeline,
    type NotebookHistory,
} from '@/utils/notebookUndo';
import {
    getNotebookState,
    flushSave,
    setNotebookState as storeSetState,
    loadNotebook,
    setNotebookTitle,
    createNotebookFromState,
    hasUnconfirmedNotebookWrite,
    setUnconfirmedNotebookWrite,
    isNotebookDeleting,
    subscribeNotebookState,
    restoreNotebookDocument,
    updateNotebookRuntime,
} from '@/utils/notebookStore';
import {ConnectionLayoutContext} from '@/contexts/ConnectionLayoutContext';
import {useDatabase} from '@/hooks/useDatabase';
import {useSqlAutocompleteRegistration} from '@/hooks/useSqlAutocompleteRegistration';
import {usesMultiDatabaseLayout} from '@/utils/database';
import {useSettings} from '@/hooks/useSettings';
import {useAlert} from '@/hooks/useAlert';
import {useKeybindings} from '@/hooks/useKeybindings';
import {DANGEROUS_QUERY_I18N} from '@/hooks/useDangerousQueryGuard';
import {useQueryGuards} from '@/hooks/useQueryGuards';
import {ConfirmModal} from '@/components/modals/ConfirmModal';
import {NotebookToolbar} from './NotebookToolbar';
import {NotebookHistoryPanel} from './NotebookHistoryPanel';
import {NotebookCellWrapper} from './NotebookCellWrapper';
import {AddCellButton} from './AddCellButton';
import {RunAllSummary} from './RunAllSummary';
import {ParamsPanel} from './ParamsPanel';
import {NotebookOutline} from './NotebookOutline';
import {NotebookDependencies} from './NotebookDependencies';
import {NotebookReportView} from './NotebookReportView';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {usePlatformCapabilities} from '@/hooks/usePlatformCapabilities';
import {useMediaQuery, useViewportLayout} from '@/hooks/useMediaQuery';
import {ProductionGuardContext} from '@/hooks/useProductionGuard';
import {
    hasNotebookConfirmation,
    useNotebookConfirmation,
    useNotebookProductionRequest,
} from '@/hooks/useNotebookConfirmation';
import {NotebookKeyScope, useNotebookPanelEscape} from '@/hooks/useNotebookPanelEscape';
import {MEDIA_QUERIES} from '@/utils/responsive';
import './notebook.css';

interface CachedRunInputs {
    cellId: string;
    sourceSql: string;
    connectionId: string;
    sql: string;
    schema: string | null | undefined;
    dialectFingerprint: string;
    limit: number;
    /** `connectionSettings` of the connection when the cell ran. */
    settings: string;
    prerequisites: Array<{id: string; result: NotebookCell['result']; connectionId?: string}>;
}

// The notebook store keeps results in memory across tab remounts.
const cachedRunInputs = new WeakMap<QueryResult, CachedRunInputs>();

// React capture sees the owning notebook even when a menu is portaled to body.
// Keep that origin for the lifetime of the key, not the lifetime of the menu.
const portalKeyOrigins = new WeakMap<Event, HTMLElement>();

interface NotebookViewProps {
    tab: Tab;
    updateTab: (id: string, partial: Partial<Tab>) => void;
    connectionId: string;
    /** The active tab in each pane stays visible, even when another pane has focus. */
    isActive: boolean;
    isPaneFocused?: boolean;
}

interface NotebookRun {
    notebookId: string;
    controller: AbortController;
    trigger: Element | null;
}

export function NotebookView(props: NotebookViewProps) {
    const {isActive, isPaneFocused = true} = props;
    const rootRef = useRef<HTMLDivElement>(null);
    const activeRunRef = useRef<NotebookRun | null>(null);
    const request = useNotebookProductionRequest(isActive, activeRunRef);
    // Focus can move while a key bubbles. Route panel dismissal and execution
    // from the same original event, falling back to selection for blank space.
    const ownsKey = useCallback(
        (event?: KeyboardEvent) => {
            if (!isActive) return false;
            const origin =
                (event && portalKeyOrigins.get(event)) ??
                event
                    ?.composedPath()
                    .find(
                        (node): node is HTMLElement =>
                            node instanceof HTMLElement && node.hasAttribute('data-split-pane'),
                    ) ??
                document.activeElement?.closest('[data-split-pane]');
            return origin ? origin.contains(rootRef.current) : isPaneFocused;
        },
        [isActive, isPaneFocused],
    );
    return (
        <ProductionGuardContext.Provider value={request}>
            <NotebookKeyScope.Provider value={ownsKey}>
                <NotebookContent {...props} rootRef={rootRef} activeRunRef={activeRunRef} />
            </NotebookKeyScope.Provider>
        </ProductionGuardContext.Provider>
    );
}

function NotebookContent({
    rootRef,
    activeRunRef,
    tab,
    updateTab,
    connectionId,
    isActive,
    isPaneFocused = true,
}: NotebookViewProps & {
    rootRef: React.RefObject<HTMLDivElement | null>;
    activeRunRef: React.RefObject<NotebookRun | null>;
}) {
    const ownsKey = useContext(NotebookKeyScope);
    const client = useTabularisClient();
    const layout = useContext(ConnectionLayoutContext);
    const platform = usePlatformCapabilities();
    const {t} = useTranslation();
    const {
        activeSchema,
        activeCapabilities,
        selectedDatabases,
        activeDriver,
        connections,
        connectionDataMap,
        openConnectionIds,
    } = useDatabase();
    const isMultiDb = usesMultiDatabaseLayout(activeCapabilities, selectedDatabases);
    const effectiveSchema = tab.schema || activeSchema || (isMultiDb ? selectedDatabases[0] : null);
    // The notebook connection is the active one: read it from the active state.
    const notebookTarget = useMemo(
        () =>
            createConnectionTarget({
                connectionId,
                driver: activeDriver,
                capabilities: activeCapabilities,
                selectedDatabases,
                fallbackSchema: effectiveSchema,
            }),
        [activeCapabilities, activeDriver, connectionId, effectiveSchema, selectedDatabases],
    );
    // Notebook-wide SQL reading (outline, aliases, row count checks) uses the
    // notebook connection. Each cell plans and runs with its own target.
    const sqlDialect = notebookTarget.syntax;
    /** Where a SQL cell runs. Never falls back to the notebook connection. */
    const resolveTarget = useCallback(
        (cell: NotebookCell) => {
            const id = cellConnectionId(cell, connectionId);
            return id === connectionId
                ? notebookTarget
                : otherConnectionTarget(id, connections ?? [], connectionDataMap?.[id]);
        },
        [connectionDataMap, connectionId, connections, notebookTarget],
    );
    // Other open connections a cell can run on, by name.
    const connectionOptions = useMemo(
        () =>
            (openConnectionIds ?? [])
                .filter((id) => id !== connectionId)
                .map((id) => ({
                    id,
                    name:
                        connections?.find((connection) => connection.id === id)?.name ??
                        connectionDataMap?.[id]?.connectionName ??
                        id,
                })),
        [connectionDataMap, connectionId, connections, openConnectionIds],
    );
    // Autocomplete follows the connection of the cell that last had focus.
    const [focusedCellId, setFocusedCellId] = useState<string | null>(null);
    const {settings} = useSettings();
    const {showAlert} = useAlert();
    const {matchesShortcut} = useKeybindings();
    const {
        pending: dangerousQuery,
        guardQuery: guardQueryExecution,
        resolve: resolveDangerousQuery,
    } = useQueryGuards(connectionId);

    // The same snapshot feeds edits and execution results, including RPCs
    // that settle after a view of this notebook unmounts.
    const notebookId = tab.notebookId;
    const readNotebook = useCallback(
        () => (notebookId ? getNotebookState(notebookId) : undefined),
        [notebookId],
    );
    const subscribe = useCallback(
        (listener: () => void) =>
            notebookId ? subscribeNotebookState(notebookId, listener) : () => {},
        [notebookId],
    );
    const notebook = useSyncExternalStore(subscribe, readNotebook);
    const readNotebookCells = useCallback(() => readNotebook()?.cells ?? [], [readNotebook]);

    const [runningNotebookId, setRunningNotebookId] = useState<string | null>(null);
    const isRunning = runningNotebookId === notebookId;
    const [runAllResult, setRunAllResult] = useState<RunAllResult | null>(null);
    const [pendingAction, setPendingAction] = useState<
        {kind: 'delete'; cellId: string} | {kind: 'clear'} | null
    >(null);
    const [viewMode, setViewMode] = useState<NotebookViewMode>('edit');
    const [executedParamsByCell, setExecutedParamsByCell] = useState<Record<string, string>>({});
    // Rows edited in the Parameters panel and not applied yet. Kept here so they
    // survive a switch between Edit and Report view; never saved, never in undo.
    const [paramDrafts, setParamDrafts] = useState<ParamDrafts>({});
    const [newParam, setNewParam] = useState(createNewParamDraft);
    const [draftOwner, setDraftOwner] = useState(notebookId);
    const [dragIndex, setDragIndex] = useState<number | null>(null);
    // Gap-based insertion point in [0, cells.length]; `null` while not dragging.
    const [dropPos, setDropPos] = useState<number | null>(null);
    const cellRefsMap = useRef<Map<string, HTMLDivElement>>(new Map());
    const scrollContainerRef = useRef<HTMLDivElement>(null);
    const autoScrollSpeedRef = useRef(0);
    const autoScrollRafRef = useRef<number | null>(null);
    const returnFocus = useRef<Element | null>(null);
    useEffect(
        () => () => {
            const run = activeRunRef.current;
            if (run && run.notebookId === notebookId) run.controller.abort();
        },
        [notebookId, activeRunRef],
    );

    // Undo/redo history (autosave means edits are otherwise irreversible).
    const [history, setHistory] = useState<NotebookHistory>(createHistory);
    const historyRef = useRef<NotebookHistory>(history);
    const compact = useViewportLayout() === 'compact';
    const coarse = useMediaQuery(MEDIA_QUERIES.coarsePointer);
    const [panel, setPanel] = useState<'outline' | 'params' | 'history' | null>(null);
    // Tabs stay mounted while hidden. Retire only transient controls (including
    // their portals and Escape handlers), never the cell list.
    const controlsKey = isActive ? notebookId : null;
    if ((!isActive || draftOwner !== notebookId) && panel) setPanel(null);
    if (draftOwner !== notebookId) {
        setDraftOwner(notebookId);
        setParamDrafts({});
        setNewParam(createNewParamDraft());
    }
    // A refusal can advance Run All to the next write. If a prompt loses its
    // foreground owner (or arrives in the background), abort the unsent plan
    // instead. Runs without a pending confirmation can still finish normally.
    useEffect(() => {
        if (isActive || !dangerousQuery || !isRunning) return;
        const run = activeRunRef.current;
        if (run && run.notebookId === notebookId) run.controller.abort();
    }, [isActive, dangerousQuery, isRunning, notebookId, activeRunRef]);

    const actionPending = pendingAction !== null;
    const sqlPending = isActive && isRunning && !!dangerousQuery;
    const ownsConfirmation = useNotebookConfirmation(sqlPending || actionPending, () => {
        // Do not answer a competing prompt: even a refusal can advance a plan to a write.
        if (sqlPending) activeRunRef.current?.controller.abort();
        else setPendingAction(null);
    });

    // A run button is still disabled when the SQL dialog returns focus. Retry
    // after release only if focus hasn't moved elsewhere or left this tab.
    useEffect(() => {
        if (isActive && isRunning) {
            if (ownsConfirmation && sqlPending)
                returnFocus.current = activeRunRef.current?.trigger ?? null;
            return;
        }
        const trigger = returnFocus.current;
        returnFocus.current = null;
        if (
            isActive &&
            isPaneFocused &&
            document.activeElement === document.body &&
            trigger instanceof HTMLButtonElement &&
            rootRef.current?.contains(trigger)
        ) {
            trigger.focus({preventScroll: true});
        }
    }, [isActive, isRunning, isPaneFocused, ownsConfirmation, sqlPending, activeRunRef, rootRef]);

    // Safari leaves the layout viewport behind the keyboard. Resize the work
    // surface, not the document or the editor model, as its visible bottom moves.
    useEffect(() => {
        const viewport = window.visualViewport;
        const root = rootRef.current;
        if (!viewport || !root || !isActive || !(compact || coarse)) return;
        const fit = () => {
            if (viewport.scale !== 1 || viewport.height >= window.innerHeight) {
                root.style.removeProperty('--notebook-height');
                return;
            }
            const bottom = viewport.offsetTop + viewport.height;
            root.style.setProperty(
                '--notebook-height',
                `${Math.max(0, bottom - root.getBoundingClientRect().top)}px`,
            );
        };
        fit();
        viewport.addEventListener('resize', fit);
        viewport.addEventListener('scroll', fit);
        return () => {
            viewport.removeEventListener('resize', fit);
            viewport.removeEventListener('scroll', fit);
            root.style.removeProperty('--notebook-height');
        };
    }, [isActive, compact, coarse, rootRef]);
    const panelTrigger = useRef<HTMLButtonElement | null>(null);
    const panelClose = useRef<HTMLButtonElement>(null);
    // Only an explicit panel change moves focus, not remounting on rotation.
    useEffect(() => {
        if (panel === 'params' || panel === 'outline') panelClose.current?.focus();
    }, [panel]);
    const closePanel = useCallback((reason?: 'outside') => {
        setPanel(null);
        if (reason !== 'outside') panelTrigger.current?.focus({preventScroll: true});
    }, []);
    useNotebookPanelEscape(
        isActive && compact && (panel === 'outline' || panel === 'params') ? panel : false,
        closePanel,
    );
    // Everything about a cell's connection that the guards and the prepared SQL
    // depend on. A saved connection keeps its id when these settings change.
    const connectionState = useCallback(
        (cell: NotebookCell) => {
            const target = resolveTarget(cell);
            const saved = connections?.find(({id}) => id === target.connectionId);
            return JSON.stringify([saved?.params, saved?.environment, target.dialectFingerprint]);
        },
        [connections, resolveTarget],
    );
    // A result is reused only while its connection still reads the same data.
    const settingsOf = useCallback(
        (id: string) => connectionSettings(connections?.find((saved) => saved.id === id)?.params),
        [connections],
    );
    // The current connection state, for checks made after an await in a run.
    const liveConnections = useRef({resolveTarget, connectionState, settingsOf});
    useEffect(() => {
        liveConnections.current = {resolveTarget, connectionState, settingsOf};
    }, [connectionState, resolveTarget, settingsOf]);
    const canUndo = history.past.length > 0;
    const canRedo = history.future.length > 0;

    useEffect(() => {
        historyRef.current = history;
    }, [history]);

    // Commit a new history (updates both the ref used by callbacks and state).
    const commitHistory = useCallback((next: NotebookHistory) => {
        historyRef.current = next;
        setHistory(next);
    }, []);

    // Reset undo/redo history (e.g. after importing a different notebook).
    const resetHistory = useCallback(() => {
        commitHistory(createHistory());
    }, [commitHistory]);

    // Load notebook from disk when not already cached
    useEffect(() => {
        if (notebookId && !readNotebook() && !isNotebookDeleting(notebookId)) {
            void loadNotebook(notebookId, connectionId, client);
        }
    }, [client, connectionId, notebookId, readNotebook]);

    // Sync tab title to notebook store
    useEffect(() => {
        if (tab.notebookId) {
            setNotebookTitle(tab.notebookId, tab.title);
        }
    }, [tab.notebookId, tab.title]);

    const cells = notebook?.cells ?? [];
    const runnable = useMemo(() => runnableCellBounds(notebook?.cells ?? []), [notebook?.cells]);
    const isExecuting = isRunning || cells.some((c) => c.isLoading);
    const canDelete = isActive && viewMode === 'edit' && !isExecuting && !dangerousQuery;
    const deleteIndex =
        pendingAction?.kind === 'delete'
            ? cells.findIndex((cell) => cell.id === pendingAction.cellId)
            : -1;
    // An in-flight plan takes precedence over a stale request. Discard it
    // before committing the SQL dialog, never resume it after the run.
    if (
        pendingAction &&
        (!isActive ||
            draftOwner !== notebookId ||
            !cells.length ||
            isRunning ||
            (pendingAction.kind === 'delete' && (!canDelete || deleteIndex < 0)))
    ) {
        setPendingAction(null);
    }
    // Typed parameters can be edited when any SQL cell runs on a connection
    // that supports them. Each cell still checks its own connection on run.
    const typedParamsSupported =
        supportsTypedParams(notebookTarget.syntax) ||
        cells.some(
            (cell) => cell.type === 'sql' && supportsTypedParams(resolveTarget(cell).syntax),
        );
    const focusedCell = cells.find((cell) => cell.id === focusedCellId);
    const focusedTarget = focusedCell ? resolveTarget(focusedCell) : notebookTarget;
    const completionTarget = focusedTarget.problem ? notebookTarget : focusedTarget;
    useSqlAutocompleteRegistration(completionTarget.connectionId, {
        schema:
            completionTarget === notebookTarget
                ? effectiveSchema
                : focusedCell?.schema || completionTarget.fallbackSchema,
        database: completionTarget === notebookTarget ? tab.database : null,
        enabled: isActive,
    });
    const stopOnError = notebook?.stopOnError ?? false;
    const params = useMemo(() => notebook?.params ?? [], [notebook?.params]);
    const currentParamsSignature = useMemo(() => JSON.stringify(params), [params]);
    const outdatedCellIds = useMemo(() => {
        const set = new Set<string>();
        for (const [cellId, ranParams] of Object.entries(executedParamsByCell)) {
            if (ranParams !== currentParamsSignature) {
                set.add(cellId);
            }
        }
        return set;
    }, [executedParamsByCell, currentParamsSignature]);
    // A parameter can hold a cell reference, so the checks read the SQL that runs.
    const prepareCheckedSql = useCallback(
        (sql: string, cell: NotebookCell) =>
            params.length ? resolveParams(sql, params, resolveTarget(cell).syntax).sql : sql,
        [params, resolveTarget],
    );
    const cellSyntaxOf = useCallback(
        (cell: NotebookCell) => resolveTarget(cell).syntax,
        [resolveTarget],
    );
    // Only a row count check needs to know that a referenced cell changed since
    // the cell ran, so notebooks without checks skip the walk.
    const notebookCells = notebook?.cells;
    const inputOutdatedCellIds = useMemo(() => {
        const all = notebookCells ?? [];
        const checked = all.filter((cell) => cell.rowCountCheck).map((cell) => cell.id);
        if (checked.length === 0) return outdatedCellIds;
        // What a result was built from, while this session remembers it: a result
        // restored from history, or a reference that now reaches a moved cell,
        // no longer matches the cell as it stands.
        const builtFromOtherInputs = (cell: NotebookCell): boolean => {
            const ran = cell.result && cachedRunInputs.get(cell.result);
            if (!ran) return false;
            if (ran.sql !== prepareCheckedSql(cell.content.trim(), cell)) return true;
            if (ran.settings !== settingsOf(ran.connectionId)) return true;
            // `{{cell_N}}` binds by position, so the order counts: swapped inputs differ.
            const ids = referencedCellIds(all, all.indexOf(cell), cellSyntaxOf, prepareCheckedSql);
            return (
                ids.length !== ran.prerequisites.length ||
                ran.prerequisites.some(
                    (input, i) =>
                        ids[i] !== input.id ||
                        all.find((other) => other.id === input.id)?.result !== input.result,
                )
            );
        };
        // A reference never reads a disabled cell's output, so it is not a current input.
        const ownOutdated = (cell: NotebookCell) =>
            !!cell.isDisabled ||
            isCellOutputOutdated(
                cell,
                outdatedCellIds.has(cell.id),
                resolveTarget(cell).connectionId,
            ) ||
            builtFromOtherInputs(cell);
        const upstream = findCellsWithOutdatedInputs(
            all,
            checked,
            ownOutdated,
            cellSyntaxOf,
            prepareCheckedSql,
        );
        const rebound = all
            .filter((cell) => cell.rowCountCheck && builtFromOtherInputs(cell))
            .map((cell) => cell.id);
        return new Set([...outdatedCellIds, ...upstream, ...rebound]);
    }, [
        notebookCells,
        outdatedCellIds,
        cellSyntaxOf,
        prepareCheckedSql,
        resolveTarget,
        settingsOf,
    ]);
    const inputPartialCellIds = useMemo(() => {
        const all = notebookCells ?? [];
        const checked = all.filter((cell) => cell.rowCountCheck).map((cell) => cell.id);
        if (checked.length === 0) return new Set<string>();
        return findCellsWithPartialInputs(
            all,
            checked,
            (cell) => isPartialResult(cell.result),
            cellSyntaxOf,
            prepareCheckedSql,
        );
    }, [notebookCells, cellSyntaxOf, prepareCheckedSql]);

    const updateNotebook = useCallback(
        (
            newCells: NotebookCell[],
            extraState?: {
                stopOnError?: boolean;
                params?: NotebookParam[];
            },
        ) => {
            if (!notebookId) return;
            const prevState = readNotebook();
            if (!prevState) return;
            const newState: NotebookState = {
                cells: newCells,
                stopOnError: extraState?.stopOnError ?? prevState.stopOnError,
                params: extraState?.params ?? prevState.params,
            };
            const next = recordEdit(historyRef.current, prevState, newState, Date.now());
            if (next !== historyRef.current) commitHistory(next);
            storeSetState(notebookId, newState);
        },
        [commitHistory, notebookId, readNotebook],
    );

    /** Apply a state from the history without recording a new entry. */
    const applyHistoryState = useCallback(
        (snapshot: NotebookState) => {
            if (notebookId) {
                storeSetState(
                    notebookId,
                    restoreNotebookDocument(snapshot, readNotebook() ?? null),
                );
            }
        },
        [notebookId, readNotebook],
    );

    const handleUndo = useCallback(() => {
        const current = readNotebook();
        if (!current) return;
        const step = undoHistory(historyRef.current, current);
        if (!step) return;
        commitHistory(step.history);
        applyHistoryState(step.state);
    }, [applyHistoryState, commitHistory, readNotebook]);

    const handleRedo = useCallback(() => {
        const current = readNotebook();
        if (!current) return;
        const step = redoHistory(historyRef.current, current);
        if (!step) return;
        commitHistory(step.history);
        applyHistoryState(step.state);
    }, [applyHistoryState, commitHistory, readNotebook]);

    const handleJump = useCallback(
        (index: number) => {
            const current = readNotebook();
            if (!current) return;
            const step = jumpToHistory(historyRef.current, current, index);
            if (!step) return;
            commitHistory(step.history);
            applyHistoryState(step.state);
            closePanel();
        },
        [applyHistoryState, closePanel, commitHistory, readNotebook],
    );

    const updateCell = useCallback(
        (cellId: string, partial: Partial<NotebookCell>) => {
            updateNotebook(updateCellInCells(readNotebookCells(), cellId, partial));
        },
        [readNotebookCells, updateNotebook],
    );

    const focusCell = useCallback((cellId: string) => {
        const tryFocus = (attempts: number) => {
            const el = cellRefsMap.current.get(cellId);
            if (!el) {
                if (attempts < 10) requestAnimationFrame(() => tryFocus(attempts + 1));
                return;
            }
            const monacoTextarea = el.querySelector<HTMLTextAreaElement>('.monaco-editor textarea');
            if (monacoTextarea) {
                monacoTextarea.focus();
                return;
            }
            const textarea = el.querySelector<HTMLTextAreaElement>('textarea');
            if (textarea) {
                textarea.focus();
                return;
            }
            if (attempts < 10) requestAnimationFrame(() => tryFocus(attempts + 1));
        };
        requestAnimationFrame(() => tryFocus(0));
    }, []);

    /** Commit cells that contain the new cell `newCellId`, then scroll to and focus it. */
    const insertCells = useCallback(
        (newCells: NotebookCell[], newCellId: string) => {
            flushSync(() => updateNotebook(newCells));
            cellRefsMap.current
                .get(newCellId)
                ?.scrollIntoView({behavior: 'smooth', block: 'start'});
            focusCell(newCellId);
        },
        [updateNotebook, focusCell],
    );

    const addCell = useCallback(
        (type: NotebookCellType, afterIndex?: number): string => {
            const newCells = addCellToCells(readNotebookCells(), type, afterIndex);
            const insertAt = afterIndex !== undefined ? afterIndex + 1 : newCells.length - 1;
            const newCellId = newCells[insertAt].id;
            insertCells(newCells, newCellId);
            return newCellId;
        },
        [insertCells, readNotebookCells],
    );

    const deleteCell = useCallback(
        (cellId: string) => {
            updateNotebook(removeCellFromCells(readNotebookCells(), cellId));
        },
        [readNotebookCells, updateNotebook],
    );

    const toggleStopOnError = useCallback(() => {
        updateNotebook(readNotebookCells(), {stopOnError: !stopOnError});
    }, [readNotebookCells, updateNotebook, stopOnError]);

    const handleParamsChange = useCallback(
        (newParams: NotebookParam[]) => {
            updateNotebook(readNotebookCells(), {params: newParams});
        },
        [readNotebookCells, updateNotebook],
    );

    /** Why typed parameters stop a cell, one line per parameter. */
    const describeParamErrors = useCallback(
        (errors: ParamError[]) =>
            errors
                .map(({name, reference, kind, issue}) =>
                    t(`editor.notebook.params.errors.${kind}`, {
                        name,
                        reference,
                        reason: issue ? t(`editor.notebook.params.issues.${issue}`) : '',
                    }),
                )
                .join('\n'),
        [t],
    );

    /** Why a cell cannot run on its own connection. */
    const describeConnectionProblem = useCallback(
        (cell: NotebookCell) => {
            const id = cellConnectionId(cell, connectionId);
            const name = connections?.find((connection) => connection.id === id)?.name;
            return name
                ? t('editor.notebook.execution.connectionClosed', {
                      name,
                      interpolation: {escapeValue: false},
                  })
                : t('editor.notebook.execution.connectionMissing');
        },
        [connectionId, connections, t],
    );

    const runPlan = useCallback(
        async (request: NotebookRunRequest) => {
            if (!notebookId || actionPending || hasNotebookConfirmation()) return;
            const release = acquireNotebookRun(notebookId);
            if (!release) {
                showAlert(t('editor.notebook.execution.busy'), {kind: 'info'});
                return;
            }

            const controller = new AbortController();
            activeRunRef.current?.controller.abort();
            activeRunRef.current = {notebookId, controller, trigger: document.activeElement};
            const {signal} = controller;
            try {
                // Editors debounce document writes. Capture what the user sees,
                // including references just entered in another cell.
                flushPendingEditorChanges();
                const state = readNotebook();
                if (!state) return;
                const runParams = state.params ?? [];
                const paramSignature = JSON.stringify(runParams);
                const requestedLimit = Math.floor(settings.resultPageSize);
                const limit =
                    Number.isFinite(requestedLimit) && requestedLimit > 0 ? requestedLimit : 100;
                const planned = buildNotebookExecutionPlan({
                    cells: state.cells,
                    request,
                    targetFor: resolveTarget,
                    prepare: (sql, cell) =>
                        runParams.length
                            ? resolveParams(sql, runParams, resolveTarget(cell).syntax)
                            : {sql, errors: []},
                    canReuse: (node, snapshot) => {
                        const prior = node.cell.result && cachedRunInputs.get(node.cell.result);
                        if (!prior) return false;
                        const target = resolveTarget(node.cell);
                        return (
                            !target.problem &&
                            node.cell.id === prior.cellId &&
                            node.cell.content === prior.sourceSql &&
                            node.connectionId === prior.connectionId &&
                            settingsOf(prior.connectionId) === prior.settings &&
                            node.schema === prior.schema &&
                            node.sql === prior.sql &&
                            target.dialectFingerprint === prior.dialectFingerprint &&
                            limit === prior.limit &&
                            node.prerequisites.length === prior.prerequisites.length &&
                            node.prerequisites.every(
                                (index, i) =>
                                    prior.prerequisites[i].id === snapshot[index].id &&
                                    prior.prerequisites[i].result === snapshot[index].result,
                            )
                        );
                    },
                });

                const cellLabel = (index: number) =>
                    t('editor.notebook.execution.cell', {number: index + 1});
                if (planned.kind === 'invalid') {
                    const summary = createRunAllResult(
                        request.mode,
                        planned.targetCount,
                        planned.targetCount,
                    );
                    summary.preflightErrors = planned.issues.map((issue) => {
                        if (issue.kind === 'cycle') {
                            return t('editor.notebook.execution.cycle', {
                                path: issue.path.map(cellLabel).join(' → '),
                            });
                        }
                        if (issue.kind === 'outsideRange') {
                            return t('editor.notebook.execution.outsideRange', {
                                cell: cellLabel(issue.index),
                                prerequisite: cellLabel(issue.prerequisite),
                            });
                        }
                        if (issue.kind === 'self') {
                            return t('editor.notebook.execution.self', {
                                cell: cellLabel(issue.index),
                            });
                        }
                        return t(`editor.notebook.execution.${issue.kind}`, {
                            cell: cellLabel(issue.index),
                            reference: issue.reference,
                            interpolation: {escapeValue: false},
                        });
                    });
                    setRunAllResult(summary);
                    return;
                }
                const {plan} = planned;
                if (!plan.steps.length && !plan.skipped) return;

                setRunningNotebookId(notebookId);
                setRunAllResult(null);
                updateTab(tab.id, {isLoading: true});
                const readCells = () => {
                    if (signal.aborted) return [];
                    flushPendingEditorChanges();
                    return readNotebookCells();
                };
                const patchRuntime = (
                    id: string,
                    patch: (live: NotebookState) => Partial<NotebookCell> | undefined,
                ) => {
                    const update = (live: NotebookState) => {
                        if (!live.cells.some((item) => item.id === id)) return live;
                        const partial = patch(live);
                        if (!partial) return live;
                        return {...live, cells: updateCellInCells(live.cells, id, partial)};
                    };
                    return updateNotebookRuntime(notebookId, update);
                };
                let onAbort: () => void;
                const unmounted = new Promise<false>((resolve) => {
                    onAbort = () => resolve(false);
                    signal.addEventListener('abort', onAbort, {once: true});
                });
                // Reads the settings as they are now, not as they were when the run started.
                const isResultCurrent = (result: QueryResult) =>
                    !wasReadWithOldSettings(
                        result,
                        (read) => cachedRunInputs.get(read),
                        liveConnections.current.settingsOf,
                    );
                const result = await executeNotebookPlan(plan, {
                    stopOnError: state.stopOnError ?? false,
                    readCells,
                    dialect: (cell) => resolveTarget(cell).syntax,
                    prepare: (sql, cell) =>
                        runParams.length
                            ? resolveParams(sql, runParams, resolveTarget(cell).syntax).sql
                            : sql,
                    paramsUnchanged: () =>
                        JSON.stringify(readNotebook()?.params ?? []) === paramSignature,
                    isResultCurrent,
                    execute: async (node, inputs, checkBeforeSend): Promise<CellRunOutcome> => {
                        const {cell, sql, schema} = node;
                        const {id} = cell;
                        const target = resolveTarget(cell);
                        const {connectionId: cellConnection, syntax: cellSyntax} = target;
                        const failBeforeSend = (
                            error: string,
                            keepOutput = false,
                        ): CellRunOutcome => {
                            patchRuntime(id, () => ({
                                error,
                                ...(keepOutput ? {} : {result: null}),
                            }));
                            return {kind: 'failed', error, sent: false};
                        };
                        patchRuntime(id, () => ({isLoading: true}));
                        try {
                            if (target.problem)
                                return failBeforeSend(describeConnectionProblem(cell));
                            if (node.paramErrors.length)
                                return failBeforeSend(describeParamErrors(node.paramErrors));
                            // A result is written into the SQL as literal rows, in
                            // the dialect of this cell's connection, wherever it ran.
                            const resolved = resolveQueryVariables(
                                sql,
                                inputs,
                                target.variableOptions,
                                node.references,
                            );
                            if (resolved.unresolvedRefs.length) {
                                return failBeforeSend(
                                    t('editor.notebook.execution.missing', {
                                        cell: cellLabel(node.index),
                                        reference: resolved.unresolvedRefs
                                            .map((ref) => ref.match)
                                            .join(', '),
                                        interpolation: {escapeValue: false},
                                    }),
                                );
                            }

                            // Judge the SQL actually sent, independently of opt-in and batching.
                            const canAutoRetryOnAmbiguousOutcome = isEffectFreeNotebookQuery(
                                resolved.sql,
                                cellSyntax,
                            );
                            const hasUnconfirmedWrite = () =>
                                !canAutoRetryOnAmbiguousOutcome &&
                                !(request.mode === 'cell' && request.cellId === id) &&
                                hasUnconfirmedNotebookWrite(notebookId, id, readNotebookCells());
                            const failUnconfirmed = () =>
                                failBeforeSend(
                                    t('editor.notebook.execution.unconfirmedWrite'),
                                    true,
                                );
                            if (hasUnconfirmedWrite()) return failUnconfirmed();

                            const allowed = await Promise.race([
                                guardQueryExecution(resolved.sql, signal, cellConnection),
                                unmounted,
                            ]);
                            const changed = checkBeforeSend();
                            if (changed) return changed;
                            if (!allowed) {
                                return {
                                    kind: 'failed',
                                    error: t('editor.notebook.execution.guardDenied'),
                                    sent: false,
                                };
                            }
                            if (hasUnconfirmedWrite()) return failUnconfirmed();
                            // The connection can close or get other settings while the
                            // cell waits for the guard or for an earlier cell. The guard
                            // judged the old settings, so check again before sending.
                            const live = liveConnections.current;
                            if (live.resolveTarget(cell).problem)
                                return failBeforeSend(describeConnectionProblem(cell));
                            if (live.connectionState(cell) !== connectionState(cell))
                                return failBeforeSend(
                                    t('editor.notebook.execution.connectionChanged'),
                                );
                            // The SQL already holds the rows of its inputs.
                            const oldInput = node.prerequisites.find((index) => {
                                const rows = inputs[index].result;
                                return rows && !isResultCurrent(rows);
                            });
                            if (oldInput !== undefined)
                                return {kind: 'blocked', prerequisite: oldInput};

                            patchRuntime(id, () => ({error: undefined, result: null}));
                            const start = performance.now();
                            const writeFingerprint = canAutoRetryOnAmbiguousOutcome
                                ? undefined
                                : JSON.stringify([resolved.sql, cellConnection, schema ?? null]);
                            if (writeFingerprint)
                                setUnconfirmedNotebookWrite(notebookId, id, writeFingerprint, true);
                            let outcome: Extract<CellRunOutcome, {kind: 'success' | 'failed'}>;
                            try {
                                const response = await client.call('execute_query', {
                                    connectionId: cellConnection,
                                    query: resolved.sql,
                                    limit,
                                    page: 1,
                                    ...(schema ? {schema} : {}),
                                });
                                outcome = {kind: 'success', result: {...response}};
                            } catch (error) {
                                outcome = {
                                    kind: 'failed',
                                    error: error instanceof Error ? error.message : String(error),
                                    sent: true,
                                };
                            }

                            // Flush the current editor before checking the captured input, even
                            // if a different view now owns the notebook.
                            flushPendingEditorChanges();
                            const committed = patchRuntime(id, (live) => {
                                if (
                                    checkNotebookInputs(plan, node, live.cells, {
                                        allowDisabledCell: true,
                                    }) ||
                                    node.prerequisites.some(
                                        (index) =>
                                            live.cells[index].result !== inputs[index].result,
                                    )
                                )
                                    return;
                                const current = live.cells.find((item) => item.id === id)!;
                                const executionTime = performance.now() - start;
                                const response = outcome.kind === 'success' ? outcome.result : null;
                                const error = outcome.kind === 'failed' ? outcome.error : undefined;
                                if (response) {
                                    cachedRunInputs.set(response, {
                                        cellId: id,
                                        sourceSql: cell.content,
                                        connectionId: cellConnection,
                                        settings: settingsOf(cellConnection),
                                        schema,
                                        sql,
                                        dialectFingerprint: target.dialectFingerprint,
                                        limit,
                                        prerequisites: node.prerequisites.map((index) => ({
                                            id: inputs[index].id,
                                            result: inputs[index].result,
                                            connectionId: outputConnectionId(inputs[index]),
                                        })),
                                    });
                                }
                                return {
                                    result: response,
                                    error,
                                    executionTime,
                                    history: addHistoryEntry(
                                        current.history ?? [],
                                        createHistoryEntry(
                                            cell.content.trim(),
                                            response,
                                            error,
                                            executionTime,
                                            cellConnection,
                                        ),
                                    ),
                                };
                            });
                            if (committed && !signal.aborted) {
                                setExecutedParamsByCell((prev) => ({
                                    ...prev,
                                    [id]: paramSignature,
                                }));
                            }
                            if (outcome.kind === 'success') {
                                // An unapplied result cannot feed this run's consumers.
                                // Leave its write fingerprint intact for any future retry.
                                if (!committed) return {kind: 'changed', sent: true};
                                if (writeFingerprint)
                                    setUnconfirmedNotebookWrite(
                                        notebookId,
                                        id,
                                        writeFingerprint,
                                        false,
                                    );
                            }
                            return outcome;
                        } catch (error) {
                            const changed = checkBeforeSend();
                            return (
                                changed ??
                                failBeforeSend(
                                    error instanceof Error ? error.message : String(error),
                                )
                            );
                        } finally {
                            patchRuntime(id, () => ({isLoading: false}));
                        }
                    },
                }).finally(() => signal.removeEventListener('abort', onAbort));
                if (!signal.aborted) setRunAllResult(result);
            } finally {
                release();
                if (activeRunRef.current?.controller === controller) {
                    activeRunRef.current = null;
                    setRunningNotebookId(null);
                    updateTab(tab.id, {isLoading: false});
                }
            }
        },
        [
            client,
            actionPending,
            activeRunRef,
            connectionState,
            describeConnectionProblem,
            describeParamErrors,
            guardQueryExecution,
            notebookId,
            readNotebook,
            readNotebookCells,
            resolveTarget,
            settingsOf,
            settings.resultPageSize,
            showAlert,
            t,
            tab.id,
            updateTab,
        ],
    );

    const runAll = useCallback(() => runPlan({mode: 'all'}), [runPlan]);

    const handleSave = async () => {
        if (!notebookId) return;
        try {
            flushPendingEditorChanges();
            if (await flushSave(notebookId)) {
                showAlert(t('editor.notebook.saved'), {kind: 'info'});
            } else {
                showAlert(t('editor.notebook.saveFailed'), {kind: 'error'});
            }
        } catch (error) {
            showAlert(`${t('editor.notebook.saveFailed')} ${String(error)}`, {kind: 'error'});
        }
    };

    const handleExport = useCallback(async () => {
        // Export what the editors show, including a keystroke still held back.
        flushPendingEditorChanges();
        try {
            const downloaded = await downloadNotebook(platform, tab.title, {
                cells: readNotebookCells(),
                params,
                stopOnError,
            });
            if (downloaded) {
                showAlert(t('editor.notebook.exportSuccess'), {kind: 'info'});
            }
        } catch (e) {
            console.error('Notebook export failed:', e);
            showAlert(
                t('editor.notebook.exportError') ||
                    `Export failed: ${e instanceof Error ? e.message : String(e)}`,
                {kind: 'error'},
            );
        }
    }, [params, platform, readNotebookCells, showAlert, stopOnError, t, tab.title]);

    const handleExportHtml = useCallback(async () => {
        // Export what the editors show, including a keystroke still held back.
        flushPendingEditorChanges();
        try {
            const downloaded = await downloadNotebookHtml(platform, tab.title, {
                cells: readNotebookCells(),
                params,
                stopOnError,
            });
            if (downloaded) {
                showAlert(t('editor.notebook.exportSuccess'), {kind: 'info'});
            }
        } catch (e) {
            console.error('HTML export failed:', e);
            showAlert(
                t('editor.notebook.exportError') ||
                    `Export failed: ${e instanceof Error ? e.message : String(e)}`,
                {kind: 'error'},
            );
        }
    }, [params, platform, readNotebookCells, showAlert, stopOnError, t, tab.title]);

    const handleExportSql = useCallback(async () => {
        // Export what the editors show, including a keystroke still held back.
        flushPendingEditorChanges();
        try {
            const outcome = await downloadNotebookSql(platform, tab.title, {
                cells: readNotebookCells(),
            });
            if (outcome === 'empty') {
                showAlert(t('editor.notebook.exportSqlEmpty'), {kind: 'info'});
            } else if (outcome === 'downloaded') {
                showAlert(t('editor.notebook.exportSuccess'), {kind: 'info'});
            }
        } catch (e) {
            console.error('SQL export failed:', e);
            showAlert(
                t('editor.notebook.exportError') ||
                    `Export failed: ${e instanceof Error ? e.message : String(e)}`,
                {kind: 'error'},
            );
        }
    }, [platform, readNotebookCells, showAlert, t, tab.title]);

    const handleExportMarkdown = useCallback(async () => {
        // Export what the editors show, including a keystroke still held back.
        flushPendingEditorChanges();
        try {
            const outcome = await downloadNotebookMarkdown(platform, tab.title, {
                cells: readNotebookCells(),
            });
            if (outcome === 'empty') {
                showAlert(t('editor.notebook.exportMarkdownEmpty'), {kind: 'info'});
            } else if (outcome === 'downloaded') {
                showAlert(t('editor.notebook.exportSuccess'), {kind: 'info'});
            }
        } catch (e) {
            console.error('Markdown export failed:', e);
            showAlert(
                t('editor.notebook.exportError') ||
                    `Export failed: ${e instanceof Error ? e.message : String(e)}`,
                {kind: 'error'},
            );
        }
    }, [platform, readNotebookCells, showAlert, t, tab.title]);

    const handleExportIpynb = useCallback(async () => {
        // Export what the editors show, including a keystroke still held back.
        flushPendingEditorChanges();
        try {
            const downloaded = await downloadNotebookIpynb(platform, tab.title, {
                cells: readNotebookCells(),
            });
            if (downloaded) showAlert(t('editor.notebook.exportIpynbSuccess'), {kind: 'info'});
        } catch (e) {
            console.error('Jupyter notebook export failed:', e);
            showAlert(
                t('editor.notebook.exportError') ||
                    `Export failed: ${e instanceof Error ? e.message : String(e)}`,
                {kind: 'error'},
            );
        }
    }, [platform, readNotebookCells, showAlert, t, tab.title]);

    const handleImport = useCallback(async () => {
        try {
            const imported = await chooseNotebookImport(platform);
            if (!imported) return;
            const {title, state: importedState} = imported;

            // Create a new notebook file for the imported content
            const {notebookId: newId} = await createNotebookFromState(
                title,
                importedState,
                connectionId,
                client,
            );

            // Cancel unsent work and confirmations before replacing the document.
            activeRunRef.current?.controller.abort();
            updateTab(tab.id, {notebookId: newId, title, isLoading: false});
            resetHistory();
            setRunAllResult(null);
            setExecutedParamsByCell({});

            showAlert(t('editor.notebook.importSuccess'), {kind: 'info'});
        } catch {
            showAlert(t('editor.notebook.invalidFile'), {kind: 'error'});
        }
    }, [
        activeRunRef,
        client,
        connectionId,
        platform,
        resetHistory,
        showAlert,
        t,
        tab.id,
        updateTab,
    ]);

    // Drag & Drop handlers
    const handleDragStart = useCallback(
        (index: number) => (e: React.DragEvent) => {
            setDragIndex(index);
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', String(index));

            // Show a small "held card" under the cursor instead of the browser's
            // default faded in-place screenshot, so it feels like carrying the cell.
            const cell = readNotebookCells()[index];
            if (cell) {
                const preview = createCellDragPreview(document, {
                    name: cell.name?.trim() || t('editor.notebook.cellNamePlaceholder'),
                    typeLabel:
                        cell.type === 'sql'
                            ? t('editor.notebook.sqlCell')
                            : t('editor.notebook.markdownCell'),
                    type: cell.type,
                });
                e.dataTransfer.setDragImage(preview, 12, 12);
                // The browser snapshots the element synchronously on drag start; drop
                // it from the DOM on the next tick.
                setTimeout(() => preview.remove(), 0);
            }
        },
        [readNotebookCells, t],
    );

    const stopAutoScroll = useCallback(() => {
        if (autoScrollRafRef.current !== null) {
            cancelAnimationFrame(autoScrollRafRef.current);
            autoScrollRafRef.current = null;
        }
        autoScrollSpeedRef.current = 0;
    }, []);

    // rAF loop so the list keeps scrolling while the cursor is held near an edge,
    // even when no further dragover events fire (native DnD doesn't auto-scroll).
    const stepAutoScroll = useCallback(() => {
        const tick = () => {
            const container = scrollContainerRef.current;
            const speed = autoScrollSpeedRef.current;
            if (!container || speed === 0) {
                autoScrollRafRef.current = null;
                return;
            }
            container.scrollTop += speed;
            autoScrollRafRef.current = requestAnimationFrame(tick);
        };
        tick();
    }, []);

    const handleDragEnd = useCallback(() => {
        setDragIndex(null);
        setDropPos(null);
        stopAutoScroll();
    }, [stopAutoScroll]);

    const handleDragOver = useCallback(
        (index: number) => (e: React.DragEvent) => {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            // Above the cell's midpoint drops before it, below drops after it.
            const rect = e.currentTarget.getBoundingClientRect();
            const after = e.clientY > rect.top + rect.height / 2;
            setDropPos(after ? index + 1 : index);
        },
        [],
    );

    // Drive edge auto-scroll from the scroll container so a tall cell can't trap
    // the drag — without this you can't reach the edge to scroll past it.
    const handleContainerDragOver = useCallback(
        (e: React.DragEvent) => {
            if (dragIndex === null) return;
            const container = scrollContainerRef.current;
            if (!container) return;
            const speed = computeAutoScrollSpeed(container.getBoundingClientRect(), e.clientY);
            autoScrollSpeedRef.current = speed;
            if (speed !== 0 && autoScrollRafRef.current === null) {
                autoScrollRafRef.current = requestAnimationFrame(stepAutoScroll);
            }
        },
        [dragIndex, stepAutoScroll],
    );

    const handleDrop = useCallback(
        (index: number) => (e: React.DragEvent) => {
            e.preventDefault();
            const fromIndex = dragIndex;
            const rect = e.currentTarget.getBoundingClientRect();
            const insertAt = e.clientY > rect.top + rect.height / 2 ? index + 1 : index;
            setDragIndex(null);
            setDropPos(null);
            stopAutoScroll();
            if (fromIndex === null) return;
            updateNotebook(moveCell(readNotebookCells(), fromIndex, insertAt));
        },
        [dragIndex, readNotebookCells, updateNotebook, stopAutoScroll],
    );

    // Cancel any in-flight auto-scroll frame if the view unmounts mid-drag.
    useEffect(() => stopAutoScroll, [stopAutoScroll]);

    const scrollToCell = useCallback((cellId: string) => {
        const el = cellRefsMap.current.get(cellId);
        el?.scrollIntoView({behavior: 'smooth', block: 'start'});
    }, []);

    /** Expand a collapsed cell, then scroll to it. Never executes the cell. */
    const revealCell = useCallback(
        (cellId: string) => {
            if (readNotebook()?.cells.find((c) => c.id === cellId)?.isCollapsed) {
                // A visible plan runs EXPLAIN on mount. Leave it for the user to open.
                flushSync(() =>
                    updateCell(cellId, {isCollapsed: false, isQueryPlanVisible: false}),
                );
            }
            scrollToCell(cellId);
        },
        [readNotebook, updateCell, scrollToCell],
    );

    // SplitPaneLayout handles events inside the pane. Its DOM boundary excludes
    // both transient dialogs (which must return focus) and interactive menus
    // (which should select their pane, even if the action closes the menu).
    const capturePortal = (event: React.SyntheticEvent<HTMLDivElement>) => {
        const {target, currentTarget} = event;
        if (!(target instanceof Element) || currentTarget.contains(target)) return;
        if (event.type === 'keydown') portalKeyOrigins.set(event.nativeEvent, currentTarget);
        if (
            isActive &&
            !hasNotebookConfirmation() &&
            !target.closest('[aria-modal="true"]') &&
            currentTarget.closest('[data-split-pane]')
        ) {
            layout?.setExplorerConnectionId(connectionId);
        }
    };

    const rootProps = {
        ref: rootRef,
        onFocusCapture: capturePortal,
        onClickCapture: capturePortal,
        onKeyDownCapture: capturePortal,
    };

    // Keep one listener per active tab, including when a focus change has not
    // rendered yet. Hidden tabs must stop listening as soon as the switch commits.
    useLayoutEffect(() => {
        if (!isActive) return;
        const handleKeyDown = (e: KeyboardEvent) => {
            const runShortcut = matchesShortcut(e, 'notebook_run_all');
            if (ownsConfirmation || hasNotebookConfirmation()) {
                // Modified Enter can otherwise activate the focused destructive button.
                if (
                    runShortcut ||
                    (e.key === 'Enter' && (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey))
                ) {
                    e.preventDefault();
                }
                return;
            }
            if (!runShortcut && !e.metaKey && !e.ctrlKey) return;

            if (!ownsKey(e)) return;

            if (runShortcut) {
                e.preventDefault();
                runAll();
                return;
            }

            if (viewMode === 'report') return;

            const key = e.key.toLowerCase();
            if (key !== 'z' && key !== 'y') return;

            // Defer to a focused cell editor / input so their own undo keeps working.
            const el = document.activeElement as HTMLElement | null;
            if (el && (el.closest('.monaco-editor') || isTypingTarget(el))) {
                return;
            }

            if (key === 'y' || (key === 'z' && e.shiftKey)) {
                e.preventDefault();
                handleRedo();
            } else if (key === 'z') {
                e.preventDefault();
                handleUndo();
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [
        matchesShortcut,
        runAll,
        handleUndo,
        handleRedo,
        viewMode,
        isActive,
        ownsKey,
        ownsConfirmation,
    ]);

    const collapseAll = useCallback(() => {
        updateNotebook(readNotebookCells().map((c) => ({...c, isCollapsed: true})));
    }, [readNotebookCells, updateNotebook]);

    const expandAll = useCallback(() => {
        updateNotebook(readNotebookCells().map((c) => ({...c, isCollapsed: false})));
    }, [readNotebookCells, updateNotebook]);

    // Clearing outputs only touches live runtime state: nothing is executed or
    // deleted from the saved notebook, and it is not an undo step.
    const canClearOutputs = !isExecuting && hasCellOutputs(cells);

    // Append a document-only copy of a cell; never while anything is executing.
    const duplicateCell = useCallback(
        (cellId: string) => {
            if (isExecuting) return;
            const current = readNotebookCells();
            const newCells = duplicateCellToEnd(current, cellId);
            if (newCells === current) return;
            insertCells(newCells, newCells[newCells.length - 1].id);
        },
        [isExecuting, insertCells, readNotebookCells],
    );

    const clearOutputs = useCallback(() => {
        setPendingAction(null);
        if (isExecuting) return;
        updateNotebook(clearCellOutputs(readNotebookCells()));
        setExecutedParamsByCell({});
        setRunAllResult(null);
    }, [isExecuting, readNotebookCells, updateNotebook]);

    const handleViewModeChange = useCallback((mode: NotebookViewMode) => {
        setViewMode(mode);
        if (mode === 'report') setPanel(null);
    }, []);

    // The query plan explains what the cell would run: parameters first, then
    // cell references. A parameter that cannot be sent stops the plan as well.
    const queryPlanProps = (cell: NotebookCell) => {
        if (cell.type !== 'sql' || !cell.isQueryPlanVisible || cell.isDisabled) return {};
        const target = resolveTarget(cell);
        if (target.problem) return {explainError: describeConnectionProblem(cell)};
        const resolved = resolveParams(cell.content.trim(), params, target.syntax);
        // Run refuses a named reference on this connection, so the plan does too.
        const unsupported =
            !target.namedReferences &&
            extractCellReferences(resolved.sql, target.syntax, cells).find((ref) => ref.alias);
        if (unsupported) {
            return {
                explainError: t('editor.notebook.execution.unsupported', {
                    cell: t('editor.notebook.execution.cell', {number: cells.indexOf(cell) + 1}),
                    reference: unsupported.match,
                    interpolation: {escapeValue: false},
                }),
            };
        }
        return {
            // A source with rows from another connection has none for this plan.
            explainQuery: resolveQueryVariables(
                resolved.sql,
                withoutOutputFromOtherConnections(
                    cells,
                    (source) => resolveTarget(source).connectionId,
                    (result) => cachedRunInputs.get(result),
                    settingsOf,
                ),
                target.variableOptions,
            ),
            explainError:
                resolved.errors.length > 0 ? describeParamErrors(resolved.errors) : undefined,
        };
    };

    const toolbarProps = {
        onAddSqlCell: () => addCell('sql'),
        onAddMarkdownCell: () => addCell('markdown'),
        onRunAll: runAll,
        onSave: handleSave,
        onExport: handleExport,
        onExportHtml: handleExportHtml,
        onExportSql: handleExportSql,
        onExportMarkdown: handleExportMarkdown,
        onExportIpynb: handleExportIpynb,
        onImport: handleImport,
        isRunning,
        runDisabled: actionPending,
        stopOnError,
        onToggleStopOnError: toggleStopOnError,
        onCollapseAll: collapseAll,
        onExpandAll: expandAll,
        onClearOutputs: () => {
            if (!actionPending) setPendingAction({kind: 'clear'});
        },
        canClearOutputs,
        onUndo: handleUndo,
        onRedo: handleRedo,
        canUndo,
        canRedo,
        panelTrigger,
        onToggleHistory: () => setPanel((open) => (open === 'history' ? null : 'history')),
        historyOpen: panel === 'history',
        compact,
        panels:
            compact && cells.length
                ? {
                      active: panel,
                      toggle: (name: 'params' | 'outline') =>
                          setPanel((open) => (open === name ? null : name)),
                  }
                : undefined,
        viewMode,
        onViewModeChange: handleViewModeChange,
    };

    // Loading state
    if (!notebook) {
        return (
            <div {...rootProps} className="notebook flex flex-col h-full">
                <div
                    role="status"
                    className="flex-1 flex flex-col items-center justify-center gap-3 text-muted"
                >
                    <Loader2 size={32} aria-hidden="true" className="animate-spin opacity-40" />
                    <span className="sr-only">{t('common.loading')}</span>
                </div>
            </div>
        );
    }

    // Empty state
    if (cells.length === 0) {
        return (
            <div {...rootProps} className="notebook flex flex-col min-w-0 min-h-0 h-full relative">
                <NotebookToolbar key={controlsKey} {...toolbarProps} />
                {panel === 'history' && (
                    <NotebookHistoryPanel
                        {...historyTimeline(history, notebook)}
                        trigger={panelTrigger}
                        onJump={handleJump}
                        onClose={closePanel}
                    />
                )}
                <div className="flex-1 flex flex-col items-center justify-center gap-3 text-muted">
                    <BookOpen size={32} className="opacity-40" />
                    <p className="text-sm">{t('editor.notebook.emptyNotebook')}</p>
                </div>
            </div>
        );
    }

    // Only the panels change position. Keep one keyed cell list and its scroll owner
    // mounted through rotations, panel changes and in-flight queries.
    const paramsPanel = (
        <ParamsPanel
            key={`params-${controlsKey}`}
            params={params}
            onParamsChange={handleParamsChange}
            drafts={paramDrafts}
            onDraftsChange={setParamDrafts}
            newParam={newParam}
            typedSupported={typedParamsSupported}
            onClose={compact ? closePanel : undefined}
            closeRef={compact ? panelClose : undefined}
        />
    );
    const outline = (
        <NotebookOutline
            cells={cells}
            dialect={sqlDialect}
            onScrollToCell={(id) => {
                if (compact) closePanel();
                scrollToCell(id);
            }}
            onCellNameGenerated={(cellId, name) => updateCell(cellId, {name})}
            onClose={compact ? closePanel : undefined}
            closeRef={compact ? panelClose : undefined}
        />
    );
    const targets = cells.map(resolveTarget);

    // A drop line is shown in gap `pos` unless it'd leave the cell where it is.
    const showLineAt = (pos: number) =>
        dropPos === pos && dragIndex !== null && pos !== dragIndex && pos !== dragIndex + 1;
    const renderDropLine = (placement: 'top' | 'bottom') => (
        <div
            className={`pointer-events-none absolute ${
                placement === 'top' ? '-top-1.5' : '-bottom-1.5'
            } left-0 right-0 z-10 flex items-center gap-1`}
        >
            <span className="h-2 w-2 shrink-0 rounded-full bg-accent-primary shadow-[0_0_6px_var(--accent-primary)]" />
            <span className="h-0.5 flex-1 rounded-full bg-accent-primary shadow-[0_0_6px_var(--accent-primary)]" />
        </div>
    );

    return (
        <div
            {...rootProps}
            className="notebook flex flex-col h-full min-h-0 min-w-0 max-w-full relative"
        >
            {ownsConfirmation && sqlPending ? (
                <ConfirmModal
                    key={dangerousQuery.confirmationId}
                    isOpen
                    initialFocus="cancel"
                    onClose={() => resolveDangerousQuery(false)}
                    onConfirm={() => resolveDangerousQuery(true)}
                    title={t(DANGEROUS_QUERY_I18N[dangerousQuery.kind].title)}
                    message={t(DANGEROUS_QUERY_I18N[dangerousQuery.kind].message)}
                    sql={dangerousQuery.sql}
                    confirmLabel={t('editor.dangerousQueryConfirm')}
                    variant="danger"
                    confirmDelaySeconds={settings.safetyConfirmationDelayEnabled ? 5 : undefined}
                />
            ) : ownsConfirmation && pendingAction?.kind === 'delete' ? (
                <ConfirmModal
                    key="delete"
                    isOpen
                    title={t('editor.notebook.deleteCell')}
                    message={t('editor.notebook.deleteCellConfirm', {number: deleteIndex + 1})}
                    initialFocus="cancel"
                    onClose={() => setPendingAction(null)}
                    onConfirm={() => {
                        setPendingAction(null);
                        deleteCell(pendingAction.cellId);
                    }}
                />
            ) : ownsConfirmation && pendingAction?.kind === 'clear' ? (
                <ConfirmModal
                    key="clear"
                    isOpen
                    initialFocus="cancel"
                    onClose={() => setPendingAction(null)}
                    onConfirm={clearOutputs}
                    title={t('editor.notebook.clearOutputs')}
                    message={t('editor.notebook.clearOutputsConfirm')}
                    confirmLabel={t('editor.notebook.clearOutputs')}
                    variant="warning"
                />
            ) : null}
            <NotebookToolbar key={controlsKey} {...toolbarProps} />
            {viewMode === 'report' ? (
                <NotebookReportView
                    cells={cells}
                    params={params}
                    onParamsChange={handleParamsChange}
                    paramDrafts={paramDrafts}
                    newParam={newParam}
                    controlsKey={controlsKey}
                    onParamDraftsChange={setParamDrafts}
                    typedParamsSupported={typedParamsSupported}
                    runAllResult={runAllResult}
                    onDismissRunAllResult={() => setRunAllResult(null)}
                    onSwitchToEdit={() => handleViewModeChange('edit')}
                    outdatedCellIds={outdatedCellIds}
                    connectionIdFor={(cell) => resolveTarget(cell).connectionId}
                />
            ) : (
                <>
                    {panel === 'history' && (
                        <NotebookHistoryPanel
                            {...historyTimeline(history, notebook)}
                            trigger={panelTrigger}
                            onJump={handleJump}
                            onClose={closePanel}
                        />
                    )}
                    {compact && (panel === 'params' || panel === 'outline') && (
                        <div className="notebook-panel min-w-0 overflow-y-auto bg-base border-b border-default p-2">
                            {panel === 'params' ? paramsPanel : outline}
                        </div>
                    )}
                    <div
                        ref={scrollContainerRef}
                        onDragOver={handleContainerDragOver}
                        className="notebook-scroll flex-1 min-h-0 min-w-0 overflow-y-auto overflow-x-hidden p-4 space-y-0"
                    >
                        {!compact && paramsPanel}
                        {!compact && outline}
                        <NotebookDependencies
                            cells={cells}
                            params={params}
                            dialect={cellSyntaxOf}
                            onRevealCell={revealCell}
                        />

                        {runAllResult && (
                            <RunAllSummary
                                result={runAllResult}
                                cells={cells}
                                onDismiss={() => setRunAllResult(null)}
                                onScrollToCell={scrollToCell}
                            />
                        )}

                        <AddCellButton
                            key={`add-${controlsKey}`}
                            compact={compact || coarse}
                            onAddSql={() => addCell('sql', -1)}
                            onAddMarkdown={() => addCell('markdown', -1)}
                        />
                        {cells.map((cell, index) => (
                            <div
                                key={cell.id}
                                ref={(el) => {
                                    if (el) cellRefsMap.current.set(cell.id, el);
                                    else cellRefsMap.current.delete(cell.id);
                                }}
                                onFocus={() => setFocusedCellId(cell.id)}
                                onDragOver={handleDragOver(index)}
                                onDrop={handleDrop(index)}
                                className="relative scroll-mt-4"
                            >
                                {showLineAt(index) && renderDropLine('top')}
                                <NotebookCellWrapper
                                    controlsKey={controlsKey}
                                    cell={cell}
                                    cells={cells}
                                    index={index}
                                    totalCells={cells.length}
                                    isInputOutdated={inputOutdatedCellIds.has(cell.id)}
                                    isInputPartial={inputPartialCellIds.has(cell.id)}
                                    checkedSql={
                                        cell.rowCountCheck
                                            ? prepareCheckedSql(cell.content.trim(), cell)
                                            : undefined
                                    }
                                    onUpdate={(partial) => updateCell(cell.id, partial)}
                                    onDelete={() => {
                                        if (canDelete && !actionPending)
                                            setPendingAction({kind: 'delete', cellId: cell.id});
                                    }}
                                    onMoveUp={() => {
                                        if (index > 0)
                                            updateNotebook(
                                                reorderCells(readNotebookCells(), index, index - 1),
                                            );
                                    }}
                                    onMoveDown={() => {
                                        if (index < cells.length - 1)
                                            updateNotebook(
                                                reorderCells(readNotebookCells(), index, index + 1),
                                            );
                                    }}
                                    onRun={() => runPlan({mode: 'cell', cellId: cell.id})}
                                    onRunAffected={() =>
                                        runPlan({mode: 'affected', cellId: cell.id})
                                    }
                                    onRunAbove={() => runPlan({mode: 'above', cellId: cell.id})}
                                    canRunAbove={runnable.first >= 0 && runnable.first < index}
                                    onRunBelow={() => runPlan({mode: 'below', cellId: cell.id})}
                                    canRunBelow={runnable.last > index}
                                    isRunBusy={isExecuting}
                                    runDisabled={actionPending}
                                    onDuplicate={() => duplicateCell(cell.id)}
                                    canDuplicate={!isExecuting}
                                    checkAlias={(alias) => {
                                        // A reference typed elsewhere may still sit in an editor's debounce.
                                        flushPendingEditorChanges();
                                        return checkAliasChange(
                                            readNotebookCells(),
                                            readNotebook()?.params,
                                            cell.id,
                                            alias,
                                            cellSyntaxOf,
                                            (other) => !!resolveTarget(other).problem,
                                        );
                                    }}
                                    getReferenceSuggestions={() =>
                                        referenceSuggestions(readNotebookCells(), cell.id)
                                    }
                                    connectionId={targets[index].connectionId}
                                    {...queryPlanProps(cell)}
                                    activeSchema={
                                        cell.schema || targets[index].fallbackSchema || undefined
                                    }
                                    selectedDatabases={
                                        targets[index].schemaIsDatabase
                                            ? targets[index].selectedDatabases
                                            : undefined
                                    }
                                    onSchemaChange={
                                        targets[index].schemaIsDatabase
                                            ? (schema) => updateCell(cell.id, {schema})
                                            : undefined
                                    }
                                    connectionOptions={connectionOptions}
                                    connectionProblem={targets[index].problem}
                                    notebookConnectionId={connectionId}
                                    onConnectionChange={(id) =>
                                        // A database name belongs to the old connection.
                                        updateCell(cell.id, {
                                            connectionId: id || undefined,
                                            schema: undefined,
                                        })
                                    }
                                    isDragging={dragIndex === index}
                                    compactControls={compact || coarse}
                                    dragHandleProps={
                                        coarse
                                            ? undefined
                                            : {
                                                  draggable: true,
                                                  onDragStart: handleDragStart(index),
                                                  onDragEnd: handleDragEnd,
                                              }
                                    }
                                />
                                <AddCellButton
                                    key={controlsKey}
                                    compact={compact || coarse}
                                    onAddSql={() => addCell('sql', index)}
                                    onAddMarkdown={() => addCell('markdown', index)}
                                />
                                {index === cells.length - 1 &&
                                    showLineAt(cells.length) &&
                                    renderDropLine('bottom')}
                            </div>
                        ))}
                    </div>
                </>
            )}
        </div>
    );
}
