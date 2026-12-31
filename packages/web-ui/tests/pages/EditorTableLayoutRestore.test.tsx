import {useCallback, useRef, useState} from 'react';
import {act, fireEvent, render, waitFor} from '@testing-library/react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {invoke} from '@tauri-apps/api/core';
import {Editor} from '@/pages/Editor';
import {EditorContext, type EditorContextType} from '@/contexts/EditorContext';
import {SettingsContext, DEFAULT_SETTINGS} from '@/contexts/SettingsContext';
import {PluginSlotContext} from '@/contexts/PluginSlotContext';
import {createAutoRefreshSchedule, type AutoRefreshSchedule} from '@/utils/autoRefresh';
import {UI_STATE_KEYS, uiStateStore} from '@/utils/uiStateStore';
import {
    getTableLayout,
    sanitizeTableLayouts,
    tableLayoutScope,
    updateTableLayout,
} from '@/utils/tableLayout';
import type {Tab, TableColumn} from '@/types/editor';

const mocks = vi.hoisted(() => {
    const state = {
        connectionId: 'connection-1',
        guard: vi.fn().mockResolvedValue(true),
        noop: vi.fn(),
        location: {
            state: null as Record<string, unknown> | null,
            pathname: '/editor',
            key: 'init',
        },
        navigate: vi.fn(),
        settings: {resultPageSize: 100, csvIncludeHeaders: true, rememberTableLayout: true},
        capabilities: {schemas: true, sql_dialect: 'postgres', identifier_quote: '"'} as Record<
            string,
            unknown
        >,
        t: (key: string) => key,
    };
    state.navigate.mockImplementation(
        (to: unknown, opts?: {state?: Record<string, unknown> | null}) => {
            if (typeof to === 'string' && opts && 'state' in opts) {
                state.location = {...state.location, pathname: to, state: opts.state ?? null};
            }
        },
    );
    return state;
});

vi.mock('@/hooks/useTabularisClient', () => import('../support/tauriBackedHooks'));
vi.mock('@/hooks/usePlatformCapabilities', () => import('../support/tauriBackedHooks'));
vi.mock('@/utils/queryNotification', () => ({
    notifyQueryFinished: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('react-i18next', () => ({useTranslation: () => ({t: mocks.t})}));
vi.mock('lucide-react', async (importOriginal) => await importOriginal());
vi.mock('react-router-dom', () => ({
    useLocation: () => mocks.location,
    useNavigate: () => mocks.navigate,
}));
vi.mock('@tauri-apps/api/event', () => ({
    listen: vi.fn().mockResolvedValue(() => {}),
    emit: vi.fn(),
}));
vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => ({
        activeConnectionId: mocks.connectionId,
        activeDriver: 'postgres',
        activeSchema: 'public',
        activeCapabilities: mocks.capabilities,
        activeDatabaseName: 'app',
        activeConnectionName: 'Test',
        connections: [],
        tables: [],
        views: [],
        materializedViews: [],
        selectedDatabases: [],
    }),
}));
vi.mock('@/hooks/useDrivers', () => ({useDrivers: () => ({allDrivers: []})}));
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
vi.mock('@/components/ui/ContextMenu', () => ({ContextMenu: () => null}));
vi.mock('@/components/ui/SqlEditorWrapper', () => ({SqlEditorWrapper: () => null}));
vi.mock('@/components/ui/DataGrid', () => ({DataGrid: () => null}));
vi.mock('@/components/ui/RelatedRecordsPanel', () => ({RelatedRecordsPanel: () => null}));
vi.mock('@/components/notebook/NotebookView', () => ({NotebookView: () => null}));
vi.mock('@/components/users/UserManagementView', () => ({UserManagementView: () => null}));
vi.mock('@/components/layout/CommandPaletteScopeBridge', () => ({
    CommandPaletteScopeBridge: () => null,
}));

