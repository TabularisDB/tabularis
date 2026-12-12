import {
    useCallback,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
    useImperativeHandle,
    type Ref,
} from 'react';
import {act, fireEvent, render, screen} from '@testing-library/react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {invoke} from '@tauri-apps/api/core';
import {Editor} from '@/pages/Editor';
import {EditorContext, type EditorContextType} from '@/contexts/EditorContext';
import {createAutoRefreshSchedule, type AutoRefreshSchedule} from '@/utils/autoRefresh';
import {clearFilterHistory, filterHistoryKey, readFilterHistory} from '@/utils/filterHistory';
import type {Tab, QueryResult} from '@/types/editor';
import type {DataGrid as DataGridType, DataGridCommandTarget} from '@/components/ui/DataGrid';
import type {ComponentProps} from 'react';
import {SettingsContext, DEFAULT_SETTINGS} from '@/contexts/SettingsContext';
import {PluginSlotContext} from '@/contexts/PluginSlotContext';
import type {SlotComponentProps} from '@/types/pluginSlots';
import {UI_STATE_KEYS, uiStateStore} from '@/utils/uiStateStore';

// Captures the `onRunQuery` prop the Editor passes to TableToolbar so the test
// can drive it directly, exercising the real `runToolbarQuery` callback
// without rendering the filter-value picker UI.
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
type SortColumn = NonNullable<ComponentProps<typeof DataGridType>['onSort']>;

const mocks = vi.hoisted(() => ({
    connectionId: 'connection-1',
    guard: vi.fn().mockResolvedValue(true),
    noop: vi.fn(),
    location: {state: null, pathname: '/editor', key: 'test'},
    settings: {resultPageSize: 100, csvIncludeHeaders: true},
    capabilities: {schemas: true, sql_dialect: 'postgresql', identifier_quote: '"'} as Record<
        string,
        unknown
    >,
    driver: 'postgres',
    drivers: [{id: 'postgres', is_builtin: true}] as {id: string; is_builtin?: boolean}[],
    t: (key: string, options?: Record<string, unknown>) =>
        key === 'toolbar.autoRefresh.failed' ? String(options?.error) : key,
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
    useQueryHistory: () => ({addEntry: mocks.noop}),
}));
vi.mock('@/hooks/useKeybindings', () => ({
    useKeybindings: () => ({matchesShortcut: mocks.noop, isMac: false}),
}));
vi.mock('@/hooks/useAlert', () => ({useAlert: () => ({showAlert: mocks.noop})}));
vi.mock('@/hooks/useToast', () => ({useToast: () => ({showToast: mocks.noop})}));
vi.mock('@/hooks/useProductionGuard', () => ({useProductionGuard: () => mocks.guard}));
vi.mock('@/hooks/useQueryGuards', () => ({
    useQueryGuards: () => ({guardQuery: mocks.guard, pending: null, resolve: mocks.noop}),
}));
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
vi.mock('@/components/modals/ExplainSelectionModal', () => ({
    ExplainSelectionModal: () => null,
}));
vi.mock('@/components/modals/TabSwitcherModal', () => ({TabSwitcherModal: () => null}));
vi.mock('@/components/modals/QueryModal', () => ({QueryModal: () => null}));
vi.mock('@/components/modals/QueryParamsModal', () => ({QueryParamsModal: () => null}));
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
        editorKey,
        onChange,
    }: {
        editorKey: string;
        onChange: (value: string) => void;
    }) => {
        mocks.sqlOnChange.set(editorKey, onChange);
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
        onSort,
        onPendingChange,
        pendingChanges,
        sortClause,
        columns,
    }: {
        ref: Ref<DataGridCommandTarget>;
        data: unknown[][];
        onEditingChange?: (editing: boolean) => void;
        onLoadColumnStats?: LoadColumnStats;
        onFilterByValue?: FilterByValue;
        onSort?: SortColumn;
        onPendingChange?: ComponentProps<typeof DataGridType>['onPendingChange'];
        pendingChanges?: Tab['pendingChanges'];
        sortClause?: Tab['sortClause'];
        columns: string[];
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
                focusSortButton: (columnIndex, columnName) => {
                    const button = gridRef.current?.querySelector<HTMLButtonElement>(
                        `button[data-sort-column-index="${columnIndex}"]`,
                    );
                    if (!button || button.dataset.sortColumnName !== columnName) return false;
                    button.focus();
                    return true;
                },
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
                <span data-testid="grid-sort-clause">{sortClause}</span>
                <span data-testid="grid-pending-changes">{JSON.stringify(pendingChanges)}</span>
                <button onClick={() => onPendingChange?.({id: 1}, 'name', 'Edited Alice')}>
                    Stage name edit
                </button>
                {onSort &&
                    columns.map((column, index) => (
                        <button
                            key={index}
                            data-sort-column-index={index}
                            data-sort-column-name={column}
                            onClick={(event) => onSort(column, {additive: event.shiftKey})}
                            onKeyDown={(event) => {
                                if (event.key !== 'Enter' && event.key !== ' ') return;
                                event.preventDefault();
                                onSort(column, {
                                    additive: event.shiftKey,
                                    ...(event.shiftKey ? {keyboardColumnIndex: index} : {}),
                                });
                            }}
                        >
                            Sort {column}
                        </button>
                    ))}
                <button onClick={() => setEditing(!editing)}>Toggle editing</button>
            </div>
        );
    },
}));

