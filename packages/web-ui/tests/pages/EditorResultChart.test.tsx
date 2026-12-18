import {useLayoutEffect, useState, useCallback} from 'react';
import {act, fireEvent, render, screen, within} from '@testing-library/react';
import {afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';
import {Editor} from '@/pages/Editor';
import {EditorContext, type EditorContextType} from '@/contexts/EditorContext';
import {RightSidebarProvider} from '@/contexts/RightSidebarProvider';
import {RightSidebar} from '@/components/layout/RightSidebar';
import {loadResultChart} from '@/components/ui/loadResultChart';
import {createAutoRefreshSchedule} from '@/utils/autoRefresh';
import {serializePkKey} from '@/utils/dataGrid';
import {resetResultChartStates} from '@/hooks/useResultChartState';
import {recordTabTransactionState, resetTabTransactions} from '@/hooks/useTabTransactions';
import type {Tab, QueryResult} from '@/types/editor';
import {preloadChartOnPointerEnter} from '../helpers/resultChart';

const mocks = vi.hoisted(() => ({
    connectionId: 'connection-1',
    guard: vi.fn().mockResolvedValue(true),
    noop: vi.fn(),
    location: {state: null, pathname: '/editor', key: 'test'},
    settings: {resultPageSize: 100, csvIncludeHeaders: true},
    capabilities: {
        schemas: true,
        sql_dialect: 'postgresql',
        identifier_quote: '"',
        manual_commit: true,
    },
    driver: {id: 'postgres', is_builtin: true},
    t: (key: string, options?: Record<string, unknown>) =>
        key === 'toolbar.autoRefresh.failed' ? String(options?.error) : key,
    sqlOnChange: new Map<string, (value: string) => void>(),
    client: {
        call: vi.fn().mockResolvedValue(null),
        subscribe: vi.fn().mockResolvedValue(() => {}),
    },
    platform: {
        negotiation: {environment: 'browser'},
        subscribeRouteEvent: vi.fn().mockResolvedValue(() => {}),
        publishRouteEvent: vi.fn().mockResolvedValue(undefined),
    },
}));
vi.mock('@/hooks/useTabularisClient', () => ({useTabularisClient: () => mocks.client}));
vi.mock('@/hooks/usePlatformCapabilities', () => ({
    usePlatformCapabilities: () => mocks.platform,
}));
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
        activeDriver: mocks.driver.id,
        activeSchema: 'public',
        activeCapabilities: mocks.capabilities,
        activeDatabaseName: 'test',
        activeConnectionName: 'Test',
        connections: [],
        tables: [],
        views: [],
        materializedViews: [],
        selectedDatabases: [],
        connectionDataMap: {},
        getConnectionData: () => undefined,
    }),
}));
vi.mock('@/hooks/useDrivers', () => ({useDrivers: () => ({allDrivers: [mocks.driver]})}));
vi.mock('@/hooks/useSettings', () => ({useSettings: () => ({settings: mocks.settings})}));
vi.mock('@/hooks/useConnectionLayoutContext', () => ({
    useConnectionLayoutContext: () => ({explorerConnectionId: null}),
}));
vi.mock('@/hooks/useSavedQueries', () => ({useSavedQueries: () => ({saveQuery: mocks.noop})}));
vi.mock('@/hooks/useQueryHistory', () => ({useQueryHistory: () => ({addEntry: mocks.noop})}));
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
vi.mock('@/components/modals/QuerySelectionModal', () => ({QuerySelectionModal: () => null}));
vi.mock('@/components/modals/ConfirmModal', () => ({ConfirmModal: () => null}));
vi.mock('@/components/modals/ExplainSelectionModal', () => ({ExplainSelectionModal: () => null}));
vi.mock('@/components/modals/TabSwitcherModal', () => ({TabSwitcherModal: () => null}));
vi.mock('@/components/modals/QueryModal', () => ({QueryModal: () => null}));
vi.mock('@/components/modals/QueryParamsModal', () => ({QueryParamsModal: () => null}));
vi.mock('@/components/modals/ErrorModal', () => ({ErrorModal: () => null}));
vi.mock('@/components/modals/ExportProgressModal', () => ({ExportProgressModal: () => null}));
vi.mock('@/components/ui/AiDropdownButton', () => ({AiDropdownButton: () => null}));
vi.mock('@/components/ui/MultiResultPanel', () => ({MultiResultPanel: () => null}));
vi.mock('@/components/ui/VisualQueryBuilder', () => ({VisualQueryBuilder: () => null}));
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
vi.mock('@/components/ui/RelatedRecordsPanel', () => ({RelatedRecordsPanel: () => null}));
vi.mock('@/components/notebook/NotebookView', () => ({NotebookView: () => null}));
vi.mock('@/components/users/UserManagementView', () => ({UserManagementView: () => null}));
vi.mock('@/components/layout/CommandPaletteScopeBridge', () => ({
    CommandPaletteScopeBridge: () => null,
}));
vi.mock('@/hooks/useChartPalette', () => ({
    useChartPalette: () => ({
        series: ['var(--a)', 'var(--b)'],
        categorical: ['c0', 'c1', 'c2', 'c3', 'c4', 'c5'],
        grid: 'var(--grid)',
        tick: 'var(--tick)',
        axis: 'var(--axis)',
        surface: 'var(--surface)',
        cursor: 'var(--cursor)',
        tooltipBackground: 'var(--tooltip)',
        tooltipBorder: 'var(--border)',
        tooltipText: 'var(--text)',
        radius: '4px',
        barRadius: 4,
    }),
    chartTooltipStyle: () => ({}),
}));
// JSDOM has no layout: render every row, so the grid's focused cell can be found.
vi.mock('@tanstack/react-virtual', () => ({
    useVirtualizer: ({count}: {count: number}) => {
        const items = Array.from({length: count}, (_, index) => ({
            index,
            key: index,
            start: index * 35,
            end: (index + 1) * 35,
            size: 35,
        }));
        return {
            getVirtualItems: () => items,
            getTotalSize: () => count * 35,
            scrollToIndex: vi.fn(),
            scrollToOffset: vi.fn(),
            measureElement: vi.fn(),
            measure: vi.fn(),
        };
    },
}));
vi.mock('@/hooks/useTheme', () => ({
    useTheme: () => ({
        currentTheme: {
            colors: {
                bg: {base: '#000', elevated: '#111'},
                surface: {tertiary: '#222'},
                border: {default: '#333'},
                text: {primary: '#fff'},
                accent: {primary: '#08f'},
            },
        },
    }),
}));
vi.mock('@/components/ui/ResultChartPlot', () => ({
    ResultChartPlot: ({type}: {type: string}) => <div data-testid={`${type}-chart`} />,
}));

