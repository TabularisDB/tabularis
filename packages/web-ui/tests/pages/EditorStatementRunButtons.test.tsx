import {
    useCallback,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
    useImperativeHandle,
    type Ref,
} from 'react';
import {act, fireEvent, render, screen, within} from '@testing-library/react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {invoke} from '@tauri-apps/api/core';
import {Editor} from '@/pages/Editor';
import {EditorContext, type EditorContextType} from '@/contexts/EditorContext';
import {createAutoRefreshSchedule, type AutoRefreshSchedule} from '@/utils/autoRefresh';
import {resetTabTransactions} from '@/hooks/useTabTransactions';
import type {Tab, QueryResult} from '@/types/editor';
import type {DataGrid as DataGridType, DataGridCommandTarget} from '@/components/ui/DataGrid';
import type {ComponentProps} from 'react';
import {SettingsContext, DEFAULT_SETTINGS} from '@/contexts/SettingsContext';
import {PluginSlotContext} from '@/contexts/PluginSlotContext';
import type {SlotComponentProps} from '@/types/pluginSlots';

// Captures the `onRunQuery` prop the Editor passes to TableToolbar so the test
// can drive it directly, exercising the real `runToolbarQuery` callback
// without rendering the filter-value picker UI.
let capturedRunStatement: ((sql: string) => void) | undefined;
let capturedRun: (() => void) | undefined;
let capturedRunAll: (() => void) | undefined;
// The editor the Run button reads: its text and the cursor's offset in it.
const editorState = {text: '', offset: 0};
const fakeEditor = {
    focus: () => {},
    addAction: () => ({dispose: () => {}}),
    createContextKey: () => ({set: () => {}}),
    onDidDispose: () => ({dispose: () => {}}),
    getSelection: () => null,
    getValue: () => editorState.text,
    getPosition: () => ({lineNumber: 1, column: 1}),
    getModel: () => ({
        getValue: () => editorState.text,
        getOffsetAt: () => editorState.offset,
        getValueInRange: () => '',
    }),
};
let capturedRunToolbarQuery: ((sql: string) => Promise<QueryResult>) | undefined;
let capturedRefresh: (() => void) | undefined;
let capturedRunQuery: ((query: string) => void) | undefined;
let capturedRunMultipleQueries: ((queries: string[]) => void) | undefined;
// Same for the DataGrid's column statistics loader (issue #1001).
type LoadColumnStats = NonNullable<ComponentProps<typeof DataGridType>['onLoadColumnStats']>;
let capturedLoadColumnStats: LoadColumnStats | undefined;
// And the grid's filter-by-value handler (a top value in the popover, #1138).
type FilterByValue = NonNullable<ComponentProps<typeof DataGridType>['onFilterByValue']>;
let capturedFilterByValue: FilterByValue | undefined;

