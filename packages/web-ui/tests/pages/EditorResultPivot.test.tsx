import {useCallback, useLayoutEffect, useState} from 'react';
import {act, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {Editor} from '@/pages/Editor';
import {EditorContext, type EditorContextType} from '@/contexts/EditorContext';
import {RightSidebarProvider} from '@/contexts/RightSidebarProvider';
import {RightSidebar} from '@/components/layout/RightSidebar';
import {createAutoRefreshSchedule} from '@/utils/autoRefresh';
import {resetResultChartStates} from '@/hooks/useResultChartState';
import {themeRegistry} from '@/themes/themeRegistry';
import {buildCategoricalSeries} from '@/utils/chartPalette';
import type {ResultPivotProps} from '@/components/vbi/ResultPivot';
import type {QueryResult, Tab, TableColumn} from '@/types/editor';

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
    t: (key: string) => key,
    client: {
        call: vi.fn().mockResolvedValue(null),
        subscribe: vi.fn().mockResolvedValue(() => {}),
    },
    platform: {
        negotiation: {environment: 'browser'},
        subscribeRouteEvent: vi.fn().mockResolvedValue(() => {}),
        publishRouteEvent: vi.fn().mockResolvedValue(undefined),
    },
    capturedPivotProps: null as ResultPivotProps | null,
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
vi.mock('@/components/ui/SqlEditorWrapper', () => ({SqlEditorWrapper: () => null}));
vi.mock('@/components/ui/RelatedRecordsPanel', () => ({RelatedRecordsPanel: () => null}));
vi.mock('@/components/notebook/NotebookView', () => ({NotebookView: () => null}));
vi.mock('@/components/users/UserManagementView', () => ({UserManagementView: () => null}));
vi.mock('@/components/layout/CommandPaletteScopeBridge', () => ({
    CommandPaletteScopeBridge: () => null,
}));
vi.mock('@/components/ui/LazyResultPivot', () => ({
    LazyResultPivot: (props: ResultPivotProps) => {
        mocks.capturedPivotProps = props;
        return <div data-testid="captured-lazy-result-pivot" />;
    },
}));
vi.mock('@/hooks/useTheme', () => ({
    useTheme: () => ({currentTheme: themeRegistry.getPreset('tabularis-dark')!}),
}));
vi.mock('@/hooks/useChartPalette', () => ({
    useChartPalette: () => {
        const theme = themeRegistry.getPreset('tabularis-dark')!;
        const categorical = buildCategoricalSeries(theme.colors);
        return {
            series: categorical,
            categorical,
            grid: theme.colors.border.subtle,
            tick: theme.colors.text.muted,
            axis: theme.colors.border.default,
            surface: theme.colors.bg.base,
            cursor: theme.colors.surface.hover,
            tooltipBackground: theme.colors.bg.tooltip,
            tooltipBorder: theme.colors.border.default,
            tooltipText: theme.colors.text.primary,
            radius: theme.layout.borderRadius.base,
            barRadius: 4,
        };
    },
    chartTooltipStyle: () => ({}),
}));

let updateHarnessTab: EditorContextType['updateTab'] = () => {};

function Harness({initialTabs}: {initialTabs: Tab[]}) {
    const [tabs, setTabs] = useState(initialTabs);
    const [activeTabId, setActiveTabId] = useState(initialTabs[0].id);
    const getAutoRefreshSchedule = useCallback(() => createAutoRefreshSchedule(), []);
    const updateTab = useCallback<EditorContextType['updateTab']>((id, partial) => {
        setTabs((current) =>
            current.map((tab) =>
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
        updateHarnessTab = updateTab;
    }, [updateTab]);
    return (
        <EditorContext.Provider value={value}>
            <RightSidebarProvider>
                <Editor />
                <RightSidebar />
            </RightSidebarProvider>
        </EditorContext.Provider>
    );
}

describe('Editor result pivot metadata and pagination wiring', () => {
    beforeEach(() => {
        mocks.capturedPivotProps = null;
        mocks.client.call.mockReset();
        resetResultChartStates();
    });

    it('clears stale table columnMetadata when running a no-table query after a table query', async () => {
        const numsMeta: TableColumn[] = [
            {
                name: 'x',
                data_type: 'integer',
                is_pk: true,
                is_nullable: false,
                is_auto_increment: false,
            },
        ];
        const numsResult: QueryResult = {
            columns: ['x'],
            rows: [[1], [2]],
            affected_rows: 0,
            pagination: {page: 1, page_size: 100, total_rows: 2, has_more: false},
        };
        const literalResult: QueryResult = {
            columns: ['x'],
            rows: [['hello']],
            affected_rows: 0,
            pagination: {page: 1, page_size: 100, total_rows: 1, has_more: false},
        };

        mocks.client.call.mockImplementation(async (method: string, params?: {query?: string}) => {
            if (method === 'execute_query') {
                return params?.query?.includes('hello') ? literalResult : numsResult;
            }
            if (method === 'get_columns') return numsMeta;
            if (method === 'get_foreign_keys') return [];
            return null;
        });

        const initialTab: Tab = {
            id: 'console-pivot',
            connectionId: 'connection-1',
            title: 'console-pivot',
            type: 'console',
            query: 'SELECT x FROM nums',
            result: numsResult,
            error: '',
            executionTime: 2,
            page: 1,
            activeTable: 'nums',
            pkColumns: ['x'],
            columnMetadata: numsMeta,
        };

        render(<Harness initialTabs={[initialTab]} />);

        fireEvent.click(screen.getByRole('button', {name: 'editor.resultPivot.viewPivot'}));
        expect(screen.getByTestId('captured-lazy-result-pivot')).toBeInTheDocument();
        expect(mocks.capturedPivotProps?.columnMetadata).toEqual(numsMeta);

        // Now run `SELECT 'hello' AS x` in the same console tab
        act(() => {
            updateHarnessTab('console-pivot', {query: "SELECT 'hello' AS x"});
        });
        const runButton = screen
            .getAllByRole('button')
            .find((button) => /^editor\.run( \(|$)/.test(button.getAttribute('aria-label') ?? ''))!;
        expect(runButton).toBeDefined();
        await act(async () => {
            fireEvent.click(runButton);
        });

        await waitFor(() => {
            expect(mocks.capturedPivotProps?.result).toEqual(literalResult);
        });
        expect(mocks.capturedPivotProps?.columnMetadata).toBeUndefined();
        expect(mocks.capturedPivotProps?.queryKey).toBe("SELECT 'hello' AS x");
    });

    it('omits stale metadata while loading a different table and supplies the new table metadata once ready', async () => {
        const numsMeta: TableColumn[] = [
            {
                name: 'x',
                data_type: 'integer',
                is_pk: true,
                is_nullable: false,
                is_auto_increment: false,
            },
        ];
        const labelsMeta: TableColumn[] = [
            {
                name: 'x',
                data_type: 'varchar(32)',
                is_pk: false,
                is_nullable: false,
                is_auto_increment: false,
            },
        ];
        const numsResult: QueryResult = {
            columns: ['x'],
            rows: [[1]],
            affected_rows: 0,
            pagination: {page: 1, page_size: 100, total_rows: 1, has_more: false},
        };
        const labelsResult: QueryResult = {
            columns: ['x'],
            rows: [['42']],
            affected_rows: 0,
            pagination: {page: 1, page_size: 100, total_rows: 1, has_more: false},
        };

        let resolveLabelsMeta!: (cols: TableColumn[]) => void;
        mocks.client.call.mockImplementation(async (method: string) => {
            if (method === 'execute_query') return labelsResult;
            if (method === 'get_columns') {
                return await new Promise<TableColumn[]>((resolve) => {
                    resolveLabelsMeta = resolve;
                });
            }
            if (method === 'get_foreign_keys') return [];
            return null;
        });

        const initialTab: Tab = {
            id: 'console-switch-table',
            connectionId: 'connection-1',
            title: 'console-switch-table',
            type: 'console',
            query: 'SELECT x FROM nums',
            result: numsResult,
            error: '',
            executionTime: 2,
            page: 1,
            activeTable: 'nums',
            pkColumns: ['x'],
            columnMetadata: numsMeta,
        };

        render(<Harness initialTabs={[initialTab]} />);

        fireEvent.click(screen.getByRole('button', {name: 'editor.resultPivot.viewPivot'}));
        expect(mocks.capturedPivotProps?.columnMetadata).toEqual(numsMeta);

        act(() => {
            updateHarnessTab('console-switch-table', {query: 'SELECT x FROM labels'});
        });
        const runButton = screen
            .getAllByRole('button')
            .find((button) => /^editor\.run( \(|$)/.test(button.getAttribute('aria-label') ?? ''))!;
        await act(async () => {
            fireEvent.click(runButton);
        });

        await waitFor(() => {
            expect(mocks.capturedPivotProps?.result).toEqual(labelsResult);
        });
        // While labels metadata is in flight, Pivot must NOT receive stale `nums` metadata
        expect(mocks.capturedPivotProps?.columnMetadata).toBeUndefined();

        await act(async () => {
            resolveLabelsMeta(labelsMeta);
        });
        await waitFor(() => {
            expect(mocks.capturedPivotProps?.columnMetadata).toEqual(labelsMeta);
        });
    });

    it('offers Load all rows to ResultPivot on final later pages (page > 1, has_more = false)', () => {
        const pageTwoFinal: QueryResult = {
            columns: ['region', 'sales'],
            rows: [['West', 10]],
            affected_rows: 0,
            pagination: {page: 2, page_size: 100, total_rows: 101, has_more: false},
        };

        const initialTab: Tab = {
            id: 'console-page-2',
            connectionId: 'connection-1',
            title: 'console-page-2',
            type: 'console',
            query: 'SELECT region, sales FROM orders',
            result: pageTwoFinal,
            error: '',
            executionTime: 2,
            page: 2,
            activeTable: 'orders',
            pkColumns: null,
        };

        render(<Harness initialTabs={[initialTab]} />);

        fireEvent.click(screen.getByRole('button', {name: 'editor.resultPivot.viewPivot'}));
        expect(screen.getByTestId('captured-lazy-result-pivot')).toBeInTheDocument();
        expect(mocks.capturedPivotProps?.onLoadAllRows).toBeTypeOf('function');
    });
});