const placesResult: QueryResult = {
    columns: ['city', 'lat', 'lng'],
    rows: [
        ['Oslo', 59.9, 10.7],
        ['Lima', -12.0, -77.0],
        ['Tokyo', 35.7, 139.7],
    ],
    affected_rows: 0,
    pagination: {page: 1, page_size: 100, total_rows: null, has_more: false},
};

const salesResult: QueryResult = {
    columns: ['region', 'revenue'],
    rows: [
        ['North', 100],
        ['South', 200],
    ],
    affected_rows: 0,
    pagination: {page: 1, page_size: 100, total_rows: null, has_more: false},
};
const consoleTab = (id = 'console-1'): Tab => ({
    id,
    connectionId: 'connection-1',
    title: id,
    type: 'console',
    query: 'SELECT region, revenue FROM sales',
    result: salesResult,
    error: '',
    executionTime: 3,
    page: 1,
    activeTable: 'sales',
    pkColumns: ['region'],
    selectedRows: [1],
    pendingChanges: {'0': {pkOriginalValue: 'North', changes: {revenue: 150}}},
});
const placesTab = (id = 'console-1'): Tab => ({
    ...consoleTab(id),
    query: 'SELECT city, lat, lng FROM places',
    result: placesResult,
    activeTable: 'places',
    pkColumns: ['city'],
    pendingChanges: {'0': {pkOriginalValue: 'Oslo', changes: {city: 'Bergen'}}},
});
const tableTab = (id = 'table-1'): Tab => ({
    ...consoleTab(id),
    type: 'table',
    query: 'SELECT * FROM "sales"',
});

function Harness({initialTabs}: {initialTabs: Tab[]}) {
    const [tabs, setTabs] = useState(initialTabs);
    const [activeTabId, setActiveTabId] = useState(initialTabs[0].id);
    const getAutoRefreshSchedule = useCallback(() => createAutoRefreshSchedule(), []);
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
        updateResultEntry: mocks.noop,
        getSchema: mocks.noop,
        reopenClosedTab: mocks.noop,
        canReopenClosedTab: false,
        getRecentTabIds: () => [],
    } as EditorContextType;
    useLayoutEffect(() => {
        switchTab = setActiveTabId;
        updateHarnessTab = updateTab;
        readTab = (id) => tabs.find((tab) => tab.id === id)!;
    }, [tabs, updateTab]);
    return (
        <EditorContext.Provider value={value}>
            <RightSidebarProvider>
                <Editor />
                <RightSidebar />
            </RightSidebarProvider>
        </EditorContext.Provider>
    );
}
let switchTab: (id: string) => void = () => {};
let updateHarnessTab: EditorContextType['updateTab'] = () => {};
let readTab: (id: string) => Tab;

const cleanTab = (id = 'console-1'): Tab => ({...consoleTab(id), pendingChanges: undefined});

const gridOnlyActions = ['editor.newRow', 'dataGrid.deleteRow', 'settings.csvIncludeHeaders'];
const expectGridOnlyActions = (present: boolean) => {
    for (const title of gridOnlyActions) {
        if (present) expect(screen.getByTitle(title)).toBeInTheDocument();
        else expect(screen.queryByTitle(title)).not.toBeInTheDocument();
    }
    // The copy format and CSV delimiter are themed Selects: named by aria-label, never a native title.
    for (const name of ['settings.copyFormat', 'settings.csvDelimiter']) {
        const select = screen.queryByRole('button', {name});
        if (present) expect(select).toBeInTheDocument();
        else expect(select).not.toBeInTheDocument();
    }
};

const chartButton = () => screen.getByRole('button', {name: 'editor.resultChart.viewChart'});