const mocks = vi.hoisted(() => ({
    connectionId: 'connection-1',
    guard: vi.fn().mockResolvedValue(true),
    useSafetyPrompt: false,
    noop: vi.fn(),
    showAlert: vi.fn(),
    addHistory: vi.fn(),
    batchEvents: [] as Array<(payload: unknown) => void>,
    location: {state: null, pathname: '/editor', key: 'test'},
    settings: {resultPageSize: 100, csvIncludeHeaders: true},
    capabilities: {schemas: true, sql_dialect: 'postgresql', identifier_quote: '"'} as Record<
        string,
        unknown
    >,
    driver: 'postgres',
    drivers: [{id: 'postgres', is_builtin: true}] as {id: string; is_builtin?: boolean}[],
    t: (key: string, options?: Record<string, unknown>) =>
        key === 'toolbar.autoRefresh.failed' || key === 'editor.rowCountFailed'
            ? String(options?.error)
            : key,
    notify: vi.fn().mockResolvedValue(undefined),
    sqlOnChange: new Map<string, (value: string) => void>(),
}));
vi.mock('@/utils/queryNotification', () => ({notifyQueryFinished: mocks.notify}));
vi.mock('react-i18next', () => ({useTranslation: () => ({t: mocks.t})}));
vi.mock('lucide-react', async (importOriginal) => await importOriginal());
vi.mock('react-router-dom', () => ({
    useLocation: () => mocks.location,
    useNavigate: () => mocks.noop,
}));
vi.mock('@tauri-apps/api/event', () => ({
    listen: vi.fn().mockResolvedValue(() => {}),
    emit: vi.fn(),
}));
vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => ({
        activeConnectionId: mocks.connectionId,
        activeDriver: mocks.driver,
        activeSchema: 'public',
        activeCapabilities: mocks.capabilities,
        activeDatabaseName: 'test',
        activeConnectionName: 'Test',
        connections: [],
        tables: [],
        views: [],
        materializedViews: [],
        selectedDatabases: [],
    }),
}));
vi.mock('@/hooks/useDrivers', () => ({useDrivers: () => ({allDrivers: mocks.drivers})}));
vi.mock('@/hooks/useSettings', () => ({useSettings: () => ({settings: mocks.settings})}));
vi.mock('@/hooks/useConnectionLayoutContext', () => ({
    useConnectionLayoutContext: () => ({explorerConnectionId: null}),
}));
vi.mock('@/hooks/useSavedQueries', () => ({
    useSavedQueries: () => ({saveQuery: mocks.noop}),
}));
vi.mock('@/hooks/useQueryHistory', () => ({
    useQueryHistory: () => ({addEntry: mocks.addHistory}),
}));
vi.mock('@/hooks/useKeybindings', () => ({
    useKeybindings: () => ({matchesShortcut: mocks.noop, isMac: false}),
}));
vi.mock('@/hooks/useAlert', () => ({useAlert: () => ({showAlert: mocks.showAlert})}));
vi.mock('@/hooks/useToast', () => ({useToast: () => ({showToast: mocks.noop})}));
vi.mock('@/hooks/useProductionGuard', () => ({useProductionGuard: () => mocks.guard}));
vi.mock('@/hooks/useQueryGuards', async () => {
    const {useDangerousQueryGuard} = await import('@/hooks/useDangerousQueryGuard');
    return {
        useQueryGuards: () => {
            const guard = useDangerousQueryGuard(mocks.useSafetyPrompt);
            return mocks.useSafetyPrompt
                ? guard
                : {guardQuery: mocks.guard, pending: null, resolve: mocks.noop};
        },
    };
});
vi.mock('@/hooks/useSqlAutocompleteRegistration', () => ({
    useSqlAutocompleteRegistration: () => {},
}));
vi.mock('@/components/modals/AiQueryModal', () => ({AiQueryModal: () => null}));
vi.mock('@/components/modals/AiExplainModal', () => ({AiExplainModal: () => null}));
vi.mock('@/components/modals/VisualExplainModal', () => ({VisualExplainModal: () => null}));
vi.mock('@/components/modals/NewRowModal', () => ({NewRowModal: () => null}));
vi.mock('@/components/modals/QuerySelectionModal', () => ({
    QuerySelectionModal: ({
        onSelect,
        onRunAll,
    }: {
        onSelect: (query: string) => void;
        onRunAll: (queries: string[]) => void;
    }) => {
        capturedRunQuery = onSelect;
        capturedRunMultipleQueries = onRunAll;
        return null;
    },
}));
vi.mock('@/components/ui/SqlPreview', () => ({
    SqlPreview: ({sql}: {sql: string}) => <pre>{sql}</pre>,
}));
vi.mock('@/components/modals/ExplainSelectionModal', () => ({
    ExplainSelectionModal: () => null,
}));
vi.mock('@/components/modals/TabSwitcherModal', () => ({TabSwitcherModal: () => null}));
vi.mock('@/components/modals/QueryModal', () => ({QueryModal: () => null}));
vi.mock('@/components/modals/QueryParamsModal', () => ({
    QueryParamsModal: ({isOpen}: {isOpen: boolean}) =>
        isOpen ? <div data-testid="query-params-modal" /> : null,
}));
vi.mock('@/hooks/useSecondaryWindows', () => ({
    useSecondaryWindows: () => ({
        openResultsWindow: vi.fn().mockResolvedValue(undefined),
        closeResultsWindow: vi.fn().mockResolvedValue(undefined),
    }),
}));
vi.mock('@/utils/fileDownloads', () => ({
    downloadGeneratedFile: vi.fn().mockResolvedValue(undefined),
    downloadTextFile: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/components/modals/ErrorModal', () => ({ErrorModal: () => null}));
vi.mock('@/components/modals/ExportProgressModal', () => ({
    ExportProgressModal: () => null,
}));
vi.mock('@/components/ui/AiDropdownButton', () => ({AiDropdownButton: () => null}));
vi.mock('@/components/ui/MultiResultPanel', () => ({MultiResultPanel: () => null}));
vi.mock('@/components/ui/VisualQueryBuilder', () => ({VisualQueryBuilder: () => null}));
vi.mock('@/components/ui/ContextMenu', () => ({ContextMenu: () => null}));
vi.mock('@/components/ui/SqlEditorWrapper', () => ({
    SqlEditorWrapper: ({
        onRun,
        onRunAll,
        onRunStatement,
        onMount,
    }: {
        onRun: () => void;
        onRunAll: () => void;
        onRunStatement?: (sql: string) => void;
        onMount?: (editor: unknown, monaco: unknown) => void;
    }) => {
        capturedRun = onRun;
        capturedRunAll = onRunAll;
        capturedRunStatement = onRunStatement;
        useLayoutEffect(() => {
            onMount?.(fakeEditor, {});
            // eslint-disable-next-line react-hooks/exhaustive-deps -- mount once, like Monaco
        }, []);
        return null;
    },
}));
// Mock TableToolbar to capture `onRunQuery` (the real `runToolbarQuery`).
// The filter-value picker UI is too deep to drive in a unit test; capturing
// the prop lets us call the callback directly and verify the invoke payload.
vi.mock('@/components/ui/TableToolbar', () => ({
    TableToolbar: ({
        onRunQuery,
        onRefresh,
    }: {
        onRunQuery?: (sql: string) => Promise<QueryResult>;
        onRefresh?: () => void;
    }) => {
        useLayoutEffect(() => {
            capturedRunToolbarQuery = onRunQuery;
            capturedRefresh = onRefresh;
        });
        return null;
    },
}));
vi.mock('@/components/ui/RelatedRecordsPanel', () => ({RelatedRecordsPanel: () => null}));
vi.mock('@/components/notebook/NotebookView', () => ({NotebookView: () => null}));
vi.mock('@/components/users/UserManagementView', () => ({UserManagementView: () => null}));
vi.mock('@/components/layout/CommandPaletteScopeBridge', () => ({
    CommandPaletteScopeBridge: () => null,
}));
vi.mock('@/components/ui/DataGrid', () => ({
    DataGrid: function Grid({
        ref,
        data,
        onEditingChange,
        onLoadColumnStats,
        onFilterByValue,
    }: {
        ref: Ref<DataGridCommandTarget>;
        data: unknown[][];
        onEditingChange?: (editing: boolean) => void;
        onLoadColumnStats?: LoadColumnStats;
        onFilterByValue?: FilterByValue;
    }) {
        const [editing, setEditing] = useState(false);
        const gridRef = useRef<HTMLDivElement>(null);
        useLayoutEffect(() => {
            capturedLoadColumnStats = onLoadColumnStats;
            capturedFilterByValue = onFilterByValue;
        });
        useImperativeHandle(
            ref,
            () => ({
                isEditing: () => editing,
                getResultCommands: () => ({}),
                focus: () => gridRef.current?.focus(),
            }),
            [editing],
        );
        useLayoutEffect(() => {
            onEditingChange?.(editing);
        }, [onEditingChange, editing]);
        useLayoutEffect(() => () => onEditingChange?.(false), [onEditingChange]);
        return (
            <div ref={gridRef} tabIndex={-1} data-testid="grid" style={{overflow: 'auto'}}>
                <span>{JSON.stringify(data)}</span>
                <button onClick={() => setEditing(!editing)}>Toggle editing</button>
            </div>
        );
    },
}));

vi.mock('@/hooks/useTabularisClient', () => ({
    useTabularisClient: () => client,
}));
vi.mock('@/hooks/usePlatformCapabilities', () => ({
    usePlatformCapabilities: () => platform,
}));
const client = {
    call: (command: string, args: Record<string, unknown>) => invoke(command, args),
    subscribe: vi.fn(async (event: string, listener: (payload: unknown) => void) => {
        if (event === 'batch-statement-complete') mocks.batchEvents.push(listener);
        return () => {};
    }),
};
const platform = {
    negotiation: {environment: 'browser'},
    subscribeRouteEvent: vi.fn().mockResolvedValue(() => {}),
    publishRouteEvent: vi.fn().mockResolvedValue(undefined),
};

const SCRIPT = 'SELECT 1 AS a;\nSELECT 2 AS b;';

function pageResult(label: string, hasMore = true): QueryResult {
    return {
        columns: [label],
        rows: [[label]],
        affected_rows: 0,
        pagination: {page: 1, page_size: 1, total_rows: null, has_more: hasMore},
    };
}

const consoleTab = (query = SCRIPT): Tab =>
    ({
        id: 'console-1',
        connectionId: 'connection-1',
        title: 'Console',
        type: 'console',
        query,
        result: null,
        error: '',
        executionTime: null,
        page: 1,
        pageSize: 1,
        isEditorOpen: true,
        autoRefreshIntervalMs: 0,
    }) as Tab;

let latestTabs: Tab[] = [];

function Harness({initialTabs}: {initialTabs: Tab[]}) {
    const [tabs, setTabs] = useState(initialTabs);
    latestTabs = tabs;
    const [activeTabId, setActiveTabId] = useState(initialTabs[0].id);
    const schedules = useRef(new Map<string, AutoRefreshSchedule>());
    const getAutoRefreshSchedule = useCallback((id: string) => {
        let schedule = schedules.current.get(id);
        if (!schedule) {
            schedule = createAutoRefreshSchedule();
            schedules.current.set(id, schedule);
        }
        return schedule;
    }, []);
    const updateTab = useCallback<EditorContextType['updateTab']>((id, partial) => {
        setTabs((tabs) =>
            tabs.map((tab) =>
                tab.id === id
                    ? {...tab, ...(typeof partial === 'function' ? partial(tab) : partial)}
                    : tab,
            ),
        );
    }, []);
    const value = {
        tabs,
        activeTabId,
        activeTab: tabs.find((tab) => tab.id === activeTabId) ?? null,
        getAutoRefreshSchedule,
        updateTab,
        setActiveTabId,
        addTab: mocks.noop,
        openNotebook: mocks.noop,
        closeTab: mocks.noop,
        closeAllTabs: mocks.noop,
        closeOtherTabs: mocks.noop,
        closeTabsToLeft: mocks.noop,
        closeTabsToRight: mocks.noop,
        reorderTab: mocks.noop,
        updateResultEntry: (tabId, entryId, partial) =>
            setTabs((tabs) =>
                tabs.map((tab) =>
                    tab.id === tabId && tab.results
                        ? {
                              ...tab,
                              results: tab.results.map((entry) =>
                                  entry.id === entryId ? {...entry, ...partial} : entry,
                              ),
                          }
                        : tab,
                ),
            ),
        getSchema: mocks.noop,
        reopenClosedTab: mocks.noop,
        canReopenClosedTab: false,
    } as EditorContextType;
    return (
        <SettingsContext.Provider
            value={{
                settings: DEFAULT_SETTINGS,
                updateSetting: mocks.noop,
                updateSettings: mocks.noop,
                isLoading: false,
                isLanguageReady: true,
                isLanguageSettled: true,
            }}
        >
            <EditorContext.Provider value={value}>
                <Editor />
            </EditorContext.Provider>
        </SettingsContext.Provider>
    );
}

/**
 * execute_query calls (and, when asked, count_query calls) answered by hand,
 * so a test decides which one finishes first.
 */
function deferQueries({deferCounts = false} = {}) {
    const pending: Array<{
        query: string;
        resolve: (result: QueryResult) => void;
        reject?: (error: unknown) => void;
    }> = [];
    vi.mocked(invoke).mockImplementation((command, args) => {
        if (command === 'execute_query') {
            return new Promise((resolve) => {
                pending.push({query: (args as {query: string}).query, resolve});
            });
        }
        if (command === 'execute_query_batch') {
            return new Promise((resolve, reject) => {
                pending.push({
                    query: 'BATCH',
                    resolve: resolve as unknown as (result: QueryResult) => void,
                    reject,
                });
            });
        }
        if (command === 'count_query') {
            if (!deferCounts) return Promise.resolve(42);
            return new Promise((resolve) => {
                pending.push({
                    query: `COUNT ${(args as {query: string}).query}`,
                    resolve: resolve as unknown as (result: QueryResult) => void,
                });
            });
        }
        if (command === 'export_query_to_file') return Promise.resolve({path: 'x'});
        return Promise.resolve([]);
    });
    return pending;
}

function calls(command: string) {
    return vi.mocked(invoke).mock.calls.filter(([name]) => name === command);
}

async function runStatement(sql: string) {
    await act(async () => {
        capturedRunStatement?.(sql);
    });
}

async function answer(
    pending: ReturnType<typeof deferQueries>,
    query: string,
    result: QueryResult,
) {
    const index = pending.findIndex((call) => call.query === query);
    expect(index).not.toBe(-1);
    const [call] = pending.splice(index, 1);
    await act(async () => {
        call.resolve(result);
    });
}

describe('statement run buttons in the editor', () => {
    beforeEach(() => {
        mocks.connectionId = 'connection-1';
        mocks.useSafetyPrompt = false;
        capturedRunStatement = undefined;
        editorState.text = '';
        editorState.offset = 0;
        latestTabs = [];
        mocks.addHistory.mockClear();
        mocks.batchEvents.length = 0;
        vi.mocked(invoke).mockReset();
    });

    it('dismisses SQL safety confirmations without executing or remounting the modal', async () => {
        mocks.useSafetyPrompt = true;
        const pending = deferQueries();
        render(<Harness initialTabs={[consoleTab()]} />);

        let titleId: string | null = null;
        for (const control of ['common.cancel', 'common.close', 'Escape']) {
            await runStatement('DELETE FROM example');
            const dialog = screen.getByRole('dialog', {name: 'editor.dangerousQueryTitle'});
            titleId ??= dialog.getAttribute('aria-labelledby');
            expect(titleId).toBeTruthy();
            expect(dialog).toHaveAttribute('aria-labelledby', titleId);

            await act(async () => {
                if (control === 'Escape') {
                    fireEvent.keyDown(window, {key: 'Escape'});
                } else {
                    fireEvent.click(within(dialog).getByRole('button', {name: control}));
                }
            });
            expect(
                screen.queryByRole('dialog', {name: 'editor.dangerousQueryTitle'}),
            ).not.toBeInTheDocument();
            expect(pending).toHaveLength(0);
        }
    });

    it('runs only the clicked statement on its tab', async () => {
        const pending = deferQueries();
        render(<Harness initialTabs={[consoleTab()]} />);
        expect(capturedRunStatement).toBeDefined();

        await runStatement('SELECT 2 AS b');

        expect(pending.map((call) => call.query)).toEqual(['SELECT 2 AS b']);
        expect(calls('execute_query')[0][1]).toMatchObject({sessionId: 'console-1'});
    });

    it('pages the statement whose result is shown when an older run finishes last', async () => {
        const pending = deferQueries();
        render(<Harness initialTabs={[consoleTab()]} />);

        await runStatement('SELECT 1 AS a');
        await runStatement('SELECT 2 AS b');
        await answer(pending, 'SELECT 2 AS b', pageResult('b'));
        await answer(pending, 'SELECT 1 AS a', pageResult('a'));

        expect(latestTabs[0].result?.columns).toEqual(['b']);

        await act(async () => {
            screen.getByTitle('pagination.nextPage').click();
        });

        expect(pending.map((call) => call.query)).toEqual(['SELECT 2 AS b']);
    });

    it('keeps the newer result when an older run returns several result sets', async () => {
        const pending = deferQueries();
        render(<Harness initialTabs={[consoleTab()]} />);

        await runStatement('CALL two_sets()');
        await runStatement('SELECT 2 AS b');
        await answer(pending, 'SELECT 2 AS b', pageResult('b', false));
        await answer(pending, 'CALL two_sets()', {
            ...pageResult('first', false),
            additional_results: [pageResult('second', false)],
        } as QueryResult);

        expect(latestTabs[0].result?.columns).toEqual(['b']);
        expect(latestTabs[0].results ?? []).toEqual([]);
    });

    it('keeps a running Run All batch when an older run returns several result sets', async () => {
        const pending = deferQueries();
        render(<Harness initialTabs={[consoleTab()]} />);

        await runStatement('CALL two_sets()');
        editorState.text = SCRIPT;
        await act(async () => {
            capturedRunAll?.();
        });
        const batch = latestTabs[0].results?.map((entry) => entry.query);
        expect(batch).toEqual(['SELECT 1 AS a', 'SELECT 2 AS b']);

        await answer(pending, 'CALL two_sets()', {
            ...pageResult('first', false),
            additional_results: [pageResult('second', false)],
        } as QueryResult);

        expect(latestTabs[0].results?.map((entry) => entry.query)).toEqual(batch);
        expect(latestTabs[0].isLoading).toBe(true);
    });

    describe('a Run All batch that finishes after a newer run', () => {
        const twoSets = {
            ...pageResult('first', false),
            additional_results: [pageResult('second', false)],
        } as QueryResult;
        const batchResults = [
            {result: pageResult('a', false), execution_time_ms: 1},
            {result: pageResult('b', false), execution_time_ms: 1},
        ];

        async function startBatchThenNewerRun(pending: ReturnType<typeof deferQueries>) {
            render(<Harness initialTabs={[consoleTab()]} />);
            editorState.text = SCRIPT;
            await act(async () => {
                capturedRunAll?.();
            });
            await runStatement('CALL two_sets()');
            await answer(pending, 'CALL two_sets()', twoSets);
            const shown = latestTabs[0].results;
            expect(shown?.map((entry) => entry.result?.columns)).toEqual([['first'], ['second']]);
            return shown;
        }

        it('keeps the newer results when the batch returns', async () => {
            const pending = deferQueries();
            const shown = await startBatchThenNewerRun(pending);

            await answer(pending, 'BATCH', batchResults as unknown as QueryResult);

            expect(latestTabs[0].results).toEqual(shown);
            expect(latestTabs[0].activeResultId).toBe(shown?.[0].id);
            // Every batch statement still lands in the history.
            expect(mocks.addHistory.mock.calls.map(([query]) => query)).toEqual(
                expect.arrayContaining(['SELECT 1 AS a', 'SELECT 2 AS b']),
            );
        });

        it('ignores live statement events from the batch', async () => {
            const pending = deferQueries();
            const shown = await startBatchThenNewerRun(pending);
            const batchId = (calls('execute_query_batch')[0][1] as {batchId: string}).batchId;

            await act(async () => {
                mocks.batchEvents.forEach((listener) =>
                    listener({batch_id: batchId, index: 0, statement: batchResults[0]}),
                );
            });

            expect(latestTabs[0].results).toEqual(shown);
            expect(mocks.addHistory.mock.calls.map(([query]) => query)).toContain('SELECT 1 AS a');
        });

        it('keeps the newer results when the batch fails', async () => {
            const pending = deferQueries();
            const shown = await startBatchThenNewerRun(pending);

            const index = pending.findIndex((call) => call.query === 'BATCH');
            const [batch] = pending.splice(index, 1);
            await act(async () => {
                batch.reject?.(new Error('connection lost'));
            });

            expect(latestTabs[0].results).toEqual(shown);
            expect(latestTabs[0].results?.every((entry) => !entry.error)).toBe(true);
        });
    });

    it('asks the backend for the transaction state after a failed Manual commit batch', async () => {
        mocks.capabilities.manual_commit = true;
        const pending = deferQueries();
        const answerQuery = vi.mocked(invoke).getMockImplementation()!;
        vi.mocked(invoke).mockImplementation((command, args) =>
            command === 'get_open_transactions'
                ? Promise.resolve([
                      {
                          session_id: 'console-1',
                          connection_id: 'connection-1',
                          in_transaction: true,
                          pending_statements: 1,
                      },
                  ])
                : answerQuery(command, args),
        );
        render(<Harness initialTabs={[{...consoleTab(), transactionMode: 'manual'}]} />);
        const commit = () => screen.getByRole('button', {name: 'editor.transaction.commit'});
        const rollback = () => screen.getByRole('button', {name: 'editor.transaction.rollback'});
        expect(commit()).toHaveProperty('disabled', true);
        editorState.text = SCRIPT;
        await act(async () => {
            capturedRunAll?.();
        });

        // A web request past its deadline: a statement may have opened the transaction.
        const [batch] = pending.splice(
            pending.findIndex((call) => call.query === 'BATCH'),
            1,
        );
        await act(async () => {
            batch.reject?.(new Error('Request timed out'));
        });

        expect(calls('get_open_transactions')).toEqual([
            ['get_open_transactions', {connectionId: 'connection-1'}],
        ]);
        // The transaction the batch opened can be ended.
        expect(commit()).toHaveProperty('disabled', false);
        expect(rollback()).toHaveProperty('disabled', false);
        resetTabTransactions();
        delete mocks.capabilities.manual_commit;
    });

    it('drops a row count that finishes after another statement is shown', async () => {
        const pending = deferQueries({deferCounts: true});
        render(<Harness initialTabs={[consoleTab()]} />);

        await runStatement('SELECT 1 AS a');
        await answer(pending, 'SELECT 1 AS a', pageResult('a'));
        await act(async () => {
            screen.getByTitle('editor.loadRowCount').click();
        });
        await runStatement('SELECT 2 AS b');
        await answer(pending, 'SELECT 2 AS b', pageResult('b'));
        await answer(pending, 'COUNT SELECT 1 AS a', 1000 as unknown as QueryResult);

        expect(latestTabs[0].result?.columns).toEqual(['b']);
        expect(latestTabs[0].result?.pagination?.total_rows).toBeNull();

        // Counting the statement shown still fills in its total.
        await act(async () => {
            screen.getByTitle('editor.loadRowCount').click();
        });
        await answer(pending, 'COUNT SELECT 2 AS b', 7 as unknown as QueryResult);
        expect(latestTabs[0].result?.pagination?.total_rows).toBe(7);
    });

    it('shows the error when the row count fails', async () => {
        const pending = deferQueries();
        const answerQuery = vi.mocked(invoke).getMockImplementation()!;
        vi.mocked(invoke).mockImplementation((command, args) =>
            command === 'count_query'
                ? Promise.reject('You have an error in your SQL syntax')
                : answerQuery(command, args),
        );
        mocks.showAlert.mockClear();
        render(<Harness initialTabs={[consoleTab()]} />);
        await runStatement('SELECT 1 AS a -- note');
        await answer(pending, 'SELECT 1 AS a -- note', pageResult('a'));

        await act(async () => {
            screen.getByTitle('editor.loadRowCount').click();
        });

        expect(mocks.showAlert).toHaveBeenCalledWith('You have an error in your SQL syntax', {
            kind: 'error',
        });
        expect(latestTabs[0].result?.pagination?.total_rows).toBeNull();
        expect(screen.getByTitle('editor.loadRowCount')).toBeEnabled();
    });

    it('counts and exports the statement that produced the result, not the whole script', async () => {
        const pending = deferQueries();
        render(<Harness initialTabs={[consoleTab()]} />);

        await runStatement('SELECT 2 AS b');
        await answer(pending, 'SELECT 2 AS b', pageResult('b'));

        await act(async () => {
            screen.getByTitle('editor.loadRowCount').click();
        });
        expect(calls('count_query').map(([, args]) => (args as {query: string}).query)).toEqual([
            'SELECT 2 AS b',
        ]);

        await act(async () => {
            screen.getByTitle('editor.export').click();
        });
        await act(async () => {
            screen.getByText('CSV').click();
        });
        expect(
            calls('export_query_to_file').map(([, args]) => (args as {query: string}).query),
        ).toEqual(['SELECT 2 AS b']);
    });

    it('asks for missing parameters from the main editor while results are detached', async () => {
        const pending = deferQueries();
        render(<Harness initialTabs={[consoleTab()]} />);
        await runStatement('SELECT 1 AS a');
        await answer(pending, 'SELECT 1 AS a', pageResult('a', false));

        await act(async () => {
            screen.getByTitle('editor.results.detach').click();
        });
        expect(screen.getByTitle('editor.results.detach')).toBeDisabled();

        await runStatement('SELECT * FROM t WHERE id = :id');

        expect(screen.getByTestId('query-params-modal')).toBeInTheDocument();
        expect(pending).toEqual([]);
    });

    it('asks for missing parameters on Run at the cursor while results are detached', async () => {
        const pending = deferQueries();
        editorState.text = 'SELECT 1 AS a;\nSELECT * FROM t WHERE id = :id;';
        editorState.offset = editorState.text.indexOf(':id');
        render(<Harness initialTabs={[consoleTab(editorState.text)]} />);
        await runStatement('SELECT 1 AS a');
        await answer(pending, 'SELECT 1 AS a', pageResult('a', false));
        await act(async () => {
            screen.getByTitle('editor.results.detach').click();
        });
        expect(screen.getByTitle('editor.results.detach')).toBeDisabled();

        await act(async () => {
            capturedRun?.();
        });

        expect(screen.getByTestId('query-params-modal')).toBeInTheDocument();
        expect(pending).toEqual([]);
    });
});
