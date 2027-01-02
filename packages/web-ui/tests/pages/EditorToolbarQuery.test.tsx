import {
    useCallback,
    useContext,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
    useImperativeHandle,
    type Ref,
} from 'react';
import {act, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {invoke} from '@tauri-apps/api/core';
import userEvent from '@testing-library/user-event';
import {SplitPaneLayout} from '@/components/layout/SplitPaneLayout';
import {DatabaseProvider} from '@/contexts/DatabaseProvider';
import {QueryHistoryProvider} from '@/contexts/QueryHistoryProvider';
import {QueryHistoryContext, type QueryHistoryContextType} from '@/contexts/QueryHistoryContext';
import {DatabaseContext, type DatabaseContextType} from '@/contexts/DatabaseContext';
import {ConnectionLayoutContext} from '@/contexts/ConnectionLayoutContext';
import {useConnectionLayout} from '@/hooks/useConnectionLayout';
import {layoutFromIds, makeSplitView} from '@/utils/connectionLayout';
import {Editor} from '@/pages/Editor';
import {EditorProvider} from '@/contexts/EditorProvider';
import {useEditor} from '@/hooks/useEditor';
import {EditorContext, type EditorContextType} from '@/contexts/EditorContext';
import {serializePkKey} from '@/utils/dataGrid';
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
    alert: vi.fn(),
    location: {state: null, pathname: '/editor', key: 'test'},
    settings: {resultPageSize: 100, csvIncludeHeaders: true},
    capabilities: {schemas: true, sql_dialect: 'postgresql', identifier_quote: '"'} as Record<
        string,
        unknown
    >,
    driver: 'postgres',
    drivers: [{id: 'postgres', is_builtin: true}] as {
        id: string;
        is_builtin?: boolean;
        paradigms?: string[];
    }[],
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
    useDatabase: () =>
        useContext(DatabaseContext) ?? {
            activeConnectionId: mocks.connectionId,
            connectionDataMap: {},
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
            schemaDataMap: {public: {tables: [{name: 'users'}]}},
        },
}));
vi.mock('@/hooks/useDrivers', () => ({useDrivers: () => ({allDrivers: mocks.drivers})}));
vi.mock('@/hooks/useSettings', () => ({useSettings: () => ({settings: mocks.settings})}));
vi.mock('@/hooks/useConnectionLayoutContext', () => ({
    useConnectionLayoutContext: () =>
        useContext(ConnectionLayoutContext) ?? {explorerConnectionId: null},
}));
vi.mock('@/hooks/useSavedQueries', () => ({
    useSavedQueries: () => ({saveQuery: mocks.noop}),
}));
vi.mock('@/hooks/useQueryHistory', () => ({
    useQueryHistory: () => useContext(QueryHistoryContext) ?? {addEntry: mocks.noop},
}));
vi.mock('@/hooks/useKeybindings', () => ({
    useKeybindings: () => ({matchesShortcut: mocks.noop, isMac: false}),
}));
vi.mock('@/hooks/useAlert', () => ({useAlert: () => ({showAlert: mocks.alert})}));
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
vi.mock('@/hooks/useTheme', () => ({
    useTheme: () => ({currentTheme: {colors: {border: {default: 'currentColor'}}}}),
}));
vi.mock('@/hooks/useMediaQuery', async (original) => ({
    ...(await original<typeof import('@/hooks/useMediaQuery')>()),
    useViewportLayout: () => 'compact',
}));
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
function Harness({
    initialTabs = [initialTab()],
    onSettings = false,
}: {
    initialTabs?: Tab[];
    /** Another page is open: the editor is unmounted, its tabs stay. */
    onSettings?: boolean;
}) {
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
        <EditorContext.Provider value={value}>{!onSettings && <Editor />}</EditorContext.Provider>
    );
}

function executeQueryCalls() {
    return vi.mocked(invoke).mock.calls.filter(([command]) => command === 'execute_query');
}

describe('a console result after a visit to another page', () => {
    const buffer = 'DELETE FROM jobs WHERE done; SELECT id FROM jobs';
    const consoleTab = (): Tab => ({
        ...initialTab(),
        type: 'console',
        activeTable: null,
        filterClause: undefined,
        sortClause: undefined,
        limitClause: undefined,
        queryParams: undefined,
        query: buffer,
        result: null,
    });

    it('goes on with the statement that ran, not the editor buffer', async () => {
        vi.mocked(invoke)
            .mockReset()
            .mockImplementation(async (command) => {
                if (command === 'execute_query')
                    return {
                        ...initialResult,
                        pagination: {page: 1, page_size: 50, total_rows: null, has_more: true},
                    };
                return command === 'count_query' ? 120 : [];
            });
        const tabs = [consoleTab()];
        const {rerender} = render(<Harness initialTabs={tabs} />);
        await act(async () => {
            capturedRunQuery?.('SELECT id FROM jobs');
        });
        expect(executeQueryCalls()).toHaveLength(1);

        rerender(<Harness initialTabs={tabs} onSettings />);
        rerender(<Harness initialTabs={tabs} />);
        expect(screen.getByTestId('grid')).toBeInTheDocument();
        await act(async () => {
            screen.getByTitle('pagination.nextPage').click();
        });
        await act(async () => {
            screen.getByTitle('editor.loadRowCount').click();
        });

        const ran = vi
            .mocked(invoke)
            .mock.calls.filter(([command]) => /^(execute|count)_query$/.test(command))
            .map(([command, args]) => [command, (args as {query: string}).query]);
        expect(ran).toEqual([
            ['execute_query', 'SELECT id FROM jobs'],
            ['execute_query', 'SELECT id FROM jobs'],
            ['count_query', 'SELECT id FROM jobs'],
        ]);
    });
});