function Harness({
    initialTabs = [],
    onExpose,
}: {
    initialTabs?: Tab[];
    onExpose?: (api: {setActiveTabId: (id: string) => void}) => void;
}) {
    const [tabs, setTabs] = useState<Tab[]>(initialTabs);
    const [activeTabId, setActiveTabId] = useState<string | null>(initialTabs[0]?.id ?? null);
    const nextIdRef = useRef(1);
    const schedules = useRef(new Map<string, AutoRefreshSchedule>());

    onExpose?.({setActiveTabId});

    const getAutoRefreshSchedule = useCallback((id: string) => {
        let schedule = schedules.current.get(id);
        if (!schedule) {
            schedule = createAutoRefreshSchedule();
            schedules.current.set(id, schedule);
        }
        return schedule;
    }, []);

    const addTab = useCallback<EditorContextType['addTab']>((partial) => {
        const id = partial?.id ?? `tab-${nextIdRef.current++}`;
        const tab: Tab = {
            id,
            title: partial?.title ?? 'Untitled',
            type: partial?.type ?? 'console',
            query: partial?.query ?? '',
            result: partial?.result ?? null,
            error: '',
            executionTime: null,
            page: 1,
            activeTable: partial?.activeTable ?? null,
            pkColumns: null,
            connectionId: mocks.connectionId,
            schema: partial?.schema,
            database: partial?.database,
            filterClause: partial?.filterClause,
            sortClause: partial?.sortClause,
            limitClause: partial?.limitClause,
            structuredFilters: partial?.structuredFilters,
            filterCombinator: partial?.filterCombinator,
        };
        setTabs((prev) => [...prev, tab]);
        setActiveTabId(id);
        return id;
    }, []);

    const updateTab = useCallback<EditorContextType['updateTab']>((id, partial) => {
        setTabs((prev) =>
            prev.map((tab) =>
                tab.id === id
                    ? {...tab, ...(typeof partial === 'function' ? partial(tab) : partial)}
                    : tab,
            ),
        );
    }, []);

    const activeTab = tabs.find((t) => t.id === activeTabId) ?? null;
    const ctx: EditorContextType = {
        tabs,
        activeTabId,
        activeTab,
        addTab,
        closeTab: mocks.noop,
        closeAllTabs: mocks.noop,
        closeOtherTabs: mocks.noop,
        closeTabsToLeft: mocks.noop,
        closeTabsToRight: mocks.noop,
        togglePinTab: mocks.noop,
        moveTab: mocks.noop,
        updateTab,
        setActiveTabId,
        openNotebook: mocks.noop as EditorContextType['openNotebook'],
        getSchema: vi.fn().mockResolvedValue([]),
        schemaVersion: 0,
        refreshSchema: vi.fn().mockResolvedValue(undefined),
        invalidateSchemaCache: mocks.noop,
        getAutoRefreshSchedule,
    };

    return (
        <SettingsContext.Provider
            value={{
                settings: {...DEFAULT_SETTINGS, rememberTableLayout: true},
                updateSetting: mocks.noop,
                updateSettings: mocks.noop,
                isLoading: false,
                isLanguageReady: true,
                isLanguageSettled: true,
            }}
        >
            <PluginSlotContext.Provider value={null}>
                <EditorContext.Provider value={ctx}>
                    <Editor />
                </EditorContext.Provider>
            </PluginSlotContext.Provider>
        </SettingsContext.Provider>
    );
}

const ORDERS_COLUMNS: TableColumn[] = [
    {
        name: 'id',
        data_type: 'integer',
        is_pk: true,
        is_nullable: false,
        is_auto_increment: true,
    },
    {
        name: 'status',
        data_type: 'text',
        is_pk: false,
        is_nullable: false,
        is_auto_increment: false,
    },
];

