import {useCallback, useLayoutEffect, useRef, useState, useImperativeHandle, type Ref} from 'react';
import {act, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {invoke} from '@tauri-apps/api/core';
import {Editor} from '@/pages/Editor';
import {EditorContext, type EditorContextType} from '@/contexts/EditorContext';
import {createAutoRefreshSchedule, type AutoRefreshSchedule} from '@/utils/autoRefresh';
import type {Tab, QueryResult, TableColumn} from '@/types/editor';
import type {DataGridCommandTarget} from '@/components/ui/DataGrid';
import {serializePkKey} from '@/utils/dataGrid';

const mocks = vi.hoisted(() => ({
    connectionId: 'connection-1',
    guard: vi.fn().mockResolvedValue(true),
    noop: vi.fn(),
    alert: vi.fn(),
    location: {state: null, pathname: '/editor', key: 'test'},
    settings: {resultPageSize: 100, csvIncludeHeaders: true},
    capabilities: {
        schemas: true,
        sql_dialect: 'postgresql',
        identifier_quote: '"',
        optimistic_concurrency: true,
    },
    // The edit handler the grid gets, to stage a cell the way typing does.
    onPendingChange: undefined as
        ((pkVal: unknown, colName: string, value: unknown) => void) | undefined,
    // Set once the grid can edit the JOIN result.
    joinEdit: undefined as unknown,
    t: (key: string, options?: Record<string, unknown>) =>
        key === 'toolbar.autoRefresh.failed'
            ? String(options?.error)
            : key === 'editor.joinEditsConflict'
              ? `${key}:${options?.table}.${options?.column}`
              : key,
    notify: vi.fn().mockResolvedValue(undefined),
    writeClipboard: vi.fn().mockResolvedValue(undefined),
    sqlOnChange: new Map<string, (value: string) => void>(),
    // The shortcut `matchesShortcut` reports as pressed.
    shortcut: '',
    gridFocus: vi.fn(),
}));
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
vi.mock('@/platform/activeCapabilities', () => ({writeActiveClipboard: mocks.writeClipboard}));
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
        activeDriver: 'postgres',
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
vi.mock('@/hooks/useDrivers', () => ({useDrivers: () => ({allDrivers: []})}));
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
    useKeybindings: () => ({
        matchesShortcut: (_event: unknown, id: string) => mocks.shortcut === id,
        isMac: false,
    }),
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
    QuerySelectionModal: () => null,
}));
vi.mock('@/components/modals/ConfirmModal', () => ({
    ConfirmModal: ({
        isOpen,
        title,
        onConfirm,
        onClose,
    }: {
        isOpen: boolean;
        title: string;
        onConfirm: () => void;
        onClose: () => void;
    }) =>
        isOpen ? (
            <div role="dialog" aria-label={title}>
                <button onClick={onConfirm}>confirm {title}</button>
                <button onClick={onClose}>cancel {title}</button>
            </div>
        ) : null,
}));
vi.mock('@/components/ui/TableToolbar', () => ({TableToolbar: () => null}));
vi.mock('@/components/ui/PageSizeSelector', () => ({PageSizeSelector: () => null}));
vi.mock('@/components/modals/ExplainSelectionModal', () => ({
    ExplainSelectionModal: () => null,
}));
vi.mock('@/components/modals/TabSwitcherModal', () => ({TabSwitcherModal: () => null}));
vi.mock('@/components/modals/QueryModal', () => ({QueryModal: () => null}));
vi.mock('@/components/modals/QueryParamsModal', () => ({
    QueryParamsModal: ({
        isOpen,
        onSubmit,
        onClose,
    }: {
        isOpen: boolean;
        onSubmit: (values: Record<string, string>) => void;
        onClose: () => void;
    }) =>
        isOpen ? (
            <div role="dialog" aria-label="query parameters">
                <button onClick={() => onSubmit({minimum: '3'})}>submit parameters</button>
                <button onClick={onClose}>close parameters</button>
            </div>
        ) : null,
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
vi.mock('@/components/ui/DataGrid', () => ({
    DataGrid: function Grid({
        ref,
        data,
        onEditingChange,
        onPendingChange,
        joinEdit,
    }: {
        ref: Ref<DataGridCommandTarget>;
        data: unknown[][];
        onEditingChange?: (editing: boolean) => void;
        onPendingChange?: (pkVal: unknown, colName: string, value: unknown) => void;
        joinEdit?: unknown;
    }) {
        useImperativeHandle(
            ref,
            () => ({
                isEditing: () => false,
                getResultCommands: () => ({}),
                focus: mocks.gridFocus,
            }),
            [],
        );
        useLayoutEffect(() => {
            onEditingChange?.(false);
            mocks.onPendingChange = onPendingChange;
            mocks.joinEdit = joinEdit;
        }, [onEditingChange, onPendingChange, joinEdit]);
        return (
            <div data-testid="grid">
                <span>{JSON.stringify(data)}</span>
            </div>
        );
    },
}));

let context: EditorContextType;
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
    useLayoutEffect(() => {
        context = value;
    });
    return (
        <EditorContext.Provider value={value}>
            <Editor />
        </EditorContext.Provider>
    );
}

// A JOIN result (#690): its edits are staged like a table's, so the pending-changes
// bar has to be there, and a save writes only what the model can still write.
const column = (name: string, is_pk = false): TableColumn => ({
    name,
    data_type: 'varchar',
    is_pk,
    is_nullable: true,
    is_auto_increment: false,
});
const STRUCTURES: Record<string, TableColumn[]> = {
    orders: [column('id', true), column('total')],
    customers: [column('id', true), column('name')],
    employees: [column('id', true), column('name')],
};
const JOIN_SQL =
    'SELECT o.id, o.total, c.id, c.name FROM orders o JOIN customers c ON c.id = o.customer_id';
const joinResult: QueryResult = {
    columns: ['id', 'total', 'id', 'name'],
    rows: [[1, '10', 7, 'Ann']],
    affected_rows: 0,
    column_sources: [
        {schema: 'public', table: 'orders', column: 'id', table_alias: 'o'},
        {schema: 'public', table: 'orders', column: 'total', table_alias: 'o'},
        {schema: 'public', table: 'customers', column: 'id', table_alias: 'c'},
        {schema: 'public', table: 'customers', column: 'name', table_alias: 'c'},
    ],
};
const identity = {id: 1, 'id (2)': 7};
const joinTab = (withEdits: boolean): Tab => ({
    id: 'join-1',
    connectionId: 'connection-1',
    title: 'join',
    type: 'console',
    query: JOIN_SQL,
    result: joinResult,
    error: '',
    executionTime: 1,
    isEditorOpen: false,
    autoRefreshIntervalMs: 0,
    ...(withEdits
        ? {
              pendingChanges: {
                  [serializePkKey(identity)]: {
                      pkOriginalValue: identity,
                      changes: {total: '99', name: 'Anna'},
                  },
              },
          }
        : {}),
});
const tab = () => context.tabs.find((candidate) => candidate.id === 'join-1')!;
const updates = () =>
    vi.mocked(invoke).mock.calls.filter(([command]) => command === 'update_record');

function mockBackend(failFor?: string) {
    vi.mocked(invoke).mockImplementation((command, args) => {
        const params = args as Record<string, unknown>;
        if (command === 'get_columns') {
            return params.tableName === failFor
                ? Promise.reject(new Error('boom'))
                : Promise.resolve(STRUCTURES[params.tableName as string]);
        }
        if (command === 'execute_query') return Promise.resolve(joinResult);
        if (command === 'update_record') return Promise.resolve(1);
        return Promise.resolve([]);
    });
}

describe('editing a JOIN result in the editor (#690)', () => {
    beforeEach(() => {
        mocks.connectionId = 'connection-1';
        mocks.noop.mockClear();
        mocks.alert.mockClear();
        mocks.shortcut = '';
        mocks.joinEdit = undefined;
        vi.mocked(invoke).mockReset();
    });

    it('shows Submit and Rollback for the pending edits of a JOIN result', async () => {
        mockBackend();
        render(<Harness initialTabs={[joinTab(true)]} />);

        await waitFor(() =>
            expect(screen.getByLabelText('editor.submitChanges')).toBeInTheDocument(),
        );
        expect(screen.getByLabelText('editor.rollbackChanges')).toBeInTheDocument();
        // No table behind it: no row insert or delete.
        expect(screen.queryByTitle('editor.newRow')).toBeNull();
        expect(screen.queryByTitle('dataGrid.deleteRow')).toBeNull();
    });

    it('shows no toolbar for a JOIN result with nothing pending', async () => {
        mockBackend();
        render(<Harness initialTabs={[joinTab(false)]} />);

        await waitFor(() => expect(vi.mocked(invoke)).toHaveBeenCalled());
        expect(screen.queryByLabelText('editor.submitChanges')).toBeNull();
    });

    it('writes each edit to its table and clears them', async () => {
        mockBackend();
        render(<Harness initialTabs={[joinTab(true)]} />);
        await waitFor(() =>
            expect(screen.getByLabelText('editor.submitChanges')).toBeInTheDocument(),
        );

        fireEvent.click(screen.getByText('editor.applyToAll'));
        await act(async () => {
            fireEvent.click(screen.getByLabelText('editor.submitChanges'));
        });

        expect(updates().map(([, args]) => [args?.table, args?.colName, args?.newVal])).toEqual(
            expect.arrayContaining([
                ['orders', 'total', '99'],
                ['customers', 'name', 'Anna'],
            ]),
        );
        expect(tab().pendingChanges).toBeUndefined();
    });

    it('keeps the edits of a table it can no longer write instead of dropping them', async () => {
        // The structure of `customers` can't be read: its columns are locked.
        mockBackend('customers');
        render(<Harness initialTabs={[joinTab(true)]} />);
        await waitFor(() =>
            expect(screen.getByLabelText('editor.submitChanges')).toBeInTheDocument(),
        );
        fireEvent.click(screen.getByText('editor.applyToAll'));
        // Submit does nothing until the structures are read (or failed): click until it writes.
        await waitFor(() => {
            fireEvent.click(screen.getByLabelText('editor.submitChanges'));
            expect(updates()).toHaveLength(1);
        });
        await waitFor(() =>
            expect(tab().pendingChanges?.[serializePkKey(identity)]?.changes).toEqual({
                name: 'Anna',
            }),
        );

        expect(updates().map(([, args]) => args?.table)).toEqual(['orders']);
        expect(mocks.alert).toHaveBeenCalledWith('editor.joinEditsKept', expect.anything());
    });

    it('tells a self-join edit to two values apart without the error class name', async () => {
        // The same employee row under the aliases e and m, edited to two values.
        const selfJoinResult: QueryResult = {
            columns: ['id', 'name', 'id', 'name'],
            rows: [[1, 'Ann', 1, 'Ann']],
            affected_rows: 0,
            column_sources: [
                {schema: 'public', table: 'employees', column: 'id', table_alias: 'e'},
                {schema: 'public', table: 'employees', column: 'name', table_alias: 'e'},
                {schema: 'public', table: 'employees', column: 'id', table_alias: 'm'},
                {schema: 'public', table: 'employees', column: 'name', table_alias: 'm'},
            ],
        };
        const selfIdentity = {id: 1, 'id (2)': 1};
        mockBackend();
        render(
            <Harness
                initialTabs={[
                    {
                        ...joinTab(false),
                        query: 'SELECT e.id, e.name, m.id, m.name FROM employees e JOIN employees m ON m.id = e.manager_id',
                        result: selfJoinResult,
                        pendingChanges: {
                            [serializePkKey(selfIdentity)]: {
                                pkOriginalValue: selfIdentity,
                                changes: {name: 'Ann B', 'name (2)': 'Anna'},
                            },
                        },
                    },
                ]}
            />,
        );
        await waitFor(() => expect(screen.getByLabelText('editor.submitChanges')).toBeEnabled());

        await waitFor(() => {
            fireEvent.click(screen.getByLabelText('editor.submitChanges'));
            expect(mocks.alert).toHaveBeenCalled();
        });

        expect(mocks.alert).toHaveBeenCalledWith(
            'editor.joinEditsConflict:employees.name',
            expect.objectContaining({kind: 'error'}),
        );
        expect(updates()).toHaveLength(0);
        // Nothing was written, so both edits stay pending.
        expect(tab().pendingChanges?.[serializePkKey(selfIdentity)]?.changes).toEqual({
            name: 'Ann B',
            'name (2)': 'Anna',
        });
    });

    describe('one customer shown on two orders', () => {
        // Orders 1 and 2 belong to customer 7: the name edit is staged on both rows.
        const twoOrders = (): Tab => {
            const identities = [
                {id: 1, 'id (2)': 7},
                {id: 2, 'id (2)': 7},
            ];
            return {
                ...joinTab(false),
                result: {
                    ...joinResult,
                    rows: [
                        [1, '10', 7, 'Ann'],
                        [2, '20', 7, 'Ann'],
                    ],
                },
                selectedRows: [0],
                pendingChanges: Object.fromEntries(
                    identities.map((id) => [
                        serializePkKey(id),
                        {pkOriginalValue: id, changes: {name: 'Anna'}},
                    ]),
                ),
            };
        };

        it('rolls the edit back on both rows when one of them is selected', async () => {
            mockBackend();
            render(<Harness initialTabs={[twoOrders()]} />);
            await waitFor(() =>
                expect(screen.getByLabelText('editor.rollbackChanges')).toBeEnabled(),
            );

            fireEvent.click(screen.getByLabelText('editor.rollbackChanges'));

            expect(tab().pendingChanges).toBeUndefined();
        });

        it('clears the copy on the other row once the selected one is saved', async () => {
            mockBackend();
            render(<Harness initialTabs={[twoOrders()]} />);
            await waitFor(() =>
                expect(screen.getByLabelText('editor.submitChanges')).toBeEnabled(),
            );

            fireEvent.click(screen.getByLabelText('editor.submitChanges'));
            await waitFor(() => expect(updates()).toHaveLength(1));

            expect(updates()[0][1]).toMatchObject({table: 'customers', pkMap: {id: 7}});
            await waitFor(() => expect(tab().pendingChanges).toBeUndefined());
        });
    });

    describe('with a row that changed on the server (#1718)', () => {
        // Orders 1 and 2 belong to customer 7. The server says Ann is now Annie.
        const rows = [
            [1, '10', 7, 'Ann'],
            [2, '20', 7, 'Ann'],
        ];
        const first = {id: 1, 'id (2)': 7};
        const second = {id: 2, 'id (2)': 7};
        const loaded = (): Tab => ({...joinTab(false), result: {...joinResult, rows}});
        const serverRows: Record<string, QueryResult> = {
            orders: {columns: ['id', 'total'], rows: [[1, '10']], affected_rows: 0},
            customers: {columns: ['id', 'name'], rows: [[7, 'Annie']], affected_rows: 0},
        };
        const queries = () =>
            vi
                .mocked(invoke)
                .mock.calls.filter(([command]) => command === 'execute_query')
                .map(([, args]) => String((args as Record<string, unknown>).query));

        // An UPDATE of a customer that expects the old name matches no row.
        function mockServer() {
            vi.mocked(invoke).mockImplementation((command, args) => {
                const params = args as Record<string, unknown>;
                if (command === 'get_columns') {
                    return Promise.resolve(STRUCTURES[params.tableName as string]);
                }
                if (command === 'execute_query') {
                    const table = /^SELECT \* FROM "public"\."(\w+)" WHERE/.exec(
                        String(params.query),
                    )?.[1];
                    if (table) return Promise.resolve(serverRows[table]);
                    return Promise.resolve({
                        ...joinResult,
                        rows: rows.map(([id, total, customer]) => [id, total, customer, 'Annie']),
                    });
                }
                if (command === 'update_record') {
                    const expected = params.expectedValues as Record<string, unknown> | undefined;
                    return Promise.resolve(expected?.name === 'Ann' ? 0 : 1);
                }
                return Promise.resolve([]);
            });
        }

        // Renames the customer on its first row, which stages it on both.
        async function stageName(initialTab = loaded()) {
            mockServer();
            render(<Harness initialTabs={[initialTab]} />);
            await waitFor(() => expect(mocks.joinEdit).toBeDefined());
            act(() => mocks.onPendingChange?.(first, 'name', 'Anna'));
            expect(Object.keys(tab().pendingOriginalValues ?? {})).toHaveLength(2);
        }

        async function stageAndSubmit() {
            await stageName();
            act(() => mocks.onPendingChange?.(first, 'total', '99'));
            expect(tab().pendingOriginalValues).toEqual({
                [serializePkKey(first)]: {name: 'Ann', total: '10'},
                [serializePkKey(second)]: {name: 'Ann'},
            });
            fireEvent.click(screen.getByLabelText('editor.submitChanges'));
            await waitFor(() =>
                expect(screen.getByText('dataGrid.conflict.title')).toBeInTheDocument(),
            );
        }
        const resolveWith = async (choice: string) => {
            fireEvent.click(screen.getByText(`dataGrid.conflict.${choice}`));
            await act(async () => {
                fireEvent.click(screen.getByText('dataGrid.conflict.applyResolutions'));
            });
        };

        afterEach(() => {
            mocks.capabilities.optimistic_concurrency = true;
            mocks.capabilities.sql_dialect = 'postgresql';
        });

        it('saves the other table and shows one conflict for the shared row', async () => {
            await stageAndSubmit();

            const byTable = Object.fromEntries(
                updates().map(([, args]) => [(args as Record<string, unknown>).table, args]),
            );
            expect(updates()).toHaveLength(2);
            expect(byTable.orders).toMatchObject({
                pkMap: {id: 1},
                colName: 'total',
                expectedValues: {total: '10'},
            });
            expect(byTable.customers).toMatchObject({
                pkMap: {id: 7},
                colName: 'name',
                expectedValues: {name: 'Ann'},
            });
            expect(screen.getAllByText('customers: id = 7')).toHaveLength(1);
            expect(screen.getByText('Annie')).toBeInTheDocument();
            expect(queries()).toContain(
                'SELECT * FROM "public"."customers" WHERE "id" = 7 LIMIT 1',
            );
            // The order is saved; the name stays pending on both of its rows.
            expect(tab().pendingChanges).toEqual({
                [serializePkKey(first)]: {pkOriginalValue: first, changes: {name: 'Anna'}},
                [serializePkKey(second)]: {pkOriginalValue: second, changes: {name: 'Anna'}},
            });
            expect(tab().pendingOriginalValues).toEqual({
                [serializePkKey(first)]: {name: 'Ann'},
                [serializePkKey(second)]: {name: 'Ann'},
            });
        });

        it('overwrites the row in its own table and clears both copies', async () => {
            await stageAndSubmit();
            vi.mocked(invoke).mockClear();
            await resolveWith('overwriteAll');

            await waitFor(() => expect(tab().pendingChanges).toBeUndefined());
            expect(updates()).toHaveLength(1);
            expect(updates()[0][1]).toMatchObject({
                table: 'customers',
                pkMap: {id: 7},
                colName: 'name',
                newVal: 'Anna',
            });
            expect(updates()[0][1]).not.toHaveProperty('expectedValues');
            expect(tab().pendingOriginalValues).toBeUndefined();
        });

        it('discards the edit on both copies without writing', async () => {
            await stageAndSubmit();
            vi.mocked(invoke).mockClear();
            await resolveWith('discardAll');

            await waitFor(() => expect(tab().pendingChanges).toBeUndefined());
            expect(tab().pendingOriginalValues).toBeUndefined();
            expect(updates()).toHaveLength(0);
        });

        it('still expects the value the edit started from after Skip and a refresh', async () => {
            await stageAndSubmit();
            await resolveWith('skipAll');
            await waitFor(() => expect(tab().result?.rows[0][3]).toBe('Annie'));
            vi.mocked(invoke).mockClear();

            await waitFor(() => {
                fireEvent.click(screen.getByLabelText('editor.submitChanges'));
                expect(updates()).toHaveLength(1);
            });
            expect(updates()[0][1]).toMatchObject({
                table: 'customers',
                expectedValues: {name: 'Ann'},
            });
        });

        it('forgets the loaded values of both copies when the edit is reverted', async () => {
            await stageName();
            act(() => mocks.onPendingChange?.(second, 'name', undefined));

            expect(tab().pendingChanges).toBeUndefined();
            expect(tab().pendingOriginalValues).toBeUndefined();
        });

        it('forgets them on the copy outside the selection too on rollback', async () => {
            await stageName({...loaded(), selectedRows: [0]});
            fireEvent.click(screen.getByLabelText('editor.rollbackChanges'));

            expect(tab().pendingChanges).toBeUndefined();
            expect(tab().pendingOriginalValues).toBeUndefined();
        });

        it('reads the source row first when the driver has no conflict check', async () => {
            mocks.capabilities.optimistic_concurrency = false;
            mocks.capabilities.sql_dialect = 'postgres';
            await stageAndSubmit();

            expect(queries()).toEqual(
                expect.arrayContaining([
                    'SELECT * FROM "public"."orders" WHERE "id" = 1 LIMIT 1',
                    'SELECT * FROM "public"."customers" WHERE "id" = 7 LIMIT 1',
                ]),
            );
            // Only the untouched order is written.
            expect(updates().map(([, args]) => (args as Record<string, unknown>).table)).toEqual([
                'orders',
            ]);
        });
    });
});