const initialResult: QueryResult = {
    columns: ['id'],
    rows: [[1]],
    affected_rows: 0,
    pagination: {page: 2, page_size: 50, total_rows: null, has_more: true},
};
const initialTab = (id = 'table-1', connectionId = 'connection-1', database?: string): Tab => ({
    id,
    connectionId,
    title: id,
    type: 'table',
    query: 'SELECT * FROM "jobs"',
    activeTable: 'jobs',
    schema: 'private',
    page: 2,
    pageSize: 50,
    filterClause: 'id > 0',
    sortClause: 'id DESC',
    limitClause: 200,
    queryParams: {unused: 'value'},
    pkColumns: ['id'],
    result: initialResult,
    error: '',
    executionTime: 1,
    isEditorOpen: false,
    autoRefreshIntervalMs: 0,
    database,
});
function Harness({initialTabs = [initialTab()]}: {initialTabs?: Tab[]}) {
    const [tabs, setTabs] = useState(initialTabs);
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
        closeTab: (id: string) => setTabs((tabs) => tabs.filter((tab) => tab.id !== id)),
        closeAllTabs: mocks.noop,
        closeOtherTabs: mocks.noop,
        closeTabsToLeft: mocks.noop,
        closeTabsToRight: mocks.noop,
        reorderTab: mocks.noop,
        updateResultEntry: mocks.noop,
        getSchema: mocks.noop,
        reopenClosedTab: mocks.noop,
        canReopenClosedTab: false,
    } as EditorContextType;
    return (
        <EditorContext.Provider value={value}>
            <Editor />
        </EditorContext.Provider>
    );
}

function executeQueryCalls() {
    return vi.mocked(invoke).mock.calls.filter(([command]) => command === 'execute_query');
}

describe('runToolbarQuery database field', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        mocks.connectionId = 'connection-1';
        capturedRunToolbarQuery = undefined;
        vi.mocked(invoke).mockReset();
        vi.mocked(invoke).mockImplementation((command) =>
            command === 'execute_query'
                ? Promise.resolve({
                      ...initialResult,
                      rows: [['a']],
                  })
                : Promise.resolve([]),
        );
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it("passes the tab's database to execute_query when one is set", async () => {
        render(<Harness initialTabs={[initialTab('table-1', 'connection-1', 'mydb')]} />);
        expect(capturedRunToolbarQuery).toBeDefined();

        await act(async () => {
            await capturedRunToolbarQuery?.('SELECT DISTINCT "id" FROM "jobs"');
        });

        const calls = executeQueryCalls();
        expect(calls).toHaveLength(1);
        expect(calls[0][1]).toMatchObject({
            connectionId: 'connection-1',
            database: 'mydb',
            sessionId: 'table-1',
            schema: 'private',
        });
    });

    it('omits the database field when the tab has no database', async () => {
        render(<Harness initialTabs={[initialTab('table-1', 'connection-1', undefined)]} />);
        expect(capturedRunToolbarQuery).toBeDefined();

        await act(async () => {
            await capturedRunToolbarQuery?.('SELECT DISTINCT "id" FROM "jobs"');
        });

        const calls = executeQueryCalls();
        expect(calls).toHaveLength(1);
        expect(calls[0][1]).toMatchObject({
            connectionId: 'connection-1',
            sessionId: 'table-1',
            schema: 'private',
        });
        // The database key must not be present at all (the spread only adds it
        // when currentTab.database is truthy).
        expect(calls[0][1]).not.toHaveProperty('database');
    });
});

