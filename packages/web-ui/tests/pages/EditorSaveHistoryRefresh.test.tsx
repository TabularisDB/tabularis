import {useCallback, useLayoutEffect, useRef, useState, useImperativeHandle, type Ref} from 'react';
import {act, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {invoke} from '@tauri-apps/api/core';
import {Editor} from '@/pages/Editor';
import {EditorContext, type EditorContextType} from '@/contexts/EditorContext';
import {createAutoRefreshSchedule, type AutoRefreshSchedule} from '@/utils/autoRefresh';
import type {Tab, QueryResult} from '@/types/editor';
import type {RestorePlan, SaveRecord} from '@/types/saveHistory';
import type {DataGridCommandTarget} from '@/components/ui/DataGrid';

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
    QuerySelectionModal: () => null,
}));
vi.mock('@/components/modals/ConfirmModal', () => ({ConfirmModal: () => null}));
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
    }: {
        ref: Ref<DataGridCommandTarget>;
        data: unknown[][];
        onEditingChange?: (editing: boolean) => void;
        onCopyAllRows?: () => void;
    }) {
        const [editing, setEditing] = useState(false);
        useImperativeHandle(
            ref,
            () => ({isEditing: () => editing, getResultCommands: () => ({})}),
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
                <button onClick={() => setEditing(!editing)}>Toggle editing</button>
            </div>
        );
    },
}));

const result: QueryResult = {
    columns: ['id', 'status'],
    rows: [[7, 'closed']],
    affected_rows: 0,
};
const record: SaveRecord = {
    id: 'rec-1',
    savedAt: '2026-11-18T10:00:00Z',
    database: null,
    schema: 'public',
    table: 'orders',
    key: {id: 7},
    columns: [
        {
            name: 'status',
            dataType: 'text',
            pre: {kind: 'text', value: 'open'},
            post: {kind: 'text', value: 'closed'},
        },
    ],
    restorable: true,
    nonRestorableReason: null,
    restoredAt: null,
};
const plan = (status: RestorePlan['status']): RestorePlan => ({
    recordId: 'rec-1',
    status,
    reason: null,
    columns: [
        {
            name: 'status',
            dataType: 'text',
            expected: {kind: 'text', value: 'closed'},
            current: {kind: 'text', value: 'closed'},
            restoreTo: {kind: 'text', value: 'open'},
            conflict: false,
        },
    ],
});
// A query tab showing the rows of one table: a refresh with no statement of
// its own re-runs whatever the tab ran last.
const queryTab = (): Tab => ({
    id: 'query-1',
    connectionId: 'connection-1',
    title: 'orders',
    type: 'console',
    query: 'SELECT * FROM orders',
    activeTable: 'orders',
    schema: 'public',
    page: 1,
    pageSize: 100,
    pkColumns: ['id'],
    result,
    error: '',
    executionTime: 1,
    isEditorOpen: false,
});
let context: EditorContextType;
function Harness() {
    const [tabs, setTabs] = useState([queryTab()]);
    const [activeTabId, setActiveTabId] = useState('query-1');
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
    const promise = new Promise<T>((res) => {
        resolve = res;
    });
    return {promise, resolve};
}
const executed = () =>
    vi.mocked(invoke).mock.calls.filter(([command]) => command === 'execute_query');

// Opens the history, starts a restore and closes the history while it is pending.
// `beforeOpen` runs once the tab is mounted, before the history is opened.
async function startRestoreAndCloseHistory(beforeOpen?: () => Promise<void> | void) {
    const apply = deferred<RestorePlan>();
    vi.mocked(invoke).mockImplementation((command) => {
        switch (command) {
            case 'get_save_history_status':
                return Promise.resolve({supported: true, enabled: true});
            case 'list_save_history':
                return Promise.resolve([record]);
            case 'plan_save_restore':
                return Promise.resolve(plan('ready'));
            case 'apply_save_restore':
                return apply.promise;
            case 'execute_query':
                return Promise.resolve({...result, rows: [[7, 'open']]});
            default:
                return Promise.resolve([]);
        }
    });
    render(<Harness />);
    await beforeOpen?.();
    fireEvent.click(await screen.findByRole('button', {name: 'saveHistory.openAction'}));
    fireEvent.click(await screen.findByText(/id = 7/));
    await screen.findByText('saveHistory.status.ready');
    fireEvent.click(screen.getByRole('button', {name: 'saveHistory.actions.restore'}));
    await waitFor(() =>
        expect(vi.mocked(invoke).mock.calls.some(([c]) => c === 'apply_save_restore')).toBe(true),
    );
    fireEvent.click(screen.getAllByRole('button', {name: 'saveHistory.close'})[0]);
    return apply;
}

describe('refreshing the grid after a restore that finishes later', () => {
    beforeEach(() => {
        mocks.connectionId = 'connection-1';
        mocks.noop.mockClear();
        mocks.guard.mockResolvedValue(true);
        vi.mocked(invoke).mockReset();
    });

    // Runs the tab's own statement so the tab records what produced its result.
    const runTabStatement = async () => {
        fireEvent.click(await screen.findByRole('button', {name: /Ctrl\+Enter/}));
        await waitFor(() => expect(executed()).toHaveLength(1));
        vi.mocked(invoke).mockClear();
    };

    it('reloads the tab when it still shows the read the history was opened from', async () => {
        const apply = await startRestoreAndCloseHistory(runTabStatement);
        await act(async () => apply.resolve(plan('restored')));
        await waitFor(() => expect(executed()).toHaveLength(1));
        expect(String(executed()[0][1]?.query)).toContain('orders');
    });

    it('does not fall back to the editor buffer when no read was run for the result', async () => {
        const apply = await startRestoreAndCloseHistory(() =>
            act(() =>
                context.updateTab('query-1', {
                    query: 'DELETE FROM audit_log',
                }),
            ),
        );
        await act(async () => apply.resolve(plan('restored')));
        await act(async () => {
            await Promise.resolve();
        });
        expect(executed()).toHaveLength(0);
    });

    it('does not run a statement the user ran after opening the history', async () => {
        const apply = await startRestoreAndCloseHistory();
        // Another statement now owns the tab's result and editor text.
        act(() =>
            context.updateTab('query-1', {
                query: 'DELETE FROM audit_log',
                result: {...result, rows: [], affected_rows: 12},
            }),
        );
        await act(async () => apply.resolve(plan('restored')));
        await act(async () => {
            await Promise.resolve();
        });
        expect(executed()).toHaveLength(0);
    });
});
