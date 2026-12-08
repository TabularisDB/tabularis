import {useCallback, useLayoutEffect, useRef, useState, useImperativeHandle, type Ref} from 'react';
import {act, fireEvent, render, screen} from '@testing-library/react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {invoke} from '@tauri-apps/api/core';
import {Editor} from '@/pages/Editor';
import {EditorContext, type EditorContextType} from '@/contexts/EditorContext';
import {createAutoRefreshSchedule, type AutoRefreshSchedule} from '@/utils/autoRefresh';
import type {Tab, QueryResult} from '@/types/editor';
import type {DataGridCommandTarget} from '@/components/ui/DataGrid';

// Issue #1793: filter, sort, paging and refresh reloaded a table tab and
// dropped its pending grid edits without a prompt.

const mocks = vi.hoisted(() => ({
    connectionId: 'connection-1',
    guard: vi.fn().mockResolvedValue(true),
    noop: vi.fn(),
    location: {state: null, pathname: '/editor', key: 'test'},
    settings: {resultPageSize: 100, csvIncludeHeaders: true},
    capabilities: {schemas: true, sql_dialect: 'postgresql', identifier_quote: '"'},
    t: (key: string) => key,
    notify: vi.fn().mockResolvedValue(undefined),
    toolbarMounts: 0,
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
// A key of `shortcut:<action>` matches that shortcut.
vi.mock('@/hooks/useKeybindings', () => ({
    useKeybindings: () => ({
        matchesShortcut: (event: KeyboardEvent, action: string) =>
            event.key === `shortcut:${action}`,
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
        message,
        confirmLabel,
        onConfirm,
        onClose,
    }: {
        isOpen: boolean;
        title: string;
        message: string;
        confirmLabel?: string;
        onConfirm: () => void;
        onClose: () => void;
    }) =>
        isOpen ? (
            <div role="dialog" aria-label={title}>
                <p>{message}</p>
                <button onClick={onConfirm}>{confirmLabel}</button>
                <button onClick={onClose}>Cancel</button>
            </div>
        ) : null,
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
vi.mock('@/components/ui/SqlEditorWrapper', () => ({SqlEditorWrapper: () => null}));
// Like the real toolbar, the mock keeps the typed filter as a draft and sends
// it through `onUpdate`. It shows the draft, so a test can see what the
// toolbar shows after a cancelled reload.
vi.mock('@/components/ui/TableToolbar', () => ({
    TableToolbar: ({
        initialFilter,
        initialSort,
        initialLimit,
        onUpdate,
    }: {
        initialFilter?: string;
        initialSort?: string;
        initialLimit?: number;
        onUpdate: (filter: string, sort: string, limit: number | undefined) => void;
    }) => {
        const [draft, setDraft] = useState(initialFilter ?? '');
        useLayoutEffect(() => {
            mocks.toolbarMounts += 1;
        }, []);
        return (
            <div>
                <span data-testid="toolbar-filter">{draft}</span>
                <button
                    onClick={() => {
                        setDraft('id > 5');
                        onUpdate('id > 5', initialSort ?? '', initialLimit);
                    }}
                >
                    Apply filter
                </button>
            </div>
        );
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
        onSort,
    }: {
        ref: Ref<DataGridCommandTarget>;
        data: unknown[][];
        onSort?: (column: string) => void;
    }) {
        useImperativeHandle(ref, () => ({isEditing: () => false, getResultCommands: () => ({})}));
        return (
            <div data-testid="grid">
                <span>{JSON.stringify(data)}</span>
                <button onClick={() => onSort?.('name')}>Sort by name</button>
            </div>
        );
    },
}));

const DIALOG_TITLE = 'editor.discardPendingEditsTitle';
const PENDING_CHANGES = {'1': {pkOriginalValue: 1, changes: {id: 7}}};
const initialResult: QueryResult = {
    columns: ['id'],
    rows: [[1]],
    affected_rows: 0,
    pagination: {page: 2, page_size: 50, total_rows: null, has_more: true},
};
const initialTab = (pending: boolean): Tab => ({
    id: 'table-1',
    connectionId: 'connection-1',
    title: 'jobs',
    type: 'table',
    query: 'SELECT * FROM "jobs"',
    activeTable: 'jobs',
    schema: 'private',
    page: 2,
    pageSize: 50,
    filterClause: 'id > 0',
    sortClause: 'id DESC',
    pkColumns: ['id'],
    result: initialResult,
    error: '',
    executionTime: 1,
    isEditorOpen: false,
    autoRefreshIntervalMs: 0,
    pendingChanges: pending ? PENDING_CHANGES : undefined,
});

let context: EditorContextType;
function Harness({tab}: {tab: Tab}) {
    const [tabs, setTabs] = useState([tab]);
    const [activeTabId, setActiveTabId] = useState(tab.id);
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
            tabs.map((current) =>
                current.id === id
                    ? {
                          ...current,
                          ...(typeof partial === 'function' ? partial(current) : partial),
                      }
                    : current,
            ),
        );
    }, []);
    const value = {
        tabs,
        activeTabId,
        activeTab: tabs.find((current) => current.id === activeTabId) ?? null,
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

const flush = () =>
    act(async () => {
        await vi.advanceTimersByTimeAsync(0);
    });
const queries = () =>
    vi.mocked(invoke).mock.calls.filter(([command]) => command === 'execute_query');
const lastQuery = () => queries().at(-1)?.[1] as {query: string; page: number} | undefined;
const dialog = () => screen.queryByRole('dialog', {name: DIALOG_TITLE});
const pressShortcut = (action: string) =>
    act(() => {
        fireEvent.keyDown(window, {key: `shortcut:${action}`});
    });

// Each reload path: how to start it, and what the reload sends when it runs.
const reloads: {
    name: string;
    start: () => void | Promise<void>;
    expectQuery: (sent: {query: string; page: number}) => void;
}[] = [
    {
        name: 'a filter from the toolbar',
        start: () => fireEvent.click(screen.getByText('Apply filter')),
        expectQuery: (sent) => {
            expect(sent.query).toContain('id > 5');
            expect(sent.page).toBe(1);
        },
    },
    {
        name: 'a sort from the grid header',
        start: () => fireEvent.click(screen.getByText('Sort by name')),
        expectQuery: (sent) => {
            expect(sent.query).toContain('ORDER BY name ASC');
            expect(sent.page).toBe(1);
        },
    },
    {
        name: 'the next page button',
        start: () => fireEvent.click(screen.getByRole('button', {name: 'pagination.nextPage'})),
        expectQuery: (sent) => expect(sent.page).toBe(3),
    },
    {
        name: 'the previous page shortcut',
        start: () => pressShortcut('prev_page'),
        expectQuery: (sent) => expect(sent.page).toBe(1),
    },
    {
        name: 'the refresh_table shortcut',
        start: () => pressShortcut('refresh_table'),
        expectQuery: (sent) => {
            expect(sent.query).toContain('id > 0');
            expect(sent.page).toBe(2);
        },
    },
];

describe('reloading a table tab with pending grid edits (#1793)', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        mocks.toolbarMounts = 0;
        vi.mocked(invoke).mockReset();
        vi.mocked(invoke).mockImplementation((command) =>
            command === 'execute_query'
                ? Promise.resolve({...initialResult, rows: [[2]]})
                : Promise.resolve([]),
        );
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    describe.each(reloads)('$name', ({start, expectQuery}) => {
        it('asks first and keeps the edits, data and state when the user cancels', async () => {
            render(<Harness tab={initialTab(true)} />);
            await flush();
            const mountsBefore = mocks.toolbarMounts;

            await act(async () => {
                await start();
            });
            await flush();

            expect(dialog()).not.toBeNull();
            expect(screen.getByText('editor.discardPendingEditsMessage')).toBeTruthy();
            expect(queries()).toHaveLength(0);
            expect(context.activeTab?.pendingChanges).toEqual(PENDING_CHANGES);

            fireEvent.click(screen.getByText('Cancel'));
            await flush();

            expect(dialog()).toBeNull();
            expect(queries()).toHaveLength(0);
            expect(context.activeTab).toMatchObject({
                pendingChanges: PENDING_CHANGES,
                filterClause: 'id > 0',
                sortClause: 'id DESC',
                page: 2,
                result: initialResult,
            });
            // The toolbar drops the rejected draft and shows the loaded filter.
            expect(screen.getByTestId('toolbar-filter').textContent).toBe('id > 0');
            expect(mocks.toolbarMounts).toBe(mountsBefore + 1);
            expect(screen.getByTestId('grid').textContent).toContain('[[1]]');
        });

        it('reloads and discards the edits when the user confirms', async () => {
            render(<Harness tab={initialTab(true)} />);
            await flush();

            await act(async () => {
                await start();
            });
            await flush();
            expect(queries()).toHaveLength(0);

            fireEvent.click(screen.getByText('editor.discardPendingEditsConfirm'));
            await flush();

            expect(dialog()).toBeNull();
            expect(queries()).toHaveLength(1);
            expectQuery(lastQuery()!);
            expect(context.activeTab?.pendingChanges).toBeUndefined();
            expect(screen.getByTestId('grid').textContent).toContain('[[2]]');
        });

        it('reloads at once without a prompt when there are no pending edits', async () => {
            render(<Harness tab={initialTab(false)} />);
            await flush();

            await act(async () => {
                await start();
            });
            await flush();

            expect(dialog()).toBeNull();
            expect(queries()).toHaveLength(1);
            expectQuery(lastQuery()!);
        });
    });

    it('applies the filter to the tab only after the user confirms', async () => {
        render(<Harness tab={initialTab(true)} />);
        await flush();

        fireEvent.click(screen.getByText('Apply filter'));
        await flush();
        expect(context.activeTab?.filterClause).toBe('id > 0');

        fireEvent.click(screen.getByText('editor.discardPendingEditsConfirm'));
        await flush();
        expect(context.activeTab?.filterClause).toBe('id > 5');
    });

    it('asks before a page size change and keeps the page size on cancel', async () => {
        render(<Harness tab={initialTab(true)} />);
        await flush();

        fireEvent.click(screen.getByRole('button', {name: 'pagination.pageSize'}));
        await flush();
        fireEvent.click(screen.getByText('200'));
        await flush();

        expect(dialog()).not.toBeNull();
        fireEvent.click(screen.getByText('Cancel'));
        await flush();
        expect(queries()).toHaveLength(0);
        expect(context.activeTab?.pageSize).toBe(50);
    });

    it('changes the page size and discards the edits after the user confirms', async () => {
        render(<Harness tab={initialTab(true)} />);
        await flush();

        fireEvent.click(screen.getByRole('button', {name: 'pagination.pageSize'}));
        await flush();
        fireEvent.click(screen.getByText('200'));
        await flush();
        fireEvent.click(screen.getByText('editor.discardPendingEditsConfirm'));
        await flush();

        expect(queries()).toHaveLength(1);
        expect(lastQuery()).toMatchObject({limit: 200});
        expect(context.activeTab?.pageSize).toBe(200);
        expect(context.activeTab?.pendingChanges).toBeUndefined();
    });
});
