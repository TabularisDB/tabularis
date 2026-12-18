import {useCallback, useLayoutEffect, useState} from 'react';
import {act, fireEvent, render, screen, within} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {Editor} from '@/pages/Editor';
import {EditorContext, type EditorContextType} from '@/contexts/EditorContext';
import {RightSidebarProvider} from '@/contexts/RightSidebarProvider';
import {createAutoRefreshSchedule} from '@/utils/autoRefresh';
import {MASKED_PLACEHOLDER} from '@/utils/columnMasking';
import {resetPinnedResults} from '@/hooks/usePinnedResult';
import type {QueryResult, Tab} from '@/types/editor';

const mocks = vi.hoisted(() => ({
    connectionId: 'connection-1',
    guard: vi.fn().mockResolvedValue(true),
    noop: vi.fn(),
    // The shortcut `matchesShortcut` reports as pressed.
    shortcut: '',
    // What the command palette would ask for the result's commands.
    getResultCommands: (() => null) as () => {copyAllRows?: {count?: number}} | null,
    location: {state: null, pathname: '/editor', key: 'test'},
    settings: {resultPageSize: 100, csvIncludeHeaders: true},
    capabilities: {schemas: true, sql_dialect: 'postgresql', identifier_quote: '"'},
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
// Render every row: jsdom has no layout for the virtualizer to measure.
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
    useKeybindings: () => ({
        matchesShortcut: (_event: unknown, id: string) => mocks.shortcut === id,
        isMac: false,
    }),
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
vi.mock('@/components/layout/CommandPaletteScopeBridge', () => ({
    CommandPaletteScopeBridge: ({
        getResultCommands,
    }: {
        getResultCommands: typeof mocks.getResultCommands;
    }) => {
        mocks.getResultCommands = getResultCommands;
        return null;
    },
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
vi.mock('@/components/ui/ResultChartPlot', () => ({
    ResultChartPlot: ({type}: {type: string}) => <div data-testid={`${type}-chart`} />,
}));

const firstRun: QueryResult = {
    columns: ['region', 'revenue'],
    rows: [
        ['North', 100],
        ['South', 200],
    ],
    affected_rows: 0,
    pagination: {page: 1, page_size: 100, total_rows: null, has_more: true},
};
const secondRun: QueryResult = {
    columns: ['region', 'revenue'],
    rows: [['West', 300]],
    affected_rows: 0,
    pagination: {page: 1, page_size: 100, total_rows: null, has_more: false},
};
const consoleTab = (id = 'console-1', result: QueryResult | null = firstRun): Tab => ({
    id,
    connectionId: 'connection-1',
    title: id,
    type: 'console',
    query: 'SELECT region, revenue FROM sales',
    result,
    error: '',
    executionTime: 3,
    page: 1,
    activeTable: null,
    pkColumns: null,
    isEditorOpen: true,
});

let switchTab: (id: string) => void = () => {};
let readTab: (id: string) => Tab;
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
        readTab = (id) => tabs.find((tab) => tab.id === id)!;
    }, [tabs]);
    return (
        <EditorContext.Provider value={value}>
            <RightSidebarProvider>
                <Editor />
            </RightSidebarProvider>
        </EditorContext.Provider>
    );
}

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return {promise, resolve, reject};
}

// Each run answers with the next queued outcome: a result, or an error to throw.
let runs: (QueryResult | Error | Promise<QueryResult>)[] = [];
const runButton = () =>
    screen
        .getAllByRole('button')
        .find((button) => /^editor\.run( \(|$)/.test(button.getAttribute('aria-label') ?? ''))!;
const run = async () => {
    await act(async () => {
        fireEvent.click(runButton());
    });
};
const button = (name: string) => screen.getByRole('button', {name});
const callsOf = (method: string) =>
    mocks.client.call.mock.calls.filter(([called]) => called === method);
const pinnedView = () => screen.queryByRole('region', {name: 'editor.pinnedResult.title'});
const gridText = () => screen.getByRole('table').textContent ?? '';

describe('Editor pinned result', () => {
    beforeEach(() => {
        resetPinnedResults();
        runs = [];
        mocks.shortcut = '';
        mocks.settings = {resultPageSize: 100, csvIncludeHeaders: true};
        mocks.client.call.mockReset();
        mocks.client.call.mockImplementation(async (method: string) => {
            if (method !== 'execute_query') return null;
            const next = runs.shift();
            if (next instanceof Error) throw next;
            return next ?? null;
        });
    });

    it('keeps the pinned rows through a rerun and a failed query, and shows each run live', async () => {
        render(<Harness initialTabs={[consoleTab()]} />);
        fireEvent.click(button('editor.pinnedResult.pin'));

        expect(pinnedView()).toBeInTheDocument();
        expect(button('editor.pinnedResult.pinnedAt')).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByText('editor.pinnedResult.truncated')).toBeInTheDocument();
        expect(gridText()).toContain('North');

        // A run started while the pin is shown switches to the live result.
        runs.push(secondRun);
        await run();
        expect(pinnedView()).not.toBeInTheDocument();
        expect(button('editor.pinnedResult.live')).toHaveAttribute('aria-pressed', 'true');
        expect(gridText()).toContain('West');

        fireEvent.click(button('editor.pinnedResult.pinnedAt'));
        expect(gridText()).toContain('North');
        expect(gridText()).toContain('South');
        expect(gridText()).not.toContain('West');

        runs.push(new Error('syntax error'));
        await run();
        expect(readTab('console-1').error).toContain('syntax error');
        expect(pinnedView()).not.toBeInTheDocument();
        // The switch stays above the error, so the pin is still one click away.
        fireEvent.click(button('editor.pinnedResult.pinnedAt'));
        expect(gridText()).toContain('North');
        expect(gridText()).not.toContain('West');
    });

    it('shows the pin read-only, without paging, editing or a re-query', () => {
        render(<Harness initialTabs={[consoleTab()]} />);
        fireEvent.click(button('editor.pinnedResult.pin'));
        const view = within(pinnedView()!);

        expect(view.queryByRole('button', {name: 'pagination.nextPage'})).not.toBeInTheDocument();
        expect(screen.queryByTitle('editor.newRow')).not.toBeInTheDocument();
        const cell = view.getByText('North');
        fireEvent.doubleClick(cell);
        expect(view.queryByRole('textbox')).not.toBeInTheDocument();
        expect(mocks.client.call).not.toHaveBeenCalled();
    });

    it('fetches no page from the shortcuts while the pin is shown', async () => {
        render(<Harness initialTabs={[consoleTab()]} />);
        fireEvent.click(button('editor.pinnedResult.pin'));
        for (const shortcut of ['next_page', 'prev_page']) {
            mocks.shortcut = shortcut;
            await act(async () => {
                fireEvent.keyDown(window, {key: 'PageDown'});
            });
        }
        expect(callsOf('execute_query')).toEqual([]);
        expect(pinnedView()).toBeInTheDocument();

        // The live result pages as before.
        fireEvent.click(button('editor.pinnedResult.live'));
        runs.push(secondRun);
        mocks.shortcut = 'next_page';
        await act(async () => {
            fireEvent.keyDown(window, {key: 'PageDown'});
        });
        expect(callsOf('execute_query')).toEqual([
            ['execute_query', expect.objectContaining({page: 2}), expect.anything()],
        ]);
    });

    it('offers Detach only for the live result', () => {
        render(<Harness initialTabs={[consoleTab()]} />);
        expect(button('editor.results.detach')).toBeEnabled();
        fireEvent.click(button('editor.pinnedResult.pin'));
        expect(button('editor.results.detach')).toBeDisabled();

        fireEvent.click(button('editor.pinnedResult.live'));
        expect(button('editor.results.detach')).toBeEnabled();
    });

    it('runs no refresh from the shortcut while the pin is shown', async () => {
        render(<Harness initialTabs={[{...consoleTab(), activeTable: 'sales'}]} />);
        fireEvent.click(button('editor.pinnedResult.pin'));
        mocks.shortcut = 'refresh_table';
        await act(async () => {
            fireEvent.keyDown(window, {key: 'F5'});
        });
        expect(callsOf('execute_query')).toEqual([]);
        expect(pinnedView()).toBeInTheDocument();

        // The live result refreshes as before.
        fireEvent.click(button('editor.pinnedResult.live'));
        runs.push(secondRun);
        await act(async () => {
            fireEvent.keyDown(window, {key: 'F5'});
        });
        expect(callsOf('execute_query')).toHaveLength(1);
    });

    it('saves no hidden live-grid edits while the pin is shown', async () => {
        const insertion = {tempId: 'a', data: {region: 'East', revenue: 50}, displayIndex: 2};
        render(
            <Harness
                initialTabs={[
                    {...consoleTab(), activeTable: 'sales', pendingInsertions: {a: insertion}},
                ]}
            />,
        );
        fireEvent.click(button('editor.pinnedResult.pin'));
        mocks.shortcut = 'save_grid_changes';
        await act(async () => {
            fireEvent.keyDown(window, {key: 's', ctrlKey: true});
        });
        expect(callsOf('get_columns')).toEqual([]);

        // On the live result the same shortcut submits the edits.
        fireEvent.click(button('editor.pinnedResult.live'));
        await act(async () => {
            fireEvent.keyDown(window, {key: 's', ctrlKey: true});
        });
        expect(callsOf('get_columns')).toHaveLength(1);
    });

    it('exports the pinned rows while the pin is shown, without running its query', async () => {
        render(<Harness initialTabs={[consoleTab()]} />);
        fireEvent.click(button('editor.pinnedResult.pin'));
        fireEvent.click(button('editor.pinnedResult.live'));
        runs.push(secondRun);
        await run();
        fireEvent.click(button('editor.pinnedResult.pinnedAt'));
        mocks.client.call.mockClear();

        await act(async () => {
            screen.getByTitle('editor.export').click();
        });
        await act(async () => {
            screen.getByRole('menuitem', {name: /^Excel/}).click();
        });
        expect(mocks.client.call).toHaveBeenCalledWith('export_rows_to_xlsx', {
            columns: ['region', 'revenue'],
            rows: [
                ['North', 100],
                ['South', 200],
            ],
        });
        expect(callsOf('execute_query')).toEqual([]);
        expect(callsOf('export_query_to_file')).toEqual([]);
    });

    it("gives the palette the pinned grid's result commands", async () => {
        render(<Harness initialTabs={[consoleTab()]} />);
        fireEvent.click(button('editor.pinnedResult.pin'));
        fireEvent.click(button('editor.pinnedResult.live'));
        runs.push(secondRun);
        await run();
        fireEvent.click(button('editor.pinnedResult.pinnedAt'));

        expect(mocks.getResultCommands()?.copyAllRows?.count).toBe(2);
        fireEvent.click(button('editor.pinnedResult.live'));
        expect(mocks.getResultCommands()?.copyAllRows?.count).toBe(1);
    });

    it('replaces and unpins, and explains why replacing waits for a running query', async () => {
        render(<Harness initialTabs={[consoleTab()]} />);
        fireEvent.click(button('editor.pinnedResult.pin'));
        fireEvent.click(button('editor.pinnedResult.live'));

        const pending = deferred<QueryResult>();
        runs.push(pending.promise);
        await run();
        // The live side shows the running query; the pinned side cannot be replaced yet.
        fireEvent.click(button('editor.pinnedResult.pinnedAt'));
        const replace = within(pinnedView()!).getByRole('button', {
            name: 'editor.pinnedResult.replace',
        });
        // Still focusable, with the reason as its description.
        expect(replace).toHaveAttribute('aria-disabled', 'true');
        expect(replace).toHaveAccessibleDescription('editor.pinnedResult.unavailable.loading');
        fireEvent.click(replace);
        expect(gridText()).toContain('North');

        await act(async () => pending.resolve(secondRun));
        expect(gridText()).toContain('North');
        fireEvent.click(
            within(pinnedView()!).getByRole('button', {name: 'editor.pinnedResult.replace'}),
        );
        expect(gridText()).toContain('West');
        expect(gridText()).not.toContain('North');

        fireEvent.click(button('editor.pinnedResult.unpin'));
        expect(pinnedView()).not.toBeInTheDocument();
        expect(
            screen.queryByRole('group', {name: 'editor.pinnedResult.switchLabel'}),
        ).not.toBeInTheDocument();
        expect(button('editor.pinnedResult.pin')).toBeInTheDocument();
    });

    it('keeps each tab its own pin while runs finish on another tab', async () => {
        render(<Harness initialTabs={[consoleTab('a'), consoleTab('b', secondRun)]} />);
        fireEvent.click(button('editor.pinnedResult.pin'));

        const pending = deferred<QueryResult>();
        runs.push(pending.promise);
        fireEvent.click(button('editor.pinnedResult.live'));
        await run();

        act(() => switchTab('b'));
        expect(
            screen.queryByRole('group', {name: 'editor.pinnedResult.switchLabel'}),
        ).not.toBeInTheDocument();
        expect(gridText()).toContain('West');

        // Tab A's run ends while tab B is shown.
        await act(async () => pending.resolve({...secondRun, rows: [['East', 400]]}));
        fireEvent.click(button('editor.pinnedResult.pin'));
        expect(gridText()).toContain('West');

        act(() => switchTab('a'));
        expect(button('editor.pinnedResult.live')).toHaveAttribute('aria-pressed', 'true');
        expect(gridText()).toContain('East');
        fireEvent.click(button('editor.pinnedResult.pinnedAt'));
        expect(gridText()).toContain('North');
        expect(gridText()).not.toContain('West');
    });

    it('gives each tab and each capture its own pinned grid', () => {
        const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
        try {
            render(<Harness initialTabs={[consoleTab('a'), consoleTab('b', secondRun)]} />);
            fireEvent.click(button('editor.pinnedResult.pin'));
            act(() => switchTab('b'));
            fireEvent.click(button('editor.pinnedResult.pin'));
            const pinB = pinnedView();

            // Both pins were taken at the same moment; only the tab tells them apart.
            act(() => switchTab('a'));
            const pinA = pinnedView();
            expect(pinA).not.toBe(pinB);

            now.mockReturnValue(2000);
            fireEvent.click(
                within(pinA!).getByRole('button', {name: 'editor.pinnedResult.replace'}),
            );
            expect(pinnedView()).not.toBe(pinA);
        } finally {
            now.mockRestore();
        }
    });

    it('never keeps a masked value, even after masking is turned off', () => {
        const users: QueryResult = {
            columns: ['id', 'email'],
            rows: [[1, 'ann@example.com']],
            affected_rows: 0,
        };
        const {rerender} = render(<Harness initialTabs={[consoleTab('a', users)]} />);
        fireEvent.click(button('editor.pinnedResult.pin'));
        expect(screen.getByText('editor.pinnedResult.maskedNotCopied')).toBeInTheDocument();

        mocks.settings = {...mocks.settings, columnMaskingEnabled: false} as typeof mocks.settings;
        rerender(<Harness initialTabs={[consoleTab('a', users)]} />);
        expect(gridText()).toContain(MASKED_PLACEHOLDER);
        expect(gridText()).not.toContain('ann@example.com');
        fireEvent.click(button('editor.pinnedResult.live'));
        expect(gridText()).toContain('ann@example.com');
    });

    it('offers no pin for a statement without a result set', () => {
        render(
            <Harness initialTabs={[consoleTab('a', {columns: [], rows: [], affected_rows: 3})]} />,
        );
        expect(
            screen.queryByRole('button', {name: 'editor.pinnedResult.pin'}),
        ).not.toBeInTheDocument();
    });
});