describe('visual query keyboard and connection isolation', () => {
    const split = makeSplitView(layoutFromIds(['Alpha', 'Bravo'], 'vertical'))!;
    const saved = new Map<string, Tab>();
    beforeEach(() => {
        saved.clear();
        vi.mocked(invoke)
            .mockReset()
            .mockImplementation(async (command, args) => {
                const {connectionId, preferences} = args as {
                    connectionId: string;
                    preferences: {tabs: Tab[]};
                };
                if (command === 'save_editor_preferences') {
                    const builder = preferences.tabs.find((tab) => tab.type === 'query_builder');
                    if (builder) saved.set(connectionId, JSON.parse(JSON.stringify(builder)));
                }
                if (command === 'get_columns')
                    return [{name: `${connectionId}_id`, data_type: 'int'}];
            });
    });

    function SplitEditors({table = 'users', database = 'tenant', loaded = true}) {
        const layout = useConnectionLayout();
        const connection = (db: string, name: string, ready: boolean) => ({
            driver: mocks.driver,
            capabilities: mocks.capabilities,
            selectedDatabases: [db],
            nestedDatabaseDataMap: ready
                ? {
                      [db]: {
                          selectedSchemas: ['public', 'sales'],
                          activeSchema: 'public',
                          schemaDataMap: {public: {tables: []}, sales: {tables: [{name}]}},
                      },
                  }
                : {},
        });
        const Alpha = connection('tenant', 'users', true);
        const Bravo = connection(database, table, loaded);
        const root = {
            activeConnectionId: 'Alpha',
            connections: [],
            connectionDataMap: {Alpha, Bravo},
            nestedDatabaseDataMap: Alpha.nestedDatabaseDataMap,
        };
        return (
            <DatabaseContext.Provider value={root as unknown as DatabaseContextType}>
                <ConnectionLayoutContext.Provider value={layout}>
                    <SplitPaneLayout {...split} />
                </ConnectionLayoutContext.Provider>
            </DatabaseContext.Provider>
        );
    }

    const openBuilders = async () => {
        await waitFor(() => expect(screen.getAllByTitle('editor.newVisualQuery')).toHaveLength(2));
        for (const button of screen.getAllByTitle('editor.newVisualQuery')) fireEvent.click(button);
    };
    const add = async (pane: number, table: string) => {
        fireEvent.click(screen.getAllByText('queryBuilder.settings')[pane]);
        fireEvent.click(screen.getByLabelText('queryBuilder.addTable'));
        expect(screen.queryAllByRole('option').map((option) => option.textContent)).toEqual([
            table,
        ]);
        fireEvent.click(screen.getByRole('option', {name: table}));
        await screen.findByText(`t1 · ${table}`);
        fireEvent.click(screen.getByLabelText('common.close'));
    };

    it.each(['tenant', 'other'])(
        'uses the correct nested metadata when Bravo loads %s second',
        async (database) => {
            const {rerender} = render(
                <SplitEditors database={database} table="orders" loaded={false} />,
            );
            await openBuilders();
            fireEvent.click(screen.getAllByText('queryBuilder.settings')[1]);
            fireEvent.click(screen.getByLabelText('queryBuilder.addTable'));
            expect.soft(screen.queryAllByRole('option')).toHaveLength(0);
            fireEvent.click(screen.getByLabelText('common.close'));
            rerender(<SplitEditors database={database} table="orders" />);
            await add(1, 'orders');
            expect(invoke).toHaveBeenCalledWith('get_columns', {
                connectionId: 'Bravo',
                database,
                schema: 'sales',
                tableName: 'orders',
            });
            await add(0, 'users');
            expect(saved.get('Bravo')?.query).toContain('"sales"."orders"');
            expect(saved.get('Alpha')?.query).toContain('"sales"."users"');
        },
    );

    it.each(['queryBuilder.settings', 'modifyColumn.sqlPreview'])(
        'keeps Backspace in the focused pane with %s open',
        async (trigger) => {
            const user = userEvent.setup();
            render(<SplitEditors />);
            await openBuilders();
            await add(0, 'users');
            await add(1, 'users');
            const nodes = ['Alpha', 'Bravo'].map((id) =>
                screen.getByLabelText(`users.${id}_id`).closest<HTMLElement>('.react-flow__node')!,
            );
            for (const node of nodes) {
                node.focus();
                await user.keyboard('{Enter}');
                expect(node).toHaveClass('selected');
            }
            for (const pane of [1, 0]) {
                await user.click(screen.getAllByText(trigger)[pane]);
                expect(screen.getByLabelText('common.close')).toHaveFocus();
                await user.keyboard('{Backspace}');
                await user.click(
                    trigger === 'queryBuilder.settings'
                        ? screen.getByText('WHERE')
                        : screen.getByRole('dialog').querySelector('pre')!,
                );
                await user.keyboard('{Backspace}{Escape}');
                for (const id of ['Alpha', 'Bravo']) {
                    expect(saved.get(id)).toMatchObject({
                        connectionId: id,
                        query: 'SELECT\n  *\nFROM\n  "sales"."users" t1',
                        flowState: {nodes: [{selected: true}]},
                    });
                }
                for (const node of nodes) expect(node).toHaveClass('selected');
            }
            nodes[1].focus();
            await user.keyboard('{Control>}{Backspace}{/Control}');
            expect(nodes[1]).toBeInTheDocument();
            await user.keyboard('{Backspace}');
            await waitFor(() =>
                expect(saved.get('Bravo')).toMatchObject({query: '', flowState: {nodes: []}}),
            );
            expect(nodes[0]).toBeInTheDocument();
            expect(saved.get('Alpha')?.query).toContain('"sales"."users"');
        },
    );

    it.each(['queryBuilder.settings', 'modifyColumn.sqlPreview'])(
        'keeps Tab off Console after clicking %s text',
        async (trigger) => {
            const user = userEvent.setup();
            render(
                <EditorProvider>
                    <Editor />
                </EditorProvider>,
            );
            await user.click(await screen.findByTitle('editor.newVisualQuery'));
            await add(0, 'users');
            const active = screen.getByLabelText('Visual Query');
            for (const shift of [false, true]) {
                await user.click(screen.getByText(trigger));
                const sheet = screen.getByRole('dialog');
                const text =
                    trigger === 'queryBuilder.settings'
                        ? screen.getByText('WHERE')
                        : sheet.querySelector('pre')!;
                await user.click(text);
                if (text.tagName === 'PRE') {
                    window.getSelection()?.selectAllChildren(text);
                    expect(window.getSelection()?.toString()).toContain('users');
                }
                await user.tab({shift});
                expect.soft(sheet).toContainElement(document.activeElement);
                await user.keyboard('{Enter}');
                expect(active).toHaveAttribute('aria-current', 'true');
                if (sheet.isConnected) await user.keyboard('{Escape}');
            }
        },
    );
});

