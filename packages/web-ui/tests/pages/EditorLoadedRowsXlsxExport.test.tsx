import {useState, useCallback} from 'react';
import {act, render, screen} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {Editor} from '@/pages/Editor';
import {EditorContext, type EditorContextType} from '@/contexts/EditorContext';
import {createAutoRefreshSchedule} from '@/utils/autoRefresh';
import type {Tab, QueryResult} from '@/types/editor';

const mocks = vi.hoisted(() => ({
    connectionId: 'connection-1',
    guard: vi.fn().mockResolvedValue(true),
    noop: vi.fn(),
    location: {state: null, pathname: '/editor', key: 'test'},
    settings: {resultPageSize: 100, csvIncludeHeaders: true},
    capabilities: {schemas: true, sql_dialect: 'postgresql', identifier_quote: '"'},
    t: (key: string, options?: Record<string, unknown>) =>
        key === 'toolbar.autoRefresh.failed' ? String(options?.error) : key,
    client: {
        call: vi.fn().mockResolvedValue(null),
        subscribe: vi.fn().mockResolvedValue(() => {}),
    },
    platform: {
        negotiation: {environment: 'tauri'},
        supports: (capability: string) => capability === 'chooseSaveTarget',
        chooseSaveTarget: vi.fn(),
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
vi.mock('@/components/modals/ExportProgressModal', () => ({
    ExportProgressModal: ({
        isOpen,
        status,
        errorMessage,
        onCancel,
    }: {
        isOpen: boolean;
        status: string;
        errorMessage?: string;
        onCancel?: () => void;
    }) =>
        isOpen ? (
            <div data-testid="export-modal">
                {status}: {errorMessage}
                {onCancel && <button onClick={onCancel}>cancel export</button>}
            </div>
        ) : null,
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
vi.mock('@/components/ui/DataGrid', () => ({DataGrid: () => null}));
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
    return (
        <EditorContext.Provider value={value}>
            <Editor />
        </EditorContext.Provider>
    );
}
async function exportTo(format: string, tab: Tab = consoleTab()) {
    render(<Harness initialTabs={[tab]} />);
    await act(async () => {
        screen.getByTitle('editor.export').click();
    });
    await act(async () => {
        screen.getByRole('menuitem', {name: new RegExp(`^${format}`)}).click();
    });
}
const exportToExcel = () => exportTo('Excel');

// More rows than the loaded page, so the export streams the whole query.
const pagedTab = (): Tab => ({
    ...consoleTab(),
    result: {
        ...salesResult,
        pagination: {page: 1, page_size: 2, total_rows: null, has_more: true},
    },
});

beforeEach(() => {
    mocks.client.call.mockReset();
    mocks.client.call.mockResolvedValue(null);
});

describe('Excel export of loaded rows', () => {
    it('opens the export modal with the error when the save dialog fails', async () => {
        mocks.platform.chooseSaveTarget.mockRejectedValue(new Error('dialog unavailable'));
        await exportToExcel();

        expect(mocks.client.call).not.toHaveBeenCalledWith(
            'export_rows_to_xlsx',
            expect.anything(),
        );
        expect(screen.getByTestId('export-modal')).toHaveTextContent(
            'error: Error: dialog unavailable',
        );
    });

    it('opens nothing when the save dialog is cancelled', async () => {
        mocks.platform.chooseSaveTarget.mockResolvedValue(null);
        await exportToExcel();

        expect(screen.queryByTestId('export-modal')).not.toBeInTheDocument();
    });
});

describe('Streaming export of all rows', () => {
    it('opens the export modal with the error when the save dialog fails', async () => {
        mocks.platform.chooseSaveTarget.mockRejectedValue(new Error('dialog unavailable'));
        await exportTo('CSV', pagedTab());

        expect(mocks.client.call).not.toHaveBeenCalledWith(
            'export_query_to_file',
            expect.anything(),
            expect.anything(),
        );
        expect(screen.getByTestId('export-modal')).toHaveTextContent(
            'error: Error: dialog unavailable',
        );
    });

    it('opens nothing when the save dialog is cancelled', async () => {
        mocks.platform.chooseSaveTarget.mockResolvedValue(null);
        await exportTo('CSV', pagedTab());

        expect(screen.queryByTestId('export-modal')).not.toBeInTheDocument();
    });

    it('keeps the modal closed when the user cancels a running export', async () => {
        let failExport: (error: Error) => void = () => {};
        mocks.platform.chooseSaveTarget.mockResolvedValue({reference: 'sales.csv'});
        mocks.client.call.mockImplementation((method: string) =>
            method === 'export_query_to_file'
                ? new Promise((_, reject) => {
                      failExport = reject;
                  })
                : Promise.resolve(null),
        );
        await exportTo('CSV', pagedTab());
        expect(screen.getByTestId('export-modal')).toHaveTextContent('exporting');

        await act(async () => {
            screen.getByText('cancel export').click();
        });
        await act(async () => {
            failExport(new Error('Export cancelled'));
        });

        expect(screen.queryByTestId('export-modal')).not.toBeInTheDocument();
    });
});