vi.mock('@/hooks/useTabularisClient', () => ({
    useTabularisClient: () => client,
}));
vi.mock('@/hooks/usePlatformCapabilities', () => ({
    usePlatformCapabilities: () => platform,
}));
const client = {
    call: (command: string, args: Record<string, unknown>) => invoke(command, args),
    subscribe: vi.fn().mockResolvedValue(() => {}),
};
const platform = {
    negotiation: {environment: 'browser'},
    subscribeRouteEvent: vi.fn().mockResolvedValue(() => {}),
    publishRouteEvent: vi.fn().mockResolvedValue(undefined),
};
describe('column statistics loader (#1001)', () => {
    const ALL = {distinct: true, minMax: true, topValues: true};

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        mocks.connectionId = 'connection-1';
        capturedLoadColumnStats = undefined;
        vi.mocked(invoke).mockReset();
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it("counts the rows matching the tab's filter on the tab's session, then lists top values", async () => {
        vi.mocked(invoke).mockImplementation((command, args) => {
            if (command !== 'execute_query') return Promise.resolve([]);
            const query = (args as {query: string}).query;
            return Promise.resolve({
                ...initialResult,
                rows: query.startsWith('SELECT COUNT(*)')
                    ? [[4, 1, 3, 1, 9]]
                    : [
                          [7, 2],
                          [9, 1],
                      ],
            });
        });
        render(<Harness />);
        expect(capturedLoadColumnStats).toBeDefined();

        let stats: Awaited<ReturnType<LoadColumnStats>> | undefined;
        await act(async () => {
            stats = await capturedLoadColumnStats?.('id', ALL, new AbortController().signal);
        });

        const calls = executeQueryCalls();
        expect(calls).toHaveLength(2);
        expect(calls[0][1]).toMatchObject({
            connectionId: 'connection-1',
            sessionId: 'table-1',
            query:
                'SELECT COUNT(*), COUNT(*) - COUNT("id"), COUNT(DISTINCT "id"), MIN("id"), MAX("id") ' +
                'FROM "private"."jobs" WHERE (id > 0)',
        });
        expect((calls[1][1] as {query: string}).query).toBe(
            'SELECT "id", COUNT(*) FROM "private"."jobs" WHERE "id" IS NOT NULL AND (id > 0) ' +
                'GROUP BY "id" ORDER BY 2 DESC, 1 LIMIT 10',
        );
        expect(stats).toMatchObject({
            rowCount: 4,
            nullCount: 1,
            distinctCount: 3,
            min: 1,
            max: 9,
            topValues: [
                {value: '7', count: 2},
                {value: '9', count: 1},
            ],
            filtered: true,
        });
    });

    it('leaves a running query to finish on abort, drops its result and starts no further one', async () => {
        let finish: (value: QueryResult) => void = () => {};
        vi.mocked(invoke).mockImplementation((command) => {
            if (command === 'execute_query') {
                return new Promise((resolve) => {
                    finish = resolve;
                });
            }
            return Promise.resolve();
        });
        render(<Harness />);
        const controller = new AbortController();

        let result: Promise<unknown> | undefined;
        await act(async () => {
            result = capturedLoadColumnStats?.('id', ALL, controller.signal);
            result?.catch(() => {});
        });
        expect(executeQueryCalls()).toHaveLength(1);

        controller.abort();
        // cancel_query stops everything on the connection, so it is never sent.
        expect(invoke).not.toHaveBeenCalledWith('cancel_query', expect.anything());

        await act(async () => {
            finish({...initialResult, rows: [[4, 0, 4, 1, 9]]});
            await result?.catch(() => {});
        });
        await expect(result).rejects.toThrow();
        expect(executeQueryCalls()).toHaveLength(1);
    });

    it('sends neither the query nor a cancel when aborted before it runs', async () => {
        vi.mocked(invoke).mockResolvedValue([]);
        render(<Harness />);
        const controller = new AbortController();
        controller.abort();

        await act(async () => {
            await capturedLoadColumnStats?.('id', ALL, controller.signal).catch(() => {});
        });

        expect(executeQueryCalls()).toHaveLength(0);
        expect(invoke).not.toHaveBeenCalledWith('cancel_query', expect.anything());
    });
});