describe('visual query database ownership', () => {
    const saved = new Map<string, {tabs: Tab[]; active_tab_id: string}>();
    const columns = [{name: 'id', data_type: 'int'}];
    let db: DatabaseContextType;
    let editor: EditorContextType;
    let history: QueryHistoryContextType;
    let layout: ReturnType<typeof useConnectionLayout>;
    let selection: string | string[];
    let available: string[];
    let bravoDatabase: string;
    let salesTable: string | undefined;
    let execute: () => Promise<QueryResult>;
    let pendingWrite: Promise<void> | undefined;
    let flat: boolean;
    let pending: Promise<typeof columns> | undefined;

    beforeEach(() => {
        saved.clear();
        available = ['analytics', 'postgres', 'tenant'];
        bravoDatabase = 'tenant';
        salesTable = undefined;
        execute = async () => initialResult;
        pendingWrite = undefined;
        mocks.alert.mockClear();
        selection = '';
        flat = false;
        pending = undefined;
        vi.mocked(invoke)
            .mockReset()
            .mockImplementation(async (command, args) => {
                const {connectionId, preferences, schema} = (args ?? {}) as {
                    connectionId: string;
                    preferences: unknown;
                    schema: string;
                };
                switch (command) {
                    case 'get_connections':
                    case 'get_connections_with_groups': {
                        const connections = ['Alpha', 'Bravo'].map((id) => ({
                            id,
                            name: id,
                            params: {
                                driver: 'addon',
                                database: id === 'Alpha' ? selection : [bravoDatabase],
                            },
                        }));
                        return command === 'get_connections'
                            ? connections
                            : {connections, groups: []};
                    }
                    case 'get_query_history':
                        return {entries: [], recoveredBackupPath: null};
                    case 'add_query_history_entry':
                        await pendingWrite;
                        return {...args, id: `${connectionId}-entry`};
                    case 'get_driver_manifest':
                        return {
                            id: 'addon',
                            engine: flat ? 'mysql' : 'postgresql',
                            capabilities: {
                                schemas: !flat,
                                file_based: false,
                                folder_based: false,
                                sql_dialect: flat ? 'mysql' : 'postgres',
                                identifier_quote: flat ? '`' : '"',
                            },
                        };
                    case 'get_available_databases':
                        return connectionId === 'Bravo' ? [bravoDatabase] : available;
                    case 'get_schemas':
                        return ['public', 'sales'];
                    case 'get_selected_schemas':
                        return ['public'];
                    case 'get_tables':
                        if (salesTable) {
                            if (schema === 'public') return [];
                            return [{name: connectionId === 'Bravo' ? salesTable : 'users'}];
                        }
                        return [{name: schema === 'sales' ? 'orders' : 'users'}];
                    case 'get_columns':
                        if (salesTable) return [{name: `${connectionId}_id`, data_type: 'int'}];
                        return pending ?? columns;
                    case 'execute_query':
                        return execute();
                    case 'execute_query_batch':
                        return [{result: await execute()}, {error: 'statement failed'}];
                    case 'save_editor_preferences':
                        saved.set(connectionId, JSON.parse(JSON.stringify(preferences)));
                        return;
                    case 'load_editor_preferences':
                        return saved.get(connectionId);
                    default:
                        return [];
                }
            });
    });

    function ConnectedEditors({split}: {split: boolean}) {
        const context = useContext(DatabaseContext)!;
        const editorContext = useEditor();
        const queryHistory = useContext(QueryHistoryContext)!;
        const connections = useConnectionLayout();
        useLayoutEffect(() => {
            db = context;
            editor = editorContext;
            history = queryHistory;
            layout = connections;
        });
        if (!context.activeConnectionId) return null;
        return (
            <ConnectionLayoutContext.Provider value={connections}>
                {split ? (
                    connections.splitView && <SplitPaneLayout {...connections.splitView} />
                ) : (
                    <Editor />
                )}
            </ConnectionLayoutContext.Provider>
        );
    }

    function renderEditors(split = false) {
        return render(
            <DatabaseProvider>
                <QueryHistoryProvider>
                    <EditorProvider>
                        <ConnectedEditors split={split} />
                    </EditorProvider>
                </QueryHistoryProvider>
            </DatabaseProvider>,
        );
    }

    async function mount(split = false) {
        const view = renderEditors(split);
        if (split) available = ['analytics', 'postgres'];
        await act(() => db.loadConnections({ifNeeded: true}));
        await act(() => db.connect('Alpha'));
        if (split) {
            await act(() => db.connect('Bravo', {activate: false}));
            act(() => {
                layout.toggleSelection('Alpha', true);
                layout.toggleSelection('Bravo', true);
            });
            act(() => layout.activateSplit('vertical'));
        }
        await screen.findAllByTitle('editor.newVisualQuery');
        return view;
    }
    const create = (pane = 0) =>
        fireEvent.click(screen.getAllByTitle('editor.newVisualQuery')[pane]);
    const close = () => fireEvent.click(screen.getByLabelText('common.close'));
    const choose = (name: string, pane = 0) => {
        fireEvent.click(screen.getAllByText('queryBuilder.settings')[pane]);
        fireEvent.click(screen.getByLabelText('queryBuilder.addTable'));
        fireEvent.click(screen.getByRole('option', {name}));
    };
    const builder = (connectionId = 'Alpha') => {
        const preferences = saved.get(connectionId)!;
        return preferences.tabs.find((tab) => tab.id === preferences.active_tab_id)!;
    };
    const columnRequests = () =>
        vi
            .mocked(invoke)
            .mock.calls.filter(([cmd]) => cmd === 'get_columns')
            .map(([, args]) => args as {database?: string});
    const run = (pane = 0) =>
        fireEvent.click(screen.getAllByLabelText('editor.run (Ctrl+Enter)')[pane]);
    const historyWrites = () =>
        vi
            .mocked(invoke)
            .mock.calls.filter(([cmd]) => cmd === 'add_query_history_entry')
            .map(([, args]) => args);
    async function checkRun(database: string | undefined, pane = 0, historyDb = database) {
        const connectionId = pane ? 'Bravo' : 'Alpha';
        const tab = builder(connectionId);
        fireEvent.click(screen.getAllByText('modifyColumn.sqlPreview').at(pane ? -1 : 0)!);
        const query = screen.getByRole('dialog').querySelector('pre')!.textContent;
        expect(query).toBe(tab.query);
        expect(query).toContain('SELECT');
        close();
        const count = historyWrites().length;
        run(pane);
        await waitFor(() => expect(historyWrites()).toHaveLength(count + 1));
        const request = executeQueryCalls().at(-1)![1] as {database?: string};
        expect(request).toMatchObject({connectionId, query, sessionId: tab.id});
        expect(request.database).toBe(database);
        expect(historyWrites().at(-1)).toMatchObject({
            connectionId,
            sql: query,
            executionTimeMs: expect.any(Number),
            status: 'success',
            rowsAffected: null,
            error: null,
            database: historyDb ?? null,
        });
        expect(tab.database).toBe(database);
    }

    const backticks = 'SELECT\n  *\nFROM\n  `public`.`users` t1';
    const savedBuilder = (query: string) => ({
        id: 'saved',
        title: 'Saved query',
        connectionId: 'Alpha',
        type: 'query_builder',
        isEditorOpen: true,
        query,
        flowState: {
            nodes: [
                {
                    id: 'users',
                    type: 'table',
                    position: {x: 0, y: 0},
                    data: {
                        label: 'users',
                        schema: 'public',
                        selectedColumns: {},
                        columns: [{name: 'id', type: 'int'}],
                    },
                },
            ],
            edges: [],
        },
    });
    const savedQueries = (id: string) =>
        vi
            .mocked(invoke)
            .mock.calls.filter(([cmd]) => cmd === 'save_editor_preferences')
            .map(([, args]) => {
                const {preferences} = args as {preferences: {tabs: Tab[]}};
                return preferences.tabs.find((tab) => tab.id === id)?.query;
            });

    it.each(['', '\nLIMIT 2'])(
        'applies the graph over an editor fix made before the manifest arrives (initial suffix %j)',
        async (suffix) => {
            flat = true;
            selection = 'public';
            const tab = savedBuilder(backticks + suffix);
            const edited = `${backticks}\nWHERE\n  t1.id = 7`;
            const manifest = Promise.withResolvers<void>();
            const invokeDefault = vi.mocked(invoke).getMockImplementation()!;
            vi.mocked(invoke).mockImplementation(async (command, args) => {
                if (command === 'load_editor_preferences')
                    return {tabs: [tab], active_tab_id: tab.id};
                if (command === 'get_driver_manifest') await manifest.promise;
                return invokeDefault(command, args);
            });
            renderEditors();
            let connecting!: Promise<void>;
            await act(async () => {
                connecting = db.connect('Alpha');
            });
            expect(db.activeCapabilities).toBeNull();
            expect(editor.activeTab?.query).toBe(tab.query);
            const initial = savedQueries(tab.id);
            for (const sql of initial) expect(sql).toBe(tab.query);

            // Fix with AI can replace just the SQL, without changing the saved graph.
            act(() => editor.updateTab(tab.id, {query: edited}));
            expect(builder().query).toBe(edited);
            expect(screen.queryByText('toolbar.apply')).toBeNull();
            await act(async () => {
                manifest.resolve();
                await connecting;
            });
            expect(screen.getByText('queryBuilder.restoreMismatch')).toBeInTheDocument();
            fireEvent.click(screen.getByText('modifyColumn.sqlPreview'));
            expect(screen.getByRole('dialog').querySelector('pre')?.textContent).toBe(edited);
            close();
            const writes = savedQueries(tab.id).slice(initial.length);
            expect(writes.length).toBeGreaterThan(0);
            for (const sql of writes) expect(sql).toBe(edited);

            fireEvent.click(screen.getByText('toolbar.apply'));
            expect(screen.queryByText('queryBuilder.restoreMismatch')).toBeNull();
            expect(editor.activeTab?.query).toBe(backticks);
            expect(builder()).toMatchObject({
                id: tab.id,
                query: backticks,
                flowState: {...tab.flowState, settings: {limit: ''}},
            });
            await checkRun(undefined, 0, 'public');
        },
    );

    it.each(['early', 'late', 'hidden', 'matches', 'null discovery', 'reconnect'])(
        'checks restored SQL against connection metadata before saving (%s)',
        async (mode) => {
            selection = 'public';
            const generic = {sql_dialect: 'generic', identifier_quote: '"', schemas: false};
            const mysql = {sql_dialect: 'mysql', identifier_quote: '`', schemas: false};
            const quoted = 'SELECT\n  *\nFROM\n  "public"."users" t1';
            const hidden = mode === 'hidden';
            const query = hidden || mode === 'matches' ? backticks : quoted;
            const expected = hidden || mode === 'null discovery' ? quoted : backticks;
            const tab = savedBuilder(query);
            const other = {id: 'other', connectionId: 'Alpha', type: 'console', query: 'SELECT 81'};
            const preferences = Promise.withResolvers<void>();
            const manifest = Promise.withResolvers<void>();
            const discovery = Promise.withResolvers<void>();
            const invokeDefault = vi.mocked(invoke).getMockImplementation()!;
            let reconnecting = false;
            vi.mocked(invoke).mockImplementation(async (command, args) => {
                if (command === 'load_editor_preferences') {
                    await preferences.promise;
                    return {
                        tabs: hidden ? [other, tab] : [tab],
                        active_tab_id: hidden ? other.id : tab.id,
                    };
                }
                if (command === 'get_driver_manifest') {
                    await manifest.promise;
                    return {
                        id: 'addon',
                        connection_metadata: true,
                        capabilities: hidden ? mysql : generic,
                    };
                }
                if (command === 'get_connection_metadata') {
                    if (mode === 'reconnect' && !reconnecting) return null;
                    await discovery.promise;
                    if (mode === 'null discovery') return null;
                    return {
                        capabilities: hidden ? generic : mysql,
                        type_mappings: {},
                        data_types: [],
                    };
                }
                return invokeDefault(command, args);
            });

            renderEditors();
            if (mode !== 'early') manifest.resolve();
            if (mode !== 'late') preferences.resolve();
            if (mode === 'reconnect') {
                await act(() => db.connect('Alpha'));
                expect(screen.getByTestId('rf__wrapper')).toBeInTheDocument();
                reconnecting = true;
            }
            let connecting!: Promise<void>;
            await act(async () => {
                connecting = db.connect('Alpha');
            });
            if (mode === 'early') {
                expect(builder().query).toBe(query);
                expect(db.activeCapabilities).toBeNull();
                await act(async () => manifest.resolve());
            }
            expect(db.connectionDataMap.Alpha.isConnecting).toBe(true);
            expect(db.activeCapabilities?.identifier_quote).toBe(hidden ? '`' : '"');
            expect(screen.queryByText('toolbar.apply')).toBeNull();
            await act(async () => {
                discovery.resolve();
                await connecting;
            });
            if (mode === 'late') await act(async () => preferences.resolve());
            if (hidden) {
                expect(builder().query).toBe(other.query);
                fireEvent.click(screen.getByText(tab.title));
            }
            const writes = savedQueries(tab.id);
            expect(writes.length).toBeGreaterThan(0);
            for (const sql of writes) expect(sql).toBe(query);
            if (query !== expected) {
                expect(screen.getByText('queryBuilder.restoreMismatch')).toBeInTheDocument();
                fireEvent.click(screen.getByText('toolbar.apply'));
            }
            expect(screen.queryByText('queryBuilder.restoreMismatch')).toBeNull();
            expect(builder().query).toBe(expected);
            fireEvent.click(screen.getByText('queryBuilder.settings'));
            fireEvent.change(screen.getByRole('spinbutton', {name: 'LIMIT'}), {
                target: {value: '5'},
            });
            expect(builder().query).toBe(`${expected}\nLIMIT 5`);
        },
    );

    it.each([
        'fresh',
        'JSON reload',
        'two tabs',
        'second schema',
        'explicit',
        'split',
        'single',
        'array',
    ])('keeps the metadata, saved graph and Run on the same database (%s)', async (mode) => {
        if (mode === 'single') selection = 'analytics';
        if (mode === 'array') selection = ['analytics'];
        if (mode === 'explicit') {
            saved.set('Alpha', {
                tabs: [
                    {
                        ...initialTab('explicit', 'Alpha', 'tenant'),
                        type: 'query_builder',
                        isEditorOpen: true,
                        schema: undefined,
                        activeTable: null,
                        query: '',
                    },
                ],
                active_tab_id: 'explicit',
            });
        }
        const pane = mode === 'split' ? 1 : 0;
        const connectionId = pane ? 'Bravo' : 'Alpha';
        const database =
            mode === 'single' ? undefined : pane || mode === 'explicit' ? 'tenant' : 'analytics';
        const schema = mode === 'second schema' ? 'sales' : 'public';
        const tableName = schema === 'sales' ? 'orders' : 'users';
        const view = await mount(!!pane);
        if (mode === 'explicit') {
            await act(async () => db.loadNestedSchemas('tenant'));
            await act(async () => db.loadNestedSchemaData('tenant', 'public'));
        } else create(pane);
        if (mode === 'second schema')
            await act(async () =>
                db.setSelectedSchemasForDatabase('analytics', ['public', schema]),
            );
        const scope = {connectionId, schema, ...(database && {database})};
        expect(invoke).toHaveBeenCalledWith('get_tables', scope);
        choose(schema === 'sales' ? 'sales.orders' : tableName);
        await screen.findByText(`t1 · ${tableName}`);
        expect(invoke).toHaveBeenCalledWith('get_columns', {...scope, tableName});
        close();
        const original = builder(connectionId);
        expect(original.query).toContain(`"${schema}"."${tableName}"`);
        expect(original.flowState?.nodes).toHaveLength(1);
        if (mode === 'JSON reload') {
            view.unmount();
            selection = ['tenant', 'analytics'];
            await mount();
            await screen.findByText('modifyColumn.sqlPreview');
            await act(async () => db.loadNestedSchemas('analytics'));
            choose('users');
            await screen.findByText('t2 · users');
            expect(columnRequests().at(-1)).toEqual({...scope, tableName});
            close();
        } else if (mode === 'two tabs') {
            await act(async () => db.setSelectedDatabases(['tenant', 'analytics']));
            await act(async () => db.loadNestedSchemaData('tenant', 'public'));
            create();
            choose('users');
            await screen.findByText('t1 · users');
            close();
            await checkRun('tenant');
            fireEvent.click(screen.getByText('Visual Query'));
        }
        expect(builder(connectionId).id).toBe(original.id);
        if (mode !== 'two tabs')
            expect(
                vi.mocked(invoke).mock.calls.some(([cmd]) => cmd === 'set_selected_databases'),
            ).toBe(false);
        await checkRun(database, pane);
        if (pane) {
            expect(layout.explorerConnectionId).toBe('Bravo');
            expect(db.activeConnectionId).toBe('Alpha');
            expect(history.entries).toEqual([]);
        }
    });

    it.each([
        ['analytics', 'users', 'Alpha'],
        ['tenant', 'users', 'Alpha'],
        ['analytics', 'orders', 'Alpha'],
        ['analytics', 'users', 'Bravo'],
    ])(
        'records sales tables in the executing pane (Bravo: %s.%s, active: %s)',
        async (database, table, active) => {
            bravoDatabase = database;
            salesTable = table;
            await mount(true);
            if (active === 'Bravo') await act(async () => db.switchConnection(active));
            create(0);
            create(1);
            for (const [pane, connectionId, name, target] of [
                [1, 'Bravo', table, database],
                [0, 'Alpha', 'users', 'analytics'],
            ] as const) {
                await act(() =>
                    db.setSelectedSchemasForDatabase(target, ['public', 'sales'], connectionId),
                );
                choose(name, pane);
                await screen.findByLabelText(`${name}.${connectionId}_id`);
                close();
                expect(invoke).toHaveBeenCalledWith('get_columns', {
                    connectionId,
                    database: target,
                    schema: 'sales',
                    tableName: name,
                });
                expect(builder(connectionId).query).toContain(`"sales"."${name}"`);
            }
            await checkRun('analytics', 0);
            await checkRun(database, 1);
            expect(db.activeConnectionId).toBe(active);
            expect(history.entries.map((entry) => entry.id)).toEqual([`${active}-entry`]);
        },
    );

    it.each(['error', 'multiple results', 'paused'])(
        'keeps in-flight runs with Bravo after focus moves (%s)',
        async (mode) => {
            await mount(true);
            create(1);
            choose('users');
            await screen.findByText('t1 · users');
            close();
            let finish!: () => void;
            execute = () =>
                new Promise((resolve, reject) => {
                    finish = () =>
                        mode === 'error'
                            ? reject(new Error('query failed'))
                            : resolve({...initialResult, additional_results: [initialResult]});
                });
            run(1);
            await waitFor(() => expect(executeQueryCalls()).toHaveLength(1));
            const query = builder('Bravo').query;
            expect(executeQueryCalls()[0][1]).toMatchObject({
                connectionId: 'Bravo',
                database: 'tenant',
                query,
            });
            create(0);
            expect(layout.explorerConnectionId).toBe('Alpha');
            if (mode === 'paused') act(() => history.setPaused(true));
            await act(async () => finish());
            if (mode === 'paused') expect(historyWrites()).toHaveLength(0);
            else
                expect(historyWrites()).toEqual([
                    expect.objectContaining({
                        connectionId: 'Bravo',
                        database: 'tenant',
                        sql: query,
                        status: mode === 'error' ? 'error' : 'success',
                        error: mode === 'error' ? 'query failed' : null,
                    }),
                ]);
            expect(history.entries).toEqual([]);
        },
    );

    it('ignores a late Bravo history response after switching the active connection', async () => {
        await mount(true);
        await act(async () => db.switchConnection('Bravo'));
        create(1);
        choose('users');
        await screen.findByText('t1 · users');
        close();
        let finish!: () => void;
        pendingWrite = new Promise((resolve) => {
            finish = resolve;
        });
        await checkRun('tenant', 1);
        await act(async () => db.switchConnection('Alpha'));
        await act(async () => finish());
        expect(db.activeConnectionId).toBe('Alpha');
        expect(history.entries).toEqual([]);
    });

    it.each(['statement', 'batch'])(
        'records split Run All results and %s errors on the batch connection',
        async (failure) => {
            const queries = ['SELECT 1', 'SELECT 2'];
            const tab: Tab = {
                ...initialTab('script', 'Bravo', 'tenant'),
                type: 'console',
                query: queries.join('; '),
                activeTable: null,
            };
            saved.set('Bravo', {tabs: [tab], active_tab_id: tab.id});
            if (failure === 'batch')
                execute = async () => {
                    throw new Error('batch failed');
                };
            await mount(true);
            const runButton = screen.getAllByLabelText('editor.run (Ctrl+Enter)')[1];
            fireEvent.click(runButton.parentElement!.querySelectorAll('button')[1]);
            fireEvent.click(screen.getByText('editor.runAll (2)'));
            await waitFor(() => expect(historyWrites()).toHaveLength(2));
            const scope = {connectionId: 'Bravo', database: 'tenant'};
            expect(invoke).toHaveBeenCalledWith(
                'execute_query_batch',
                expect.objectContaining({...scope, queries}),
            );
            expect(historyWrites()).toEqual(
                queries.map((sql, index) =>
                    expect.objectContaining({
                        ...scope,
                        sql,
                        status: failure === 'batch' || index === 1 ? 'error' : 'success',
                    }),
                ),
            );
            expect(history.entries).toEqual([]);
        },
    );

    it('only binds the first successful column request', async () => {
        await mount();
        create();
        let fail!: () => void;
        pending = new Promise((_, reject) => {
            fail = () => reject(new Error('offline'));
        });
        choose('users');
        await act(async () => fail());
        expect(screen.getByRole('alert')).toHaveTextContent('queryBuilder.addFailed');
        expect(builder().database).toBeUndefined();
        close();
        pending = undefined;
        await act(async () => db.setSelectedDatabases(['tenant', 'analytics']));
        choose('users');
        await screen.findByText('t1 · users');
        close();
        await checkRun('tenant');
    });

    it.each(['reorder', 'removed', 'removed after reload'])(
        'retains the database of a pending request when the selection changes (%s)',
        async (mode) => {
            selection = ['analytics', 'tenant'];
            const view = await mount();
            create();
            let resolve!: (result: typeof columns) => void;
            pending = new Promise((done) => {
                resolve = done;
            });
            choose('users');
            expect(invoke).toHaveBeenCalledWith('get_columns', {
                connectionId: 'Alpha',
                database: 'analytics',
                schema: 'public',
                tableName: 'users',
            });
            expect(builder().database).toBeUndefined();
            if (mode !== 'removed after reload')
                await act(async () =>
                    db.setSelectedDatabases(
                        mode === 'removed' ? ['tenant'] : ['tenant', 'analytics'],
                    ),
                );
            close();
            create();
            await act(async () => resolve(columns));
            expect(builder().database).toBeUndefined();
            expect(builder().query).toBe('');
            fireEvent.click(screen.getByText('Visual Query'));
            expect(builder().flowState?.nodes).toHaveLength(1);
            if (mode === 'reorder') {
                choose('users');
                await screen.findByText('t2 · users');
                expect(columnRequests().map(({database}) => database)).toEqual([
                    'analytics',
                    'analytics',
                ]);
                close();
                await checkRun('analytics');
            } else {
                if (mode === 'removed after reload') {
                    view.unmount();
                    selection = ['tenant'];
                    await mount();
                    await screen.findByText('modifyColumn.sqlPreview');
                }
                run();
                await waitFor(() =>
                    expect(mocks.alert).toHaveBeenCalledWith(expect.stringContaining('analytics'), {
                        kind: 'warning',
                    }),
                );
                expect(builder().database).toBe('analytics');
                expect(executeQueryCalls()).toHaveLength(0);
                expect(historyWrites()).toHaveLength(0);
            }
        },
    );

    it('does not turn a flat cross-database selection into a nested override', async () => {
        flat = true;
        selection = ['analytics', 'tenant'];
        await mount();
        await act(async () => db.loadDatabaseData('tenant'));
        create();
        for (const [index, database] of selection.entries()) {
            choose(`${database}.users`);
            await screen.findByText(`t${index + 1} · users`);
            expect(invoke).toHaveBeenCalledWith('get_columns', {
                connectionId: 'Alpha',
                schema: database,
                tableName: 'users',
            });
            close();
        }
        expect(builder().query).toContain('`tenant`.`users`');
        await checkRun(undefined, 0, 'analytics');
    });

    it('clears the saved query and stops running it when the last table is removed', async () => {
        await mount();
        create();
        choose('users');
        fireEvent.click(await screen.findByText('t1 · users'));
        fireEvent.click(screen.getByRole('button', {name: 'common.delete · users'}));
        close();
        expect(builder().flowState?.nodes).toHaveLength(0);
        expect(builder().query).toBe('');
        run();
        expect(executeQueryCalls()).toHaveLength(0);
    });
});

