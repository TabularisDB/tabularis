import {
    useCallback,
    useLayoutEffect,
    useRef,
    useState,
    useImperativeHandle,
    type ComponentProps,
    type Ref,
} from 'react';
import {act, fireEvent, render, screen} from '@testing-library/react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {invoke} from '@tauri-apps/api/core';
import {Editor} from '@/pages/Editor';
import {EditorContext, type EditorContextType} from '@/contexts/EditorContext';
import {createAutoRefreshSchedule, type AutoRefreshSchedule} from '@/utils/autoRefresh';
import type {Tab, QueryResult} from '@/types/editor';
import type {DataGrid as DataGridType, DataGridCommandTarget} from '@/components/ui/DataGrid';
import {UI_STATE_KEYS, uiStateStore} from '@/utils/uiStateStore';
import type {FilterCombinator, StructuredFilter} from '@/utils/filterBar';
import {clearFilterHistory, filterHistoryKey, readFilterHistory} from '@/utils/filterHistory';

const mocks = vi.hoisted(() => ({
    connectionId: 'connection-1',
    guard: vi.fn().mockResolvedValue(true),
    noop: vi.fn(),
    location: {state: null, pathname: '/editor', key: 'test'},
    settings: {resultPageSize: 100, csvIncludeHeaders: true},
    capabilities: {schemas: true, sql_dialect: 'postgresql', identifier_quote: '"'},
    t: (key: string, options?: Record<string, unknown>) =>
        key === 'toolbar.autoRefresh.failed' ? String(options?.error) : key,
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
// The real toolbar is too deep to drive here; its `onUpdate` is what applies a
// filter, a sort or a row limit.
let toolbarUpdate:
    | ((
          filter: string,
          sort: string,
          limit: number | undefined,
          structured?: {filters: StructuredFilter[]; combinator: FilterCombinator},
          onDeclined?: () => void,
          onAccepted?: () => void,
      ) => void)
    | undefined;
let toolbarResetToken: number | undefined;
let toolbarResetLayout: (() => void) | undefined;
vi.mock('@/components/ui/TableToolbar', () => ({
    TableToolbar: ({
        onUpdate,
        resetToken,
        onResetLayout,
    }: {
        onUpdate: typeof toolbarUpdate;
        resetToken?: number;
        onResetLayout?: () => void;
    }) => {
        useLayoutEffect(() => {
            toolbarUpdate = onUpdate;
            toolbarResetToken = resetToken;
            toolbarResetLayout = onResetLayout;
        });
        return null;
    },
}));
// Its `onChange` is what applies a new page size.
let pageSizeChange: ((size: number) => void) | undefined;
vi.mock('@/components/ui/PageSizeSelector', () => ({
    PageSizeSelector: ({onChange}: {onChange: (size: number) => void}) => {
        useLayoutEffect(() => {
            pageSizeChange = onChange;
        });
        return null;
    },
}));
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
        onCopyAllRows,
        onSort,
        onFilterByValue,
    }: {
        ref: Ref<DataGridCommandTarget>;
        data: unknown[][];
        onEditingChange?: (editing: boolean) => void;
        onCopyAllRows?: () => void;
        onSort?: ComponentProps<typeof DataGridType>['onSort'];
        onFilterByValue?: (column: string, operator: '=', value: unknown) => void;
    }) {
        const [editing, setEditing] = useState(false);
        useImperativeHandle(
            ref,
            () => ({
                isEditing: () => editing,
                getResultCommands: () => ({}),
                focus: mocks.gridFocus,
            }),
            [editing],
        );
        useLayoutEffect(() => {
            onEditingChange?.(editing);
        }, [onEditingChange, editing]);
        useLayoutEffect(() => () => onEditingChange?.(false), [onEditingChange]);
        return (
            <div data-testid="grid" style={{overflow: 'auto'}}>
                <span>{JSON.stringify(data)}</span>
                <button onClick={onCopyAllRows}>Copy all rows</button>
                <button onClick={() => onSort?.('id')}>Sort by id</button>
                <button onClick={() => onFilterByValue?.('id', '=', 5)}>Filter by value</button>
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
const initialTab = (id = 'table-1', connectionId = 'connection-1'): Tab => ({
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
});
const withEdit = (tab: Tab): Tab => ({
    ...tab,
    pendingChanges: {'0': {pkOriginalValue: 1, changes: {id: 7}}},
});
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
function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return {promise, resolve, reject};
}
const advance = (ms: number) =>
    act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
    });