beforeAll(async () => {
    // Keep cold module transforms out of the chart interaction assertions.
    await loadResultChart();
});
const gridButton = () => screen.getByRole('button', {name: 'editor.resultChart.viewGrid'});

beforeAll(async () => {
    const {unmount} = render(<Harness initialTabs={[consoleTab()]} />);
    try {
        await preloadChartOnPointerEnter(chartButton());
    } finally {
        unmount();
    }
}, 30_000);

describe('Editor result grid/chart toggle', () => {
    beforeEach(() => {
        resetResultChartStates();
    });

    it("switches a query tab's result to a chart and back without losing selection or pending edits", async () => {
        render(<Harness initialTabs={[consoleTab()]} />);
        expect(gridButton()).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('table')).toBeInTheDocument();
        expect(readTab('console-1').selectedRows).toEqual([1]);

        fireEvent.click(chartButton());
        expect(screen.queryByRole('table')).not.toBeInTheDocument();
        expect(await screen.findByTestId('bar-chart')).toBeInTheDocument();
        expect(screen.getByLabelText('editor.resultChart.xAxis')).toHaveTextContent('region');

        fireEvent.click(gridButton());
        expect(screen.getByRole('table')).toBeInTheDocument();
        expect(readTab('console-1').selectedRows).toEqual([1]);
        expect(readTab('console-1').pendingChanges?.['0'].changes.revenue).toBe(150);
    });

    it('keeps the chart choice per tab', async () => {
        render(<Harness initialTabs={[consoleTab('a'), consoleTab('b')]} />);
        fireEvent.click(chartButton());
        expect(await screen.findByTestId('bar-chart')).toBeInTheDocument();

        act(() => switchTab('b'));
        expect(screen.getByRole('table')).toBeInTheDocument();

        act(() => switchTab('a'));
        expect(await screen.findByTestId('bar-chart')).toBeInTheDocument();
    });

    it('does not offer the toggle on table tabs', () => {
        render(<Harness initialTabs={[tableTab()]} />);
        expect(screen.getByRole('table')).toBeInTheDocument();
        expect(
            screen.queryByRole('group', {name: 'editor.resultChart.viewLabel'}),
        ).not.toBeInTheDocument();
    });
});

describe('Editor data toolbar in chart view', () => {
    beforeEach(() => {
        resetResultChartStates();
    });

    it('shows the row and copy actions in grid view', () => {
        render(<Harness initialTabs={[consoleTab()]} />);
        expectGridOnlyActions(true);
        expect(screen.getByTitle('editor.newRow')).toBeEnabled();
        expect(screen.getByTitle('editor.submitChanges')).toBeInTheDocument();
        expect(screen.getByTitle('editor.rollbackChanges')).toBeInTheDocument();
    });

    it('keeps the toolbar in grid view when nothing is pending', () => {
        render(<Harness initialTabs={[cleanTab()]} />);
        expectGridOnlyActions(true);
        expect(screen.queryByTitle('editor.submitChanges')).not.toBeInTheDocument();
    });

    it('drops the row and copy actions in chart view but keeps the pending bar', async () => {
        render(<Harness initialTabs={[consoleTab()]} />);
        fireEvent.click(chartButton());

        expect(await screen.findByTestId('bar-chart')).toBeInTheDocument();
        expectGridOnlyActions(false);
        expect(screen.getByTitle('editor.submitChanges')).toBeInTheDocument();
        expect(screen.getByTitle('editor.rollbackChanges')).toBeInTheDocument();
        expect(screen.getByText('editor.pendingCount')).toBeInTheDocument();
    });

    it('can roll back pending edits from chart view, then hides the toolbar', () => {
        render(<Harness initialTabs={[consoleTab()]} />);
        fireEvent.click(chartButton());

        fireEvent.click(screen.getByRole('checkbox', {name: 'editor.applyToAll'}));
        fireEvent.click(screen.getByTitle('editor.rollbackChanges'));

        expect(screen.queryByTitle('editor.rollbackChanges')).not.toBeInTheDocument();
        expect(screen.queryByTitle('editor.undoGridEdit')).not.toBeInTheDocument();
        expectGridOnlyActions(false);

        fireEvent.click(gridButton());
        expect(screen.getByRole('table')).toBeInTheDocument();
        expect(readTab('console-1').pendingChanges).toBeUndefined();
        expectGridOnlyActions(true);
        expect(screen.getByTitle('editor.undoGridEdit')).toBeEnabled();
    });

    it('shows no toolbar in chart view when nothing is pending', () => {
        render(<Harness initialTabs={[cleanTab()]} />);
        fireEvent.click(chartButton());

        expectGridOnlyActions(false);
        expect(screen.queryByTitle('editor.submitChanges')).not.toBeInTheDocument();
        expect(screen.queryByTitle('editor.undoGridEdit')).not.toBeInTheDocument();
    });
});

