import {useState, useCallback} from 'react';
import {act, render, screen} from '@testing-library/react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {Editor} from '@/pages/Editor';
import {EditorContext, type EditorContextType} from '@/contexts/EditorContext';
import {createAutoRefreshSchedule} from '@/utils/autoRefresh';
import type {Tab, QueryResult} from '@/types/editor';

const mocks = vi.hoisted(() => ({
    connectionId: 'connection-1',
    driver: 'postgres',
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
        downloadFile: vi.fn().mockResolvedValue(true),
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
    }),
}));
vi.mock('@/hooks/useDrivers', () => ({
    useDrivers: () => ({allDrivers: [{id: 'mysql', is_builtin: true}]}),
}));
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
        warningMessage,
        onCancel,
    }: {
        isOpen: boolean;
        status: string;
        errorMessage?: string;
        warningMessage?: string;
        onCancel?: () => void;
    }) =>
        isOpen ? (
            <div data-testid="export-modal">
                {status}: {errorMessage} {warningMessage}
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

// The mounted harness's `updateTab`, so a test can put the next result in a tab.
let updateHarnessTab: EditorContextType['updateTab'] = () => {};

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
    updateHarnessTab = updateTab;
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

// A statement the driver could not page, cut at the page size: `truncated`
// with no `pagination`. Running it again is the only way to get the rest, and
// it is not always a read.
const cappedWriteTab = (): Tab => ({
    ...consoleTab(),
    query: 'UPDATE sales SET revenue = revenue + 1 RETURNING region, revenue',
    result: {
        columns: ['region', 'revenue'],
        rows: [
            ['North', 101],
            ['South', 201],
        ],
        affected_rows: 0,
        truncated: true,
    },
});
async function openExportMenu(tab: Tab) {
    render(<Harness initialTabs={[tab]} />);
    await act(async () => {
        screen.getByTitle('editor.export').click();
    });
}
const scopeRadio = (scope: 'All' | 'Loaded') =>
    screen.getByRole('menuitemradio', {name: `editor.exportScope${scope}`});
async function clickFormat(format: string) {
    await act(async () => {
        screen.getByRole('menuitem', {name: new RegExp(`^${format}`)}).click();
    });
}
const streamedQueries = () =>
    mocks.client.call.mock.calls
        .filter(([method]) => method === 'export_query_to_file')
        .map(([, args]) => (args as {query: string}).query);
const writtenFiles = () =>
    mocks.platform.downloadFile.mock.calls.map(([file]) =>
        new TextDecoder().decode((file as {contents: Uint8Array}).contents),
    );

describe('Export scope the menu starts on', () => {
    beforeEach(() => {
        mocks.platform.chooseSaveTarget.mockReset();
        mocks.platform.chooseSaveTarget.mockResolvedValue({reference: 'result.csv'});
        mocks.platform.downloadFile.mockClear();
    });

    it('writes the loaded rows of a result cut without paging and runs nothing again', async () => {
        await exportTo('CSV', cappedWriteTab());

        expect(streamedQueries()).toEqual([]);
        expect(writtenFiles()).toEqual(['region,revenue\nNorth,101\nSouth,201\n']);
    });

    it('shows Current results as the scope of a result cut without paging', async () => {
        await openExportMenu(cappedWriteTab());

        expect(scopeRadio('Loaded')).toBeChecked();
        expect(scopeRadio('All')).not.toBeChecked();
    });

    it('shows All rows as the scope of a paged result', async () => {
        await openExportMenu(pagedTab());

        expect(scopeRadio('All')).toBeChecked();
        expect(scopeRadio('Loaded')).not.toBeChecked();
    });

    it('streams a result cut without paging once All rows is picked', async () => {
        await openExportMenu(cappedWriteTab());
        await act(async () => {
            scopeRadio('All').click();
        });
        await clickFormat('CSV');

        expect(streamedQueries()).toEqual([
            'UPDATE sales SET revenue = revenue + 1 RETURNING region, revenue',
        ]);
        expect(writtenFiles()).toEqual([]);
    });

    it('streams a paged SELECT with the scope left as the menu opens', async () => {
        await exportTo('CSV', pagedTab());

        expect(streamedQueries()).toEqual(['SELECT region, revenue FROM sales']);
        expect(writtenFiles()).toEqual([]);
    });
});

// Another result takes the tab, as when its next statement finishes.
async function showNextResult(next: Pick<Tab, 'query' | 'result'>) {
    await act(async () => {
        updateHarnessTab('console-1', next);
    });
}

describe('A picked export scope', () => {
    beforeEach(() => {
        mocks.platform.chooseSaveTarget.mockReset();
        mocks.platform.chooseSaveTarget.mockResolvedValue({reference: 'result.csv'});
        mocks.platform.downloadFile.mockClear();
    });

    it('stays with its result when the tab shows the next one', async () => {
        await openExportMenu(pagedTab());
        await act(async () => {
            scopeRadio('Loaded').click();
        });
        expect(scopeRadio('Loaded')).toBeChecked();

        await showNextResult({
            query: 'SELECT region, revenue FROM sales WHERE revenue > 150',
            result: {...pagedTab().result!, rows: [['South', 200]]},
        });

        expect(scopeRadio('All')).toBeChecked();
        await clickFormat('CSV');
        expect(streamedQueries()).toEqual([
            'SELECT region, revenue FROM sales WHERE revenue > 150',
        ]);
        expect(writtenFiles()).toEqual([]);
    });

    it('does not carry All rows to a later result cut without paging', async () => {
        const cappedRead: Tab = {
            ...cappedWriteTab(),
            query: 'WITH s AS (SELECT * FROM sales) SELECT region, revenue FROM s',
        };
        await openExportMenu(cappedRead);
        await act(async () => {
            scopeRadio('All').click();
        });
        expect(scopeRadio('All')).toBeChecked();

        const write = cappedWriteTab();
        await showNextResult({query: write.query, result: write.result});

        expect(scopeRadio('Loaded')).toBeChecked();
        await clickFormat('CSV');
        expect(streamedQueries()).toEqual([]);
        expect(writtenFiles()).toEqual(['region,revenue\nNorth,101\nSouth,201\n']);
    });

    it('is kept while its result stays on screen', async () => {
        await openExportMenu(cappedWriteTab());
        await act(async () => {
            scopeRadio('All').click();
        });

        // The tab changes around the same result.
        await act(async () => {
            updateHarnessTab('console-1', {title: 'renamed'});
        });

        expect(scopeRadio('All')).toBeChecked();
    });
});

// The grid holds the first 3 of 30,000 bytes.
const previewedBlob = 'BLOB:30000:application/octet-stream:AAEC';
const blobTab = (result: Partial<QueryResult> = {}): Tab => ({
    ...consoleTab(),
    query: 'SELECT id, data FROM files',
    result: {
        ...salesResult,
        columns: ['id', 'data'],
        rows: [[1, previewedBlob]],
        ...result,
    },
});

describe('Loaded rows with binary values cut to a preview', () => {
    const warning = 'editor.exportShortenedBlobsWarning';

    beforeEach(() => {
        mocks.driver = 'mysql';
        mocks.platform.chooseSaveTarget.mockReset();
        mocks.platform.chooseSaveTarget.mockResolvedValue({reference: 'result.csv'});
        mocks.platform.downloadFile.mockClear();
    });
    afterEach(() => {
        mocks.driver = 'postgres';
    });

    const entryTab = (snapshot?: QueryResult): Tab => {
        const tab = blobTab();
        const entry = {
            id: 'entry-1',
            queryIndex: 0,
            query: 'SELECT id, data FROM files',
            result: tab.result,
            snapshot,
            error: '',
            executionTime: 3,
            page: 1,
            activeTable: 'files',
            pkColumns: ['id'],
        };
        return {
            ...tab,
            query: 'SELECT id, data FROM files; DELETE FROM files',
            results: [entry],
            activeResultId: entry.id,
        };
    };

    it.each(['CSV', 'JSON', 'NDJSON'])('streams a complete result for %s', async (format) => {
        await exportTo(format, entryTab());

        expect(streamedQueries()).toEqual(['SELECT id, data FROM files']);
        expect(writtenFiles()).toEqual([]);
        expect(screen.getByTestId('export-modal')).not.toHaveTextContent(warning);
    });

    it('writes the grid when every value is whole', async () => {
        const whole = 'BLOB:3:application/octet-stream:AAEC';
        await exportTo('CSV', blobTab({rows: [[1, whole]]}));

        expect(streamedQueries()).toEqual([]);
        expect(writtenFiles()).toEqual([`id,data\n1,${whole}\n`]);
        expect(screen.getByTestId('export-modal')).not.toHaveTextContent(warning);
    });

    it('streams a complete table tab', async () => {
        await exportTo('CSV', {...blobTab(), type: 'table', activeTable: 'files'});

        expect(streamedQueries()).toHaveLength(1);
        expect(streamedQueries()[0]).toContain('files');
    });

    it('never runs the editor buffer when the shown statement is unknown', async () => {
        // As after a visit to the settings: the result is kept, the last run isn't.
        await exportTo('CSV', {
            ...blobTab(),
            query: 'SELECT id, data FROM files; DELETE FROM files',
        });

        expect(streamedQueries()).toEqual([]);
        expect(writtenFiles()).toEqual([`id,data\n1,${previewedBlob}\n`]);
        expect(screen.getByTestId('export-modal')).toHaveTextContent(warning);
    });

    it('writes the captured rows of a batch snapshot', async () => {
        await exportTo('CSV', entryTab(blobTab().result!));

        expect(streamedQueries()).toEqual([]);
        expect(writtenFiles()).toEqual([`id,data\n1,${previewedBlob}\n`]);
        expect(screen.getByTestId('export-modal')).toHaveTextContent(warning);
    });

    it('warns instead of running a statement again that may write', async () => {
        await exportTo('CSV', blobTab({pagination: undefined}));

        expect(streamedQueries()).toEqual([]);
        expect(writtenFiles()).toEqual([`id,data\n1,${previewedBlob}\n`]);
        expect(screen.getByTestId('export-modal')).toHaveTextContent(warning);
    });

    it('warns when only the current results were asked for', async () => {
        await openExportMenu(blobTab({pagination: pagedTab().result!.pagination}));
        await act(async () => {
            scopeRadio('Loaded').click();
        });
        await clickFormat('CSV');

        expect(streamedQueries()).toEqual([]);
        expect(screen.getByTestId('export-modal')).toHaveTextContent(
            `editor.exportLoadedRowsWarningUnknownTotal ${warning}`,
        );
    });

    it('warns for a plugin, whose streamed values are cut too', async () => {
        mocks.driver = 'postgres';
        await exportTo('CSV', blobTab());

        expect(streamedQueries()).toEqual([]);
        expect(screen.getByTestId('export-modal')).toHaveTextContent(warning);
    });
});