const queries = () =>
    vi.mocked(invoke).mock.calls.filter(([command]) => command === 'execute_query');
const dialog = () => screen.queryByRole('dialog', {name: 'editor.discardTableEditsTitle'});
const tab = () => context.tabs.find((candidate) => candidate.id === 'table-1')!;

describe('unsaved grid edits and explicit reloads (#1793)', () => {
    const historyScope = filterHistoryKey('connection-1', 'test', 'private', 'jobs');

    beforeEach(() => {
        mocks.connectionId = 'connection-1';
        mocks.noop.mockClear();
        mocks.gridFocus.mockClear();
        mocks.shortcut = '';
        vi.mocked(invoke).mockReset();
        vi.mocked(invoke).mockImplementation((command) =>
            command === 'execute_query'
                ? Promise.resolve({...initialResult, rows: [[2], [3]]})
                : Promise.resolve([]),
        );
    });

    afterEach(() => {
        clearFilterHistory(historyScope, 'where');
        clearFilterHistory(historyScope, 'sort');
    });

    it('asks before a filter is applied over unsaved edits, and applies nothing until they agree', async () => {
        render(<Harness initialTabs={[withEdit(initialTab())]} />);

        const onAccepted = vi.fn(() => {
            expect(readFilterHistory(historyScope, 'where')).toEqual(['id > 5']);
            expect(readFilterHistory(historyScope, 'sort')).toEqual(['id ASC']);
        });
        act(() => toolbarUpdate?.('id > 5', 'id ASC', 200, undefined, undefined, onAccepted));

        expect(dialog()).not.toBeNull();
        expect(queries()).toHaveLength(0);
        expect(tab().filterClause).toBe('id > 0');
        expect(tab().pendingChanges).toBeDefined();
        expect(readFilterHistory(historyScope, 'where')).toEqual([]);
        expect(readFilterHistory(historyScope, 'sort')).toEqual([]);
        expect(onAccepted).not.toHaveBeenCalled();

        await act(async () => {
            fireEvent.click(screen.getByText('confirm editor.discardTableEditsTitle'));
        });

        expect(dialog()).toBeNull();
        expect(queries()).toHaveLength(1);
        expect(String(queries()[0][1]?.query)).toContain('id > 5');
        expect(tab().filterClause).toBe('id > 5');
        expect(tab().pendingChanges).toBeUndefined();
        expect(onAccepted).toHaveBeenCalledOnce();
    });

    it('keeps the edits and the old filter when they decline', () => {
        render(<Harness initialTabs={[withEdit(initialTab())]} />);

        const onAccepted = vi.fn();
        act(() => toolbarUpdate?.('id > 5', 'id ASC', 200, undefined, undefined, onAccepted));
        act(() => {
            fireEvent.click(screen.getByText('cancel editor.discardTableEditsTitle'));
        });

        expect(dialog()).toBeNull();
        expect(queries()).toHaveLength(0);
        expect(tab().filterClause).toBe('id > 0');
        expect(tab().pendingChanges).toEqual({'0': {pkOriginalValue: 1, changes: {id: 7}}});
        expect(readFilterHistory(historyScope, 'where')).toEqual([]);
        expect(readFilterHistory(historyScope, 'sort')).toEqual([]);
        expect(onAccepted).not.toHaveBeenCalled();
    });

    it('saves a sort into the remembered table layout only once the change goes ahead', async () => {
        const set = vi.spyOn(uiStateStore, 'set');
        const saved = () =>
            set.mock.calls.filter(([key]) => key === UI_STATE_KEYS.tableLayouts.key);
        try {
            render(<Harness initialTabs={[withEdit(initialTab())]} />);

            // A declined change is not the table's layout, now or later.
            act(() => toolbarUpdate?.('id > 5', 'id DESC', 200));
            expect(saved()).toHaveLength(0);
            act(() => {
                fireEvent.click(screen.getByText('cancel editor.discardTableEditsTitle'));
            });
            expect(saved()).toHaveLength(0);

            // Once they agree, the sort is remembered like any other.
            act(() => toolbarUpdate?.('id > 5', 'id DESC', 200));
            await act(async () => {
                fireEvent.click(screen.getByText('confirm editor.discardTableEditsTitle'));
            });
            expect(saved().length).toBeGreaterThan(0);
            expect(JSON.stringify(saved().at(-1))).toContain('id DESC');
        } finally {
            set.mockRestore();
        }
    });

    it('has the toolbar show the applied clauses again when a filter change is declined, but not otherwise', async () => {
        render(<Harness initialTabs={[withEdit(initialTab())]} />);
        const before = toolbarResetToken;

        // Declining paging says nothing about what is typed in the toolbar.
        act(() => {
            fireEvent.click(screen.getByLabelText('pagination.nextPage'));
        });
        act(() => {
            fireEvent.click(screen.getByText('cancel editor.discardTableEditsTitle'));
        });
        expect(toolbarResetToken).toBe(before);

        // Declining the filter change discards the text that was turned down.
        act(() => toolbarUpdate?.('id > 5', 'id DESC', 200));
        act(() => {
            fireEvent.click(screen.getByText('cancel editor.discardTableEditsTitle'));
        });
        expect(toolbarResetToken).toBe((before ?? 0) + 1);

        // Agreeing keeps it: the typed text is now the applied filter.
        act(() => toolbarUpdate?.('id > 5', 'id DESC', 200));
        await act(async () => {
            fireEvent.click(screen.getByText('confirm editor.discardTableEditsTitle'));
        });
        expect(toolbarResetToken).toBe((before ?? 0) + 1);
    });

    it('asks before a column-header sort', async () => {
        render(<Harness initialTabs={[withEdit(initialTab())]} />);

        act(() => {
            fireEvent.click(screen.getByText('Sort by id'));
        });
        expect(dialog()).not.toBeNull();
        expect(queries()).toHaveLength(0);

        await act(async () => {
            fireEvent.click(screen.getByText('confirm editor.discardTableEditsTitle'));
        });
        expect(queries()).toHaveLength(1);
        expect(queries()[0][1]).toMatchObject({page: 1});
        expect(tab().sortClause).toBe('');
        expect(tab().pendingChanges).toBeUndefined();
    });

    it('asks before paging, then loads the page they asked for', async () => {
        render(<Harness initialTabs={[withEdit(initialTab())]} />);

        act(() => {
            fireEvent.click(screen.getByLabelText('pagination.nextPage'));
        });
        expect(dialog()).not.toBeNull();
        expect(queries()).toHaveLength(0);

        await act(async () => {
            fireEvent.click(screen.getByText('confirm editor.discardTableEditsTitle'));
        });
        expect(queries()).toHaveLength(1);
        expect(queries()[0][1]).toMatchObject({page: 3});
        expect(tab().pendingChanges).toBeUndefined();
    });

    it('keeps the saved structured filters with the old clause when a change is declined, and replaces them once it goes ahead', async () => {
        const saved: StructuredFilter[] = [
            {id: 'f1', column: 'id', operator: '>', value: '0', enabled: true},
        ];
        const replacement: StructuredFilter[] = [
            {id: 'f2', column: 'id', operator: '>', value: '5', enabled: true},
        ];
        const set = vi.spyOn(uiStateStore, 'set');
        const layoutWrites = () =>
            set.mock.calls.filter(([key]) => key === UI_STATE_KEYS.tableLayouts.key);
        try {
            render(
                <Harness initialTabs={[withEdit({...initialTab(), structuredFilters: saved})]} />,
            );

            // A typed WHERE clause replaces the structured filters (no filters, any
            // combinator); Apply all replaces them with the panel's rows.
            act(() => toolbarUpdate?.('id > 5', 'id DESC', 200, {filters: [], combinator: 'OR'}));
            expect(dialog()).not.toBeNull();
            act(() => {
                fireEvent.click(screen.getByText('cancel editor.discardTableEditsTitle'));
            });

            // Declined: the old clause is still applied, so its filters stay too.
            expect(tab().filterClause).toBe('id > 0');
            expect(tab().structuredFilters).toEqual(saved);
            expect(tab().filterCombinator).toBeUndefined();
            expect(layoutWrites()).toHaveLength(0);

            act(() =>
                toolbarUpdate?.('id > 5', 'id DESC', 200, {
                    filters: replacement,
                    combinator: 'OR',
                }),
            );
            await act(async () => {
                fireEvent.click(screen.getByText('confirm editor.discardTableEditsTitle'));
            });

            expect(tab().filterClause).toBe('id > 5');
            expect(tab().structuredFilters).toEqual(replacement);
            expect(tab().filterCombinator).toBe('OR');
            expect(JSON.stringify(layoutWrites().at(-1))).toContain('"id":"f2"');
        } finally {
            set.mockRestore();
        }
    });

    it('leaves the saved structured filters alone when a change carries none', async () => {
        const saved: StructuredFilter[] = [
            {id: 'f1', column: 'id', operator: '>', value: '0', enabled: true},
        ];
        render(<Harness initialTabs={[{...initialTab(), structuredFilters: saved}]} />);

        await act(async () => {
            toolbarUpdate?.('id > 0', 'id ASC', 200);
        });

        expect(dialog()).toBeNull();
        expect(tab().sortClause).toBe('id ASC');
        expect(tab().structuredFilters).toEqual(saved);
    });

    it('resets only the toolbar of the tab whose change was declined', () => {
        render(<Harness initialTabs={[withEdit(initialTab('table-1')), initialTab('table-2')]} />);

        act(() => toolbarUpdate?.('id > 5', 'id DESC', 200));
        expect(dialog()).not.toBeNull();
        // The other tab is in front, with its own draft, when they answer.
        act(() => context.setActiveTabId('table-2'));
        const other = toolbarResetToken;
        act(() => {
            fireEvent.click(screen.getByText('cancel editor.discardTableEditsTitle'));
        });
        expect(toolbarResetToken).toBe(other);

        // Back on the tab that asked, its toolbar shows what is applied again.
        const asked = toolbarResetToken;
        act(() => context.setActiveTabId('table-1'));
        expect(toolbarResetToken).toBe((asked ?? 0) + 1);
    });

    it('reloads the tab that asked, even if another tab becomes active while the prompt is open', async () => {
        render(
            <Harness
                initialTabs={[withEdit(initialTab('table-1')), withEdit(initialTab('table-2'))]}
            />,
        );
        const other = () => context.tabs.find((candidate) => candidate.id === 'table-2')!;

        act(() => {
            fireEvent.click(screen.getByLabelText('pagination.nextPage'));
        });
        expect(dialog()).not.toBeNull();

        // Ctrl+Tab can switch tabs while the dialog is up.
        act(() => context.setActiveTabId('table-2'));
        await act(async () => {
            fireEvent.click(screen.getByText('confirm editor.discardTableEditsTitle'));
        });

        expect(queries()).toHaveLength(1);
        expect(queries()[0][1]).toMatchObject({sessionId: 'table-1', page: 3});
        expect(tab().pendingChanges).toBeUndefined();
        expect(other().pendingChanges).toBeDefined();
    });

    it('asks again when an edit is committed while a reload waits behind a running query', async () => {
        render(<Harness />);
        // A count query already holds the tab's schedule, so paging queues behind it.
        const running = deferred<void>();
        let held!: Promise<unknown>;
        act(() => {
            held = context.getAutoRefreshSchedule('table-1').run(() => running.promise);
        });

        act(() => {
            fireEvent.click(screen.getByLabelText('pagination.nextPage'));
        });
        // Nothing was unsaved when they asked, so no prompt yet.
        expect(dialog()).toBeNull();

        // The grid stays editable while the reload waits.
        act(() => context.updateTab('table-1', withEdit(initialTab())));
        await act(async () => {
            running.resolve();
            await held;
        });

        expect(dialog()).not.toBeNull();
        expect(queries()).toHaveLength(0);
        expect(tab().pendingChanges).toBeDefined();

        await act(async () => {
            fireEvent.click(screen.getByText('confirm editor.discardTableEditsTitle'));
        });
        expect(queries()).toHaveLength(1);
        expect(queries()[0][1]).toMatchObject({page: 3});
        expect(tab().pendingChanges).toBeUndefined();
    });

    describe('a change queued behind a running query, then an edit', () => {
        const saved: StructuredFilter[] = [
            {id: 'f1', column: 'id', operator: '>', value: '0', enabled: true},
        ];
        const replacement: StructuredFilter[] = [
            {id: 'f2', column: 'id', operator: '>', value: '5', enabled: true},
        ];
        // A count query already holds the tab's schedule, so anything run waits behind it.
        const holdSchedule = () => {
            const running = deferred<void>();
            let held!: Promise<unknown>;
            act(() => {
                held = context.getAutoRefreshSchedule('table-1').run(() => running.promise);
            });
            return async () => {
                await act(async () => {
                    running.resolve();
                    await held;
                });
            };
        };
        const commitEdit = () => act(() => context.updateTab('table-1', withEdit(tab())));
        const cancel = () =>
            act(() => {
                fireEvent.click(screen.getByText('cancel editor.discardTableEditsTitle'));
            });
        const confirm = () =>
            act(async () => {
                fireEvent.click(screen.getByText('confirm editor.discardTableEditsTitle'));
            });

        it('keeps the saved filter and the rows in step when the late prompt is declined', async () => {
            const set = vi.spyOn(uiStateStore, 'set');
            try {
                render(<Harness initialTabs={[{...initialTab(), structuredFilters: saved}]} />);
                const release = holdSchedule();
                const before = toolbarResetToken ?? 0;

                act(() =>
                    toolbarUpdate?.('id > 5', 'id DESC', 200, {
                        filters: replacement,
                        combinator: 'OR',
                    }),
                );
                // Nothing was unsaved when they asked, so there is no prompt yet, and the
                // change is not the tab's until the reload is certain.
                expect(dialog()).toBeNull();
                expect(tab().filterClause).toBe('id > 0');

                commitEdit();
                await release();
                expect(dialog()).not.toBeNull();

                cancel();
                expect(queries()).toHaveLength(0);
                expect(tab().pendingChanges).toBeDefined();
                expect(tab().filterClause).toBe('id > 0');
                expect(tab().structuredFilters).toEqual(saved);
                expect(tab().filterCombinator).toBeUndefined();
                expect(
                    set.mock.calls.filter(([key]) => key === UI_STATE_KEYS.tableLayouts.key),
                ).toHaveLength(0);
                expect(toolbarResetToken).toBe(before + 1);
            } finally {
                set.mockRestore();
            }
        });

        it('saves the filter once the late prompt is confirmed', async () => {
            render(<Harness initialTabs={[{...initialTab(), structuredFilters: saved}]} />);
            const release = holdSchedule();

            act(() =>
                toolbarUpdate?.('id > 5', 'id DESC', 200, {
                    filters: replacement,
                    combinator: 'OR',
                }),
            );
            commitEdit();
            await release();
            await confirm();

            expect(queries()).toHaveLength(1);
            expect(tab().pendingChanges).toBeUndefined();
            expect(tab().filterClause).toBe('id > 5');
            expect(tab().structuredFilters).toEqual(replacement);
            expect(tab().filterCombinator).toBe('OR');
        });

        it('keeps the old page size when the late prompt is declined, and takes the new one when confirmed', async () => {
            render(<Harness />);
            let release = holdSchedule();

            act(() => pageSizeChange?.(100));
            expect(dialog()).toBeNull();
            expect(tab().pageSize).toBe(50);
            commitEdit();
            await release();
            expect(dialog()).not.toBeNull();
            cancel();
            expect(queries()).toHaveLength(0);
            expect(tab().pageSize).toBe(50);
            expect(tab().pendingChanges).toBeDefined();

            // The edit is still there, so the same change asks again and now goes ahead.
            act(() => pageSizeChange?.(100));
            expect(dialog()).not.toBeNull();
            await confirm();
            expect(queries()).toHaveLength(1);
            expect(tab().pageSize).toBe(100);
            release = holdSchedule();
            await release();
        });

        it('keeps a prompt that is already open instead of replacing it with the queued one', async () => {
            render(<Harness />);
            const release = holdSchedule();
            const before = toolbarResetToken ?? 0;

            // Paging queues behind the count, with nothing unsaved yet.
            act(() => {
                fireEvent.click(screen.getByLabelText('pagination.nextPage'));
            });
            expect(dialog()).toBeNull();

            // Then an edit, and a filter: its prompt opens now.
            commitEdit();
            act(() => toolbarUpdate?.('id > 5', 'id DESC', 200));
            expect(dialog()).not.toBeNull();

            // The count finishes and the queued paging gives way to the open prompt.
            await release();
            expect(dialog()).not.toBeNull();
            expect(queries()).toHaveLength(0);

            cancel();
            expect(queries()).toHaveLength(0);
            expect(toolbarResetToken).toBe(before + 1);
            expect(tab().filterClause).toBe('id > 0');
        });

        it('applies the filter, not the queued paging, when the open prompt is confirmed', async () => {
            render(<Harness />);
            const release = holdSchedule();

            act(() => {
                fireEvent.click(screen.getByLabelText('pagination.nextPage'));
            });
            commitEdit();
            act(() => toolbarUpdate?.('id > 5', 'id DESC', 200));
            await release();
            await confirm();

            expect(queries()).toHaveLength(1);
            expect(queries()[0][1]).toMatchObject({page: 1});
            expect(tab().filterClause).toBe('id > 5');
        });
    });

    describe('every way of reloading a table', () => {
        // Page 2 of 10, so every paging control has somewhere to go.
        const paged = (): Tab => ({
            ...initialTab(),
            result: {
                ...initialResult,
                pagination: {page: 2, page_size: 50, total_rows: 500, has_more: true},
            },
        });
        const press = (init: KeyboardEventInit, shortcut = '') => {
            mocks.shortcut = shortcut;
            fireEvent.keyDown(window, init);
        };
        const triggers: [string, () => void][] = [
            ['the Run button', () => fireEvent.click(screen.getByLabelText(/\(Ctrl\+Enter\)$/))],
            ['Ctrl+F5', () => press({key: 'F5', ctrlKey: true})],
            ['Run all (Ctrl+Shift+F5)', () => press({key: 'F5', ctrlKey: true, shiftKey: true})],
            [
                'the next-page shortcut',
                () => press({key: 'ArrowRight', ctrlKey: true}, 'next_page'),
            ],
            [
                'the previous-page shortcut',
                () => press({key: 'ArrowLeft', ctrlKey: true}, 'prev_page'),
            ],
            ['the refresh-table shortcut', () => press({key: 'r', ctrlKey: true}, 'refresh_table')],
            [
                'the first-page button',
                () => fireEvent.click(screen.getByLabelText('pagination.firstPage')),
            ],
            [
                'the previous-page button',
                () => fireEvent.click(screen.getByLabelText('pagination.previousPage')),
            ],
            [
                'the next-page button',
                () => fireEvent.click(screen.getByLabelText('pagination.nextPage')),
            ],
            [
                'the last-page button',
                () => fireEvent.click(screen.getByLabelText('pagination.lastPage')),
            ],
            [
                'the page number field',
                () => {
                    const field = screen.getByLabelText('pagination.pageNumber');
                    fireEvent.change(field, {target: {value: '4'}});
                    fireEvent.keyDown(field, {key: 'Enter'});
                },
            ],
            ['the page size selector', () => pageSizeChange?.(100)],
            ['a toolbar filter', () => toolbarUpdate?.('id > 5', 'id DESC', 200)],
            ['a column header sort', () => fireEvent.click(screen.getByText('Sort by id'))],
            ['filter by cell value', () => fireEvent.click(screen.getByText('Filter by value'))],
            ['Reset layout', () => toolbarResetLayout?.()],
        ];

        it.each(triggers)(
            'asks before %s over unsaved edits: Cancel keeps them, Confirm discards them',
            async (_name, trigger) => {
                render(<Harness initialTabs={[withEdit(paged())]} />);

                act(() => trigger());
                expect(dialog()).not.toBeNull();
                expect(queries()).toHaveLength(0);

                act(() => {
                    fireEvent.click(screen.getByText('cancel editor.discardTableEditsTitle'));
                });
                expect(dialog()).toBeNull();
                expect(queries()).toHaveLength(0);
                expect(tab().pendingChanges).toBeDefined();

                act(() => trigger());
                await act(async () => {
                    fireEvent.click(screen.getByText('confirm editor.discardTableEditsTitle'));
                });
                expect(queries()).toHaveLength(1);
                expect(tab().pendingChanges).toBeUndefined();
            },
        );

        it.each(triggers)(
            'does not ask before %s when nothing is unsaved',
            async (_name, trigger) => {
                render(<Harness initialTabs={[paged()]} />);

                await act(async () => {
                    trigger();
                });

                expect(dialog()).toBeNull();
                expect(queries()).toHaveLength(1);
            },
        );
    });

    describe('Reset layout', () => {
        const set = () => vi.spyOn(uiStateStore, 'set');
        const layoutWrites = (spy: ReturnType<typeof set>) =>
            spy.mock.calls.filter(([key]) => key === UI_STATE_KEYS.tableLayouts.key);

        it('leaves the clauses and the saved layout alone when it is declined, and clears them once it goes ahead', async () => {
            const spy = set();
            try {
                render(<Harness initialTabs={[withEdit(initialTab())]} />);

                act(() => toolbarResetLayout?.());
                expect(dialog()).not.toBeNull();
                act(() => {
                    fireEvent.click(screen.getByText('cancel editor.discardTableEditsTitle'));
                });
                expect(queries()).toHaveLength(0);
                expect(tab().filterClause).toBe('id > 0');
                expect(tab().sortClause).toBe('id DESC');
                expect(tab().pendingChanges).toBeDefined();
                expect(layoutWrites(spy)).toHaveLength(0);

                act(() => toolbarResetLayout?.());
                await act(async () => {
                    fireEvent.click(screen.getByText('confirm editor.discardTableEditsTitle'));
                });
                expect(queries()).toHaveLength(1);
                expect(tab().filterClause).toBe('');
                expect(tab().sortClause).toBe('');
                expect(tab().pendingChanges).toBeUndefined();
            } finally {
                spy.mockRestore();
            }
        });

        it('resets at once, with no prompt and no reload, when no clause is applied', async () => {
            render(
                <Harness
                    initialTabs={[withEdit({...initialTab(), filterClause: '', sortClause: ''})]}
                />,
            );

            await act(async () => {
                toolbarResetLayout?.();
            });

            expect(dialog()).toBeNull();
            expect(queries()).toHaveLength(0);
            expect(tab().pendingChanges).toBeDefined();
        });

        it('keeps the clauses when an edit lands while the reset waits behind a running query and the late prompt is declined', async () => {
            render(<Harness />);
            const running = deferred<void>();
            let held!: Promise<unknown>;
            act(() => {
                held = context.getAutoRefreshSchedule('table-1').run(() => running.promise);
            });

            act(() => toolbarResetLayout?.());
            expect(dialog()).toBeNull();
            expect(tab().filterClause).toBe('id > 0');

            act(() => context.updateTab('table-1', withEdit(tab())));
            await act(async () => {
                running.resolve();
                await held;
            });
            expect(dialog()).not.toBeNull();
            act(() => {
                fireEvent.click(screen.getByText('cancel editor.discardTableEditsTitle'));
            });

            expect(queries()).toHaveLength(0);
            expect(tab().filterClause).toBe('id > 0');
            expect(tab().sortClause).toBe('id DESC');
            expect(tab().pendingChanges).toBeDefined();
        });
    });

    describe('a filter with query parameters', () => {
        const paramsDialog = () => screen.queryByRole('dialog', {name: 'query parameters'});
        const confirm = () =>
            act(async () => {
                fireEvent.click(screen.getByText('confirm editor.discardTableEditsTitle'));
            });
        const submitParameters = () =>
            act(async () => {
                fireEvent.click(screen.getByText('submit parameters'));
            });

        it('does not ask a second time for a reload they already agreed to discard edits for', async () => {
            render(<Harness initialTabs={[withEdit(initialTab())]} />);

            act(() => toolbarUpdate?.('id > :minimum', 'id DESC', 200));
            await confirm();
            expect(paramsDialog()).not.toBeNull();
            expect(queries()).toHaveLength(0);

            await submitParameters();

            expect(dialog()).toBeNull();
            expect(queries()).toHaveLength(1);
            expect(JSON.stringify(queries()[0][1])).toContain('id > 3');
            expect(tab().filterClause).toBe('id > :minimum');
            expect(tab().pendingChanges).toBeUndefined();
        });

        it('applies the filter once the values are in, when nothing is unsaved', async () => {
            render(<Harness />);

            await act(async () => {
                toolbarUpdate?.('id > :minimum', 'id DESC', 200);
            });
            expect(paramsDialog()).not.toBeNull();
            // The filter is the tab's only once the run is certain.
            expect(tab().filterClause).toBe('id > 0');

            await submitParameters();

            expect(queries()).toHaveLength(1);
            expect(tab().filterClause).toBe('id > :minimum');
        });

        it('keeps the old filter and turns the toolbar back when the values are not given', async () => {
            render(<Harness />);
            const before = toolbarResetToken ?? 0;

            await act(async () => {
                toolbarUpdate?.('id > :minimum', 'id DESC', 200);
            });
            act(() => {
                fireEvent.click(screen.getByText('close parameters'));
            });

            expect(queries()).toHaveLength(0);
            expect(tab().filterClause).toBe('id > 0');
            expect(toolbarResetToken).toBe(before + 1);
        });

        it('takes the new page size once the values are in, and loads with it', async () => {
            render(<Harness initialTabs={[{...initialTab(), filterClause: 'id > :minimum'}]} />);

            await act(async () => {
                pageSizeChange?.(100);
            });
            expect(paramsDialog()).not.toBeNull();
            expect(tab().pageSize).toBe(50);

            await submitParameters();

            expect(queries()).toHaveLength(1);
            expect(JSON.stringify(queries()[0][1])).toContain('100');
            expect(tab().pageSize).toBe(100);
        });
    });

    describe('filter by cell value', () => {
        it('does not leave the grid waiting to take focus when the change is declined', async () => {
            render(<Harness initialTabs={[withEdit(initialTab())]} />);

            act(() => {
                fireEvent.click(screen.getByText('Filter by value'));
            });
            act(() => {
                fireEvent.click(screen.getByText('cancel editor.discardTableEditsTitle'));
            });
            // Some other result lands later; it is not the one they asked for.
            act(() => context.updateTab('table-1', {result: {...initialResult, rows: [[9]]}}));

            expect(mocks.gridFocus).not.toHaveBeenCalled();
        });

        it('moves focus to the grid once the filtered rows land', async () => {
            render(<Harness />);

            await act(async () => {
                fireEvent.click(screen.getByText('Filter by value'));
            });

            expect(queries()).toHaveLength(1);
            expect(mocks.gridFocus).toHaveBeenCalledTimes(1);
        });
    });

    describe('clearing the row limit', () => {
        it('loads the rows without the old cap, with or without unsaved edits', async () => {
            render(<Harness />);
            await act(async () => {
                toolbarUpdate?.('id > 5', 'id DESC', undefined);
            });
            expect(String(queries()[0][1]?.query)).not.toContain('LIMIT');
            expect(tab().limitClause).toBeUndefined();

            vi.mocked(invoke).mockClear();
            act(() => context.updateTab('table-1', {...withEdit(tab()), limitClause: 200}));
            act(() => toolbarUpdate?.('id > 6', 'id DESC', undefined));
            expect(dialog()).not.toBeNull();
            await act(async () => {
                fireEvent.click(screen.getByText('confirm editor.discardTableEditsTitle'));
            });

            expect(queries()).toHaveLength(1);
            expect(String(queries()[0][1]?.query)).not.toContain('LIMIT');
            expect(tab().limitClause).toBeUndefined();
        });

        it('still caps the rows when a limit is typed', async () => {
            render(<Harness />);
            await act(async () => {
                toolbarUpdate?.('id > 5', 'id DESC', 50);
            });
            expect(String(queries()[0][1]?.query)).toContain('LIMIT 50');
        });
    });

    it('does not ask when nothing is unsaved', async () => {
        render(<Harness />);

        await act(async () => {
            toolbarUpdate?.('id > 5', 'id DESC', 200);
        });

        expect(dialog()).toBeNull();
        expect(queries()).toHaveLength(1);
        expect(tab().filterClause).toBe('id > 5');
    });
});