describe('Editor grid edits in a Manual commit tab', () => {
    beforeEach(() => {
        resetResultChartStates();
    });

    // The save shortcut must not outlive a test that failed before its end.
    afterEach(() => {
        mocks.noop.mockReset();
    });

    // Staged before the tab went Manual, or restored by Undo since.
    const manualTab = (): Tab => ({...consoleTab(), transactionMode: 'manual'});

    it('offers no Submit, which would commit outside the transaction', () => {
        render(<Harness initialTabs={[manualTab()]} />);

        expect(screen.getByText('editor.transaction.gridReadOnly')).toBeInTheDocument();
        expect(screen.queryByTitle('editor.submitChanges')).not.toBeInTheDocument();
        expect(screen.getByTitle('editor.rollbackChanges')).toBeInTheDocument();
    });

    const pressSave = async () => {
        mocks.client.call.mockClear();
        fireEvent.keyDown(window, {key: 's', ctrlKey: true});
        await act(async () => {});
    };
    const saveShortcut = (_event: unknown, action: unknown) => action === 'save_grid_changes';
    // Applies to every staged edit, whatever row is selected.
    const applyToAll = () =>
        fireEvent.click(screen.getByRole('checkbox', {name: 'editor.applyToAll'}));

    it('submits staged edits with the save shortcut in auto-commit', async () => {
        mocks.noop.mockImplementation(saveShortcut);
        render(<Harness initialTabs={[consoleTab()]} />);
        applyToAll();

        await pressSave();

        expect(mocks.client.call).toHaveBeenCalledWith('update_record', expect.anything());
    });

    it('does not submit an edit that Undo restored in Manual commit', async () => {
        mocks.noop.mockImplementation(saveShortcut);
        render(<Harness initialTabs={[consoleTab()]} />);
        applyToAll();
        fireEvent.click(screen.getByTitle('editor.rollbackChanges'));
        fireEvent.click(screen.getByRole('button', {name: 'editor.transaction.manualCommit'}));
        fireEvent.click(screen.getByTitle('editor.undoGridEdit'));
        expect(JSON.stringify(readTab('console-1').pendingChanges)).toContain('revenue');

        await pressSave();

        expect(mocks.client.call).not.toHaveBeenCalledWith('update_record', expect.anything());
    });

    it('offers no Submit in an auto-commit tab that holds a transaction', () => {
        // A rerun closed while it ran opened it after the switch went to Auto.
        recordTabTransactionState({
            session_id: 'console-1',
            connection_id: 'connection-1',
            in_transaction: true,
            pending_statements: 1,
        });
        render(<Harness initialTabs={[consoleTab()]} />);

        expect(screen.queryByTitle('editor.submitChanges')).not.toBeInTheDocument();
        act(() => resetTabTransactions());
    });

    it('keeps Submit in an auto-commit tab', () => {
        render(<Harness initialTabs={[consoleTab()]} />);
        expect(screen.getByTitle('editor.submitChanges')).toBeInTheDocument();
    });
});

describe('Editor result map view (#1863)', () => {
    const mapButton = () => screen.getByRole('button', {name: 'editor.resultMap.viewMap'});
    const focusedRowIndexes = () =>
        Array.from(document.querySelectorAll<HTMLElement>('td[data-row-index]'))
            .filter((td) => /ring-accent-primary|outline-accent-primary/.test(td.className))
            .map((td) => td.dataset.rowIndex);

    beforeEach(() => {
        resetResultChartStates();
    });

    it('opens the map in place of the grid and drops the grid-only actions, keeping the pending bar', async () => {
        render(<Harness initialTabs={[placesTab()]} />);
        fireEvent.click(mapButton());

        expect(await screen.findByRole('application')).toBeInTheDocument();
        expect(screen.queryByRole('table')).not.toBeInTheDocument();
        expectGridOnlyActions(false);
        expect(screen.queryByRole('button', {name: 'dataGrid.transpose'})).not.toBeInTheDocument();
        expect(screen.getByTitle('editor.submitChanges')).toBeInTheDocument();
        expect(mapButton()).toHaveAttribute('aria-pressed', 'true');
    });

    it('keeps the pending edits and the selection when going back to the grid', async () => {
        render(<Harness initialTabs={[placesTab()]} />);
        fireEvent.click(mapButton());
        await screen.findByRole('application');
        fireEvent.click(gridButton());
        expect(screen.getByRole('table')).toBeInTheDocument();
        expect(readTab('console-1').selectedRows).toEqual([1]);
        expect(readTab('console-1').pendingChanges?.['0'].changes.city).toBe('Bergen');
    });

    it('takes a location back to its source row in the grid', async () => {
        render(<Harness initialTabs={[placesTab()]} />);
        fireEvent.click(mapButton());
        const map = await screen.findByRole('application');
        // west to east: Lima (row 2), Oslo (row 1), Tokyo (row 3)
        fireEvent.keyDown(map, {key: 'End'});
        fireEvent.click(screen.getByRole('button', {name: /editor.resultMap.showRow/}));

        expect(screen.getByRole('table')).toBeInTheDocument();
        expect(gridButton()).toHaveAttribute('aria-pressed', 'true');
        expect(focusedRowIndexes()).toEqual(['2']);
        // the request is spent: switching away and back does not move the focus again
        fireEvent.click(mapButton());
        await screen.findByRole('application');
        fireEvent.click(gridButton());
        expect(focusedRowIndexes()).toEqual([]);
    });

    it('reaches the same row with the grid transposed', async () => {
        render(<Harness initialTabs={[placesTab()]} />);
        fireEvent.click(screen.getByRole('button', {name: 'dataGrid.transpose'}));
        fireEvent.click(mapButton());
        const map = await screen.findByRole('application');
        fireEvent.keyDown(map, {key: 'Home'});
        fireEvent.click(screen.getByRole('button', {name: /editor.resultMap.showRow/}));
        expect(focusedRowIndexes()).toEqual(['1']);
    });
});