describe('restored visual queries', () => {
    function Workspace() {
        const {activeTab, closeTab, reopenClosedTab} = useEditor();
        return (
            <>
                <button onClick={() => activeTab && closeTab(activeTab.id)}>Close</button>
                <button onClick={reopenClosedTab}>Reopen</button>
                <Editor />
            </>
        );
    }

    it.each(['reopen', 'switch connection', 'reload preferences'])(
        'runs the previewed SQL and retains clauses after a column change (%s)',
        async (restore) => {
            mocks.connectionId = 'connection-1';
            let preferences: unknown;
            vi.mocked(invoke)
                .mockReset()
                .mockImplementation(async (command, args) => {
                    if (mocks.connectionId === 'connection-1') {
                        if (command === 'save_editor_preferences') {
                            preferences = JSON.parse(
                                JSON.stringify((args as {preferences: unknown}).preferences),
                            );
                        }
                        if (command === 'load_editor_preferences') return preferences;
                    }
                    if (command === 'get_columns') return [{name: 'id', data_type: 'int'}];
                    if (command === 'execute_query') return initialResult;
                });
            const app = () => (
                <EditorProvider>
                    <Workspace />
                </EditorProvider>
            );
            const {rerender, unmount} = render(app());
            const click = (label: string) =>
                fireEvent.click(screen.getByLabelText(label, {selector: 'button'}));
            const choose = (label: string, name: string) => {
                click(label);
                fireEvent.click(screen.getByRole('option', {name}));
            };
            fireEvent.click(await screen.findByTitle('editor.newVisualQuery'));
            fireEvent.click(screen.getByText('queryBuilder.settings'));
            choose('queryBuilder.addTable', 'users');
            await screen.findByText('t1 · users');
            click('toolbar.addFilter');
            choose('WHERE', 't1.id');
            choose('queryBuilder.operator', '>');
            fireEvent.change(screen.getByLabelText('dataGrid.setToValueLabel'), {
                target: {value: '1'},
            });
            click('queryBuilder.addGrouping');
            choose('GROUP BY', 't1.id');
            click('queryBuilder.addSorting');
            choose('ORDER BY', 't1.id');
            fireEvent.change(screen.getByLabelText('LIMIT'), {target: {value: '2'}});
            click('common.close');
            if (restore === 'reopen') {
                fireEvent.click(screen.getByText('Close'));
                fireEvent.click(screen.getByText('Reopen'));
            } else if (restore === 'switch connection') {
                mocks.connectionId = 'connection-2';
                rerender(app());
                await screen.findByTitle('editor.newVisualQuery');
                mocks.connectionId = 'connection-1';
                rerender(app());
            } else {
                unmount();
                render(app());
            }
            for (const [index, projection] of ['*', 't1.id'].entries()) {
                if (index === 1) {
                    fireEvent.click(screen.getByText('queryBuilder.settings'));
                    fireEvent.click(screen.getByText('t1 · users'));
                    fireEvent.click(screen.getByRole('checkbox', {name: 't1.id'}));
                    click('common.close');
                }
                fireEvent.click(await screen.findByText('modifyColumn.sqlPreview'));
                const preview = screen.getByRole('dialog').querySelector('pre')?.textContent;
                click('common.close');
                click('editor.run (Ctrl+Enter)');
                await waitFor(() => expect(executeQueryCalls()).toHaveLength(index + 1));
                expect(executeQueryCalls().at(-1)?.[1]).toMatchObject({query: preview});
                expect(preview).toBe(
                    `SELECT\n  ${projection}\nFROM\n  "public"."users" t1\nWHERE\n  t1.id > 1\nGROUP BY\n  t1.id\nORDER BY\n  t1.id ASC\nLIMIT 2`,
                );
            }
        },
    );
});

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
                    updateSettings: mocks.noop,
                    isLoading: false,
                    isLanguageReady: true,
                    isLanguageSettled: true,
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
        act(() => screen.getByRole('button', {name: /^console-1\b/}).click());
        expect(screen.getByText('Provider connection: connection-1')).not.toBeVisible();
        expect(cleanup).not.toHaveBeenCalled();
        act(() => screen.getByRole('button', {name: 'workspace'}).click());
        expect(screen.getByText('Provider connection: connection-1')).toBeInTheDocument();
        unmount();
        expect(cleanup).toHaveBeenCalledOnce();
    });
});