describe('focus after filtering by a grid value (#1138)', () => {
    let finish: (value: QueryResult) => void = () => {};
    let fail: (reason: unknown) => void = () => {};

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        mocks.connectionId = 'connection-1';
        capturedFilterByValue = undefined;
        vi.mocked(invoke).mockReset();
        vi.mocked(invoke).mockImplementation((command) =>
            command === 'execute_query'
                ? new Promise((resolve, reject) => {
                      finish = resolve;
                      fail = reject;
                  })
                : Promise.resolve([]),
        );
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    // Picks a value with focus in the grid; the filter remounts the grid and
    // the loading state replaces it until the query returns.
    const filterFromGrid = async () => {
        render(<Harness />);
        screen.getByTestId('grid').focus();
        await act(async () => {
            capturedFilterByValue?.('id', '=', '7', 'integer');
        });
        expect(executeQueryCalls()).toHaveLength(1);
        expect(screen.queryByTestId('grid')).toBeNull();
    };

    it('focuses the grid that shows the filtered rows', async () => {
        await filterFromGrid();
        expect(document.body).toHaveFocus();

        await act(async () => {
            finish({...initialResult, rows: [[7]]});
        });

        expect(screen.getByTestId('grid')).toHaveTextContent('[[7]]');
        expect(screen.getByTestId('grid')).toHaveFocus();
    });

    it('records the grid filter in WHERE history without recording the unchanged sort', async () => {
        const scope = filterHistoryKey('connection-1', 'test', 'private', 'jobs');
        clearFilterHistory(scope, 'where');
        clearFilterHistory(scope, 'sort');
        try {
            await filterFromGrid();
            expect(readFilterHistory(scope, 'where')).toEqual([
                expect.stringMatching(/"?id"? = 7/),
            ]);
            expect(readFilterHistory(scope, 'sort')).toEqual([]);
            await act(async () => {
                finish({...initialResult, rows: [[7]]});
            });
        } finally {
            clearFilterHistory(scope, 'where');
        }
    });

    it('leaves focus where the user moved it while the query ran', async () => {
        await filterFromGrid();
        const elsewhere = document.createElement('input');
        document.body.appendChild(elsewhere);
        try {
            elsewhere.focus();
            await act(async () => {
                finish({...initialResult, rows: [[7]]});
            });
            expect(screen.getByTestId('grid')).toHaveTextContent('[[7]]');
            expect(elsewhere).toHaveFocus();
        } finally {
            elsewhere.remove();
        }
    });

    it('drops the focus request when the filtered query fails', async () => {
        await filterFromGrid();
        await act(async () => {
            fail('syntax error');
        });
        expect(document.body).toHaveFocus();

        // An unrelated refresh succeeds later: it must not pull focus to the grid.
        await act(async () => {
            capturedRefresh?.();
        });
        await act(async () => {
            finish({...initialResult, rows: [[9]]});
        });

        expect(screen.getByTestId('grid')).toHaveTextContent('[[9]]');
        expect(document.body).toHaveFocus();
    });
});