describe('Editor compact row drafts', () => {
    const field = '__proto__';
    const insertion = {tempId: 'a', data: {id: 6, [field]: 'before insertion'}, displayIndex: 1};
    const recordTab = (id: string): Tab => ({
        ...tableTab(id),
        pendingChanges: undefined,
        selectedRows: [],
        result: {columns: ['id', field], rows: [[5, 'before update']], affected_rows: 0},
        pkColumns: ['id'],
        columnMetadata: ['id', field].map((name) => ({
            name,
            data_type: name === 'id' ? 'integer' : 'text',
            is_pk: name === 'id',
            is_nullable: name !== 'id',
            is_auto_increment: false,
        })),
    });

    beforeEach(() => {
        mocks.driver = {id: 'postgres', is_builtin: true};
        resetResultChartStates();
        vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(360);
        vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(400);
        vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(360);
        vi.stubGlobal('matchMedia', (media: string) =>
            Object.assign(new EventTarget(), {matches: media === '(max-width: 640px)'}),
        );
    });

    afterEach(() => {
        mocks.driver = {id: 'postgres', is_builtin: true};
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it.each(['moved', 'removed'])(
        'dismisses compact actions when an existing keyless record is %s',
        (refresh) => {
            // Both records have the same WHERE fallback key: REAL is excluded from it.
            const a = ['N', 100.25];
            const b = ['N', 200.75];
            const result = {columns: ['region', 'reading'], rows: [a, b], affected_rows: 0};
            render(
                <Harness
                    initialTabs={[
                        {
                            ...recordTab('samples'),
                            pkColumns: [],
                            result,
                            columnMetadata: [
                                {name: 'region', data_type: 'text'},
                                {name: 'reading', data_type: 'real'},
                            ].map((column) => ({
                                ...column,
                                is_pk: false,
                                is_nullable: false,
                                is_auto_increment: false,
                            })),
                        },
                    ]}
                />,
            );
            const firstReading = () =>
                screen
                    .getByRole('table')
                    .querySelector('td[data-row-index="0"][data-col-index="1"]')!;
            expect(firstReading()).toHaveTextContent('100.25');
            fireEvent.click(firstReading());
            const actions = screen.getByRole('button', {name: 'dataGrid.touch.actions'});
            fireEvent.click(actions);
            const duplicate = {name: 'dataGrid.duplicateRow'};
            expect(screen.getByRole('button', duplicate)).toBeVisible();

            act(() =>
                updateHarnessTab('samples', {
                    result: {...result, rows: refresh === 'moved' ? [b, a] : [b]},
                }),
            );
            expect(firstReading()).toHaveTextContent('200.75');
            const staleDuplicate = screen.queryByRole('button', duplicate);
            if (staleDuplicate) fireEvent.click(staleDuplicate);
            expect(
                Object.values(readTab('samples').pendingInsertions ?? {}).map(({data}) => data),
            ).toEqual([]);
            expect(staleDuplicate).toBeNull();
        },
    );

    it.each(['moved', 'removed'])(
        'dismisses compact actions when a SQLite record with a NULL primary key is %s',
        (refresh) => {
            mocks.driver = {id: 'sqlite', is_builtin: true};
            // An ordinary SQLite rowid table allows multiple NULLs in a TEXT PRIMARY KEY.
            const result: QueryResult = {
                columns: ['id', 'note'],
                rows: [
                    [null, 'Alpha'],
                    [null, 'Beta'],
                ],
                affected_rows: 0,
            };
            const refreshedRows: QueryResult['rows'] =
                refresh === 'moved'
                    ? [
                          [null, 'Beta'],
                          [null, 'Alpha'],
                      ]
                    : [[null, 'Beta']];
            render(
                <Harness
                    initialTabs={[
                        {
                            ...recordTab('sqlite-null'),
                            result,
                            columnMetadata: result.columns.map((name) => ({
                                name,
                                data_type: 'TEXT',
                                is_pk: name === 'id',
                                is_nullable: true,
                                is_auto_increment: false,
                            })),
                        },
                    ]}
                />,
            );
            const firstNote = () =>
                screen
                    .getByRole('table')
                    .querySelector('td[data-row-index="0"][data-col-index="1"]')!;
            expect(firstNote()).toHaveTextContent('Alpha');
            fireEvent.click(firstNote());
            fireEvent.click(screen.getByRole('button', {name: 'dataGrid.touch.actions'}));
            const duplicate = {name: 'dataGrid.duplicateRow'};
            expect(screen.getByRole('button', duplicate)).toBeVisible();

            act(() => updateHarnessTab('sqlite-null', {result: {...result, rows: refreshedRows}}));
            expect(firstNote()).toHaveTextContent('Beta');
            const staleDuplicate = screen.queryByRole('button', duplicate);
            if (staleDuplicate) fireEvent.click(staleDuplicate);
            expect(
                Object.values(readTab('sqlite-null').pendingInsertions ?? {}).map(({data}) => data),
            ).toEqual([]);
            expect(staleDuplicate).toBeNull();
        },
    );

    it.each([
        {
            scenario: 'a replacement PostgreSQL timestamp primary key',
            type: 'timestamp without time zone',
            // timestamp(6) keys .123456 and .234567 in separate snapshots.
            // The PostgreSQL driver formats both to whole seconds.
            displayedKey: '2026-12-01 08:30:00',
        },
        {
            scenario: 'an ordinary PostgreSQL row with the same text primary key',
            type: 'text',
            displayedKey: 'event-7',
        },
        {
            // SELECT * FROM actions_parent WHERE visible returns the parent row,
            // then the child row after their visibility flips. Each relation has
            // its own PRIMARY KEY (id); tableoid is not part of the grid result.
            scenario: 'a PostgreSQL INHERITS child row with the same text primary key',
            type: 'text',
            displayedKey: 'event-7',
            inherited: true,
        },
        {
            scenario: 'a plugin using the PostgreSQL dialect',
            type: 'text',
            displayedKey: 'event-7',
            plugin: true,
        },
    ])(
        'dismisses compact actions after refreshing $scenario',
        ({type, displayedKey, inherited, plugin}) => {
            if (plugin) mocks.driver = {id: 'postgres-compatible', is_builtin: false};
            const result = {
                columns: inherited ? ['id', 'note', 'visible'] : ['id', 'note'],
                rows: [inherited ? [displayedKey, 'Alpha', true] : [displayedKey, 'Alpha']],
                affected_rows: 0,
            };
            render(
                <Harness
                    initialTabs={[
                        {
                            ...recordTab('events'),
                            activeTable: inherited ? 'actions_parent' : 'events',
                            query: inherited
                                ? 'SELECT * FROM actions_parent WHERE visible'
                                : 'SELECT * FROM events',
                            result,
                            columnMetadata: result.columns.map((name) => ({
                                name,
                                data_type:
                                    name === 'id' ? type : name === 'visible' ? 'boolean' : 'text',
                                is_pk: name === 'id',
                                is_nullable: false,
                                is_auto_increment: false,
                            })),
                        },
                    ]}
                />,
            );
            const firstNote = () =>
                screen
                    .getByRole('table')
                    .querySelector('td[data-row-index="0"][data-col-index="1"]')!;
            expect(firstNote()).toHaveTextContent('Alpha');
            fireEvent.click(firstNote());
            fireEvent.click(screen.getByRole('button', {name: 'dataGrid.touch.actions'}));
            const duplicate = {name: 'dataGrid.duplicateRow'};
            expect(screen.getByRole('button', duplicate)).toBeVisible();
            expect(readTab('events').selectedRows ?? []).toHaveLength(0);

            act(() =>
                updateHarnessTab('events', {
                    result: {
                        ...result,
                        rows: [inherited ? [displayedKey, 'Beta', true] : [displayedKey, 'Beta']],
                    },
                }),
            );
            expect(firstNote()).toHaveTextContent('Beta');
            const staleDuplicate = screen.queryByRole('button', duplicate);
            if (staleDuplicate) fireEvent.click(staleDuplicate);
            expect(
                Object.values(readTab('events').pendingInsertions ?? {}).map(({data}) => data.note),
            ).toEqual([]);
            expect(staleDuplicate).toBeNull();
            expect(Object.keys(readTab('events').pendingDeletions ?? {})).toEqual([]);
        },
    );

    const openDraft = async (rowIndex: number, initialValue: string) => {
        const cell = screen
            .getByRole('table')
            .querySelector(`td[data-row-index="${rowIndex}"][data-col-index="1"]`)!;
        fireEvent.click(cell);
        fireEvent.click(screen.getByRole('button', {name: 'dataGrid.touch.editCell'}));
        const panel = within(screen.getByRole('complementary'));
        fireEvent.change(await panel.findByDisplayValue(initialValue), {
            target: {value: 'keep me'},
        });
        return panel;
    };

    it.each(['submit', 'rollback'])(
        'preserves the compact editor selection for toolbar %s after Delete and Backspace',
        async (action) => {
            const tab = recordTab('a');
            const selectedKey = serializePkKey({id: 5});
            const otherKey = serializePkKey({id: 8});
            const otherEdit = {pkOriginalValue: {id: 8}, changes: {[field]: 'other edit'}};
            const result = {...tab.result!, rows: [...tab.result!.rows, [8, 'other row']]};
            render(
                <Harness
                    initialTabs={[
                        {
                            ...tab,
                            result,
                            pendingChanges: {
                                [selectedKey]: {
                                    pkOriginalValue: {id: 5},
                                    changes: {[field]: 'edit'},
                                },
                                [otherKey]: otherEdit,
                            },
                        },
                    ]}
                />,
            );
            const panel = await openDraft(0, 'edit');
            const cancel = panel.getByRole('button', {name: 'rowEditor.cancel'});
            cancel.focus();
            expect(cancel).toHaveFocus();
            for (const key of ['Delete', 'Backspace']) {
                expect.soft(fireEvent.keyDown(cancel, {key})).toBe(true);
                expect.soft(readTab('a').pendingDeletions ?? {}).toEqual({});
                expect(readTab('a').selectedRows).toEqual([0]);
            }
            fireEvent.click(cancel);
            expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
            expect(readTab('a').selectedRows).toEqual([0]);
            const submit = screen.getByRole('button', {name: 'editor.submitChanges'});
            const rollback = screen.getByRole('button', {name: 'editor.rollbackChanges'});
            expect(submit).toBeEnabled();
            expect(rollback).toBeEnabled();
            mocks.client.call.mockClear();
            if (action === 'submit') {
                await mocks.client.call.withImplementation(
                    async (method) => {
                        if (method === 'execute_query') return result;
                        if (method === 'get_columns') return tab.columnMetadata;
                        if (method === 'update_record') return 1;
                        return null;
                    },
                    async () => {
                        await act(async () => fireEvent.click(submit));
                    },
                );
                expect(
                    mocks.client.call.mock.calls.filter(([method]) => method === 'update_record'),
                ).toEqual([
                    ['update_record', expect.objectContaining({pkMap: {id: 5}, newVal: 'edit'})],
                ]);
            } else {
                fireEvent.click(rollback);
                expect(mocks.client.call).not.toHaveBeenCalledWith(
                    'update_record',
                    expect.anything(),
                );
            }
            expect(mocks.client.call).not.toHaveBeenCalledWith('delete_record', expect.anything());
            expect(readTab('a').pendingChanges).toEqual({[otherKey]: otherEdit});
        },
    );

    it.each(['Delete', 'Backspace'])(
        'still stages deletion with %s from inside the grid after closing the compact editor',
        async (key) => {
            render(<Harness initialTabs={[recordTab('a')]} />);
            const panel = await openDraft(0, 'before update');
            fireEvent.click(panel.getByRole('button', {name: 'rowEditor.cancel'}));
            expect(readTab('a').selectedRows).toEqual([0]);
            const grid = screen.getByRole('table').closest<HTMLElement>('[tabindex="0"]')!;
            grid.focus();
            expect(grid).toHaveFocus();
            expect(fireEvent.keyDown(grid, {key})).toBe(false);
            expect(readTab('a').pendingDeletions).toEqual({[serializePkKey({id: 5})]: {id: 5}});
        },
    );

    it.each([false, true])(
        'clears a discarded insertion from controlled selection (retaining a stored row: %s)',
        async (retainStoredRow) => {
            const b = {tempId: 'b', data: {id: 7, [field]: 'second insertion'}, displayIndex: 2};
            render(
                <Harness
                    initialTabs={[
                        {
                            ...recordTab('a'),
                            pendingChanges: {
                                [serializePkKey({id: 5})]: {
                                    pkOriginalValue: {id: 5},
                                    changes: {[field]: 'staged update'},
                                },
                            },
                            pendingInsertions: {a: insertion, b},
                        },
                    ]}
                />,
            );
            const panel = await openDraft(1, 'before insertion');
            fireEvent.click(panel.getByRole('button', {name: 'rowEditor.cancel'}));
            expect(readTab('a').selectedRows).toEqual([1]);
            const table = screen.getByRole('table');
            if (retainStoredRow) {
                const storedHeader = table.querySelector('tr[data-row-index="0"] td:first-child')!;
                fireEvent.click(storedHeader, {ctrlKey: true});
                const target = table.querySelector('td[data-row-index="1"][data-col-index="1"]')!;
                fireEvent.contextMenu(target);
            } else {
                fireEvent.click(screen.getByRole('button', {name: 'dataGrid.touch.actions'}));
            }
            fireEvent.click(screen.getByRole('button', {name: 'dataGrid.revertSelected'}));

            expect(readTab('a').pendingInsertions).toEqual({b});
            const selectedAfterDiscard = readTab('a').selectedRows;
            if (retainStoredRow) {
                fireEvent.click(screen.getByRole('button', {name: 'editor.rollbackChanges'}));
                expect(readTab('a').pendingChanges).toBeUndefined();
                expect(readTab('a').pendingInsertions).toEqual({b});
            }
            expect(selectedAfterDiscard).toEqual(retainStoredRow ? [0] : []);
        },
    );

    it('moves a surviving controlled insertion selection with its tempId', () => {
        const b = {tempId: 'b', data: {id: 7, [field]: 'second insertion'}, displayIndex: 2};
        render(
            <Harness
                initialTabs={[
                    {...recordTab('a'), selectedRows: [2], pendingInsertions: {a: insertion, b}},
                ]}
            />,
        );
        act(() => updateHarnessTab('a', {pendingInsertions: {b}}));
        expect(readTab('a').selectedRows).toEqual([1]);
    });

    it('keeps a missing insertion draft through a tab refresh and stages it when restored', async () => {
        render(<Harness initialTabs={[{...recordTab('a'), pendingInsertions: {a: insertion}}]} />);
        const panel = await openDraft(1, 'before insertion');

        act(() => updateHarnessTab('a', {pendingInsertions: undefined}));
        expect(panel.getByDisplayValue('keep me')).toBeVisible();
        fireEvent.click(panel.getByRole('button', {name: 'rowEditor.stageChanges'}));
        expect(panel.getByRole('alert')).toHaveTextContent('dataGrid.pasteNotEditable');
        expect(panel.getByDisplayValue('keep me')).toBeVisible();
        expect(readTab('a').pendingInsertions).toBeUndefined();

        act(() => updateHarnessTab('a', {pendingInsertions: {a: insertion}}));
        fireEvent.click(panel.getByRole('button', {name: 'rowEditor.stageChanges'}));
        const data = readTab('a').pendingInsertions!.a.data;
        expect(Object.hasOwn(data, field)).toBe(true);
        expect(data[field]).toBe('keep me');
        expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
    });

    it.each([
        {state: 'missing', columnMetadata: undefined},
        {state: 'empty', columnMetadata: []},
    ])(
        'keeps a known generated insertion field disabled with $state metadata',
        async ({columnMetadata}) => {
            const tab = recordTab('a');
            render(
                <Harness
                    initialTabs={[
                        {
                            ...tab,
                            result: {
                                columns: ['id', field, 'comment'],
                                rows: [[5, 'before update', 'STORED']],
                                affected_rows: 0,
                            },
                            columnMetadata: [
                                ...tab.columnMetadata!,
                                {
                                    name: 'comment',
                                    data_type: 'text',
                                    is_pk: false,
                                    is_nullable: true,
                                    is_auto_increment: false,
                                    is_generated: true,
                                },
                            ],
                            pendingInsertions: {
                                a: {...insertion, data: {...insertion.data, comment: 'SOURCE'}},
                            },
                        },
                    ]}
                />,
            );
            const panel = await openDraft(1, 'before insertion');
            expect(panel.getByDisplayValue('SOURCE')).toBeDisabled();

            act(() => updateHarnessTab('a', {columnMetadata, pkColumns: null}));
            expect(panel.getByDisplayValue('SOURCE')).toBeDisabled();
            expect(panel.getByDisplayValue('keep me')).toBeEnabled();
            fireEvent.click(panel.getByRole('button', {name: 'rowEditor.stageChanges'}));

            expect(readTab('a').pendingInsertions?.a.data).toEqual({
                id: 6,
                [field]: 'keep me',
                comment: 'SOURCE',
            });
            expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
        },
    );

    it('keeps a rejected insertion draft through metadata failure until the field is writable again', async () => {
        const tab = recordTab('a');
        render(<Harness initialTabs={[{...tab, pendingInsertions: {a: insertion}}]} />);
        const panel = await openDraft(1, 'before insertion');
        const generatedMetadata = tab.columnMetadata!.map((column) =>
            column.name === field ? {...column, is_generated: true} : column,
        );
        act(() => updateHarnessTab('a', {columnMetadata: generatedMetadata}));
        const stageButton = panel.getByRole('button', {name: 'rowEditor.stageChanges'});
        const expectRejectedDraft = () => {
            expect(readTab('a').pendingInsertions?.a.data[field]).toBe('before insertion');
            expect(panel.getByRole('alert')).toHaveTextContent('dataGrid.pasteNotEditable');
            expect(panel.getByDisplayValue('keep me')).toBeDisabled();
        };
        fireEvent.click(stageButton);
        expectRejectedDraft();

        act(() => updateHarnessTab('a', {columnMetadata: [], pkColumns: null}));
        fireEvent.click(stageButton);
        expectRejectedDraft();

        act(() => updateHarnessTab('a', {columnMetadata: generatedMetadata}));
        fireEvent.click(stageButton);
        expectRejectedDraft();

        act(() => updateHarnessTab('a', {columnMetadata: tab.columnMetadata}));
        expect(panel.getByDisplayValue('keep me')).toBeEnabled();
        fireEvent.click(stageButton);
        expect(readTab('a').pendingInsertions?.a.data[field]).toBe('keep me');
        expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
    });

    it('closes a draft on tab switch even when the next tab has the same record identity', async () => {
        render(<Harness initialTabs={[recordTab('a'), recordTab('b')]} />);
        await openDraft(0, 'before update');

        act(() => switchTab('b'));
        expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
        expect(screen.queryByDisplayValue('keep me')).not.toBeInTheDocument();
        expect(readTab('b').pendingChanges).toBeUndefined();
        act(() => switchTab('a'));
        expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
        expect(readTab('a').pendingChanges).toBeUndefined();
    });

    it('stages a special column name as an own property of the stored row change', async () => {
        render(<Harness initialTabs={[recordTab('a')]} />);
        const panel = await openDraft(0, 'before update');
        fireEvent.click(panel.getByRole('button', {name: 'rowEditor.stageChanges'}));

        const entries = Object.values(readTab('a').pendingChanges ?? {});
        expect(entries).toHaveLength(1);
        expect(entries[0].pkOriginalValue).toEqual({id: 5});
        expect(Object.hasOwn(entries[0].changes, field)).toBe(true);
        expect(entries[0].changes[field]).toBe('keep me');
        expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
    });
});