describe('Editor table layout restore with deferred get_columns', () => {
    beforeEach(() => {
        uiStateStore.reset();
        vi.mocked(invoke).mockReset();
        mocks.location = {state: null, pathname: '/editor', key: 'init'};
    });

    afterEach(() => {
        uiStateStore.reset();
    });

    it('preserves WHERE draft text and focus when get_columns resolves while typing', async () => {
        const scope = tableLayoutScope('app', 'public', 'orders');
        uiStateStore.set(
            UI_STATE_KEYS.tableLayouts.key,
            updateTableLayout({}, mocks.connectionId, scope, {sortClause: 'id DESC'}, 100),
        );

        let resolveColumns!: (cols: TableColumn[]) => void;
        const deferredColumns = new Promise<TableColumn[]>((resolve) => {
            resolveColumns = resolve;
        });

        vi.mocked(invoke).mockImplementation(async (cmd) => {
            if (cmd === 'get_columns') return deferredColumns;
            if (cmd === 'execute_query') {
                return {columns: ['id', 'status'], rows: [[1, 'open']], affected_rows: 0};
            }
            return [];
        });

        mocks.location = {
            state: {
                kind: 'table',
                tableName: 'orders',
                schema: 'public',
                initialQuery: 'SELECT * FROM "public"."orders"',
            },
            pathname: '/editor',
            key: 'open-orders',
        };

        let container!: HTMLElement;
        await act(async () => {
            ({container} = render(<Harness />));
        });

        expect(invoke).toHaveBeenCalledWith(
            'get_columns',
            expect.objectContaining({tableName: 'orders'}),
        );

        const whereInput = container.querySelector<HTMLInputElement>('input[role="combobox"]');
        expect(whereInput).not.toBeNull();

        act(() => {
            whereInput!.focus();
            fireEvent.change(whereInput!, {target: {value: "status = 'draft'"}});
        });

        expect(whereInput!.value).toBe("status = 'draft'");
        expect(document.activeElement).toBe(whereInput);

        await act(async () => {
            resolveColumns(ORDERS_COLUMNS);
            await Promise.resolve();
            await Promise.resolve();
            await new Promise((r) => setTimeout(r, 0));
        });

        const whereInputAfter = container.querySelector<HTMLInputElement>('input[role="combobox"]');
        expect(whereInputAfter).toBe(whereInput);
        expect(whereInputAfter!.value).toBe("status = 'draft'");
        expect(document.activeElement).toBe(whereInput);
        const executeCalls = vi
            .mocked(invoke)
            .mock.calls.filter(([cmd]) => cmd === 'execute_query');
        expect(executeCalls.length).toBeGreaterThan(0);
        expect(
            executeCalls.some(([, args]) =>
                String((args as {query?: string} | undefined)?.query ?? '').includes('ORDER BY'),
            ),
        ).toBe(false);
    });

    it('falls back to plain query and preserves draft when get_columns fails while typing', async () => {
        const scope = tableLayoutScope('app', 'public', 'orders');
        uiStateStore.set(
            UI_STATE_KEYS.tableLayouts.key,
            updateTableLayout({}, mocks.connectionId, scope, {sortClause: 'id DESC'}, 100),
        );

        let rejectColumns!: (err: Error) => void;
        const deferredColumns = new Promise<TableColumn[]>((_, reject) => {
            rejectColumns = reject;
        });

        vi.mocked(invoke).mockImplementation(async (cmd) => {
            if (cmd === 'get_columns') return deferredColumns;
            if (cmd === 'execute_query') {
                return {columns: ['id', 'status'], rows: [[1, 'open']], affected_rows: 0};
            }
            return [];
        });

        mocks.location = {
            state: {
                kind: 'table',
                tableName: 'orders',
                schema: 'public',
                initialQuery: 'SELECT * FROM "public"."orders"',
            },
            pathname: '/editor',
            key: 'open-orders-error',
        };

        let container!: HTMLElement;
        await act(async () => {
            ({container} = render(<Harness />));
        });

        const whereInput = container.querySelector<HTMLInputElement>('input[role="combobox"]');
        expect(whereInput).not.toBeNull();

        act(() => {
            whereInput!.focus();
            fireEvent.change(whereInput!, {target: {value: "status = 'pending'"}});
        });

        await act(async () => {
            rejectColumns(new Error('metadata timeout'));
            await Promise.resolve();
            await Promise.resolve();
            await new Promise((r) => setTimeout(r, 0));
        });

        const whereInputAfter = container.querySelector<HTMLInputElement>('input[role="combobox"]');
        expect(whereInputAfter).toBe(whereInput);
        expect(whereInputAfter!.value).toBe("status = 'pending'");
        expect(document.activeElement).toBe(whereInput);
        const executeCalls = vi
            .mocked(invoke)
            .mock.calls.filter(([cmd]) => cmd === 'execute_query');
        expect(executeCalls.length).toBeGreaterThan(0);
    });

    it('scopes restore completion to its originating tab without remounting another tab toolbar', async () => {
        const scope = tableLayoutScope('app', 'public', 'orders');
        uiStateStore.set(
            UI_STATE_KEYS.tableLayouts.key,
            updateTableLayout({}, mocks.connectionId, scope, {sortClause: 'id DESC'}, 100),
        );

        let resolveColumns!: (cols: TableColumn[]) => void;
        const deferredColumns = new Promise<TableColumn[]>((resolve) => {
            resolveColumns = resolve;
        });

        vi.mocked(invoke).mockImplementation(async (cmd) => {
            if (cmd === 'get_columns') return deferredColumns;
            if (cmd === 'execute_query') {
                return {columns: ['id', 'status'], rows: [[1, 'open']], affected_rows: 0};
            }
            return [];
        });

        const tabB: Tab = {
            id: 'tab-users',
            title: 'users',
            type: 'table',
            query: 'SELECT * FROM "public"."users"',
            result: {columns: ['id', 'email'], rows: [[1, 'a@test.com']], affected_rows: 0},
            error: '',
            executionTime: 1,
            page: 1,
            activeTable: 'users',
            pkColumns: ['id'],
            connectionId: mocks.connectionId,
            schema: 'public',
        };

        let switchTab!: (id: string) => void;
        mocks.location = {
            state: {
                kind: 'table',
                tableName: 'orders',
                schema: 'public',
                initialQuery: 'SELECT * FROM "public"."orders"',
            },
            pathname: '/editor',
            key: 'open-orders-cross-tab',
        };

        let container!: HTMLElement;
        await act(async () => {
            ({container} = render(
                <Harness
                    initialTabs={[tabB]}
                    onExpose={({setActiveTabId}) => {
                        switchTab = setActiveTabId;
                    }}
                />,
            ));
        });

        expect(invoke).toHaveBeenCalledWith(
            'get_columns',
            expect.objectContaining({tableName: 'orders'}),
        );

        act(() => {
            switchTab('tab-users');
        });

        const tabBWhere = container.querySelector<HTMLInputElement>('input[role="combobox"]');
        expect(tabBWhere).not.toBeNull();
        act(() => {
            tabBWhere!.focus();
            fireEvent.change(tabBWhere!, {target: {value: "email LIKE '%@test%'"}});
        });

        expect(tabBWhere!.value).toBe("email LIKE '%@test%'");
        expect(document.activeElement).toBe(tabBWhere);

        await act(async () => {
            resolveColumns(ORDERS_COLUMNS);
            await Promise.resolve();
            await Promise.resolve();
            await new Promise((r) => setTimeout(r, 0));
        });

        const tabBWhereAfter = container.querySelector<HTMLInputElement>('input[role="combobox"]');
        expect(tabBWhereAfter).toBe(tabBWhere);
        expect(tabBWhereAfter!.value).toBe("email LIKE '%@test%'");
        expect(document.activeElement).toBe(tabBWhere);
        const executeCalls = vi
            .mocked(invoke)
            .mock.calls.filter(([cmd]) => cmd === 'execute_query');
        expect(
            executeCalls.some(([, args]) =>
                String((args as {query?: string} | undefined)?.query ?? '').includes(
                    'ORDER BY id DESC',
                ),
            ),
        ).toBe(true);
    });

    describe('for a driver with query documents', () => {
        const {capabilities} = mocks;
        const scope = tableLayoutScope('app', 'public', 'orders');

        beforeEach(() => {
            mocks.capabilities = {schemas: false, identifier_quote: '`', query_documents: true};
            vi.mocked(invoke).mockImplementation(async (cmd) => {
                if (cmd === 'get_columns') return ORDERS_COLUMNS;
                if (cmd === 'execute_query') {
                    return {columns: ['id', 'status'], rows: [[1, 'open']], affected_rows: 0};
                }
                return [];
            });
        });
        afterEach(() => {
            mocks.capabilities = capabilities;
        });

        /** Opens the collection with a saved layout: the query sent and the sort saved after it. */
        const reopenWith = async (saved: Parameters<typeof updateTableLayout>[3]) => {
            uiStateStore.set(
                UI_STATE_KEYS.tableLayouts.key,
                updateTableLayout({}, mocks.connectionId, scope, saved, 100),
            );
            mocks.location = {
                state: {
                    kind: 'table',
                    tableName: 'orders',
                    initialQuery: 'SELECT * FROM `orders`',
                },
                pathname: '/editor',
                key: 'open-orders-documents',
            };
            await act(async () => {
                render(<Harness />);
            });
            const queries = () =>
                vi
                    .mocked(invoke)
                    .mock.calls.filter(([cmd]) => cmd === 'execute_query')
                    .map(([, args]) => (args as {query: string}).query);
            await waitFor(() => expect(queries()).toHaveLength(1));
            const layouts = sanitizeTableLayouts(
                uiStateStore.get<unknown>(UI_STATE_KEYS.tableLayouts.key, {}),
            );
            return {
                query: queries()[0],
                savedSort: getTableLayout(layouts, mocks.connectionId, scope)?.sortClause,
            };
        };

        it.each([
            '{status:1,id:-1}',
            '{status:1}',
            '{ status: 1, id: -1 }',
            '{"address.city":1,missing:-1}',
        ])('restores the sort %s as it was typed', async (sortClause) => {
            const {query, savedSort} = await reopenWith({sortClause});
            expect(query).toContain(`ORDER BY ${sortClause}`);
            expect(savedSort).toBe(sortClause);
        });

        it('drops SQL saved before the driver took query documents', async () => {
            const {query} = await reopenWith({
                sortClause: '`status` DESC',
                structuredFilters: [
                    {id: 'f1', column: 'status', operator: '=', value: 'open', enabled: true},
                ],
            });
            expect(query).not.toMatch(/ORDER BY|WHERE/);
        });
    });
});