describe('focus after additive keyboard sorting', () => {
    let finish: (value: QueryResult) => void = () => {};
    let fail: (reason: unknown) => void = () => {};
    const result: QueryResult = {
        ...initialResult,
        columns: ['id', 'name'],
        rows: [[1, 'Alice']],
    };
    const tab = (): Tab => ({...initialTab(), result, sortClause: 'id ASC'});

    beforeEach(() => {
        mocks.connectionId = 'connection-1';
        vi.mocked(invoke).mockReset();
        vi.mocked(invoke).mockImplementation((command) =>
            command === 'execute_query'
                ? new Promise((resolve, reject) => {
                      finish = resolve;
                      fail = reject;
                  })
                : Promise.resolve([]),
        );
    });

    const completeSort = async () => {
        await act(async () => {
            finish({...result, rows: [[1, 'Alice']]});
        });
    };

    it('preserves a staged edit when a header sort declines to change the clause', async () => {
        const {capabilities, driver} = mocks;
        const saveState = vi.spyOn(uiStateStore, 'set');
        const layoutWrites = () =>
            saveState.mock.calls.filter(([key]) => key === UI_STATE_KEYS.tableLayouts.key);
        const sortClause = 'name ASC, /*!80000 id DESC */';
        const stagedEdit = {
            '{"id":1}': {pkOriginalValue: {id: 1}, changes: {name: 'Edited Alice'}},
        };

        try {
            mocks.capabilities = {schemas: false, sql_dialect: 'mysql', identifier_quote: '`'};
            mocks.driver = 'mysql';
            render(<Harness initialTabs={[{...tab(), sortClause}]} />);
            fireEvent.click(screen.getByRole('button', {name: 'Stage name edit'}));
            expect(screen.getByTestId('grid-pending-changes').textContent).toBe(
                JSON.stringify(stagedEdit),
            );

            await act(async () => {
                fireEvent.click(screen.getByRole('button', {name: 'Sort id'}), {shiftKey: true});
            });

            expect(executeQueryCalls()).toHaveLength(0);
            expect(layoutWrites()).toHaveLength(0);
            expect(screen.getByTestId('grid-pending-changes').textContent).toBe(
                JSON.stringify(stagedEdit),
            );
            expect(screen.getByTestId('grid-sort-clause').textContent).toBe(sortClause);
            expect(
                screen.queryByRole('dialog', {name: 'editor.discardTableEditsTitle'}),
            ).not.toBeInTheDocument();

            // The executable term names id, so the visible name key can still change direction.
            const changedSort = 'name DESC, /*!80000 id DESC */';
            await act(async () => {
                fireEvent.click(screen.getByRole('button', {name: 'Sort name'}), {shiftKey: true});
            });
            expect(
                screen.getByRole('dialog', {name: 'editor.discardTableEditsTitle'}),
            ).toBeVisible();
            expect(executeQueryCalls()).toHaveLength(0);
            expect(layoutWrites()).toHaveLength(0);

            await act(async () => {
                fireEvent.click(screen.getByRole('button', {name: 'editor.discardTableEdits'}));
            });

            const calls = executeQueryCalls();
            expect(calls).toHaveLength(1);
            expect(calls[0][1]).toMatchObject({
                page: 1,
                query: expect.stringContaining(`ORDER BY ${changedSort}`),
            });
            expect(layoutWrites()).toHaveLength(1);
            await completeSort();
            expect(screen.getByTestId('grid-sort-clause').textContent).toBe(changedSort);
            expect(screen.getByTestId('grid-pending-changes')).toBeEmptyDOMElement();
        } finally {
            saveState.mockRestore();
            Object.assign(mocks, {capabilities, driver});
        }
    });

    it('restores the same button through add, direction change and removal', async () => {
        render(<Harness initialTabs={[tab()]} />);
        let button = screen.getByRole('button', {name: 'Sort name'});
        button.focus();

        for (const expectedSort of ['id ASC, name ASC', 'id ASC, name DESC', 'id ASC']) {
            const oldButton = button;
            await act(async () => {
                fireEvent.keyDown(oldButton, {key: 'Enter', shiftKey: true});
            });
            expect(screen.queryByTestId('grid')).toBeNull();
            expect(executeQueryCalls().at(-1)?.[1]).toMatchObject({
                query: expect.stringContaining(`ORDER BY ${expectedSort}`),
            });
            await completeSort();
            button = screen.getByRole('button', {name: 'Sort name'});
            expect(button).not.toBe(oldButton);
            expect(button).toHaveFocus();
        }
    });

    it('does not restore focus after a mouse sort', async () => {
        render(<Harness initialTabs={[tab()]} />);
        const button = screen.getByRole('button', {name: 'Sort name'});
        button.focus();
        await act(async () => {
            fireEvent.click(button, {shiftKey: true});
        });
        await completeSort();
        expect(screen.getByRole('button', {name: 'Sort name'})).not.toHaveFocus();
    });

    it('restores focus after Shift+Space', async () => {
        render(<Harness initialTabs={[tab()]} />);
        const button = screen.getByRole('button', {name: 'Sort name'});
        button.focus();
        await act(async () => {
            fireEvent.keyDown(button, {key: ' ', shiftKey: true});
        });
        await completeSort();
        expect(screen.getByRole('button', {name: 'Sort name'})).toHaveFocus();
    });

    it('leaves focus where the user moved it while sorting', async () => {
        render(<Harness initialTabs={[tab()]} />);
        const button = screen.getByRole('button', {name: 'Sort name'});
        button.focus();
        await act(async () => {
            fireEvent.keyDown(button, {key: 'Enter', shiftKey: true});
        });
        const elsewhere = document.createElement('input');
        document.body.appendChild(elsewhere);
        try {
            elsewhere.focus();
            await completeSort();
            expect(elsewhere).toHaveFocus();
        } finally {
            elsewhere.remove();
        }
    });

    it('drops a failed sort focus request before an unrelated refresh', async () => {
        render(<Harness initialTabs={[tab()]} />);
        const button = screen.getByRole('button', {name: 'Sort name'});
        button.focus();
        await act(async () => {
            fireEvent.keyDown(button, {key: 'Enter', shiftKey: true});
        });
        await act(async () => {
            fail('sort failed');
        });
        expect(document.body).toHaveFocus();

        await act(async () => {
            capturedRefresh?.();
        });
        await completeSort();
        expect(screen.getByRole('button', {name: 'Sort name'})).not.toHaveFocus();
    });
});