describe('query document drivers (query_documents)', () => {
    const OID = '65f0c0ffee0123456789abcd';
    const {capabilities, drivers} = mocks;
    const OTHER_OID = '65f0c0ffee0123456789abce';
    const documentTab = (filterClause = ''): Tab => ({
        ...initialTab(),
        query: 'SELECT * FROM `people`',
        activeTable: 'people',
        schema: undefined,
        filterClause,
        sortClause: '',
        result: {
            ...initialResult,
            columns: ['_id', 'city'],
            rows: [
                [{$oid: OID}, 'Porto'],
                [{$oid: OTHER_OID}, 'Lisboa'],
            ],
        },
    });

    beforeEach(() => {
        mocks.connectionId = 'connection-1';
        mocks.capabilities = {schemas: false, identifier_quote: '`', query_documents: true};
        capturedFilterByValue = undefined;
        vi.mocked(invoke).mockReset();
        vi.mocked(invoke).mockImplementation((command) =>
            Promise.resolve(command === 'execute_query' ? initialResult : []),
        );
    });
    afterEach(() => {
        Object.assign(mocks, {capabilities, drivers});
    });

    const sentQuery = async (tab: Tab, ...filter: Parameters<FilterByValue>) => {
        render(<Harness initialTabs={[tab]} />);
        await act(async () => {
            capturedFilterByValue?.(...filter);
        });
        await waitFor(() => expect(executeQueryCalls()).toHaveLength(1));
        return (executeQueryCalls()[0][1] as {query: string}).query;
    };

    it('filters by a grid value with a query document', async () => {
        expect(await sentQuery(documentTab(), 'city', '=', 'Porto', 'String')).toContain(
            'WHERE { city: "Porto" }',
        );
    });

    it('adds to the filter that is already there', async () => {
        const tab = documentTab("{ plan: 'pro' }");
        expect(await sentQuery(tab, 'city', '=', 'Porto', 'String')).toContain(
            `WHERE { $and: [{ plan: 'pro' }, { city: "Porto" }] }`,
        );
    });

    it('keeps the type of an id the grid shows as text', async () => {
        expect(await sentQuery(documentTab(), '_id', '=', OID)).toContain(
            `WHERE { _id: ObjectId("${OID}") }`,
        );
    });

    it('sorts from the column headers with a sort document, keeping the filter', async () => {
        const tab = documentTab("{ plan: 'pro' }");
        const {container} = render(<Harness initialTabs={[tab]} />);
        fireEvent.click(container.querySelector('[data-sort-column-name="city"]')!);
        await waitFor(() => expect(executeQueryCalls()).toHaveLength(1));
        expect((executeQueryCalls()[0][1] as {query: string}).query).toContain(
            "WHERE { plan: 'pro' } ORDER BY { city: 1 }",
        );
    });

    it('filters by the stored value of the clicked cell, not by what it looks like', async () => {
        // The id of the first row reads the same, but it is an ObjectId.
        const tab = documentTab();
        tab.result!.rows.push([OID, 'Braga']);
        const cell = {storedValue: OID};
        expect(await sentQuery(tab, '_id', '=', OID, 'ObjectId', cell)).toContain(
            `WHERE { _id: "${OID}" }`,
        );
    });

    it('gives clipboard text the type of its field when no row has it', async () => {
        const values = [OID, OTHER_OID.replace('e', 'f')];
        expect(await sentQuery(documentTab(), '_id', 'IN', values, 'ObjectId')).toContain(
            `WHERE { _id: { $in: [ObjectId("${values[0]}"), ObjectId("${values[1]}")] } }`,
        );
    });

    it('sends curly quotes in a typed filter as the text they are', async () => {
        expect(await sentQuery(documentTab('{ name: “O’Brien” }'), 'city', '=', 'Porto')).toContain(
            String.raw`{ name: "O\u2019Brien" }`,
        );
    });

    it('does not take a :word in a document for a query parameter', async () => {
        const {container} = render(
            <Harness initialTabs={[documentTab('{ note: /:urgent/, city:null }')]} />,
        );
        fireEvent.click(container.querySelector('[data-sort-column-name="city"]')!);
        await waitFor(() => expect(executeQueryCalls()).toHaveLength(1));
        expect((executeQueryCalls()[0][1] as {query: string}).query).toContain(
            'WHERE { note: /:urgent/, city:null }',
        );
    });

    describe('with the document paradigm', () => {
        beforeEach(() => {
            mocks.drivers = [{id: mocks.driver, paradigms: ['document']}];
        });

        const showGrid = () =>
            fireEvent.click(screen.getByRole('button', {name: 'editor.resultChart.viewGrid'}));

        it('keeps SQL filters for a driver that does not opt in', async () => {
            mocks.capabilities = {schemas: false, identifier_quote: '`', sql_dialect: 'mysql'};
            render(<Harness initialTabs={[documentTab()]} />);
            expect(screen.queryByTestId('grid')).not.toBeInTheDocument();
            showGrid();
            await act(async () => {
                capturedFilterByValue?.('city', '=', 'Porto', 'String', {storedValue: 'Porto'});
            });
            await waitFor(() => expect(executeQueryCalls()).toHaveLength(1));
            expect((executeQueryCalls()[0][1] as {query: string}).query).toMatch(
                /WHERE `?city`? = 'Porto'/,
            );
        });

        it('saves the edit of the selected row, with its id and nested types', async () => {
            const pk = (oid: string) => ({_id: {$oid: oid}});
            const change = (oid: string, changes: Record<string, unknown>) => ({
                [serializePkKey(pk(oid))]: {pkOriginalValue: pk(oid), changes},
            });
            const meta = {count: 2, ref: {$oid: OTHER_OID}};
            render(
                <Harness
                    initialTabs={[
                        {
                            ...documentTab(),
                            pkColumns: ['_id'],
                            selectedRows: [0],
                            pendingChanges: {
                                ...change(OID, {meta}),
                                ...change(OTHER_OID, {city: 'Faro'}),
                            },
                        },
                    ]}
                />,
            );
            showGrid();
            const submit = screen.getByRole('button', {name: 'editor.submitChanges'});
            expect(submit).toBeEnabled();
            expect(screen.getByRole('button', {name: 'editor.rollbackChanges'})).toBeEnabled();

            fireEvent.click(submit);
            const updates = () =>
                vi.mocked(invoke).mock.calls.filter(([command]) => command === 'update_record');
            await waitFor(() => expect(updates()).toHaveLength(1));
            expect(updates()[0][1]).toMatchObject({
                pkMap: pk(OID),
                colName: 'meta',
                newVal: meta,
            });
        });
    });
});