describe('column statistics from plugin drivers (#1137)', () => {
    const ALL = {distinct: true, minMax: true, topValues: true};
    const defaults = {
        capabilities: mocks.capabilities,
        driver: mocks.driver,
        drivers: mocks.drivers,
    };
    const optedIn = {schemas: false, identifier_quote: '`', column_stats: true};
    const pluginStats = {
        row_count: 4,
        null_count: 1,
        distinct_count: 2,
        min: 1,
        max: 9,
        top_values: [{value: 7, count: 2}],
    };

    function statsCalls() {
        return vi.mocked(invoke).mock.calls.filter(([command]) => command === 'get_column_stats');
    }

    function usePlugin(capabilities: Record<string, unknown>) {
        mocks.capabilities = capabilities;
        mocks.driver = 'surrealdb';
        mocks.drivers = [{id: 'surrealdb', is_builtin: false}];
    }

    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        mocks.connectionId = 'connection-1';
        capturedLoadColumnStats = undefined;
        vi.mocked(invoke).mockReset();
    });
    afterEach(() => {
        Object.assign(mocks, defaults);
        vi.useRealTimers();
    });

    it('asks an opted-in plugin through get_column_stats and runs no SQL', async () => {
        usePlugin(optedIn);
        vi.mocked(invoke).mockImplementation((command) =>
            Promise.resolve(command === 'get_column_stats' ? pluginStats : []),
        );
        render(<Harness initialTabs={[initialTab('table-1', 'connection-1', 'ns_db')]} />);

        let stats: Awaited<ReturnType<LoadColumnStats>> | undefined;
        await act(async () => {
            stats = await capturedLoadColumnStats?.('id', ALL, new AbortController().signal);
        });

        expect(statsCalls()).toEqual([
            [
                'get_column_stats',
                {
                    connectionId: 'connection-1',
                    database: 'ns_db',
                    request: {
                        table: 'jobs',
                        schema: null,
                        column: 'id',
                        data_type: null,
                        filter: 'id > 0',
                        top_values_limit: 10,
                        include: {distinct: true, min_max: true, top_values: true},
                    },
                },
            ],
        ]);
        expect(executeQueryCalls()).toHaveLength(0);
        expect(stats).toMatchObject({
            rowCount: 4,
            nullCount: 1,
            distinctCount: 2,
            min: 1,
            max: 9,
            topValues: [{value: '7', count: 2}],
            filtered: true,
        });
    });

    it('reports an error when a non-SQL plugin answers that it has no statistics', async () => {
        usePlugin(optedIn);
        vi.mocked(invoke).mockImplementation((command) =>
            Promise.resolve(command === 'get_column_stats' ? null : []),
        );
        render(<Harness />);

        let error: unknown;
        await act(async () => {
            await capturedLoadColumnStats?.('id', ALL, new AbortController().signal).catch((e) => {
                error = e;
            });
        });
        expect(String(error)).toContain('dataGrid.columnStats.unavailable');
        expect(executeQueryCalls()).toHaveLength(0);
    });

    it('falls back to the generic SQL when a SQL-compatible plugin has no statistics', async () => {
        usePlugin({...optedIn, sql_dialect: 'mysql'});
        vi.mocked(invoke).mockImplementation((command, args) => {
            if (command === 'get_column_stats') return Promise.resolve(null);
            if (command !== 'execute_query') return Promise.resolve([]);
            const query = (args as {query: string}).query;
            return Promise.resolve({
                ...initialResult,
                rows: query.startsWith('SELECT COUNT(*)')
                    ? [[2, 0, 2, 1, 2]]
                    : [
                          [1, 1],
                          [2, 1],
                      ],
            });
        });
        render(<Harness />);

        await act(async () => {
            await capturedLoadColumnStats?.('id', ALL, new AbortController().signal);
        });
        expect(statsCalls()).toHaveLength(1);
        expect((executeQueryCalls()[0][1] as {query: string}).query).toBe(
            'SELECT COUNT(*), COUNT(*) - COUNT(`id`), COUNT(DISTINCT `id`), MIN(`id`), MAX(`id`) ' +
                'FROM `jobs` WHERE (id > 0)',
        );
    });

    it("uses the generic SQL for a SQL-compatible plugin that doesn't opt in", async () => {
        usePlugin({schemas: false, identifier_quote: '`', sql_dialect: 'mysql'});
        vi.mocked(invoke).mockResolvedValue([]);
        render(<Harness />);
        expect(capturedLoadColumnStats).toBeDefined();
    });

    it.each([
        ['no sql_dialect', {schemas: false, identifier_quote: '"'}],
        ['a dialect without LIMIT', {schemas: false, identifier_quote: '"', sql_dialect: 'mssql'}],
        ['the generic dialect', {schemas: false, identifier_quote: '"', sql_dialect: 'generic'}],
    ])("hides the entry for a plugin with %s that doesn't opt in", (_name, capabilities) => {
        usePlugin(capabilities);
        vi.mocked(invoke).mockResolvedValue([]);
        render(<Harness />);
        expect(capturedLoadColumnStats).toBeUndefined();
    });

    it('drops a late plugin result after an abort and never sends cancel_query', async () => {
        usePlugin(optedIn);
        let finish: (value: unknown) => void = () => {};
        vi.mocked(invoke).mockImplementation((command) =>
            command === 'get_column_stats'
                ? new Promise((resolve) => {
                      finish = resolve;
                  })
                : Promise.resolve([]),
        );
        render(<Harness />);
        const controller = new AbortController();

        let result: Promise<unknown> | undefined;
        await act(async () => {
            result = capturedLoadColumnStats?.('id', ALL, controller.signal);
            result?.catch(() => {});
        });
        expect(statsCalls()).toHaveLength(1);

        controller.abort();
        await act(async () => {
            finish(pluginStats);
            await result?.catch(() => {});
        });
        await expect(result).rejects.toSatisfy(
            (error: unknown) => error instanceof Error && error.name === 'AbortError',
        );
        expect(invoke).not.toHaveBeenCalledWith('cancel_query', expect.anything());
    });

    it('sends no request when aborted before it runs', async () => {
        usePlugin(optedIn);
        vi.mocked(invoke).mockResolvedValue([]);
        render(<Harness />);
        const controller = new AbortController();
        controller.abort();

        await act(async () => {
            await capturedLoadColumnStats?.('id', ALL, controller.signal).catch(() => {});
        });
        expect(statsCalls()).toHaveLength(0);
    });
});

describe('plugin workspace editor isolation', () => {
    beforeEach(() => {
        capturedRunToolbarQuery = undefined;
        vi.mocked(invoke).mockReset();
        vi.mocked(invoke).mockResolvedValue([]);
        mocks.guard.mockClear();
    });

    it('hides SQL panels and prevents direct or shortcut query execution', async () => {
        render(
            <Harness
                initialTabs={[
                    {
                        ...initialTab('workspace'),
                        type: 'plugin-workspace',
                        pluginId: 'custom',
                        workspaceId: 'services',
                        activeTable: null,
                        query: 'SELECT 1; SELECT 2;',
                    },
                ]}
            />,
        );
        expect(screen.queryByTitle('Show Results Panel')).not.toBeInTheDocument();
        expect(screen.queryByTestId('grid')).not.toBeInTheDocument();
        expect(capturedRunToolbarQuery).toBeUndefined();
        await act(async () => {
            capturedRunQuery?.('SELECT 1');
            capturedRunMultipleQueries?.(['SELECT 1', 'SELECT 2']);
            window.dispatchEvent(new KeyboardEvent('keydown', {key: 'F5', ctrlKey: true}));
            window.dispatchEvent(
                new KeyboardEvent('keydown', {key: 'F5', ctrlKey: true, shiftKey: true}),
            );
        });
        expect(
            vi
                .mocked(invoke)
                .mock.calls.filter(
                    ([command]) => command === 'execute_query' || command === 'execute_query_batch',
                ),
        ).toEqual([]);
        expect(mocks.guard).not.toHaveBeenCalled();
    });
    it('preserves provider content while backgrounded and unmounts it on editor close', () => {
        const cleanup = vi.fn();
        const Content = ({context}: SlotComponentProps) => {
            useEffect(() => cleanup, []);
            return <div>Provider connection: {context.connectionId}</div>;
        };
        const registry = {
            contributions: [],
            register: () => () => {},
            registerAll: () => () => {},
            getSlotContributions: () => [
                {pluginId: 'custom', slot: 'editor.workspace.content' as const, component: Content},
            ],
        };
        const workspace = {
            ...initialTab('workspace'),
            type: 'plugin-workspace' as const,
            pluginId: 'custom',
            workspaceId: 'services',
            activeTable: null,
        };
        const {unmount} = render(
            <SettingsContext.Provider
                value={{
                    settings: {...DEFAULT_SETTINGS, activeExternalDrivers: ['custom']},
                    updateSetting: mocks.noop,
                    isLoading: false,
                }}
            >
                <PluginSlotContext.Provider value={registry}>
                    <Harness
                        initialTabs={[
                            workspace,
                            {...initialTab('console-1'), type: 'console', activeTable: null},
                        ]}
                    />
                </PluginSlotContext.Provider>
            </SettingsContext.Provider>,
        );
        expect(screen.getByText('Provider connection: connection-1')).toBeInTheDocument();
        act(() => screen.getByRole('button', {name: 'console-1'}).click());
        expect(screen.getByText('Provider connection: connection-1')).not.toBeVisible();
        expect(cleanup).not.toHaveBeenCalled();
        act(() => screen.getByRole('button', {name: 'workspace'}).click());
        expect(screen.getByText('Provider connection: connection-1')).toBeInTheDocument();
        unmount();
        expect(cleanup).toHaveBeenCalledOnce();
    });
});
