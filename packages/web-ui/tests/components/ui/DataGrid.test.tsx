import {act, render, fireEvent, screen, waitFor} from '@testing-library/react';
import {invoke} from '@tauri-apps/api/core';
import {openUrl} from '@tauri-apps/plugin-opener';
import {createRef, useState, type ComponentProps} from 'react';
import {vi} from 'vitest';
import {DataGrid, type DataGridCommandTarget} from '@/components/ui/DataGrid';
import {buildPkMap, serializePkKey, USE_DEFAULT_SENTINEL} from '@/utils/dataGrid';
import {KeybindingsContext} from '@/contexts/KeybindingsContext';

vi.mock('lucide-react', async (importOriginal) => await importOriginal());
vi.mock('@/components/ui/CellCodeEditor', () => ({
    CellCodeEditor: ({value, onChange}: {value: string; onChange: (value: string) => void}) => (
        <textarea
            aria-label="Expanded value"
            value={value}
            onChange={(event) => onChange(event.target.value)}
        />
    ),
}));

function trackStringifyCalls() {
    const calls: {value: unknown; stack: string}[] = [];
    const originalStringify = JSON.stringify;
    const spy = vi.spyOn(JSON, 'stringify').mockImplementation((...args) => {
        calls.push({value: args[0], stack: new Error().stack ?? ''});
        return originalStringify.apply(JSON, args);
    });
    return {calls, restore: () => spy.mockRestore()};
}

vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => databaseMock(),
}));

vi.mock('@/hooks/useAlert', () => ({
    useAlert: () => ({showAlert: vi.fn()}),
}));

vi.mock('@/hooks/useTabularisClient', () => ({
    useTabularisClient: () => ({call: vi.fn()}),
}));

vi.mock('@/hooks/usePlatformCapabilities', () => ({
    usePlatformCapabilities: () => ({
        openExternalUrl: openUrl,
        writeClipboardHtml: writeHtmlMock,
        downloadFile: downloadFileMock,
        readClipboard: readClipboardMock,
    }),
}));

const {
    openJsonViewerMock,
    showToastMock,
    openRowEditorMock,
    translationMock,
    scrollToIndexMock,
    scrollToOffsetMock,
    virtualizerOptionsMock,
    virtualizerMeasureMock,
    virtualizerRenderControl,
    sidebarState,
    writeHtmlMock,
    downloadFileMock,
    readClipboardMock,
    databaseMock,
} = vi.hoisted(() => ({
    openJsonViewerMock: vi.fn(),
    showToastMock: vi.fn(),
    openRowEditorMock: vi.fn(),
    translationMock: vi.fn((key: string) => key),
    scrollToIndexMock: vi.fn(),
    scrollToOffsetMock: vi.fn(),
    // Records the options each useVirtualizer call received.
    virtualizerOptionsMock: vi.fn(),
    virtualizerMeasureMock: vi.fn(),
    // Lets a single test simulate the virtualizer's first, unmeasured commit,
    // where it has no virtual items yet.
    virtualizerRenderControl: {forceEmpty: false},
    sidebarState: {isOpen: false, activePanel: null as string | null},
    writeHtmlMock: vi.fn(),
    downloadFileMock: vi.fn(),
    readClipboardMock: vi.fn().mockResolvedValue(null),
    databaseMock: vi.fn((): Record<string, unknown> => ({
        activeSchema: null,
        connections: [],
        getConnectionData: vi.fn(),
    })),
}));

vi.mock('@/platform/secondaryWindowSessions', () => ({
    getJsonViewerSessionHost: () => ({open: openJsonViewerMock}),
}));

vi.mock('@/hooks/useToast', () => ({
    useToast: () => ({showToast: showToastMock}),
}));

vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: translationMock,
        i18n: {
            language: 'en',
            changeLanguage: vi.fn(),
        },
    }),
    initReactI18next: {
        type: '3rdParty',
        init: vi.fn(),
    },
}));

// Settings read by the grid; a test may set a field and must reset it.
const {settingsState} = vi.hoisted(() => ({
    settingsState: {} as {
        nullDisplay?: 'default' | 'parenthesized' | 'emptySet' | 'empty';
        resultZebraStripes?: boolean;
        resultGridDensity?: string;
    },
}));

vi.mock('@/hooks/useSettings', () => ({
    useSettings: () => ({settings: settingsState}),
}));

vi.mock('@/hooks/useRightSidebar', () => ({
    useRightSidebar: () => ({
        ...sidebarState,
        rowEditorData: null,
        isPinned: false,
        openRowEditor: openRowEditorMock,
        updateRowEditorData: vi.fn(),
        close: vi.fn(),
        toggle: vi.fn(),
        setActivePanel: vi.fn(),
        togglePin: vi.fn(),
        onChangeRef: {current: null},
    }),
}));

vi.mock('@tauri-apps/api/event', () => ({
    listen: vi.fn().mockResolvedValue(vi.fn()),
}));

// JSDOM has no layout, so the real virtualizer renders zero rows. Mock it to
// render every row — tests here assert behavior, not virtualization. Unless
// virtualizerRenderControl.forceEmpty is set, which simulates the real
// virtualizer's first, unmeasured commit (no virtual items yet).
vi.mock('@tanstack/react-virtual', () => ({
    useVirtualizer: (options: {count: number; getScrollElement: () => HTMLElement | null}) => {
        virtualizerOptionsMock(options);
        const {count, getScrollElement} = options;
        const items = virtualizerRenderControl.forceEmpty
            ? []
            : Array.from({length: count}, (_, index) => ({
                  index,
                  key: index,
                  start: index * 35,
                  end: (index + 1) * 35,
                  size: 35,
              }));
        return {
            getVirtualItems: () => items,
            getTotalSize: () => count * 35,
            scrollToIndex: scrollToIndexMock,
            measure: virtualizerMeasureMock,
            // The real virtualizer applies the offset to the scroll element
            // itself, and — like a real, unmeasured browser viewport — clamps it
            // to 0 when nothing has rendered yet.
            scrollToOffset: (offset: number) => {
                scrollToOffsetMock(offset);
                const el = getScrollElement();
                if (el) el.scrollTop = items.length > 0 ? offset : 0;
            },
        };
    },
}));

class ResizeObserverMock {
    observe() {}
    unobserve() {}
    disconnect() {}
}

vi.stubGlobal('ResizeObserver', ResizeObserverMock);

describe('DataGrid Boolean checkboxes (#1499)', () => {
    it('shows native Boolean results without metadata but keeps explicitly typed text unchanged', () => {
        const {rerender} = render(
            <DataGrid
                columns={['value']}
                data={[[true]]}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                readonly
            />,
        );
        expect(screen.getByRole('checkbox', {name: 'value'})).toBeChecked();
        rerender(
            <DataGrid
                columns={['value']}
                data={[[true]]}
                columnMetadata={[
                    {
                        name: 'value',
                        data_type: 'text',
                        is_pk: false,
                        is_nullable: false,
                        is_auto_increment: false,
                    },
                ]}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                readonly
            />,
        );
        expect(screen.queryByRole('checkbox', {name: 'value'})).toBeNull();
        expect(screen.getByText('true')).toBeInTheDocument();
    });
    const metadata = [
        {
            name: 'id',
            data_type: 'integer',
            is_pk: true,
            is_nullable: false,
            is_auto_increment: false,
        },
        {
            name: 'enabled',
            data_type: 'boolean',
            is_pk: false,
            is_nullable: true,
            is_auto_increment: false,
        },
    ];
    const renderBooleanGrid = (props: Partial<ComponentProps<typeof DataGrid>> = {}) =>
        render(
            <DataGrid
                columns={['id', 'enabled']}
                data={[[1, true]]}
                columnMetadata={metadata}
                tableName="flags"
                pkColumns={['id']}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                {...props}
            />,
        );

    it.each([false, true])('stages a toggle in transposed=%s', async (transposed) => {
        const onPendingChange = vi.fn();
        renderBooleanGrid({transposed, onPendingChange});
        fireEvent.click(screen.getByRole('checkbox', {name: 'enabled'}));
        await waitFor(() =>
            expect(onPendingChange).toHaveBeenCalledExactlyOnceWith({id: 1}, 'enabled', false),
        );
    });

    it('does not stage a change when the Boolean value text is clicked', () => {
        const onPendingChange = vi.fn();
        renderBooleanGrid({onPendingChange});
        expect(screen.getByRole('checkbox', {name: 'enabled'})).toHaveAttribute('tabindex', '-1');
        fireEvent.click(screen.getByText('true'));
        expect(onPendingChange).not.toHaveBeenCalled();
    });

    it('removes a pending change when toggled back to the stored value', async () => {
        const onPendingChange = vi.fn();
        renderBooleanGrid({
            onPendingChange,
            pendingChanges: {
                [serializePkKey({id: 1})]: {pkOriginalValue: {id: 1}, changes: {enabled: false}},
            },
        });
        fireEvent.click(screen.getByRole('checkbox', {name: 'enabled'}));
        await waitFor(() =>
            expect(onPendingChange).toHaveBeenCalledExactlyOnceWith({id: 1}, 'enabled', undefined),
        );
    });

    it('cycles nullable false to NULL', async () => {
        const onPendingChange = vi.fn();
        renderBooleanGrid({data: [[1, false]], nullableColumns: ['enabled'], onPendingChange});
        fireEvent.click(screen.getByRole('checkbox', {name: 'enabled'}));
        await waitFor(() =>
            expect(onPendingChange).toHaveBeenCalledExactlyOnceWith({id: 1}, 'enabled', null),
        );
    });

    it.each([
        {readonly: true},
        {tableName: undefined},
        {pkColumns: []},
        {pendingDeletions: {[serializePkKey({id: 1})]: {id: 1}}},
        {columnMetadata: [metadata[0], {...metadata[1], is_generated: true}]},
    ])('disables a Boolean that cannot be edited: %s', (props) => {
        renderBooleanGrid(props);
        expect(screen.getByRole('checkbox', {name: 'enabled'})).toBeDisabled();
    });

    it('uses full MySQL types and the connection plugin capabilities', async () => {
        const previousDatabase = databaseMock.getMockImplementation();
        databaseMock.mockReturnValue({
            connections: [],
            activeSchema: null,
            getConnectionData: () => ({
                driver: 'custom-mysql',
                capabilities: {sql_dialect: 'mysql'},
            }),
        });
        const onPendingChange = vi.fn();
        renderBooleanGrid({
            connectionId: 'mysql-connection',
            data: [[1, 0]],
            onPendingChange,
            columnMetadata: [
                metadata[0],
                {...metadata[1], data_type: 'tinyint', full_type: 'tinyint(1)'},
            ],
        });
        fireEvent.click(screen.getByRole('checkbox', {name: 'enabled'}));
        await waitFor(() =>
            expect(onPendingChange).toHaveBeenCalledExactlyOnceWith({id: 1}, 'enabled', 1),
        );
        databaseMock.mockImplementation(previousDatabase!);
    });

    it('stages a Boolean value in a newly inserted row', async () => {
        const onPendingInsertionChange = vi.fn();
        renderBooleanGrid({
            data: [],
            pendingInsertions: {
                draft: {tempId: 'draft', data: {id: 2, enabled: false}, displayIndex: 0},
            },
            onPendingInsertionChange,
        });
        fireEvent.click(screen.getByRole('checkbox', {name: 'enabled'}));
        await waitFor(() =>
            expect(onPendingInsertionChange).toHaveBeenCalledExactlyOnceWith(
                'draft',
                'enabled',
                true,
            ),
        );
    });
});

describe('DataGrid layout', () => {
    it('keeps hidden header tooltips out of scrollable overflow', () => {
        const {container} = render(
            <DataGrid
                columns={['id', 'name']}
                data={[[1, 'Alice']]}
                columnMetadata={[
                    {
                        name: 'id',
                        data_type: 'integer',
                        is_pk: true,
                        is_nullable: false,
                        is_auto_increment: false,
                    },
                    {
                        name: 'name',
                        data_type: 'character varying(255)',
                        is_pk: false,
                        is_nullable: false,
                        is_auto_increment: false,
                        comment: 'Customer display name',
                    },
                ]}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                readonly
            />,
        );

        const table = container.querySelector('table');
        const tooltips = container.querySelectorAll('[role="tooltip"]');

        expect(table).toHaveClass('w-full');
        expect(tooltips).toHaveLength(2);
        expect(tooltips[0]).toHaveClass('hidden', 'left-0');
        expect(tooltips[1]).toHaveClass('hidden', 'right-0');
        expect(tooltips[1]).not.toHaveClass('left-0');
        expect(tooltips[1]).toHaveTextContent('Customer display name');
    });

    it('refreshes the last header tooltip alignment when the layout is toggled', () => {
        const props = {
            columns: ['id', 'name'],
            data: [[1, 'Alice']],
            columnMetadata: [
                {
                    name: 'id',
                    data_type: 'integer',
                    is_pk: true,
                    is_nullable: false,
                    is_auto_increment: false,
                },
                {
                    name: 'name',
                    data_type: 'text',
                    is_pk: false,
                    is_nullable: false,
                    is_auto_increment: false,
                    comment: 'Customer display name',
                },
            ],
            selectedRows: new Set<number>(),
            onSelectionChange: vi.fn(),
            readonly: true,
        };
        const {container, rerender} = render(<DataGrid {...props} />);
        const lastTooltip = () =>
            Array.from(container.querySelectorAll('[role="tooltip"]')).find((el) =>
                el.textContent?.includes('Customer display name'),
            );
        expect(lastTooltip()).toHaveClass('right-0');
        rerender(<DataGrid {...props} transposed />);
        expect(lastTooltip()).not.toHaveClass('right-0');
    });
});

describe('DataGrid NULL display (#1300)', () => {
    afterEach(() => {
        delete settingsState.nullDisplay;
    });

    const renderGrid = () =>
        render(
            <DataGrid
                columns={['id', 'note', 'title']}
                data={[[1, null, '']]}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                readonly
            />,
        );
    const cell = (container: HTMLElement, colIndex: number) =>
        container.querySelector<HTMLElement>(`td[data-col-index="${colIndex}"]`)!;

    it('shows the translated NULL label by default', () => {
        const {container} = renderGrid();
        expect(cell(container, 1).querySelector('span.text-muted')).toHaveTextContent(
            'dataGrid.null',
        );
    });

    it('shows the chosen NULL label in the NULL style', () => {
        settingsState.nullDisplay = 'emptySet';
        const {container} = renderGrid();
        expect(cell(container, 1).querySelector('span.text-muted.italic')).toHaveTextContent('∅');
        expect(cell(container, 2).textContent).toBe('');
        expect(cell(container, 2).querySelector('span.text-muted')).toBeNull();
    });

    it('keeps an empty-cell NULL apart from an empty string', () => {
        settingsState.nullDisplay = 'empty';
        const {container} = renderGrid();
        expect(cell(container, 1).textContent).toBe('');
        expect(cell(container, 1).querySelector('[data-null-marker]')).not.toBeNull();
        expect(cell(container, 2).querySelector('[data-null-marker]')).toBeNull();
    });
});

describe('DataGrid row density (#339)', () => {
    afterEach(() => {
        delete settingsState.resultGridDensity;
    });

    const renderGrid = () =>
        render(
            <DataGrid
                columns={['id', 'name']}
                data={[
                    [1, 'Alice'],
                    [2, 'Bob'],
                ]}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                readonly
            />,
        );
    const firstRow = (container: HTMLElement) =>
        container.querySelector<HTMLElement>('tr[data-row-index="0"]')!;
    const dataCell = (container: HTMLElement) =>
        firstRow(container).querySelector<HTMLElement>('td[data-col-index="0"]')!;
    // The row virtualizer's own size estimate, from its latest options.
    const estimatedRowHeight = () => {
        const rowOptions = virtualizerOptionsMock.mock.calls
            .map(([options]) => options)
            .filter((options) => !options.horizontal);
        return rowOptions.at(-1).estimateSize(0) as number;
    };

    it('renders 35 px rows with the default density', () => {
        const {container} = renderGrid();
        expect(firstRow(container).style.height).toBe('35px');
        expect(estimatedRowHeight()).toBe(35);
        expect(dataCell(container)).toHaveClass('py-1.5');
    });

    it('renders shorter rows with the compact density', () => {
        settingsState.resultGridDensity = 'compact';
        const {container} = renderGrid();
        expect(parseFloat(firstRow(container).style.height)).toBeLessThan(35);
    });

    it('sizes the virtualizer to the compact row', () => {
        settingsState.resultGridDensity = 'compact';
        const {container} = renderGrid();
        expect(estimatedRowHeight()).toBeLessThan(35);
        expect(estimatedRowHeight()).toBe(parseFloat(firstRow(container).style.height));
    });

    it('tightens the cell padding with the compact density', () => {
        settingsState.resultGridDensity = 'compact';
        const {container} = renderGrid();
        expect(dataCell(container)).not.toHaveClass('py-1.5');
    });

    it('top-aligns inline cell content such as Boolean checkboxes in compact rows', () => {
        settingsState.resultGridDensity = 'compact';
        const {container} = renderGrid();
        expect(dataCell(container)).toHaveClass('[&_.inline-flex]:align-top');
    });

    it('leaves inline cell content on the baseline with the default density', () => {
        const {container} = renderGrid();
        expect(dataCell(container)).not.toHaveClass('[&_.inline-flex]:align-top');
    });

    it('gives the row number cell the compact padding too', () => {
        settingsState.resultGridDensity = 'compact';
        const {container} = renderGrid();
        const rowNumberCell = firstRow(container).querySelector('td')!;
        expect(rowNumberCell).toHaveClass('py-0.5');
        expect(rowNumberCell).not.toHaveClass('py-1.5');
    });

    it('re-measures the rows when the density changes while mounted', () => {
        virtualizerMeasureMock.mockClear();
        const props = {
            columns: ['id'],
            data: [[1], [2]],
            selectedRows: new Set<number>(),
            onSelectionChange: vi.fn(),
            readonly: true,
        };
        const {container, rerender} = render(<DataGrid {...props} />);
        expect(virtualizerMeasureMock).not.toHaveBeenCalled();

        // The mocked settings are not a context, so a new prop stands in for the
        // re-render a settings change triggers in the app.
        settingsState.resultGridDensity = 'compact';
        rerender(<DataGrid {...props} selectedRows={new Set<number>()} />);

        expect(virtualizerMeasureMock).toHaveBeenCalledTimes(1);
        expect(estimatedRowHeight()).toBe(25);
        expect(firstRow(container).style.height).toBe('25px');
    });

    it('pages by the compact row height', () => {
        settingsState.resultGridDensity = 'compact';
        const {container} = render(
            <DataGrid
                columns={['id']}
                data={Array.from({length: 40}, (_, i) => [i])}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                readonly
            />,
        );
        const grid = container.querySelector<HTMLElement>('div[tabindex="0"]')!;
        Object.defineProperty(grid, 'clientHeight', {configurable: true, value: 400});
        const cell = (row: number) =>
            container.querySelector(`td[data-row-index="${row}"][data-col-index="0"]`)!;

        fireEvent.click(cell(0));
        fireEvent.keyDown(grid, {key: 'PageDown'});

        // 400 px holds 16 compact rows of 25 px; one stays visible as the anchor.
        expect(cell(15)).toHaveClass('ring-2');
    });
});

describe('DataGrid read-only cell viewers (#654)', () => {
    beforeEach(() => {
        openJsonViewerMock.mockReset();
        openJsonViewerMock.mockResolvedValue(undefined);
        openRowEditorMock.mockReset();
    });

    const payload = {status: 'ok'};

    const renderReadOnlyJsonGrid = () =>
        render(
            <DataGrid
                columns={['payload']}
                data={[[payload]]}
                tableName={null}
                pkColumns={null}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                readonly
            />,
        );

    const cell = (container: HTMLElement) => container.querySelector('td[data-col-index="0"]')!;

    const expectReadOnlyViewer = async () => {
        await waitFor(() =>
            expect(openJsonViewerMock).toHaveBeenCalledWith(
                {
                    value: payload,
                    originalValue: payload,
                    columnName: 'payload',
                    rowLabel: 'Row 1',
                    readOnly: true,
                    cellKey: null,
                },
                undefined,
                undefined,
            ),
        );
    };

    it('opens structured query results on double-click', async () => {
        const {container} = renderReadOnlyJsonGrid();

        fireEvent.doubleClick(cell(container));

        await expectReadOnlyViewer();
    });

    it('opens structured query results from the keyboard', async () => {
        const {container} = renderReadOnlyJsonGrid();
        const grid = container.querySelector('div[tabindex="0"]')!;

        fireEvent.click(cell(container));
        fireEvent.keyDown(grid, {key: 'Enter'});

        await expectReadOnlyViewer();
    });

    it('opens generated JSON columns in the read-only viewer', async () => {
        const {container} = render(
            <DataGrid
                columns={['id', 'payload']}
                data={[[1, payload]]}
                columnMetadata={[
                    {
                        name: 'id',
                        data_type: 'integer',
                        is_pk: true,
                        is_nullable: false,
                        is_auto_increment: false,
                    },
                    {
                        name: 'payload',
                        data_type: 'jsonb',
                        is_pk: false,
                        is_nullable: true,
                        is_auto_increment: false,
                        is_generated: true,
                    },
                ]}
                tableName="events"
                pkColumns={['id']}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
            />,
        );

        fireEvent.doubleClick(container.querySelector('td[data-col-index="1"]')!);

        await waitFor(() =>
            expect(openJsonViewerMock).toHaveBeenCalledWith(
                {
                    value: payload,
                    originalValue: payload,
                    columnName: 'payload',
                    rowLabel: 'id=1',
                    readOnly: true,
                    cellKey: 'pk:{"id":1}:payload',
                },
                undefined,
                undefined,
            ),
        );
        expect(openRowEditorMock).not.toHaveBeenCalled();
    });

    it('does not open the editable row sidebar for read-only blob cells', () => {
        const {container} = render(
            <DataGrid
                columns={['payload']}
                data={[['BLOB:3:application/octet-stream:AQID']]}
                columnMetadata={[
                    {
                        name: 'payload',
                        data_type: 'bytea',
                        is_pk: false,
                        is_nullable: true,
                        is_auto_increment: false,
                    },
                ]}
                tableName="events"
                pkColumns={['id']}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                readonly
            />,
        );

        fireEvent.doubleClick(cell(container));

        expect(openRowEditorMock).not.toHaveBeenCalled();
        expect(openJsonViewerMock).not.toHaveBeenCalled();
    });

    it("opens the row editor with the tab's own schema/database, not the connection's global active schema", () => {
        render(
            <DataGrid
                columns={['id']}
                data={[[1]]}
                tableName="orders"
                connectionId="conn-1"
                schema="sales"
                database="analytics"
                pkColumns={['id']}
                selectedRows={new Set([0])}
                onSelectionChange={vi.fn()}
            />,
        );

        act(() => {
            window.dispatchEvent(new Event('tabularis:toggle-right-sidebar'));
        });

        expect(openRowEditorMock).toHaveBeenCalledWith(
            expect.objectContaining({schema: 'sales', database: 'analytics'}),
        );
    });
});

describe('DataGrid keyboard navigation', () => {
    // The row virtualizer sizes its viewport from offsetWidth/offsetHeight, which
    // JSDOM always reports as zero — without a height no rows would be rendered.
    beforeAll(() => {
        vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(800);
        vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(400);
    });
    afterAll(() => {
        vi.restoreAllMocks();
    });

    const renderGrid = () =>
        render(
            <DataGrid
                columns={['id', 'name']}
                data={[
                    [1, 'Alice'],
                    [2, 'Bob'],
                    [3, 'Carol'],
                ]}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                readonly
            />,
        );

    const cellAt = (container: HTMLElement, rowIndex: number, colIndex: number) =>
        container.querySelector(
            `tr[data-row-index="${rowIndex}"] td[data-col-index="${colIndex}"]`,
        )!;

    const gridOf = (container: HTMLElement) => container.querySelector('div[tabindex="0"]')!;

    const renderJumpGrid = (onMarkForDeletion?: (pkVal: unknown) => void) =>
        render(
            <KeybindingsContext.Provider
                value={{
                    shortcuts: [],
                    matchesShortcut: (event, id) =>
                        id === 'jump_to_column' &&
                        event.ctrlKey &&
                        event.shiftKey &&
                        event.key.toLowerCase() === 'j',
                    saveOverride: async () => {},
                    resetOverride: async () => {},
                    overrides: {},
                    isMac: false,
                }}
            >
                <DataGrid
                    columns={['id', 'customer_name', 'email']}
                    data={[[1, 'Alice', 'alice@example.com']]}
                    columnMetadata={[
                        {
                            name: 'customer_name',
                            data_type: 'varchar',
                            is_pk: false,
                            is_nullable: false,
                            is_auto_increment: false,
                        },
                    ]}
                    pkColumns={onMarkForDeletion ? ['id'] : undefined}
                    selectedRows={onMarkForDeletion ? new Set([0]) : undefined}
                    onMarkForDeletion={onMarkForDeletion}
                    readonly={!onMarkForDeletion}
                />
            </KeybindingsContext.Provider>,
        );

    it('finds a column by keyboard and focuses its cell', async () => {
        const {container} = renderJumpGrid();
        const grid = gridOf(container);
        fireEvent.keyDown(grid, {key: 'J', ctrlKey: true, shiftKey: true});

        const search = screen.getByRole('combobox', {name: 'dataGrid.searchColumns'});
        expect(search).toHaveFocus();
        fireEvent.change(search, {target: {value: 'cust name'}});
        expect(screen.getByRole('option', {name: /customer_name.*varchar/})).toBeInTheDocument();
        fireEvent.keyDown(search, {key: 'Enter'});

        await waitFor(() => expect(cellAt(container, 0, 1)).toHaveClass('ring-2'));
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        expect(grid).toHaveFocus();
    });

    it('returns focus to the grid when Escape closes the picker', () => {
        const {container} = renderJumpGrid();
        const grid = gridOf(container);
        fireEvent.keyDown(grid, {key: 'j', ctrlKey: true, shiftKey: true});
        fireEvent.keyDown(screen.getByRole('combobox'), {key: 'Escape'});
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        expect(grid).toHaveFocus();
    });

    it('leaves native copy available in the picker search field', () => {
        const {container} = renderJumpGrid();
        fireEvent.click(cellAt(container, 0, 0));
        fireEvent.keyDown(gridOf(container), {key: 'j', ctrlKey: true, shiftKey: true});
        const search = screen.getByRole('combobox');
        fireEvent.change(search, {target: {value: 'customer'}});
        expect(fireEvent.keyDown(search, {key: 'c', ctrlKey: true})).toBe(true);
    });

    it('does not stage selected rows for deletion from the picker search', () => {
        const onMarkForDeletion = vi.fn();
        const {container} = renderJumpGrid(onMarkForDeletion);
        const grid = gridOf(container);
        fireEvent.keyDown(grid, {key: 'j', ctrlKey: true, shiftKey: true});
        const search = screen.getByRole('combobox', {name: 'dataGrid.searchColumns'});
        fireEvent.change(search, {target: {value: 'customer'}});

        // Native editing keys must not reach the document-level row deletion handler.
        expect(fireEvent.keyDown(search, {key: 'Backspace'})).toBe(true);
        expect(fireEvent.keyDown(search, {key: 'Delete'})).toBe(true);
        expect(onMarkForDeletion).not.toHaveBeenCalled();

        // The keyboard row deletion shortcut still works from the grid itself.
        fireEvent.keyDown(search, {key: 'Escape'});
        fireEvent.keyDown(grid, {key: 'Backspace'});
        expect(onMarkForDeletion).toHaveBeenCalledTimes(1);
    });

    it('focuses the first cell on the first arrow key press', () => {
        const {container} = renderGrid();

        fireEvent.keyDown(gridOf(container), {key: 'ArrowDown'});

        expect(cellAt(container, 0, 0)).toHaveClass('ring-2');
    });

    it('focuses the grid container on cell click so key events reach it', () => {
        const {container} = renderGrid();

        fireEvent.click(cellAt(container, 0, 0));

        expect(gridOf(container)).toHaveFocus();
    });

    it('moves the focused cell with the arrow keys', () => {
        const {container} = renderGrid();

        fireEvent.click(cellAt(container, 0, 0));
        fireEvent.keyDown(gridOf(container), {key: 'ArrowDown'});
        fireEvent.keyDown(gridOf(container), {key: 'ArrowRight'});

        expect(cellAt(container, 1, 1)).toHaveClass('ring-2');
        expect(cellAt(container, 0, 0)).not.toHaveClass('ring-2');
    });

    it('clamps navigation at the grid edges', () => {
        const {container} = renderGrid();

        fireEvent.click(cellAt(container, 0, 0));
        fireEvent.keyDown(gridOf(container), {key: 'ArrowUp'});
        fireEvent.keyDown(gridOf(container), {key: 'ArrowLeft'});

        expect(cellAt(container, 0, 0)).toHaveClass('ring-2');
    });

    it('jumps to the row edges with Home and End', () => {
        const {container} = renderGrid();

        fireEvent.click(cellAt(container, 1, 0));
        fireEvent.keyDown(gridOf(container), {key: 'End'});
        expect(cellAt(container, 1, 1)).toHaveClass('ring-2');

        fireEvent.keyDown(gridOf(container), {key: 'Home'});
        expect(cellAt(container, 1, 0)).toHaveClass('ring-2');
    });

    it('ignores navigation keys while Alt is held', () => {
        const {container} = renderGrid();

        fireEvent.click(cellAt(container, 0, 0));
        fireEvent.keyDown(gridOf(container), {key: 'ArrowDown', altKey: true});

        expect(cellAt(container, 0, 0)).toHaveClass('ring-2');
    });

    it('Cmd/Ctrl+Arrow jumps the focused cell to the grid edge', () => {
        const {container} = renderGrid();

        fireEvent.click(cellAt(container, 0, 0));
        fireEvent.keyDown(gridOf(container), {key: 'ArrowDown', metaKey: true});
        expect(cellAt(container, 2, 0)).toHaveClass('ring-2');

        fireEvent.keyDown(gridOf(container), {key: 'ArrowRight', ctrlKey: true});
        expect(cellAt(container, 2, 1)).toHaveClass('ring-2');

        fireEvent.keyDown(gridOf(container), {key: 'Home', ctrlKey: true});
        expect(cellAt(container, 0, 0)).toHaveClass('ring-2');
    });

    it('Cmd/Ctrl+Arrow without a focused cell is left to the page-level shortcuts', () => {
        const {container} = renderGrid();

        fireEvent.keyDown(gridOf(container), {key: 'ArrowRight', ctrlKey: true});

        expect(container.querySelector('td.ring-2')).toBeNull();
    });

    it('Shift+Arrow extends a cell range from the focused anchor', () => {
        const {container} = renderGrid();

        fireEvent.click(cellAt(container, 0, 0));
        fireEvent.keyDown(gridOf(container), {key: 'ArrowDown', shiftKey: true});
        fireEvent.keyDown(gridOf(container), {key: 'ArrowRight', shiftKey: true});

        expect(cellAt(container, 0, 0)).toHaveClass('bg-accent-primary/15');
        expect(cellAt(container, 1, 1)).toHaveClass('bg-accent-primary/15');
        expect(cellAt(container, 2, 0)).not.toHaveClass('bg-accent-primary/15');

        // Ctrl+Shift+Arrow extends to the edge.
        fireEvent.keyDown(gridOf(container), {
            key: 'ArrowDown',
            shiftKey: true,
            ctrlKey: true,
        });
        expect(cellAt(container, 2, 1)).toHaveClass('bg-accent-primary/15');
    });

    it('Shift+Space selects the row(s) and Cmd/Ctrl+Space the column(s) of the focused cell', () => {
        const onSelectionChange = vi.fn();
        const {container} = render(
            <DataGrid
                columns={['id', 'name']}
                data={[
                    [1, 'Alice'],
                    [2, 'Bob'],
                ]}
                selectedRows={new Set()}
                onSelectionChange={onSelectionChange}
                readonly
            />,
        );

        fireEvent.click(cellAt(container, 1, 0));
        fireEvent.keyDown(gridOf(container), {key: ' ', shiftKey: true});
        expect(onSelectionChange).toHaveBeenLastCalledWith(new Set([1]));

        fireEvent.keyDown(gridOf(container), {key: ' ', ctrlKey: true});
        expect(container.querySelectorAll('th')[1]).toHaveClass('bg-accent-primary/20');
        expect(container.querySelectorAll('th')[2]).not.toHaveClass('bg-accent-primary/20');

        // Ctrl+Shift+Space is the IME-safe alternative for column selection.
        fireEvent.click(cellAt(container, 1, 1));
        fireEvent.keyDown(gridOf(container), {
            key: ' ',
            ctrlKey: true,
            shiftKey: true,
        });
        expect(container.querySelectorAll('th')[2]).toHaveClass('bg-accent-primary/20');
    });

    it('leaves keys to focusable controls inside the grid', () => {
        const {container} = render(
            <DataGrid
                columns={['id', 'name']}
                data={[
                    [1, 'Alice'],
                    [2, 'Bob'],
                ]}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                onSort={vi.fn()}
                readonly
            />,
        );

        fireEvent.click(cellAt(container, 0, 0));
        fireEvent.keyDown(container.querySelector('[role="button"]')!, {
            key: 'ArrowDown',
        });

        expect(cellAt(container, 0, 0)).toHaveClass('ring-2');
    });
});

describe('DataGrid keyboard editing', () => {
    beforeAll(() => {
        vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(800);
        vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(400);
    });
    afterAll(() => {
        vi.restoreAllMocks();
    });

    const cellAt = (container: HTMLElement, rowIndex: number, colIndex: number) =>
        container.querySelector(
            `tr[data-row-index="${rowIndex}"] td[data-col-index="${colIndex}"]`,
        )!;

    const gridOf = (container: HTMLElement) => container.querySelector('div[tabindex="0"]')!;

    const renderEditableGrid = (
        pendingChanges?: Record<
            string,
            {pkOriginalValue: unknown; changes: Record<string, unknown>}
        >,
    ) =>
        render(
            <DataGrid
                columns={['id', 'name']}
                data={[
                    [1, 'Alice'],
                    [2, 'Bob'],
                ]}
                tableName="users"
                pkColumns={['id']}
                columnMetadata={[
                    {
                        name: 'id',
                        data_type: 'integer',
                        is_pk: true,
                        is_nullable: false,
                        is_auto_increment: false,
                    },
                    {
                        name: 'name',
                        data_type: 'character varying(255)',
                        is_pk: false,
                        is_nullable: true,
                        is_auto_increment: false,
                    },
                ]}
                pendingChanges={pendingChanges}
                onPendingChange={vi.fn()}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
            />,
        );

    it('opens the editor on Enter and returns focus to the grid on Escape', () => {
        const {container} = renderEditableGrid();

        fireEvent.click(cellAt(container, 0, 1));
        fireEvent.keyDown(gridOf(container), {key: 'Enter'});

        const editor = container.querySelector('textarea')!;
        expect(editor).toBeInTheDocument();

        fireEvent.keyDown(editor, {key: 'Escape'});

        expect(container.querySelector('textarea')).toBeNull();
        expect(gridOf(container)).toHaveFocus();
    });

    it('reports editing immediately and releases the block on cancel and unmount', async () => {
        const ref = createRef<DataGridCommandTarget>();
        const onEditingChange = vi.fn();
        const onPendingChange = vi.fn();
        const {container, unmount} = render(
            <DataGrid
                ref={ref}
                columns={['id', 'name']}
                data={[[1, 'Alice']]}
                tableName="users"
                pkColumns={['id']}
                onPendingChange={onPendingChange}
                onEditingChange={onEditingChange}
            />,
        );
        fireEvent.doubleClick(cellAt(container, 0, 1));
        expect(ref.current?.isEditing()).toBe(true);
        expect(onEditingChange).toHaveBeenLastCalledWith(true);
        fireEvent.keyDown(container.querySelector('textarea')!, {key: 'Escape'});
        expect(ref.current?.isEditing()).toBe(false);
        expect(onEditingChange).toHaveBeenLastCalledWith(false);
        await act(async () => {});
        expect(onPendingChange).not.toHaveBeenCalled();
        fireEvent.doubleClick(cellAt(container, 0, 1));
        unmount();
        expect(onEditingChange).toHaveBeenLastCalledWith(false);
    });

    it('blocks refresh while the expanded text editor is open', () => {
        const ref = createRef<DataGridCommandTarget>();
        const onEditingChange = vi.fn();
        render(
            <DataGrid
                ref={ref}
                columns={['id', 'description']}
                data={[[1, 'long description '.repeat(20)]]}
                tableName="jobs"
                pkColumns={['id']}
                columnMetadata={[
                    {
                        name: 'description',
                        data_type: 'text',
                        is_pk: false,
                        is_nullable: true,
                        is_auto_increment: false,
                    },
                ]}
                onPendingChange={vi.fn()}
                onEditingChange={onEditingChange}
            />,
        );
        fireEvent.click(screen.getByRole('button', {name: 'textCell.expand'}));
        expect(ref.current?.isEditing()).toBe(true);
        expect(onEditingChange).toHaveBeenLastCalledWith(true);
        fireEvent.click(screen.getByRole('button', {name: 'common.cancel'}));
        expect(ref.current?.isEditing()).toBe(false);
        expect(onEditingChange).toHaveBeenLastCalledWith(false);
    });

    it('releases the row-editor block when the sidebar closes', () => {
        const ref = createRef<DataGridCommandTarget>();
        const onEditingChange = vi.fn();
        const grid = () => (
            <DataGrid ref={ref} columns={['id']} data={[[1]]} onEditingChange={onEditingChange} />
        );
        try {
            sidebarState.isOpen = true;
            sidebarState.activePanel = 'row-editor';
            const {rerender} = render(grid());
            expect(ref.current?.isEditing()).toBe(true);
            sidebarState.isOpen = false;
            rerender(grid());
            expect(ref.current?.isEditing()).toBe(false);
            expect(onEditingChange).toHaveBeenLastCalledWith(false);
        } finally {
            sidebarState.isOpen = false;
            sidebarState.activePanel = null;
        }
    });

    it('opens an empty editor for a cell pending the database DEFAULT', () => {
        const pkVal = serializePkKey(buildPkMap(['id'], [1, 'Alice'], [0]));
        const {container} = renderEditableGrid({
            [pkVal]: {
                pkOriginalValue: 1,
                changes: {name: USE_DEFAULT_SENTINEL},
            },
        });

        fireEvent.click(cellAt(container, 0, 1));
        fireEvent.keyDown(gridOf(container), {key: 'Enter'});

        expect(container.querySelector('textarea')).toHaveValue('');
    });

    it('commits the prefilled date of an empty date cell once on Enter (#826)', () => {
        vi.useFakeTimers({toFake: ['Date']});
        vi.setSystemTime(new Date(2026, 8, 27, 15, 30, 0));
        try {
            const onPendingChange = vi.fn();
            const {container} = render(
                <DataGrid
                    columns={['id', 'due']}
                    data={[[1, null]]}
                    tableName="tasks"
                    pkColumns={['id']}
                    columnMetadata={[
                        {
                            name: 'id',
                            data_type: 'integer',
                            is_pk: true,
                            is_nullable: false,
                            is_auto_increment: false,
                        },
                        {
                            name: 'due',
                            data_type: 'date',
                            is_pk: false,
                            is_nullable: true,
                            is_auto_increment: false,
                        },
                    ]}
                    onPendingChange={onPendingChange}
                    selectedRows={new Set()}
                    onSelectionChange={vi.fn()}
                />,
            );

            fireEvent.click(cellAt(container, 0, 1));
            fireEvent.keyDown(gridOf(container), {key: 'Enter'});
            fireEvent.keyDown(container.querySelector('td button[aria-haspopup="listbox"]')!, {
                key: 'Enter',
            });

            expect(onPendingChange).toHaveBeenCalledTimes(1);
            expect(onPendingChange).toHaveBeenCalledWith({id: 1}, 'due', '2026-09-27');
            expect(gridOf(container)).toHaveFocus();
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('DataGrid select all', () => {
    const columns = ['id', 'name'];
    const data: unknown[][] = [
        [1, 'Alice'],
        [2, 'Bob'],
    ];

    const writeText = vi.fn().mockResolvedValue(undefined);

    beforeEach(() => {
        writeText.mockClear();
        readClipboardMock.mockReset();
        readClipboardMock.mockResolvedValue(null);
        showToastMock.mockClear();
        translationMock.mockClear();
        Object.defineProperty(navigator, 'clipboard', {
            value: {writeText},
            configurable: true,
        });
    });

    it('copies pending insertions with all loaded rows', async () => {
        const commandTargetRef = createRef<DataGridCommandTarget>();
        render(
            <DataGrid
                ref={commandTargetRef}
                columns={columns}
                data={[[1, 'Alice']]}
                pendingInsertions={{
                    pending: {
                        tempId: 'pending',
                        data: {id: 2, name: 'Pending'},
                        displayIndex: 1,
                    },
                }}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
            />,
        );

        const command = commandTargetRef.current?.getResultCommands().copyAllRows;
        expect(command?.count).toBe(2);
        await act(async () => {
            await command?.execute();
        });

        expect(writeText).toHaveBeenCalledOnce();
        expect(writeText.mock.calls[0][0]).toContain('Alice');
        expect(writeText.mock.calls[0][0]).toContain('Pending');
    });

    it('copies pending insertions with selected columns', async () => {
        const commandTargetRef = createRef<DataGridCommandTarget>();
        render(
            <DataGrid
                ref={commandTargetRef}
                columns={columns}
                data={[[1, 'Alice']]}
                pendingInsertions={{
                    pending: {
                        tempId: 'pending',
                        data: {id: 2, name: 'Pending'},
                        displayIndex: 1,
                    },
                }}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
            />,
        );

        fireEvent.click(screen.getByText('name'), {metaKey: true});
        const command = commandTargetRef.current?.getResultCommands().copySelectedColumns;
        await act(async () => {
            await command?.execute();
        });

        expect(writeText).toHaveBeenCalledOnce();
        expect(writeText.mock.calls[0][0]).toContain('Alice');
        expect(writeText.mock.calls[0][0]).toContain('Pending');
        expect(translationMock).toHaveBeenCalledWith('dataGrid.copiedRows', {
            count: 2,
        });
    });

    it('copies pending insertion values as a SQL IN clause', async () => {
        const commandTargetRef = createRef<DataGridCommandTarget>();
        render(
            <DataGrid
                ref={commandTargetRef}
                columns={columns}
                data={[[1, 'Alice']]}
                pendingInsertions={{
                    pending: {
                        tempId: 'pending',
                        data: {id: 2, name: 'Pending'},
                        displayIndex: 1,
                    },
                }}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
            />,
        );

        fireEvent.click(screen.getByText('name'), {metaKey: true});
        const command = commandTargetRef.current?.getResultCommands().copyColumnValuesAsSqlIn;
        await act(async () => {
            await command?.execute();
        });

        expect(writeText).toHaveBeenCalledOnce();
        expect(writeText.mock.calls[0][0]).toContain("'Alice'");
        expect(writeText.mock.calls[0][0]).toContain("'Pending'");
    });

    it('copies selected pending insertions from the row context menu', async () => {
        const {container} = render(
            <DataGrid
                columns={columns}
                data={[[1, 'Alice']]}
                pendingInsertions={{
                    pending: {
                        tempId: 'pending',
                        data: {id: 2, name: 'Pending'},
                        displayIndex: 1,
                    },
                }}
                selectedRows={new Set([0, 1])}
                onSelectionChange={vi.fn()}
            />,
        );

        fireEvent.contextMenu(container.querySelector('td[data-col-index="0"]')!);
        fireEvent.click(await screen.findByText('dataGrid.copySelectedN'));

        await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
        expect(writeText.mock.calls[0][0]).toContain('Alice');
        expect(writeText.mock.calls[0][0]).toContain('Pending');
    });

    it('copies pending insertion values from the column context menu', async () => {
        const {container} = render(
            <DataGrid
                columns={columns}
                data={[[1, 'Alice']]}
                pendingInsertions={{
                    pending: {
                        tempId: 'pending',
                        data: {id: 2, name: 'Pending'},
                        displayIndex: 1,
                    },
                }}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
            />,
        );

        fireEvent.contextMenu(container.querySelectorAll('th')[2]);
        fireEvent.click(await screen.findByText('dataGrid.copyColumnValues'));

        await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
        expect(writeText.mock.calls[0][0]).toContain('Alice');
        expect(writeText.mock.calls[0][0]).toContain('Pending');
    });

    it('copies the selected rows as an HTML table with a plain-text fallback', async () => {
        writeHtmlMock.mockReset().mockResolvedValue(undefined);
        const {container} = render(
            <DataGrid
                columns={columns}
                data={data}
                selectedRows={new Set([0, 1])}
                onSelectionChange={vi.fn()}
            />,
        );

        fireEvent.contextMenu(container.querySelector('td[data-col-index="0"]')!);
        fireEvent.click(await screen.findByText('dataGrid.copyAsHtmlTable'));

        await waitFor(() => expect(writeHtmlMock).toHaveBeenCalledOnce());
        const [html, plainText] = writeHtmlMock.mock.calls[0];
        expect(html).toContain('<table>');
        expect(html).toContain('<th>name</th>');
        expect(html).toContain('<td>Alice</td>');
        expect(html).toContain('<td>Bob</td>');
        expect(plainText).toContain('Alice');
        expect(plainText).toContain('Bob');
        expect(writeText).not.toHaveBeenCalled();
        expect(showToastMock).toHaveBeenCalledWith(expect.anything(), {
            kind: 'success',
        });
    });

    it('copies only the right-clicked row as HTML when nothing is selected', async () => {
        writeHtmlMock.mockReset().mockResolvedValue(undefined);
        const {container} = render(
            <DataGrid
                columns={columns}
                data={data}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
            />,
        );

        fireEvent.contextMenu(container.querySelectorAll('td[data-col-index="1"]')[1]!);
        fireEvent.click(await screen.findByText('dataGrid.copyAsHtmlTable'));

        await waitFor(() => expect(writeHtmlMock).toHaveBeenCalledOnce());
        const [html] = writeHtmlMock.mock.calls[0];
        expect(html).toContain('<td>Bob</td>');
        expect(html).not.toContain('Alice');
    });

    it('copies the selected rows as SQL UPDATE statements keyed on the primary key', async () => {
        const {container} = render(
            <DataGrid
                columns={columns}
                data={data}
                tableName="users"
                pkColumns={['id']}
                selectedRows={new Set([0, 1])}
                onSelectionChange={vi.fn()}
            />,
        );

        fireEvent.contextMenu(container.querySelector('td[data-col-index="0"]')!);
        fireEvent.click(await screen.findByText('dataGrid.copyAsSqlUpdate'));

        await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
        expect(writeText.mock.calls[0][0]).toBe(
            "UPDATE `users` SET `name` = 'Alice' WHERE `id` = 1;\n" +
                "UPDATE `users` SET `name` = 'Bob' WHERE `id` = 2;",
        );
    });

    it('shows Copy as SQL UPDATE disabled, with the reason, when there is no primary key', async () => {
        const {container} = render(
            <DataGrid
                columns={columns}
                data={data}
                tableName="users"
                selectedRows={new Set([0])}
                onSelectionChange={vi.fn()}
            />,
        );

        fireEvent.contextMenu(container.querySelector('td[data-col-index="0"]')!);
        const item = (await screen.findByText('dataGrid.copyAsSqlUpdateUnavailable')).closest(
            'button',
        );
        expect(item).toBeDisabled();
        expect(translationMock).toHaveBeenCalledWith('dataGrid.copyAsSqlUpdateUnavailable', {
            reason: 'dataGrid.editSelectionNoKey',
        });
        fireEvent.click(item!);
        expect(writeText).not.toHaveBeenCalled();
    });

    it('disables Copy as SQL UPDATE when a selected row has no key value yet', async () => {
        const {container} = render(
            <DataGrid
                columns={columns}
                data={[...data, [null, 'Unsaved']]}
                tableName="users"
                pkColumns={['id']}
                selectedRows={new Set([0, 2])}
                onSelectionChange={vi.fn()}
            />,
        );

        fireEvent.contextMenu(container.querySelector('td[data-col-index="0"]')!);
        const item = (await screen.findByText('dataGrid.copyAsSqlUpdateUnavailable')).closest(
            'button',
        );
        expect(item).toBeDisabled();
        expect(translationMock).toHaveBeenCalledWith('dataGrid.copyAsSqlUpdateUnavailable', {
            reason: 'dataGrid.sqlUpdateRowWithoutKeyValue',
        });
    });

    it('copies as SQL INSERT and says why when SQL UPDATE is the default but there is no key', async () => {
        const {container} = render(
            <DataGrid
                columns={columns}
                data={data}
                tableName="users"
                copyFormat="sql-update"
                selectedRows={new Set([0])}
                onSelectionChange={vi.fn()}
            />,
        );

        fireEvent.contextMenu(container.querySelector('td[data-col-index="0"]')!);
        fireEvent.click(await screen.findByText('dataGrid.copySelectedN'));

        await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
        expect(writeText.mock.calls[0][0]).toBe(
            "INSERT INTO `users` (`id`, `name`) VALUES (1, 'Alice');",
        );
        await waitFor(() =>
            expect(showToastMock).toHaveBeenCalledWith('dataGrid.copiedAsInsertNoKey', {
                kind: 'success',
            }),
        );
    });

    it('selects all loaded rows with Cmd/Ctrl+A without copying', () => {
        const onSelectionChange = vi.fn();
        const {container} = render(
            <DataGrid
                columns={columns}
                data={data}
                selectedRows={new Set()}
                onSelectionChange={onSelectionChange}
                readonly
            />,
        );

        fireEvent.mouseDown(container.querySelector('table')!);
        fireEvent.keyDown(document, {key: 'a', metaKey: true});

        expect(onSelectionChange).toHaveBeenCalledWith(new Set([0, 1]));
        // Selecting never touches the clipboard — copying is a separate action.
        expect(writeText).not.toHaveBeenCalled();
    });

    it('copies the selected rows with Cmd/Ctrl+C', async () => {
        const Harness = () => {
            const [selected, setSelected] = useState<Set<number>>(new Set());
            return (
                <DataGrid
                    columns={columns}
                    data={data}
                    selectedRows={selected}
                    onSelectionChange={setSelected}
                    readonly
                />
            );
        };
        const {container} = render(<Harness />);

        fireEvent.mouseDown(container.querySelector('table')!);
        fireEvent.keyDown(document, {key: 'a', metaKey: true});
        fireEvent.keyDown(document, {key: 'c', metaKey: true});

        expect(writeText).toHaveBeenCalled();
        expect(writeText.mock.calls[0][0]).toContain('Alice');
        await waitFor(() =>
            expect(showToastMock).toHaveBeenCalledWith('dataGrid.copiedRows', {
                kind: 'success',
            }),
        );
    });

    it('copies pending insertions when selected with Cmd/Ctrl+A', async () => {
        const Harness = () => {
            const [selected, setSelected] = useState<Set<number>>(new Set());
            return (
                <DataGrid
                    columns={columns}
                    data={[[1, 'Alice']]}
                    pendingInsertions={{
                        pending: {
                            tempId: 'pending',
                            data: {id: 2, name: 'Pending'},
                            displayIndex: 1,
                        },
                    }}
                    selectedRows={selected}
                    onSelectionChange={setSelected}
                    readonly
                />
            );
        };
        const {container} = render(<Harness />);

        fireEvent.mouseDown(container.querySelector('table')!);
        fireEvent.keyDown(document, {key: 'a', metaKey: true});
        fireEvent.keyDown(document, {key: 'c', metaKey: true});

        await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
        expect(writeText.mock.calls[0][0]).toContain('Alice');
        expect(writeText.mock.calls[0][0]).toContain('Pending');
    });

    it('ignores Cmd/Ctrl+A when the grid was not interacted with', () => {
        const onSelectionChange = vi.fn();
        render(
            <DataGrid
                columns={columns}
                data={data}
                selectedRows={new Set()}
                onSelectionChange={onSelectionChange}
                readonly
            />,
        );

        fireEvent.keyDown(document, {key: 'a', metaKey: true});

        expect(onSelectionChange).not.toHaveBeenCalled();
    });

    it('ignores Cmd/Ctrl+A coming from editable targets', () => {
        const onSelectionChange = vi.fn();
        const {container} = render(
            <>
                <input data-testid="external-input" />
                <DataGrid
                    columns={columns}
                    data={data}
                    selectedRows={new Set()}
                    onSelectionChange={onSelectionChange}
                    readonly
                />
            </>,
        );

        fireEvent.mouseDown(container.querySelector('table')!);
        fireEvent.keyDown(screen.getByTestId('external-input'), {
            key: 'a',
            metaKey: true,
        });

        expect(onSelectionChange).not.toHaveBeenCalled();
    });

    it('toggles select all via the # header cell', () => {
        const calls: Set<number>[] = [];
        const Harness = () => {
            const [selected, setSelected] = useState<Set<number>>(new Set());
            return (
                <DataGrid
                    columns={columns}
                    data={data}
                    selectedRows={selected}
                    onSelectionChange={(next: Set<number>) => {
                        calls.push(next);
                        setSelected(next);
                    }}
                    readonly
                />
            );
        };
        const {container} = render(<Harness />);

        const headerCell = container.querySelector('th')!;
        fireEvent.click(headerCell);
        expect(calls[0]).toEqual(new Set([0, 1]));

        fireEvent.click(headerCell);
        expect(calls[1]).toEqual(new Set());
    });

    it('offers Select All in the row context menu', async () => {
        const onSelectionChange = vi.fn();
        render(
            <DataGrid
                columns={columns}
                data={data}
                tableName="users"
                selectedRows={new Set()}
                onSelectionChange={onSelectionChange}
                readonly
            />,
        );

        fireEvent.contextMenu(screen.getByText('Alice'));

        const item = await screen.findByText('dataGrid.selectAllN');
        fireEvent.click(item);

        expect(onSelectionChange).toHaveBeenCalledWith(new Set([0, 1]));
    });

    it('offers Copy All with the total count when rows are unloaded', async () => {
        const onCopyAllRows = vi.fn();
        render(
            <DataGrid
                columns={columns}
                data={data}
                tableName="users"
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                totalRows={10}
                onCopyAllRows={onCopyAllRows}
                readonly
            />,
        );

        fireEvent.contextMenu(screen.getByText('Alice'));

        // Both scopes are explicit in the menu: the selection and the full result.
        expect(await screen.findByText('dataGrid.copySelectedN')).toBeTruthy();

        const item = await screen.findByText('dataGrid.copyAllRows');
        fireEvent.click(item);

        expect(onCopyAllRows).toHaveBeenCalled();
    });

    it('offers Copy All without a count when the total is unknown', async () => {
        const onCopyAllRows = vi.fn();
        render(
            <DataGrid
                columns={columns}
                data={data}
                tableName="users"
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                totalRows={null}
                hasMore
                onCopyAllRows={onCopyAllRows}
                readonly
            />,
        );

        fireEvent.contextMenu(screen.getByText('Alice'));

        const item = await screen.findByText('dataGrid.copyAll');
        fireEvent.click(item);

        expect(onCopyAllRows).toHaveBeenCalled();
    });

    it('copies a full-page selection instantly and reports N of M in the toast', async () => {
        const onCopyAllRows = vi.fn();
        const Harness = () => {
            const [selected, setSelected] = useState<Set<number>>(new Set());
            return (
                <DataGrid
                    columns={columns}
                    data={data}
                    selectedRows={selected}
                    onSelectionChange={setSelected}
                    totalRows={10}
                    onCopyAllRows={onCopyAllRows}
                    readonly
                />
            );
        };
        const {container} = render(<Harness />);

        fireEvent.mouseDown(container.querySelector('table')!);
        fireEvent.keyDown(document, {key: 'a', metaKey: true});

        // Selecting alone never copies.
        expect(writeText).not.toHaveBeenCalled();

        // Copying is instant — no dialog, no copy-all fetch. The toast states
        // "loaded of total" so a page-only copy is never silent.
        fireEvent.keyDown(document, {key: 'c', metaKey: true});

        await waitFor(() => expect(writeText).toHaveBeenCalled());
        expect(onCopyAllRows).not.toHaveBeenCalled();
        await waitFor(() =>
            expect(showToastMock).toHaveBeenCalledWith('dataGrid.copiedRowsOfTotal', {
                kind: 'success',
            }),
        );
    });
});

describe('DataGrid column selection', () => {
    const columns = ['id', 'name'];
    const data: unknown[][] = [
        [1, 'Alice'],
        [2, 'Bob'],
    ];

    const writeText = vi.fn().mockResolvedValue(undefined);

    beforeEach(() => {
        writeText.mockClear();
        showToastMock.mockClear();
        Object.defineProperty(navigator, 'clipboard', {
            value: {writeText},
            configurable: true,
        });
    });

    const renderGrid = (onSort = vi.fn(), sortClause?: string, transposed = false) => {
        const utils = render(
            <DataGrid
                columns={columns}
                data={data}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                sortClause={sortClause}
                onSort={onSort}
                readonly
                transposed={transposed}
            />,
        );
        return {...utils, onSort};
    };

    it('Cmd/Ctrl+click toggles a column without sorting', () => {
        const {container, onSort} = renderGrid();

        fireEvent.click(screen.getByText('id'), {metaKey: true});

        expect(onSort).not.toHaveBeenCalled();
        expect(container.querySelectorAll('th')[1]).toHaveClass('bg-accent-primary/20');

        fireEvent.click(screen.getByText('id'), {metaKey: true});
        expect(container.querySelectorAll('th')[1]).not.toHaveClass('bg-accent-primary/20');
    });

    it('plain header click selects a single column; sorting is on the sort button', () => {
        const {container, onSort} = renderGrid();

        fireEvent.click(screen.getByText('id'));
        expect(onSort).not.toHaveBeenCalled();
        expect(container.querySelectorAll('th')[1]).toHaveClass('bg-accent-primary/20');

        // Plain click replaces the selection instead of adding to it.
        fireEvent.click(screen.getByText('name'));
        expect(container.querySelectorAll('th')[1]).not.toHaveClass('bg-accent-primary/20');
        expect(container.querySelectorAll('th')[2]).toHaveClass('bg-accent-primary/20');

        fireEvent.click(screen.getAllByLabelText('dataGrid.sortByAsc')[0]);
        expect(onSort).toHaveBeenCalledWith('id', {additive: false});
    });

    it('passes Shift+click as an additive sort action', () => {
        const {onSort} = renderGrid();

        fireEvent.click(screen.getAllByLabelText('dataGrid.sortByAsc')[0], {shiftKey: true});

        expect(onSort).toHaveBeenCalledWith('id', {additive: true});
    });

    it.each([
        ['Enter', {key: 'Enter'}],
        ['Space', {key: ' '}],
    ])('sort button uses %s for primary sorting exactly once', (_, keyEvent) => {
        const {container, onSort} = renderGrid();
        const sortButton = screen.getAllByLabelText('dataGrid.sortByAsc')[0];

        fireEvent.keyDown(sortButton, keyEvent);

        expect(onSort).toHaveBeenCalledTimes(1);
        expect(onSort).toHaveBeenCalledWith('id', {additive: false});
        expect(container.querySelectorAll('th')[1]).not.toHaveClass('bg-accent-primary/20');
    });

    it('sort button preserves Shift+Enter as one additive sort action', () => {
        const {container, onSort} = renderGrid();
        const sortButton = screen.getAllByLabelText('dataGrid.sortByAsc')[0];

        fireEvent.keyDown(sortButton, {key: 'Enter', shiftKey: true});

        expect(onSort).toHaveBeenCalledTimes(1);
        expect(onSort).toHaveBeenCalledWith('id', {additive: true, keyboardColumnIndex: 0});
        expect(container.querySelectorAll('th')[1]).not.toHaveClass('bg-accent-primary/20');
    });

    it.each([false, true])(
        'focuses a sort button by logical column identity (transposed=%s)',
        (transposed) => {
            const ref = createRef<DataGridCommandTarget>();
            const {container} = render(
                <DataGrid
                    ref={ref}
                    columns={columns}
                    data={data}
                    selectedRows={new Set()}
                    onSort={vi.fn()}
                    readonly
                    transposed={transposed}
                />,
            );
            // Address the button by its logical result column, not by screen
            // position: transposed render order is not the header order.
            const nameButton = container.querySelector<HTMLButtonElement>(
                'button[data-sort-column-index="1"]',
            )!;
            expect(ref.current?.focusSortButton(1, 'name')).toBe(true);
            expect(nameButton).toHaveFocus();
            expect(ref.current?.focusSortButton(1, 'id')).toBe(false);
            expect(nameButton).toHaveFocus();
        },
    );

    it('does not activate the parent header for unrelated keys in a nested control', () => {
        const {container, onSort} = renderGrid();
        const sortButton = screen.getAllByLabelText('dataGrid.sortByAsc')[0];

        fireEvent.keyDown(sortButton, {key: 'Escape'});

        expect(onSort).not.toHaveBeenCalled();
        expect(container.querySelectorAll('th')[1]).not.toHaveClass('bg-accent-primary/20');
    });

    it.each([false, true])(
        'shows accessible numeric priorities when multiple columns are sorted (transposed=%s)',
        (transposed) => {
            const {container} = renderGrid(vi.fn(), 'id ASC, name DESC', transposed);
            const priorityButtons = container.querySelectorAll(
                'button[aria-label*="dataGrid.sortPriority"]',
            );

            expect(priorityButtons).toHaveLength(2);
            // Resolve each badge by its logical result column, never by screen
            // order: the transposed layout renders fields as rows.
            const idButton = container.querySelector<HTMLButtonElement>(
                'button[data-sort-column-index="0"]',
            )!;
            const nameButton = container.querySelector<HTMLButtonElement>(
                'button[data-sort-column-index="1"]',
            )!;
            expect(idButton).toHaveAttribute(
                'aria-label',
                expect.stringContaining('dataGrid.sortPriority'),
            );
            expect(idButton.querySelector('span[aria-hidden="true"]')).toHaveTextContent('1');
            expect(nameButton.querySelector('span[aria-hidden="true"]')).toHaveTextContent('2');
        },
    );

    it.each([false, true])(
        'uses the ORDER BY position for a column after an opaque expression (transposed=%s)',
        (transposed) => {
            const {container} = renderGrid(vi.fn(), "COALESCE(name, '') ASC, id DESC", transposed);
            const priorityButtons = container.querySelectorAll(
                'button[aria-label*="dataGrid.sortPriority"]',
            );

            expect(priorityButtons).toHaveLength(1);
            const idButton = container.querySelector<HTMLButtonElement>(
                'button[data-sort-column-index="0"]',
            )!;
            expect(idButton.querySelector('span[aria-hidden="true"]')).toHaveTextContent('2');
        },
    );

    it('does not show a priority badge for a single sort key and keeps its action label', () => {
        const {container} = renderGrid(vi.fn(), 'id ASC');

        expect(container.querySelectorAll('button > span[aria-hidden="true"]')).toHaveLength(0);
        expect(screen.getByLabelText('dataGrid.sortByDesc')).toBeInTheDocument();
    });

    it('copies only the selected columns with Cmd/Ctrl+C', async () => {
        renderGrid();

        fireEvent.click(screen.getByText('id'), {metaKey: true});
        fireEvent.keyDown(document, {key: 'c', metaKey: true});

        await waitFor(() => expect(writeText).toHaveBeenCalled());
        const copied = writeText.mock.calls[0][0] as string;
        expect(copied).toContain('id');
        expect(copied).not.toContain('Alice');
        await waitFor(() =>
            expect(showToastMock).toHaveBeenCalledWith('dataGrid.copiedRows', {
                kind: 'success',
            }),
        );
    });

    it('Shift+click range-selects columns from the anchor', async () => {
        renderGrid();

        fireEvent.click(screen.getByText('id'), {metaKey: true});
        fireEvent.click(screen.getByText('name'), {shiftKey: true});
        fireEvent.keyDown(document, {key: 'c', metaKey: true});

        await waitFor(() => expect(writeText).toHaveBeenCalled());
        const copied = writeText.mock.calls[0][0] as string;
        expect(copied).toContain('Alice');
    });

    it('row selection clears column selection and vice versa', () => {
        const {container} = renderGrid();

        fireEvent.click(screen.getByText('id'), {metaKey: true});
        expect(container.querySelectorAll('th')[1]).toHaveClass('bg-accent-primary/20');

        // Click the row-number cell of the first row → column selection clears.
        fireEvent.click(container.querySelector('tbody tr td')!);
        expect(container.querySelectorAll('th')[1]).not.toHaveClass('bg-accent-primary/20');
    });

    it('header context menu offers select column and copy selected columns', async () => {
        const {container} = renderGrid();

        fireEvent.contextMenu(container.querySelectorAll('th')[1]);
        fireEvent.click(await screen.findByText('dataGrid.selectColumn'));
        expect(container.querySelectorAll('th')[1]).toHaveClass('bg-accent-primary/20');

        fireEvent.contextMenu(container.querySelectorAll('th')[1]);
        const item = await screen.findByText('dataGrid.copySelectedColumns');
        fireEvent.click(item);

        await waitFor(() => expect(writeText).toHaveBeenCalled());
        const copied = writeText.mock.calls[0][0] as string;
        expect(copied).not.toContain('Alice');
    });

    it('Ctrl+click on macOS (contextmenu event) toggles the column without opening the menu', () => {
        const {container} = renderGrid();

        // macOS turns Ctrl+click into a contextmenu event on the header.
        fireEvent.contextMenu(container.querySelectorAll('th')[1], {
            ctrlKey: true,
        });

        expect(container.querySelectorAll('th')[1]).toHaveClass('bg-accent-primary/20');
        expect(screen.queryByText('dataGrid.copyColumnName')).toBeNull();
    });
});

describe('DataGrid cell range selection', () => {
    const columns = ['id', 'name', 'city'];
    const data: unknown[][] = [
        [1, 'Alice', 'Portland'],
        [2, 'Bob', 'Seattle'],
        [3, 'Cara', 'Denver'],
    ];

    const writeText = vi.fn().mockResolvedValue(undefined);

    beforeEach(() => {
        writeText.mockClear();
        showToastMock.mockClear();
        Object.defineProperty(navigator, 'clipboard', {
            value: {writeText},
            configurable: true,
        });
    });

    const renderGrid = (tableName?: string) =>
        render(
            <DataGrid
                columns={columns}
                data={data}
                tableName={tableName}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                readonly
            />,
        );

    it('Shift+click extends a rectangular range from the focused cell', () => {
        renderGrid();

        fireEvent.click(screen.getByText('Alice'));
        fireEvent.click(screen.getByText('Seattle'), {shiftKey: true});

        // Range rows 0-1 × cols 1-2 highlighted; outside cells are not.
        expect(screen.getByText('Alice').closest('td')).toHaveClass('bg-accent-primary/15');
        expect(screen.getByText('Seattle').closest('td')).toHaveClass('bg-accent-primary/15');
        expect(screen.getByText('Cara').closest('td')).not.toHaveClass('bg-accent-primary/15');
        expect(screen.getByText('Denver').closest('td')).not.toHaveClass('bg-accent-primary/15');
    });

    it('shows and copies numeric selection summary values', () => {
        render(
            <DataGrid
                columns={['value', 'label']}
                data={[
                    [10, 'A'],
                    [20, 'B'],
                    [30, 'C'],
                ]}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                readonly
            />,
        );

        fireEvent.click(screen.getByText('10'));
        fireEvent.click(screen.getByText('30'), {shiftKey: true});

        expect(screen.getByText('dataGrid.selectionCount').nextElementSibling).toHaveTextContent(
            '3',
        );
        expect(
            screen.getByText('dataGrid.selectionNullCount').nextElementSibling,
        ).toHaveTextContent('0');
        expect(screen.getByText('dataGrid.selectionSum').nextElementSibling).toHaveTextContent(
            '60',
        );
        expect(screen.getByText('dataGrid.selectionAverage').nextElementSibling).toHaveTextContent(
            '20',
        );
        expect(screen.getByText('dataGrid.selectionMinimum').nextElementSibling).toHaveTextContent(
            '10',
        );
        expect(screen.getByText('dataGrid.selectionMaximum').nextElementSibling).toHaveTextContent(
            '30',
        );

        fireEvent.click(screen.getByText('dataGrid.selectionSum').closest('button')!);
        expect(writeText).toHaveBeenCalledWith('60');
    });

    it('shows and copies the NULL count for a mixed selection', () => {
        render(
            <DataGrid
                columns={['value', 'label']}
                data={[
                    [null, 'A'],
                    ['', 'B'],
                    ['NULL', 'C'],
                    [0, 'D'],
                ]}
                readonly
            />,
        );

        fireEvent.click(screen.getAllByLabelText('dataGrid.selectColumn')[0]);

        expect(screen.getByText('dataGrid.selectionCount').nextElementSibling).toHaveTextContent(
            '4',
        );
        expect(
            screen.getByText('dataGrid.selectionNullCount').nextElementSibling,
        ).toHaveTextContent('1');
        expect(screen.getByText('dataGrid.selectionSum').nextElementSibling).toHaveTextContent('0');

        fireEvent.click(screen.getByText('dataGrid.selectionNullCount').closest('button')!);
        expect(writeText).toHaveBeenCalledWith('1');
        expect(translationMock).toHaveBeenCalledWith('dataGrid.selectionCopy', {
            label: 'dataGrid.selectionNullCount',
            value: '1',
        });
    });

    it('shows the NULL count for an all-NULL selection without numeric metrics', () => {
        render(
            <DataGrid
                columns={['value', 'label']}
                data={[
                    [null, 'A'],
                    [null, 'B'],
                ]}
                readonly
            />,
        );

        fireEvent.click(screen.getAllByLabelText('dataGrid.selectColumn')[0]);

        expect(screen.getByText('dataGrid.selectionCount').nextElementSibling).toHaveTextContent(
            '2',
        );
        expect(
            screen.getByText('dataGrid.selectionNullCount').nextElementSibling,
        ).toHaveTextContent('2');
        expect(screen.queryByText('dataGrid.selectionSum')).not.toBeInTheDocument();
    });

    it('shows the NULL count for a text-only selection', () => {
        render(
            <DataGrid
                columns={['value', 'label']}
                data={[
                    ['abc', 'A'],
                    ['NULL', 'B'],
                    [null, 'C'],
                ]}
                readonly
            />,
        );

        fireEvent.click(screen.getAllByLabelText('dataGrid.selectColumn')[0]);

        expect(screen.getByText('dataGrid.selectionCount').nextElementSibling).toHaveTextContent(
            '3',
        );
        expect(
            screen.getByText('dataGrid.selectionNullCount').nextElementSibling,
        ).toHaveTextContent('1');
        expect(screen.queryByText('dataGrid.selectionSum')).not.toBeInTheDocument();
    });

    it('does not count an auto-increment insertion placeholder as NULL', () => {
        const {container} = render(
            <DataGrid
                columns={['id', 'note']}
                data={[]}
                autoIncrementColumns={['id']}
                pendingInsertions={{
                    draft: {
                        tempId: 'draft',
                        data: {id: null, note: null},
                        displayIndex: 0,
                    },
                }}
                readonly
            />,
        );
        const cellAt = (rowIndex: number, colIndex: number) =>
            container.querySelector(
                `tr[data-row-index="${rowIndex}"] td[data-col-index="${colIndex}"]`,
            )!;

        expect(cellAt(0, 0)).toHaveTextContent('<generated>');
        fireEvent.click(cellAt(0, 0));
        fireEvent.click(cellAt(0, 1), {shiftKey: true});

        expect(screen.getByText('dataGrid.selectionCount').nextElementSibling).toHaveTextContent(
            '2',
        );
        expect(
            screen.getByText('dataGrid.selectionNullCount').nextElementSibling,
        ).toHaveTextContent('1');
        expect(screen.queryByText('dataGrid.selectionSum')).not.toBeInTheDocument();
    });

    it('summarizes an entire selected column', () => {
        render(<DataGrid columns={['amount']} data={[[10], [20]]} readonly />);

        fireEvent.click(screen.getByLabelText('dataGrid.selectColumn'));

        expect(screen.getByLabelText('dataGrid.selectionSummary')).toBeInTheDocument();
        expect(screen.getByText('dataGrid.selectionCount').nextElementSibling).toHaveTextContent(
            '2',
        );
        expect(screen.getByText('dataGrid.selectionSum').nextElementSibling).toHaveTextContent(
            '30',
        );
        expect(screen.getByText('dataGrid.selectionAverage').nextElementSibling).toHaveTextContent(
            '15',
        );
    });

    it('uses staged cell values in a selected column', () => {
        render(
            <DataGrid
                columns={['id', 'amount']}
                data={[
                    [1, 10],
                    [2, 20],
                ]}
                pkColumns={['id']}
                pendingChanges={{
                    [serializePkKey({id: 2})]: {
                        pkOriginalValue: {id: 2},
                        changes: {amount: 25},
                    },
                }}
                readonly
            />,
        );

        fireEvent.click(screen.getAllByLabelText('dataGrid.selectColumn')[1]);

        expect(screen.getByText('dataGrid.selectionCount').nextElementSibling).toHaveTextContent(
            '2',
        );
        expect(screen.getByText('dataGrid.selectionSum').nextElementSibling).toHaveTextContent(
            '35',
        );
    });

    it('does not serialize keyless row identities when no selected cells have pending edits', () => {
        const largeIdentityValue = 'x'.repeat(100_000);
        const stringifyCalls = trackStringifyCalls();
        try {
            render(
                <DataGrid
                    columns={['id', 'payload', 'amount']}
                    data={[
                        [1, largeIdentityValue, 10],
                        [2, largeIdentityValue, 20],
                    ]}
                    pkColumns={['id', 'payload', 'amount']}
                    hiddenColumns={new Set([1])}
                    pendingChanges={{}}
                    readonly
                />,
            );

            stringifyCalls.calls.length = 0;
            fireEvent.click(screen.getAllByLabelText('dataGrid.selectColumn')[1]);

            expect(
                screen.getByText('dataGrid.selectionCount').nextElementSibling,
            ).toHaveTextContent('2');
            expect(screen.getByText('dataGrid.selectionSum').nextElementSibling).toHaveTextContent(
                '30',
            );
            expect(
                stringifyCalls.calls.filter(
                    ({value, stack}) =>
                        value !== null &&
                        typeof value === 'object' &&
                        'payload' in value &&
                        value.payload === largeIdentityValue &&
                        stack.includes('addCell'),
                ),
            ).toHaveLength(0);
        } finally {
            stringifyCalls.restore();
        }
    });

    it('does not resolve identities for pending changes on unselected columns', () => {
        const largeIdentityValue = 'x'.repeat(100_000);
        const stringifyCalls = trackStringifyCalls();
        try {
            render(
                <DataGrid
                    columns={['id', 'payload', 'amount']}
                    data={[
                        [1, largeIdentityValue, 10],
                        [2, largeIdentityValue, 20],
                    ]}
                    pkColumns={['id', 'payload', 'amount']}
                    hiddenColumns={new Set([1])}
                    pendingChanges={{
                        unrelated: {
                            pkOriginalValue: {},
                            changes: {payload: 'updated'},
                        },
                    }}
                    readonly
                />,
            );

            stringifyCalls.calls.length = 0;
            fireEvent.click(screen.getAllByLabelText('dataGrid.selectColumn')[1]);

            expect(screen.getByText('dataGrid.selectionSum').nextElementSibling).toHaveTextContent(
                '30',
            );
            expect(
                stringifyCalls.calls.filter(
                    ({value, stack}) =>
                        value !== null &&
                        typeof value === 'object' &&
                        'payload' in value &&
                        value.payload === largeIdentityValue &&
                        stack.includes('addCell'),
                ),
            ).toHaveLength(0);
        } finally {
            stringifyCalls.restore();
        }
    });

    it('bounds and memoizes pending-change inspection and suppresses summaries when edits may be beyond the limit', () => {
        const pendingChanges: Record<
            string,
            {pkOriginalValue: unknown; changes: Record<string, unknown>}
        > = {};
        let unrelatedEntryReads = 0;
        for (let index = 0; index < 20_000; index++) {
            pendingChanges[`unrelated-${index}`] = {
                pkOriginalValue: {},
                changes: {payload: 'ignored'},
            };
        }
        pendingChanges[serializePkKey({id: 2})] = {
            pkOriginalValue: {id: 2},
            changes: {amount: 50},
        };
        const trackedPendingChanges = new Proxy(pendingChanges, {
            get(target, property, receiver) {
                if (typeof property === 'string' && property.startsWith('unrelated-')) {
                    unrelatedEntryReads++;
                }
                return Reflect.get(target, property, receiver);
            },
        });

        render(
            <DataGrid
                columns={['id', 'amount']}
                data={[
                    [1, 10],
                    [2, 20],
                ]}
                pkColumns={['id']}
                pendingChanges={trackedPendingChanges}
                readonly
            />,
        );

        const readsAfterInitialRender = unrelatedEntryReads;
        fireEvent.click(screen.getAllByLabelText('dataGrid.selectColumn')[1]);

        expect(readsAfterInitialRender).toBeLessThanOrEqual(10_000);
        expect(unrelatedEntryReads).toBe(readsAfterInitialRender);
        expect(screen.queryByLabelText('dataGrid.selectionSummary')).not.toBeInTheDocument();
    });

    it('serializes a selected row identity only once when resolving a pending override', () => {
        const pkKey = serializePkKey({id: 1});
        const stringifyCalls = trackStringifyCalls();
        try {
            const {container} = render(
                <DataGrid
                    columns={['id', 'amount']}
                    data={[[1, 10]]}
                    pkColumns={['id']}
                    pendingChanges={{
                        [pkKey]: {
                            pkOriginalValue: {id: 1},
                            changes: {amount: 20},
                        },
                    }}
                    readonly
                />,
            );
            stringifyCalls.calls.length = 0;

            fireEvent.click(container.querySelector('tr[data-row-index="0"] td')!);

            expect(screen.getByText('dataGrid.selectionSum').nextElementSibling).toHaveTextContent(
                '21',
            );
            expect(
                stringifyCalls.calls.filter(
                    ({value, stack}) =>
                        value !== null &&
                        typeof value === 'object' &&
                        'id' in value &&
                        Object.keys(value).length === 1 &&
                        value.id === 1 &&
                        stack.includes('addCell'),
                ),
            ).toHaveLength(1);
        } finally {
            stringifyCalls.restore();
        }
    });

    it('resolves pending edits for JSON-compatible object identity values', () => {
        const firstId = {region: 'west', sequence: 1};
        const secondId = {region: 'east', sequence: 2};
        render(
            <DataGrid
                columns={['id', 'amount']}
                data={[
                    [firstId, 10],
                    [secondId, 20],
                ]}
                pkColumns={['id']}
                pendingChanges={{
                    [serializePkKey({id: firstId})]: {
                        pkOriginalValue: {id: firstId},
                        changes: {amount: 15},
                    },
                }}
                readonly
            />,
        );

        fireEvent.click(screen.getAllByLabelText('dataGrid.selectColumn')[1]);

        expect(screen.getByText('dataGrid.selectionSum').nextElementSibling).toHaveTextContent(
            '35',
        );
    });

    it('summarizes an entire selected row', () => {
        const {container} = render(
            <DataGrid
                columns={['first', 'second']}
                data={[
                    [10, 20],
                    [30, 40],
                ]}
                readonly
            />,
        );

        fireEvent.click(container.querySelector('tr[data-row-index="0"] td')!);

        expect(screen.getByLabelText('dataGrid.selectionSummary')).toBeInTheDocument();
        expect(screen.getByText('dataGrid.selectionCount').nextElementSibling).toHaveTextContent(
            '2',
        );
        expect(screen.getByText('dataGrid.selectionSum').nextElementSibling).toHaveTextContent(
            '30',
        );
        expect(screen.getByText('dataGrid.selectionMinimum').nextElementSibling).toHaveTextContent(
            '10',
        );
        expect(screen.getByText('dataGrid.selectionMaximum').nextElementSibling).toHaveTextContent(
            '20',
        );
    });

    it('suppresses the entire summary when pending resolution exceeds the keyless identity budget', () => {
        const largeIdentityValue = 'x'.repeat(5_000);
        render(
            <DataGrid
                columns={['id', 'payload', 'amount']}
                data={[
                    [1, largeIdentityValue, 10],
                    [2, largeIdentityValue, 20],
                ]}
                pkColumns={['id', 'payload', 'amount']}
                hiddenColumns={new Set([1])}
                pendingChanges={{
                    unrelated: {
                        pkOriginalValue: {},
                        changes: {amount: 30},
                    },
                }}
                readonly
            />,
        );

        fireEvent.click(screen.getAllByLabelText('dataGrid.selectColumn')[1]);

        expect(screen.queryByLabelText('dataGrid.selectionSummary')).not.toBeInTheDocument();
    });

    it('keeps grid shortcuts active after clicking a selection-summary value', () => {
        const onSelectionChange = vi.fn();
        const Harness = () => {
            const [selectedRows, setSelectedRows] = useState<Set<number>>(new Set());
            return (
                <DataGrid
                    columns={['first', 'second']}
                    data={[
                        [10, 20],
                        [30, 40],
                    ]}
                    selectedRows={selectedRows}
                    onSelectionChange={(next) => {
                        onSelectionChange(next);
                        setSelectedRows(next);
                    }}
                    readonly
                />
            );
        };
        const {container} = render(<Harness />);

        fireEvent.click(container.querySelector('tr[data-row-index="0"] td')!);
        const summaryValue = screen.getByText('dataGrid.selectionCount').closest('button')!;
        fireEvent.mouseDown(summaryValue);
        fireEvent.click(summaryValue);
        fireEvent.keyDown(document, {key: 'a', metaKey: true});

        expect(onSelectionChange).toHaveBeenLastCalledWith(new Set([0, 1]));
    });

    it('deactivates the grid when the user clicks outside the complete grid', () => {
        const onSelectionChange = vi.fn();
        const Harness = () => {
            const [selectedRows, setSelectedRows] = useState<Set<number>>(new Set());
            return (
                <>
                    <button data-testid="outside-grid">Outside</button>
                    <DataGrid
                        columns={['first', 'second']}
                        data={[
                            [10, 20],
                            [30, 40],
                        ]}
                        selectedRows={selectedRows}
                        onSelectionChange={(next) => {
                            onSelectionChange(next);
                            setSelectedRows(next);
                        }}
                        readonly
                    />
                </>
            );
        };
        const {container} = render(<Harness />);

        fireEvent.click(container.querySelector('tr[data-row-index="0"] td')!);
        const summaryValue = screen.getByText('dataGrid.selectionCount').closest('button')!;
        fireEvent.mouseDown(summaryValue);
        fireEvent.click(summaryValue);
        fireEvent.mouseDown(screen.getByTestId('outside-grid'));
        fireEvent.keyDown(document, {key: 'a', metaKey: true});

        expect(onSelectionChange).toHaveBeenCalledTimes(1);
    });

    it('does not activate grid paste shortcuts from the find bar', () => {
        readClipboardMock.mockReset();
        readClipboardMock.mockResolvedValue(null);
        const {container} = render(
            <KeybindingsContext.Provider
                value={{
                    shortcuts: [],
                    matchesShortcut: (event, id) =>
                        id === 'find_in_grid' && event.ctrlKey && event.key.toLowerCase() === 'f',
                    saveOverride: async () => {},
                    resetOverride: async () => {},
                    overrides: {},
                    isMac: false,
                }}
            >
                <DataGrid columns={['value']} data={[[42]]} />
            </KeybindingsContext.Provider>,
        );
        const cell = container.querySelector('tr[data-row-index="0"] td')!;
        fireEvent.click(cell);
        fireEvent.keyDown(container.querySelector('div[tabindex="0"]')!, {
            key: 'f',
            ctrlKey: true,
        });

        const findInput = screen.getByRole('searchbox', {name: 'dataGrid.find.label'});
        fireEvent.mouseDown(findInput);
        fireEvent.keyDown(document, {key: 'v', ctrlKey: true});

        expect(readClipboardMock).not.toHaveBeenCalled();
    });

    it('does not stage a pending clipboard paste into a newly active grid', async () => {
        let resolveClipboard!: (text: string | null) => void;
        const activeTabStaging = vi.fn();
        let activeTabId = 'first-tab';
        readClipboardMock.mockReset();
        readClipboardMock.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveClipboard = resolve;
                }),
        );
        const {container, rerender} = render(
            <DataGrid
                key={activeTabId}
                columns={['id', 'value']}
                data={[[1, 'first']]}
                tableName="records"
                pkColumns={['id']}
                onPendingChange={() => activeTabStaging(activeTabId)}
            />,
        );

        const cell = container.querySelector('tr[data-row-index="0"] td[data-col-index="1"]')!;
        fireEvent.mouseDown(cell);
        fireEvent.click(cell);
        fireEvent.keyDown(document, {key: 'v', ctrlKey: true});
        await waitFor(() => expect(readClipboardMock).toHaveBeenCalledOnce());

        activeTabId = 'second-tab';
        rerender(
            <DataGrid
                key={activeTabId}
                columns={['id', 'value']}
                data={[[2, 'second']]}
                tableName="records"
                pkColumns={['id']}
                onPendingChange={() => activeTabStaging(activeTabId)}
            />,
        );
        await act(async () => resolveClipboard('stale paste'));

        expect(activeTabStaging).not.toHaveBeenCalled();
    });

    it('counts overlapping row and column selections only once', () => {
        render(
            <DataGrid
                columns={['first', 'second']}
                data={[
                    [1, 10],
                    [2, 20],
                ]}
                selectedRows={new Set([0])}
                onSelectionChange={vi.fn()}
                readonly
            />,
        );

        fireEvent.click(screen.getAllByLabelText('dataGrid.selectColumn')[0]);

        expect(screen.getByText('dataGrid.selectionCount').nextElementSibling).toHaveTextContent(
            '3',
        );
        expect(screen.getByText('dataGrid.selectionSum').nextElementSibling).toHaveTextContent(
            '13',
        );
    });

    it.each([
        {colIndex: 0, count: '2', sum: '3', average: '1.5', minimum: '1', maximum: '2'},
        {colIndex: 1, count: '2', sum: '30', average: '15', minimum: '10', maximum: '20'},
    ])('summarizes logical duplicate-name column $colIndex', (expected) => {
        render(
            <DataGrid
                columns={['x', 'x']}
                data={[
                    [1, 10],
                    [2, 20],
                ]}
                readonly
            />,
        );

        fireEvent.click(screen.getAllByLabelText('dataGrid.selectColumn')[expected.colIndex]);

        for (const [key, value] of Object.entries(expected)) {
            if (key === 'colIndex') continue;
            const label = `dataGrid.selection${key[0].toUpperCase()}${key.slice(1)}`;
            expect(screen.getByText(label).nextElementSibling).toHaveTextContent(String(value));
        }
    });

    it('uses indexed originals with name-keyed staged edits for duplicate columns', () => {
        render(
            <DataGrid
                columns={['id', 'x', 'x']}
                data={[
                    [1, 1, 10],
                    [2, 2, 20],
                ]}
                pkColumns={['id']}
                pendingChanges={{
                    [serializePkKey({id: 1})]: {
                        pkOriginalValue: {id: 1},
                        changes: {x: 11},
                    },
                }}
                readonly
            />,
        );

        fireEvent.click(screen.getAllByLabelText('dataGrid.selectColumn')[1]);
        expect(screen.getByText('dataGrid.selectionSum').nextElementSibling).toHaveTextContent(
            '13',
        );

        fireEvent.click(screen.getAllByLabelText('dataGrid.selectColumn')[2]);
        expect(screen.getByText('dataGrid.selectionSum').nextElementSibling).toHaveTextContent(
            '31',
        );
    });

    it('removes the summary when a range is collapsed to one cell', () => {
        renderGrid();

        fireEvent.click(screen.getByText('Alice'));
        fireEvent.click(screen.getByText('Seattle'), {shiftKey: true});
        expect(screen.getByLabelText('dataGrid.selectionSummary')).toBeInTheDocument();
        expect(screen.getByText('dataGrid.selectionCount')).toBeInTheDocument();

        fireEvent.click(screen.getByText('Alice'));
        expect(screen.queryByLabelText('dataGrid.selectionSummary')).not.toBeInTheDocument();
        expect(screen.queryByText('dataGrid.selectionCount')).not.toBeInTheDocument();
    });

    it('excludes typed ZIP strings while aggregating DECIMAL strings', () => {
        render(
            <DataGrid
                columns={['zip', 'amount']}
                data={[
                    ['00123', '9007199254740993.25'],
                    ['90210', '0.75'],
                ]}
                columnMetadata={[
                    {
                        name: 'zip',
                        data_type: 'TEXT',
                        is_pk: false,
                        is_nullable: false,
                        is_auto_increment: false,
                    },
                    {
                        name: 'amount',
                        data_type: 'DECIMAL(30,2)',
                        is_pk: false,
                        is_nullable: false,
                        is_auto_increment: false,
                    },
                ]}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                readonly
            />,
        );

        fireEvent.click(screen.getByText('00123'));
        fireEvent.click(screen.getByText('0.75'), {shiftKey: true});

        expect(screen.getByText('dataGrid.selectionCount').nextElementSibling).toHaveTextContent(
            '4',
        );
        expect(screen.getByText('dataGrid.selectionSum').nextElementSibling).toHaveTextContent(
            '9007199254740994',
        );
        expect(screen.getByText('dataGrid.selectionAverage').nextElementSibling).toHaveTextContent(
            '4503599627370497',
        );
        expect(screen.getByText('dataGrid.selectionMinimum').nextElementSibling).toHaveTextContent(
            '0.75',
        );
        expect(screen.getByText('dataGrid.selectionMaximum').nextElementSibling).toHaveTextContent(
            '9007199254740993.25',
        );
    });

    it('excludes hidden columns from an existing range', () => {
        const props = {
            columns: ['first', 'hidden', 'last'],
            data: [[10, 999, 20]],
            selectedRows: new Set<number>(),
            onSelectionChange: vi.fn(),
            readonly: true,
        };
        const {rerender} = render(<DataGrid {...props} hiddenColumns={new Set()} />);

        fireEvent.click(screen.getByText('10'));
        fireEvent.click(screen.getByText('20'), {shiftKey: true});
        expect(screen.getByText('dataGrid.selectionSum').nextElementSibling).toHaveTextContent(
            '1029',
        );

        rerender(<DataGrid {...props} hiddenColumns={new Set([1])} />);
        expect(screen.getByText('dataGrid.selectionCount').nextElementSibling).toHaveTextContent(
            '2',
        );
        expect(screen.getByText('dataGrid.selectionSum').nextElementSibling).toHaveTextContent(
            '30',
        );
    });

    it('copies only the range with Cmd/Ctrl+C', async () => {
        renderGrid();

        fireEvent.click(screen.getByText('Alice'));
        fireEvent.click(screen.getByText('Seattle'), {shiftKey: true});
        fireEvent.keyDown(document, {key: 'c', metaKey: true});

        await waitFor(() => expect(writeText).toHaveBeenCalled());
        const copied = writeText.mock.calls[0][0] as string;
        expect(copied.startsWith('name,city')).toBe(true);
        expect(copied).toContain('Alice,Portland');
        expect(copied).toContain('Bob,Seattle');
        expect(copied).not.toContain('Cara');
        await waitFor(() =>
            expect(showToastMock).toHaveBeenCalledWith('dataGrid.copiedCells', {
                kind: 'success',
            }),
        );
    });

    it('is mutually exclusive with column selection', () => {
        const {container} = renderGrid();

        fireEvent.click(screen.getByText('id'), {metaKey: true});
        expect(container.querySelectorAll('th')[1]).toHaveClass('bg-accent-primary/20');

        fireEvent.click(screen.getByText('Alice'));
        fireEvent.click(screen.getByText('Seattle'), {shiftKey: true});

        expect(container.querySelectorAll('th')[1]).not.toHaveClass('bg-accent-primary/20');
        expect(screen.getByText('Seattle').closest('td')).toHaveClass('bg-accent-primary/15');
    });

    it('plain click clears the range and moves the anchor', async () => {
        renderGrid();

        fireEvent.click(screen.getByText('Alice'));
        fireEvent.click(screen.getByText('Seattle'), {shiftKey: true});
        expect(screen.getByText('Seattle').closest('td')).toHaveClass('bg-accent-primary/15');

        fireEvent.click(screen.getByText('Cara'));
        expect(screen.getByText('Seattle').closest('td')).not.toHaveClass('bg-accent-primary/15');

        // New anchor: Shift+click now ranges from Cara's row only.
        fireEvent.click(screen.getByText('Denver'), {shiftKey: true});
        fireEvent.keyDown(document, {key: 'c', metaKey: true});

        await waitFor(() => expect(writeText).toHaveBeenCalled());
        const copied = writeText.mock.calls[0][0] as string;
        expect(copied).toContain('Cara,Denver');
        expect(copied).not.toContain('Alice');
    });

    it('offers Copy Range in the row context menu', async () => {
        renderGrid('users');

        fireEvent.click(screen.getByText('Alice'));
        fireEvent.click(screen.getByText('Seattle'), {shiftKey: true});

        fireEvent.contextMenu(screen.getByText('Portland'));
        fireEvent.click(await screen.findByText('dataGrid.copyRangeN'));

        await waitFor(() => expect(writeText).toHaveBeenCalled());
        const copied = writeText.mock.calls[0][0] as string;
        expect(copied).toContain('Alice,Portland');
        expect(copied).not.toContain('Cara');
    });
});

describe('DataGrid JSON context menu', () => {
    beforeEach(() => {
        openJsonViewerMock.mockReset();
        openJsonViewerMock.mockResolvedValue(undefined);
    });

    it('opens value-detected JSON cells in read-only grids without metadata', async () => {
        const payload = {status: 'ok'};
        const {container} = render(
            <DataGrid
                columns={['payload']}
                data={[[payload]]}
                tableName={null}
                pkColumns={null}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                readonly
            />,
        );

        fireEvent.contextMenu(container.querySelector('td[data-col-index="0"]')!);
        const openJsonItem = await screen.findByText('contextMenu.openJsonEditor');
        expect(screen.queryByText('dataGrid.setNull')).toBeNull();
        expect(screen.queryByText('contextMenu.openSidebar')).toBeNull();
        fireEvent.click(openJsonItem);

        await waitFor(() =>
            expect(openJsonViewerMock).toHaveBeenCalledWith(
                {
                    value: payload,
                    originalValue: payload,
                    columnName: 'payload',
                    rowLabel: 'Row 1',
                    readOnly: true,
                    cellKey: null,
                },
                undefined,
                undefined,
            ),
        );
    });

    it('opens value-detected JSON cells in tableless query results', async () => {
        const payload = {status: 'ok'};
        const {container} = render(
            <DataGrid
                columns={['payload']}
                data={[[payload]]}
                tableName={null}
                pkColumns={null}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
            />,
        );

        fireEvent.contextMenu(container.querySelector('td[data-col-index="0"]')!);
        const openJsonItem = await screen.findByText('contextMenu.openJsonEditor');
        expect(screen.queryByText('dataGrid.setNull')).toBeNull();
        expect(screen.queryByText('dataGrid.pasteCells')).toBeNull();
        expect(screen.queryByText('contextMenu.openSidebar')).toBeNull();
        fireEvent.click(openJsonItem);

        await waitFor(() =>
            expect(openJsonViewerMock).toHaveBeenCalledWith(
                {
                    value: payload,
                    originalValue: payload,
                    columnName: 'payload',
                    rowLabel: 'Row 1',
                    readOnly: true,
                    cellKey: null,
                },
                undefined,
                undefined,
            ),
        );
    });
});

describe('DataGrid UUID context menu', () => {
    it('stages a new UUID v4 for editable UUID columns', async () => {
        const onPendingChange = vi.fn();
        const {container} = render(
            <DataGrid
                columns={['id', 'token']}
                data={[[1, 'old-token']]}
                tableName="users"
                pkColumns={['id']}
                columnMetadata={[
                    {
                        name: 'id',
                        data_type: 'integer',
                        is_pk: true,
                        is_nullable: false,
                        is_auto_increment: false,
                    },
                    {
                        name: 'token',
                        data_type: 'UUID',
                        is_pk: false,
                        is_nullable: false,
                        is_auto_increment: false,
                    },
                ]}
                onPendingChange={onPendingChange}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
            />,
        );

        fireEvent.contextMenu(container.querySelector('td[data-col-index="1"]')!);
        fireEvent.click(await screen.findByText('dataGrid.setRandomUuid'));

        expect(onPendingChange).toHaveBeenCalledOnce();
        const [pkValue, columnName, value] = onPendingChange.mock.calls[0];
        expect(pkValue).toEqual({id: 1});
        expect(columnName).toBe('token');
        expect(value).toMatch(
            /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        );
    });

    it('stages a UUID on a pending insertion row', async () => {
        const onPendingInsertionChange = vi.fn();
        const {container} = render(
            <DataGrid
                columns={['id', 'token']}
                data={[[1, 'existing-token']]}
                tableName="users"
                pkColumns={['id']}
                pendingInsertions={{
                    pending: {
                        tempId: 'pending',
                        data: {id: 2, token: null},
                        displayIndex: 1,
                    },
                }}
                columnMetadata={[
                    {
                        name: 'id',
                        data_type: 'integer',
                        is_pk: true,
                        is_nullable: false,
                        is_auto_increment: false,
                    },
                    {
                        name: 'token',
                        data_type: 'uuid',
                        is_pk: false,
                        is_nullable: false,
                        is_auto_increment: false,
                    },
                ]}
                onPendingInsertionChange={onPendingInsertionChange}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
            />,
        );

        fireEvent.contextMenu(
            container.querySelector('tr[data-row-index="1"] td[data-col-index="1"]')!,
        );
        fireEvent.click(await screen.findByText('dataGrid.setRandomUuid'));

        expect(onPendingInsertionChange).toHaveBeenCalledOnce();
        const [tempId, columnName, value] = onPendingInsertionChange.mock.calls[0];
        expect(tempId).toBe('pending');
        expect(columnName).toBe('token');
        expect(value).toMatch(
            /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        );
    });

    it('does not offer the UUID action in a read-only grid', async () => {
        const {container} = render(
            <DataGrid
                columns={['token']}
                data={[['old-token']]}
                tableName="users"
                columnMetadata={[
                    {
                        name: 'token',
                        data_type: 'uniqueidentifier',
                        is_pk: false,
                        is_nullable: false,
                        is_auto_increment: false,
                    },
                ]}
                readonly
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
            />,
        );

        fireEvent.contextMenu(container.querySelector('td[data-col-index="0"]')!);

        expect(screen.queryByText('dataGrid.setRandomUuid')).toBeNull();
    });
});

describe('DataGrid sensitive-column masking (#485)', () => {
    // The file-level useSettings mock returns `{}`, so masking defaults to ON
    // with DEFAULT_MASKING_PATTERNS — a column named "email" masks by default.
    beforeAll(() => {
        vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(800);
        vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(400);
    });
    afterAll(() => {
        vi.restoreAllMocks();
    });

    const cellAt = (container: HTMLElement, rowIndex: number, colIndex: number) =>
        container.querySelector(
            `tr[data-row-index="${rowIndex}"] td[data-col-index="${colIndex}"]`,
        )!;

    const renderMaskedGrid = () =>
        render(
            <DataGrid
                columns={['id', 'email']}
                data={[
                    [1, 'alice@example.com'],
                    [2, 'bob@example.com'],
                ]}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                readonly
            />,
        );

    it('masks sensitive columns with a placeholder and hides the real value', () => {
        const {container} = renderMaskedGrid();

        expect(cellAt(container, 0, 1)).toHaveTextContent('••••••');
        expect(cellAt(container, 1, 1)).toHaveTextContent('••••••');
        expect(container).not.toHaveTextContent('alice@example.com');
        // Non-sensitive columns are untouched.
        expect(cellAt(container, 0, 0)).toHaveTextContent('1');
    });

    it('reveals a whole column from the header eye toggle', () => {
        const {container} = renderMaskedGrid();

        const headerToggle = container.querySelector('button[title="dataGrid.revealColumn"]')!;
        expect(headerToggle).toBeInTheDocument();
        fireEvent.click(headerToggle);

        expect(cellAt(container, 0, 1)).toHaveTextContent('alice@example.com');
        expect(cellAt(container, 1, 1)).toHaveTextContent('bob@example.com');
        // Toggling again re-masks the column.
        fireEvent.click(container.querySelector('button[title="dataGrid.maskColumn"]')!);
        expect(cellAt(container, 0, 1)).toHaveTextContent('••••••');
    });

    it('reveals only a single cell from its eye button', () => {
        const {container} = renderMaskedGrid();

        const cellToggle = cellAt(container, 1, 1).querySelector(
            'button[title="dataGrid.revealCell"]',
        )!;
        fireEvent.click(cellToggle);

        expect(cellAt(container, 1, 1)).toHaveTextContent('bob@example.com');
        expect(cellAt(container, 0, 1)).toHaveTextContent('••••••');

        // The revealed cell offers an eye-off toggle to re-mask just that cell.
        fireEvent.click(
            cellAt(container, 1, 1).querySelector('button[title="dataGrid.maskCell"]')!,
        );
        expect(cellAt(container, 1, 1)).toHaveTextContent('••••••');
    });

    it('keeps masked numeric values out of the summary until revealed', () => {
        const {container} = render(
            <DataGrid
                columns={['id', 'credit_card']}
                data={[
                    [1, '4111111111111111'],
                    [2, '5555555555554444'],
                ]}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                readonly
            />,
        );

        fireEvent.click(cellAt(container, 0, 0));
        fireEvent.click(cellAt(container, 1, 1), {shiftKey: true});
        const summary = screen.getByLabelText('dataGrid.selectionSummary');
        expect(screen.getByText('dataGrid.selectionCount').nextElementSibling).toHaveTextContent(
            '2',
        );
        expect(
            screen.getByText('dataGrid.selectionNullCount').nextElementSibling,
        ).toHaveTextContent('0');
        expect(screen.getByText('dataGrid.selectionSum').nextElementSibling).toHaveTextContent('3');
        expect(screen.getByText('dataGrid.selectionAverage').nextElementSibling).toHaveTextContent(
            '1.5',
        );
        expect(screen.getByText('dataGrid.selectionMinimum').nextElementSibling).toHaveTextContent(
            '1',
        );
        expect(screen.getByText('dataGrid.selectionMaximum').nextElementSibling).toHaveTextContent(
            '2',
        );
        expect(summary).not.toHaveTextContent('4111111111111111');
        expect(summary).not.toHaveTextContent('5555555555554444');

        fireEvent.click(
            cellAt(container, 0, 1).querySelector('button[title="dataGrid.revealCell"]')!,
        );
        expect(screen.getByText('dataGrid.selectionCount').nextElementSibling).toHaveTextContent(
            '3',
        );
        expect(
            screen.getByText('dataGrid.selectionNullCount').nextElementSibling,
        ).toHaveTextContent('0');
        expect(screen.getByText('dataGrid.selectionSum').nextElementSibling).toHaveTextContent(
            '4111111111111114',
        );
        expect(screen.getByText('dataGrid.selectionMinimum').nextElementSibling).toHaveTextContent(
            '1',
        );
        expect(screen.getByText('dataGrid.selectionMaximum').nextElementSibling).toHaveTextContent(
            '4111111111111111',
        );
        expect(summary).not.toHaveTextContent('5555555555554444');

        fireEvent.click(container.querySelector('button[title="dataGrid.revealColumn"]')!);
        expect(screen.getByText('dataGrid.selectionCount').nextElementSibling).toHaveTextContent(
            '4',
        );
        expect(
            screen.getByText('dataGrid.selectionNullCount').nextElementSibling,
        ).toHaveTextContent('0');
        expect(screen.getByText('dataGrid.selectionSum').nextElementSibling).toHaveTextContent(
            '9666666666665558',
        );
    });

    it('excludes hidden and masked cells from row and column summaries', () => {
        const {container} = render(
            <DataGrid
                columns={['amount', 'credit_card', 'hidden']}
                data={[
                    [10, '4111111111111111', 999],
                    [20, '5555555555554444', 888],
                ]}
                hiddenColumns={new Set([2])}
                readonly
            />,
        );

        fireEvent.click(container.querySelector('tr[data-row-index="0"] td')!);
        fireEvent.click(container.querySelector('tr[data-row-index="1"] td')!, {shiftKey: true});
        expect(screen.getByText('dataGrid.selectionCount').nextElementSibling).toHaveTextContent(
            '2',
        );
        expect(
            screen.getByText('dataGrid.selectionNullCount').nextElementSibling,
        ).toHaveTextContent('0');
        expect(screen.getByText('dataGrid.selectionSum').nextElementSibling).toHaveTextContent(
            '30',
        );

        fireEvent.click(screen.getAllByLabelText('dataGrid.selectColumn')[1]);
        expect(screen.queryByLabelText('dataGrid.selectionSummary')).not.toBeInTheDocument();

        fireEvent.click(container.querySelector('button[title="dataGrid.revealColumn"]')!);
        expect(screen.getByText('dataGrid.selectionCount').nextElementSibling).toHaveTextContent(
            '2',
        );
        expect(
            screen.getByText('dataGrid.selectionNullCount').nextElementSibling,
        ).toHaveTextContent('0');
        expect(screen.getByText('dataGrid.selectionSum').nextElementSibling).toHaveTextContent(
            '9666666666665555',
        );
    });

    it('copies the real value from a masked cell (display-only masking)', async () => {
        const writeText = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, 'clipboard', {
            value: {writeText},
            configurable: true,
        });
        const {container} = renderMaskedGrid();

        fireEvent.click(cellAt(container, 0, 1));
        fireEvent.keyDown(document, {key: 'c', metaKey: true});

        await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith('alice@example.com'));
    });

    it('does not open the editor on double-click while a cell is masked', () => {
        const {container} = render(
            <DataGrid
                columns={['id', 'email']}
                data={[[1, 'alice@example.com']]}
                tableName="users"
                pkColumns={['id']}
                columnMetadata={[
                    {
                        name: 'id',
                        data_type: 'integer',
                        is_pk: true,
                        is_nullable: false,
                        is_auto_increment: false,
                    },
                    {
                        name: 'email',
                        data_type: 'character varying(255)',
                        is_pk: false,
                        is_nullable: true,
                        is_auto_increment: false,
                    },
                ]}
                onPendingChange={vi.fn()}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
            />,
        );

        fireEvent.doubleClick(cellAt(container, 0, 1));

        expect(container.querySelector('textarea')).toBeNull();

        // After revealing the cell, editing works again.
        fireEvent.click(
            cellAt(container, 0, 1).querySelector('button[title="dataGrid.revealCell"]')!,
        );
        fireEvent.doubleClick(cellAt(container, 0, 1));
        expect(container.querySelector('textarea')).toBeInTheDocument();
    });
});

describe('DataGrid filter-by-value context menu', () => {
    const cellAt = (container: HTMLElement, rowIndex: number, colIndex: number) =>
        container.querySelector(
            `tr[data-row-index="${rowIndex}"] td[data-col-index="${colIndex}"]`,
        )!;

    const usersMetadata = [
        {
            name: 'id',
            data_type: 'integer',
            is_pk: true,
            is_nullable: false,
            is_auto_increment: false,
        },
        {
            name: 'name',
            data_type: 'character varying(255)',
            is_pk: false,
            is_nullable: true,
            is_auto_increment: false,
        },
        {
            name: 'email',
            data_type: 'character varying(255)',
            is_pk: false,
            is_nullable: true,
            is_auto_increment: false,
        },
        {
            name: 'avatar',
            data_type: 'bytea',
            is_pk: false,
            is_nullable: true,
            is_auto_increment: false,
        },
        {
            name: 'settings',
            data_type: 'jsonb',
            is_pk: false,
            is_nullable: true,
            is_auto_increment: false,
        },
    ];

    const renderUsersGrid = (overrides: Partial<ComponentProps<typeof DataGrid>> = {}) => {
        const onFilterByValue = vi.fn();
        const utils = render(
            <DataGrid
                columns={['id', 'name', 'email', 'avatar', 'settings']}
                data={[[1, 'Alice', 'alice@example.com', 'BLOB:3:image/png:AAEC', {theme: 'dark'}]]}
                tableName="users"
                pkColumns={['id']}
                columnMetadata={usersMetadata}
                onFilterByValue={onFilterByValue}
                // Read-only keeps the editing items (and their icons) out of the
                // menu; the filter items only depend on tableName.
                readonly
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                {...overrides}
            />,
        );
        return {...utils, onFilterByValue};
    };

    // The operators live in a "Filter by this value" flyout opened on hover.
    const openFilterSubmenu = async () => {
        fireEvent.mouseEnter(await screen.findByText('dataGrid.filterByValue'));
    };

    it('offers = / <> on a regular cell and passes the cell value', async () => {
        const {container, onFilterByValue} = renderUsersGrid();

        fireEvent.contextMenu(cellAt(container, 0, 1));
        await openFilterSubmenu();
        fireEvent.click(await screen.findByText('dataGrid.filterEquals'));

        expect(screen.queryByText('dataGrid.filterIsNull')).toBeNull();
        expect(onFilterByValue).toHaveBeenCalledWith(
            'name',
            '=',
            'Alice',
            'character varying(255)',
            {storedValue: 'Alice'},
        );
    });

    it('offers only IS NULL / IS NOT NULL on a masked cell and never passes its value', async () => {
        const {container, onFilterByValue} = renderUsersGrid();

        // "email" is masked by DEFAULT_MASKING_PATTERNS (settings mock is `{}`).
        expect(cellAt(container, 0, 2)).toHaveTextContent('••••••');
        fireEvent.contextMenu(cellAt(container, 0, 2));
        await openFilterSubmenu();

        expect(await screen.findByText('dataGrid.filterIsNull')).toBeInTheDocument();
        expect(screen.getByText('dataGrid.filterIsNotNull')).toBeInTheDocument();
        expect(screen.queryByText('dataGrid.filterEquals')).toBeNull();
        expect(screen.queryByText('dataGrid.filterNotEquals')).toBeNull();
        expect(screen.queryByText('dataGrid.filterContains')).toBeNull();

        fireEvent.click(screen.getByText('dataGrid.filterIsNotNull'));
        expect(onFilterByValue).toHaveBeenCalledWith(
            'email',
            'IS NOT NULL',
            null,
            'character varying(255)',
            undefined,
        );
        expect(JSON.stringify(onFilterByValue.mock.calls)).not.toContain('alice@example.com');
    });

    it('offers = / <> again once the masked cell is revealed', async () => {
        const {container} = renderUsersGrid();

        fireEvent.click(
            cellAt(container, 0, 2).querySelector('button[title="dataGrid.revealCell"]')!,
        );
        fireEvent.contextMenu(cellAt(container, 0, 2));
        await openFilterSubmenu();

        expect(await screen.findByText('dataGrid.filterEquals')).toBeInTheDocument();
        expect(screen.queryByText('dataGrid.filterIsNull')).toBeNull();
    });

    it('offers comparison operators on a numeric cell', async () => {
        const {container, onFilterByValue} = renderUsersGrid();

        fireEvent.contextMenu(cellAt(container, 0, 0));
        await openFilterSubmenu();

        for (const key of [
            'dataGrid.filterEquals',
            'dataGrid.filterNotEquals',
            'dataGrid.filterGreaterThan',
            'dataGrid.filterGreaterOrEqual',
            'dataGrid.filterLessThan',
        ]) {
            expect(await screen.findByText(key)).toBeInTheDocument();
        }
        expect(screen.queryByText('dataGrid.filterContains')).toBeNull();

        fireEvent.click(screen.getByText('dataGrid.filterLessOrEqual'));
        expect(onFilterByValue).toHaveBeenCalledWith('id', '<=', 1, 'integer', {storedValue: 1});
    });

    it('offers contains on a text cell', async () => {
        const {container, onFilterByValue} = renderUsersGrid();

        fireEvent.contextMenu(cellAt(container, 0, 1));
        await openFilterSubmenu();

        expect(screen.queryByText('dataGrid.filterGreaterThan')).toBeNull();
        fireEvent.click(await screen.findByText('dataGrid.filterContains'));
        expect(onFilterByValue).toHaveBeenCalledWith(
            'name',
            'contains',
            'Alice',
            'character varying(255)',
            {storedValue: 'Alice'},
        );
    });

    it('offers does not contain, starts with and ends with on a text cell', async () => {
        const {container, onFilterByValue} = renderUsersGrid();

        for (const [label, operator] of [
            ['dataGrid.filterNotContains', 'not contains'],
            ['dataGrid.filterStartsWith', 'starts with'],
            ['dataGrid.filterEndsWith', 'ends with'],
        ] as const) {
            fireEvent.contextMenu(cellAt(container, 0, 1));
            await openFilterSubmenu();
            fireEvent.click(await screen.findByText(label));
            expect(onFilterByValue).toHaveBeenLastCalledWith(
                'name',
                operator,
                'Alice',
                'character varying(255)',
                {storedValue: 'Alice'},
            );
        }
    });

    it('hides the items on BLOB and JSON cells', async () => {
        const {container} = renderUsersGrid();

        fireEvent.contextMenu(cellAt(container, 0, 3));
        // Wait for the menu itself, then check the filter items are absent.
        await screen.findByText('dataGrid.copyCell');
        expect(screen.queryByText('dataGrid.filterByValue')).toBeNull();
        fireEvent.keyDown(document, {key: 'Escape'});

        fireEvent.contextMenu(cellAt(container, 0, 4));
        await screen.findByText('contextMenu.openJsonEditor');
        expect(screen.queryByText('dataGrid.filterByValue')).toBeNull();
    });

    it('hides the items on pending insertion rows', async () => {
        const {container} = renderUsersGrid({
            pendingInsertions: {
                pending: {
                    tempId: 'pending',
                    data: {id: 2, name: 'Bob'},
                    displayIndex: 1,
                },
            },
        });

        fireEvent.contextMenu(cellAt(container, 1, 1));
        await screen.findByText('dataGrid.copyCell');
        expect(screen.queryByText('dataGrid.filterByValue')).toBeNull();
    });

    it('hides the items when there is no table (query results)', async () => {
        const {container} = renderUsersGrid({tableName: null});

        fireEvent.contextMenu(cellAt(container, 0, 1));
        await screen.findByText('dataGrid.copyCell');
        expect(screen.queryByText('dataGrid.filterByValue')).toBeNull();
    });
});

describe('DataGrid column statistics (#1001)', () => {
    const metadata = [
        {
            name: 'id',
            data_type: 'integer',
            is_pk: true,
            is_nullable: false,
            is_auto_increment: false,
        },
        {
            name: 'status',
            data_type: 'varchar(20)',
            is_pk: false,
            is_nullable: true,
            is_auto_increment: false,
        },
        // "email" matches the default masking patterns.
        {
            name: 'email',
            data_type: 'varchar(255)',
            is_pk: false,
            is_nullable: true,
            is_auto_increment: false,
        },
        {
            name: 'settings',
            data_type: 'jsonb',
            is_pk: false,
            is_nullable: true,
            is_auto_increment: false,
        },
    ];

    const stats = {
        rowCount: 3,
        nullCount: 0,
        distinctCount: 2,
        min: null,
        max: null,
        topValues: [
            {value: 'open', count: 2},
            {value: 'closed', count: 1},
        ],
        filtered: false,
    };

    const renderStatsGrid = (overrides: Partial<ComponentProps<typeof DataGrid>> = {}) => {
        const onFilterByValue = vi.fn();
        const onLoadColumnStats = vi.fn().mockResolvedValue(stats);
        const utils = render(
            <DataGrid
                columns={['id', 'status', 'email', 'settings']}
                data={[[1, 'open', 'a@example.com', {a: 1}]]}
                tableName="orders"
                columnMetadata={metadata}
                onFilterByValue={onFilterByValue}
                onLoadColumnStats={onLoadColumnStats}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                readonly
                {...overrides}
            />,
        );
        const header = (index: number) => utils.container.querySelectorAll('th')[index + 1];
        return {...utils, header, onFilterByValue, onLoadColumnStats};
    };

    it('opens the popover from the header menu and loads the stats only then', async () => {
        const {header, onLoadColumnStats} = renderStatsGrid();
        expect(onLoadColumnStats).not.toHaveBeenCalled();

        fireEvent.contextMenu(header(1));
        fireEvent.click(await screen.findByText('dataGrid.columnStatistics'));

        expect(await screen.findByRole('dialog')).toHaveTextContent('status');
        expect(onLoadColumnStats).toHaveBeenCalledTimes(1);
        expect(onLoadColumnStats).toHaveBeenCalledWith(
            'status',
            {distinct: true, minMax: false, topValues: true},
            expect.any(AbortSignal),
        );
        expect(screen.queryByText('dataGrid.copyColumnName')).toBeNull();
    });

    it('computes min / max for numeric columns', async () => {
        const {header, onLoadColumnStats} = renderStatsGrid();
        fireEvent.contextMenu(header(0));
        fireEvent.click(await screen.findByText('dataGrid.columnStatistics'));
        await screen.findByRole('dialog');
        expect(onLoadColumnStats).toHaveBeenCalledWith(
            'id',
            {distinct: true, minMax: true, topValues: true},
            expect.any(AbortSignal),
        );
    });

    it('only counts rows and NULLs for JSON columns', async () => {
        const {header, onLoadColumnStats} = renderStatsGrid();
        fireEvent.contextMenu(header(3));
        fireEvent.click(await screen.findByText('dataGrid.columnStatistics'));
        await screen.findByRole('dialog');
        expect(onLoadColumnStats).toHaveBeenCalledWith(
            'settings',
            {distinct: false, minMax: false, topValues: false},
            expect.any(AbortSignal),
        );
    });

    it('never asks a masked column for its values', async () => {
        const {header, onLoadColumnStats} = renderStatsGrid();
        fireEvent.contextMenu(header(2));
        fireEvent.click(await screen.findByText('dataGrid.columnStatistics'));
        await screen.findByRole('dialog');
        expect(onLoadColumnStats).toHaveBeenCalledWith(
            'email',
            {distinct: true, minMax: false, topValues: false},
            expect.any(AbortSignal),
        );
    });

    it('filters the table with = when a top value is clicked', async () => {
        const {header, onFilterByValue} = renderStatsGrid();
        fireEvent.contextMenu(header(1));
        fireEvent.click(await screen.findByText('dataGrid.columnStatistics'));

        const values = await screen.findAllByTitle('dataGrid.columnStats.filterBy');
        fireEvent.click(values[1]);

        expect(onFilterByValue).toHaveBeenCalledWith('status', '=', 'closed', 'varchar(20)');
        expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('aborts the load when the popover closes', async () => {
        let signal: AbortSignal | undefined;
        const onLoadColumnStats = vi.fn((_c: string, _s: unknown, sig: AbortSignal) => {
            signal = sig;
            return new Promise<never>(() => {});
        });
        const {header} = renderStatsGrid({onLoadColumnStats});
        fireEvent.contextMenu(header(1));
        fireEvent.click(await screen.findByText('dataGrid.columnStatistics'));
        fireEvent.click(await screen.findByRole('button', {name: 'common.cancel'}));

        expect(screen.queryByRole('dialog')).toBeNull();
        expect(signal?.aborted).toBe(true);
    });

    it.each([
        ['without a loader', {onLoadColumnStats: undefined}],
        ['for query results (no table)', {tableName: null}],
    ])('hides the entry %s', async (_label, overrides) => {
        const {header} = renderStatsGrid(overrides);
        fireEvent.contextMenu(header(1));
        await screen.findByText('dataGrid.copyColumnName');
        expect(screen.queryByText('dataGrid.columnStatistics')).toBeNull();
    });

    describe('focus when the popover closes (#1138)', () => {
        const gridOf = (container: HTMLElement) =>
            container.querySelector<HTMLElement>('div[tabindex="0"]')!;
        // The header's focusable "select column" control.
        const headerControl = (header: Element) =>
            header.querySelector<HTMLElement>('[role="button"]')!;

        const openStats = async (overrides: Partial<ComponentProps<typeof DataGrid>> = {}) => {
            const utils = renderStatsGrid(overrides);
            const control = headerControl(utils.header(1));
            control.focus();
            // Shift+F10 / the context-menu key fire contextmenu on the focused control.
            fireEvent.contextMenu(control);
            fireEvent.click(await screen.findByText('dataGrid.columnStatistics'));
            const dialog = await screen.findByRole('dialog');
            expect(dialog).toHaveFocus();
            return {...utils, control, dialog};
        };

        it('returns focus to the column header on Escape', async () => {
            const {control, dialog} = await openStats();
            fireEvent.keyDown(dialog, {key: 'Escape'});
            expect(screen.queryByRole('dialog')).toBeNull();
            expect(control).toHaveFocus();
        });

        it('returns focus to the column header from the close button', async () => {
            const {control} = await openStats();
            await screen.findByText('dataGrid.columnStats.rows');
            fireEvent.click(screen.getByRole('button', {name: 'dataGrid.columnStats.close'}));
            expect(screen.queryByRole('dialog')).toBeNull();
            expect(control).toHaveFocus();
        });

        it('returns focus to the column header when the load is cancelled', async () => {
            const {control} = await openStats({
                onLoadColumnStats: vi.fn(() => new Promise<never>(() => {})),
            });
            fireEvent.click(screen.getByRole('button', {name: 'common.cancel'}));
            expect(screen.queryByRole('dialog')).toBeNull();
            expect(control).toHaveFocus();
        });

        it('falls back to the grid when the header is gone', async () => {
            const {container, dialog, rerender} = await openStats();
            // The column the popover was opened for is no longer rendered.
            rerender(
                <DataGrid
                    columns={['id']}
                    data={[[1]]}
                    tableName="orders"
                    columnMetadata={metadata}
                    onFilterByValue={vi.fn()}
                    onLoadColumnStats={vi.fn().mockResolvedValue(stats)}
                    selectedRows={new Set()}
                    onSelectionChange={vi.fn()}
                    readonly
                />,
            );
            fireEvent.keyDown(dialog, {key: 'Escape'});
            expect(screen.queryByRole('dialog')).toBeNull();
            expect(gridOf(container)).toHaveFocus();
        });

        it('leaves focus on what was clicked outside the popover', async () => {
            const {control} = await openStats();
            const elsewhere = document.createElement('button');
            document.body.appendChild(elsewhere);
            try {
                // A real click focuses the target on mousedown; jsdom only dispatches it.
                fireEvent.mouseDown(elsewhere);
                elsewhere.focus();
                expect(screen.queryByRole('dialog')).toBeNull();
                expect(elsewhere).toHaveFocus();
                expect(control).not.toHaveFocus();
            } finally {
                elsewhere.remove();
            }
        });

        it('focuses the grid when a top value is picked', async () => {
            const {container, onFilterByValue} = await openStats();
            const values = await screen.findAllByTitle('dataGrid.columnStats.filterBy');
            fireEvent.click(values[0]);
            expect(onFilterByValue).toHaveBeenCalledWith('status', '=', 'open', 'varchar(20)');
            expect(screen.queryByRole('dialog')).toBeNull();
            expect(gridOf(container)).toHaveFocus();
        });
    });
});

describe('DataGrid open link context menu', () => {
    const cellAt = (container: HTMLElement, rowIndex: number, colIndex: number) =>
        container.querySelector(
            `tr[data-row-index="${rowIndex}"] td[data-col-index="${colIndex}"]`,
        )!;

    // "email" is masked by DEFAULT_MASKING_PATTERNS (settings mock is `{}`).
    const renderLinksGrid = () =>
        render(
            <DataGrid
                columns={['id', 'website', 'contact', 'email', 'notes']}
                data={[
                    [
                        1,
                        '  https://example.com/profile  ',
                        'mailto:alice@example.com',
                        'mailto:alice@example.com',
                        'plain text',
                    ],
                    [2, 'file:///etc/passwd', 'javascript:alert(1)', null, 'ftp://host/x'],
                ]}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                readonly
            />,
        );

    beforeEach(() => {
        vi.mocked(openUrl).mockReset();
        vi.mocked(openUrl).mockResolvedValue(undefined);
        showToastMock.mockClear();
    });

    it('opens the trimmed URL of an http(s) cell', async () => {
        const {container} = renderLinksGrid();

        fireEvent.contextMenu(cellAt(container, 0, 1));
        fireEvent.click(await screen.findByText('contextMenu.openLink'));

        expect(openUrl).toHaveBeenCalledExactlyOnceWith('https://example.com/profile');
    });

    it('opens a mailto address', async () => {
        const {container} = renderLinksGrid();

        fireEvent.contextMenu(cellAt(container, 0, 2));
        fireEvent.click(await screen.findByText('contextMenu.openLink'));

        expect(openUrl).toHaveBeenCalledExactlyOnceWith('mailto:alice@example.com');
    });

    it('never offers the entry for other schemes or plain text', async () => {
        const {container} = renderLinksGrid();

        for (const [row, col] of [
            [0, 4],
            [1, 1],
            [1, 2],
            [1, 4],
        ] as const) {
            fireEvent.contextMenu(cellAt(container, row, col));
            await screen.findByText('dataGrid.copyCell');
            expect(screen.queryByText('contextMenu.openLink')).toBeNull();
            fireEvent.keyDown(document, {key: 'Escape'});
        }
    });

    it('never offers the entry for a masked cell', async () => {
        const {container} = renderLinksGrid();

        expect(cellAt(container, 0, 3)).toHaveTextContent('••••••');
        fireEvent.contextMenu(cellAt(container, 0, 3));
        await screen.findByText('dataGrid.copyCell');
        expect(screen.queryByText('contextMenu.openLink')).toBeNull();
        expect(openUrl).not.toHaveBeenCalled();
    });

    it('logs a failure to open the link and reports it with an error toast', async () => {
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.mocked(openUrl).mockRejectedValue('no handler');
        const {container} = renderLinksGrid();

        fireEvent.contextMenu(cellAt(container, 0, 1));
        fireEvent.click(await screen.findByText('contextMenu.openLink'));

        await waitFor(() =>
            expect(showToastMock).toHaveBeenCalledWith(
                expect.stringContaining('contextMenu.openLinkFailed'),
                {kind: 'error'},
            ),
        );
        expect(consoleError).toHaveBeenCalled();
        consoleError.mockRestore();
    });
});

describe('DataGrid vertical scroll position across tab switches (#823)', () => {
    // Editor.tsx keys the <DataGrid> it renders by the active tab's id (plus
    // sort/filter/result state), so switching tabs fully unmounts the previous
    // grid and mounts a fresh one for the newly active tab — it does not just
    // hide it. Editor.tsx is expected to remember the last scrollTop it saw
    // (via onScrollTopChange) and hand it back as initialScrollTop when the
    // tab's grid is remounted.
    it('restores the scrollTop the caller passes back in as initialScrollTop', () => {
        scrollToOffsetMock.mockClear();
        const columns = ['id'];
        const data = Array.from({length: 200}, (_, i) => [i]);

        const {container, unmount} = render(
            <DataGrid
                columns={columns}
                data={data}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
            />,
        );
        const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;
        expect(scrollEl).not.toBeNull();

        fireEvent.scroll(scrollEl, {target: {scrollTop: 400}});
        expect(scrollEl.scrollTop).toBe(400);

        // Simulate switching away and back to this tab: the old grid is gone,
        // a brand new one is mounted in its place.
        unmount();

        const {container: container2} = render(
            <DataGrid
                columns={columns}
                data={data}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                initialScrollTop={400}
            />,
        );
        const scrollEl2 = container2.querySelector('.overflow-auto') as HTMLElement;

        expect(scrollToOffsetMock).toHaveBeenCalledWith(400);
        expect(scrollEl2.scrollTop).toBe(400);
    });

    it('reports scroll position changes via onScrollTopChange', () => {
        const onScrollTopChange = vi.fn();
        const {container} = render(
            <DataGrid
                columns={['id']}
                data={Array.from({length: 200}, (_, i) => [i])}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                onScrollTopChange={onScrollTopChange}
            />,
        );
        const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;

        fireEvent.scroll(scrollEl, {target: {scrollTop: 250}});

        expect(onScrollTopChange).toHaveBeenCalledWith(250);
    });

    // Editor tracks new insertions across tabs. Bringing one into view takes
    // precedence over restoring the previous scroll offset.
    it('scrolls to the newly inserted row instead of restoring initialScrollTop when both are set', () => {
        scrollToIndexMock.mockClear();
        scrollToOffsetMock.mockClear();
        const data = Array.from({length: 200}, (_, i) => [i]);

        const {container} = render(
            <DataGrid
                columns={['id']}
                data={data}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                initialScrollTop={5000}
                scrollToNewInsertion
            />,
        );

        expect(scrollToIndexMock).toHaveBeenCalledWith(data.length - 1, {
            align: 'end',
        });

        // The restore path must not also have run: it goes through
        // scrollToOffset, which would clobber whatever the (mocked)
        // scroll-to-bottom did.
        expect(scrollToOffsetMock).not.toHaveBeenCalled();
        const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;
        expect(scrollEl.scrollTop).toBe(0);
    });

    it.each([false, true])(
        'scrolls each new pending insertion into view without remounting (transposed=%s)',
        (transposed) => {
            scrollToIndexMock.mockClear();
            scrollToOffsetMock.mockClear();
            const data = [[1], [2]];
            const a = {tempId: 'a', displayIndex: 2, data: {id: 3}};
            const b = {tempId: 'b', displayIndex: 3, data: {id: 4}};
            const view = (pendingInsertions?: {a: typeof a; b?: typeof b}, scroll = false) => (
                <DataGrid
                    columns={['id']}
                    data={data}
                    transposed={transposed}
                    pendingInsertions={pendingInsertions}
                    scrollToNewInsertion={scroll}
                    initialScrollTop={transposed ? undefined : 200}
                />
            );
            const {rerender} = render(view());
            expect(scrollToIndexMock).not.toHaveBeenCalled();
            scrollToOffsetMock.mockClear();
            rerender(view({a}, true));
            rerender(view({a: {...a, data: {id: 30}}}, true));
            rerender(view({a, b}, true));
            rerender(view({a}));
            rerender(view({a, b}, true));
            expect(scrollToIndexMock.mock.calls).toEqual([
                [2, {align: 'end'}],
                [3, {align: 'end'}],
                [3, {align: 'end'}],
            ]);
            expect(scrollToOffsetMock).not.toHaveBeenCalled();
        },
    );

    it('drops an inline edit when another pending insertion takes its row index', () => {
        const data = [[1, 'Stored']];
        const a = {tempId: 'a', displayIndex: 1, data: {id: 2, name: 'First'}};
        const b = {tempId: 'b', displayIndex: 2, data: {id: 3, name: 'Second'}};
        const stage = vi.fn();
        const view = (pendingInsertions: {a?: typeof a; b: typeof b}) => (
            <DataGrid
                columns={['id', 'name']}
                data={data}
                tableName="people"
                pkColumns={['id']}
                pendingInsertions={pendingInsertions}
                onPendingInsertionChange={stage}
            />
        );
        const {container, rerender} = render(view({a, b}));
        const cell = () => container.querySelector('td[data-row-index="1"][data-col-index="1"]')!;
        fireEvent.doubleClick(cell());
        const edit = screen.getByDisplayValue('First');
        fireEvent.change(edit, {target: {value: 'First edited'}});

        rerender(view({b}));
        expect(edit).not.toBeInTheDocument();
        expect(cell()).toHaveTextContent('Second');
        expect(stage).not.toHaveBeenCalled();
    });

    it('restores initialScrollTop when there is no new insertion to scroll to', () => {
        scrollToIndexMock.mockClear();
        scrollToOffsetMock.mockClear();
        const data = Array.from({length: 200}, (_, i) => [i]);

        const {container} = render(
            <DataGrid
                columns={['id']}
                data={data}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                initialScrollTop={400}
                scrollToNewInsertion={false}
            />,
        );

        expect(scrollToIndexMock).not.toHaveBeenCalled();
        expect(scrollToOffsetMock).toHaveBeenCalledWith(400);
        const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;
        expect(scrollEl.scrollTop).toBe(400);
    });

    // The real virtualizer renders no rows on its very first commit, before
    // it has measured the scroll container. Restoring then would call
    // scrollToOffset while the container's scrollHeight still equals its
    // clientHeight, which clamps the offset to 0 — and the has-run ref would
    // then mark the restore done for good, so it never gets another chance.
    it('restores initialScrollTop once the virtualizer has rendered rows, not on the first, empty render', () => {
        scrollToOffsetMock.mockClear();
        virtualizerRenderControl.forceEmpty = true;
        let forceRerender = () => {};
        const data = Array.from({length: 200}, (_, i) => [i]);
        const Harness = () => {
            const [, setTick] = useState(0);
            forceRerender = () => setTick((n) => n + 1);
            return (
                <DataGrid
                    columns={['id']}
                    data={data}
                    selectedRows={new Set()}
                    onSelectionChange={vi.fn()}
                    initialScrollTop={400}
                />
            );
        };

        try {
            const {container} = render(<Harness />);
            const scrollEl = container.querySelector('.overflow-auto') as HTMLElement;

            // No rows rendered yet: the restore must not fire.
            expect(scrollToOffsetMock).not.toHaveBeenCalled();
            expect(scrollEl.scrollTop).toBe(0);

            // The virtualizer measures the viewport and re-renders with rows.
            virtualizerRenderControl.forceEmpty = false;
            act(() => forceRerender());

            expect(scrollToOffsetMock).toHaveBeenCalledWith(400);
            expect(scrollEl.scrollTop).toBe(400);
        } finally {
            virtualizerRenderControl.forceEmpty = false;
        }
    });
});

describe('DataGrid Edit selection context menu (#1000)', () => {
    const columns = ['id', 'name', 'city'];
    const metadata = [
        {
            name: 'id',
            data_type: 'integer',
            is_pk: true,
            is_nullable: false,
            is_auto_increment: false,
        },
        {
            name: 'name',
            data_type: 'varchar(50)',
            is_pk: false,
            is_nullable: false,
            is_auto_increment: false,
        },
        {
            name: 'city',
            data_type: 'varchar(50)',
            is_pk: false,
            is_nullable: true,
            is_auto_increment: false,
        },
    ];
    const data: unknown[][] = [
        [1, ' alice ', 'Portland'],
        [2, 'Bob', null],
        [3, 'cara', 'denver'],
    ];
    const cellAt = (container: HTMLElement, rowIndex: number, colIndex: number) =>
        container.querySelector(
            `tr[data-row-index="${rowIndex}"] td[data-col-index="${colIndex}"]`,
        )!;

    const renderGrid = (overrides: Partial<ComponentProps<typeof DataGrid>> = {}) => {
        const onPendingChange = vi.fn();
        const utils = render(
            <DataGrid
                columns={columns}
                data={data}
                tableName="people"
                pkColumns={['id']}
                columnMetadata={metadata}
                nullableColumns={['city']}
                onPendingChange={onPendingChange}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                {...overrides}
            />,
        );
        return {...utils, onPendingChange};
    };

    // Header text also appears in the column tooltip, so select by the header's own button.
    const selectColumn = (colIndex: number) =>
        fireEvent.click(screen.getAllByLabelText('dataGrid.selectColumn')[colIndex], {
            metaKey: true,
        });

    const openEditSelection = async () => {
        fireEvent.mouseEnter(await screen.findByText('dataGrid.editSelection'));
    };

    beforeEach(() => {
        showToastMock.mockClear();
        translationMock.mockClear();
    });

    it('changes the case of every cell in the range, not only the clicked one', async () => {
        const {container, onPendingChange} = renderGrid();

        fireEvent.click(cellAt(container, 0, 1));
        fireEvent.click(cellAt(container, 2, 2), {shiftKey: true});
        fireEvent.contextMenu(cellAt(container, 1, 1));
        await openEditSelection();
        fireEvent.click(await screen.findByText('dataGrid.upperCase'));

        expect(onPendingChange.mock.calls).toEqual([
            [{id: 1}, 'name', ' ALICE '],
            [{id: 2}, 'name', 'BOB'],
            [{id: 3}, 'name', 'CARA'],
            [{id: 1}, 'city', 'PORTLAND'],
            [{id: 3}, 'city', 'DENVER'],
        ]);
        expect(showToastMock).toHaveBeenCalledWith('dataGrid.editedCells', {
            kind: 'success',
        });
    });

    it('fills a selected column down from its first cell', async () => {
        const {container, onPendingChange} = renderGrid();

        selectColumn(2);
        fireEvent.contextMenu(cellAt(container, 2, 2));
        await openEditSelection();
        fireEvent.click(await screen.findByText('dataGrid.fillDown'));

        expect(onPendingChange.mock.calls).toEqual([
            [{id: 2}, 'city', 'Portland'],
            [{id: 3}, 'city', 'Portland'],
        ]);
    });

    it('transforms the pending value the grid shows, not the stored one', async () => {
        const {container, onPendingChange} = renderGrid({
            pendingChanges: {
                [serializePkKey({id: 2})]: {
                    pkOriginalValue: {id: 2},
                    changes: {name: '  Robert '},
                },
            },
        });

        selectColumn(1);
        fireEvent.contextMenu(cellAt(container, 0, 1));
        await openEditSelection();
        fireEvent.click(await screen.findByText('dataGrid.trimWhitespace'));

        expect(onPendingChange.mock.calls).toEqual([
            [{id: 1}, 'name', 'alice'],
            [{id: 2}, 'name', 'Robert'],
        ]);
    });

    it('stages nothing and says so when the edit changes no cell', async () => {
        const {container, onPendingChange} = renderGrid();

        fireEvent.contextMenu(cellAt(container, 1, 1));
        await openEditSelection();
        fireEvent.click(await screen.findByText('dataGrid.titleCase'));

        expect(onPendingChange).not.toHaveBeenCalled();
        expect(showToastMock).toHaveBeenCalledWith('dataGrid.editSelectionNoChange', {
            kind: 'info',
        });
    });

    it('disables fill down for a single row and offers Set NULL only on nullable columns', async () => {
        const {container, onPendingChange} = renderGrid();

        fireEvent.click(cellAt(container, 0, 1));
        fireEvent.click(cellAt(container, 1, 2), {shiftKey: true});
        fireEvent.contextMenu(cellAt(container, 0, 1));
        await openEditSelection();
        fireEvent.click(await screen.findByText('dataGrid.setNull'));

        expect(onPendingChange.mock.calls).toEqual([[{id: 1}, 'city', null]]);

        fireEvent.click(cellAt(container, 0, 1));
        fireEvent.contextMenu(cellAt(container, 0, 1));
        await openEditSelection();
        expect((await screen.findByText('dataGrid.fillDown')).closest('button')).toBeDisabled();
        expect(screen.queryByText('dataGrid.setNull')).toBeNull();
    });

    it('sets every selected cell to the value typed in the dialog', async () => {
        const {container, onPendingChange} = renderGrid();

        fireEvent.click(cellAt(container, 1, 1));
        fireEvent.click(cellAt(container, 2, 2), {shiftKey: true});
        fireEvent.contextMenu(cellAt(container, 2, 1));
        await openEditSelection();
        fireEvent.click(await screen.findByText('dataGrid.setToValue'));

        fireEvent.change(screen.getByLabelText('dataGrid.setToValueLabel'), {
            target: {value: 'n/a'},
        });
        fireEvent.click(screen.getByText('dataGrid.setToValueApply'));

        expect(onPendingChange.mock.calls).toEqual([
            [{id: 2}, 'name', 'n/a'],
            [{id: 3}, 'name', 'n/a'],
            [{id: 2}, 'city', 'n/a'],
            [{id: 3}, 'city', 'n/a'],
        ]);
        expect(screen.queryByLabelText('dataGrid.setToValueLabel')).toBeNull();
    });

    it('stages NULL over the text "null" and JSON values copied by fill down', async () => {
        const {container, onPendingChange} = renderGrid({
            columns: ['id', 'name', 'city', 'settings'],
            columnMetadata: [
                ...metadata,
                {
                    name: 'settings',
                    data_type: 'jsonb',
                    is_pk: false,
                    is_nullable: true,
                    is_auto_increment: false,
                },
            ],
            data: [
                [1, 'a', 'null', {theme: 'dark'}],
                [2, 'b', 'Oslo', {theme: 'light'}],
            ],
        });

        fireEvent.contextMenu(cellAt(container, 0, 2));
        await openEditSelection();
        // The single-cell Set NULL is in the main menu too; the submenu's comes last.
        fireEvent.click((await screen.findAllByText('dataGrid.setNull')).at(-1)!);
        expect(onPendingChange.mock.calls).toEqual([[{id: 1}, 'city', null]]);

        onPendingChange.mockClear();
        selectColumn(3);
        fireEvent.contextMenu(cellAt(container, 1, 3));
        await openEditSelection();
        fireEvent.click(await screen.findByText('dataGrid.fillDown'));
        expect(onPendingChange.mock.calls).toEqual([[{id: 2}, 'settings', {theme: 'dark'}]]);
    });

    it.each([
        ['a read-only grid', {readonly: true}, 'dataGrid.editSelectionReadOnly'],
        ['a result without a source table', {tableName: null}, 'dataGrid.editSelectionNoTable'],
        ['a table without a primary key', {pkColumns: null}, 'dataGrid.editSelectionNoKey'],
    ])('shows the submenu disabled with the reason on %s', async (_, overrides, reason) => {
        const {container} = renderGrid(overrides);

        fireEvent.contextMenu(cellAt(container, 0, 1));

        expect(
            (await screen.findByText('dataGrid.editSelectionUnavailable')).closest('button'),
        ).toBeDisabled();
        expect(screen.queryByText('dataGrid.editSelection')).toBeNull();
        expect(translationMock).toHaveBeenCalledWith('dataGrid.editSelectionUnavailable', {
            reason,
        });
    });

    it('triggers onUndo when Cmd/Ctrl+Z is pressed and canUndo is true', async () => {
        const onUndo = vi.fn();
        const onRedo = vi.fn();
        const {container} = renderGrid({
            onUndo,
            onRedo,
            canUndo: true,
            canRedo: false,
        });

        fireEvent.mouseDown(container.querySelector('table')!);
        fireEvent.keyDown(document, {key: 'z', ctrlKey: true});
        expect(onUndo).toHaveBeenCalledTimes(1);
        expect(onRedo).not.toHaveBeenCalled();
    });

    it('keeps paste scoped to the scroll host and undo active from the selection summary', async () => {
        readClipboardMock.mockReset();
        readClipboardMock.mockResolvedValue(null);
        const onUndo = vi.fn();
        const Harness = () => {
            const [selectedRows, setSelectedRows] = useState<Set<number>>(new Set());
            return (
                <DataGrid
                    columns={['first', 'second']}
                    data={[
                        [10, 20],
                        [30, 40],
                    ]}
                    selectedRows={selectedRows}
                    onSelectionChange={setSelectedRows}
                    onUndo={onUndo}
                    canUndo
                />
            );
        };
        const {container} = render(<Harness />);

        const firstCell = container.querySelector('tr[data-row-index="0"] td')!;
        fireEvent.mouseDown(firstCell);
        fireEvent.click(firstCell);
        fireEvent.keyDown(document, {key: 'v', ctrlKey: true});
        await waitFor(() => expect(readClipboardMock).toHaveBeenCalledOnce());

        const summaryValue = screen.getByText('dataGrid.selectionCount').closest('button')!;
        fireEvent.mouseDown(summaryValue);
        fireEvent.click(summaryValue);
        fireEvent.keyDown(document, {key: 'v', ctrlKey: true});
        expect(readClipboardMock).toHaveBeenCalledOnce();

        fireEvent.keyDown(document, {key: 'z', ctrlKey: true});
        expect(onUndo).toHaveBeenCalledOnce();
    });

    it('triggers onRedo when Cmd/Ctrl+Shift+Z or Ctrl+Y is pressed and canRedo is true', async () => {
        const onUndo = vi.fn();
        const onRedo = vi.fn();
        const {container} = renderGrid({
            onUndo,
            onRedo,
            canUndo: false,
            canRedo: true,
        });

        fireEvent.mouseDown(container.querySelector('table')!);
        fireEvent.keyDown(document, {key: 'z', ctrlKey: true, shiftKey: true});
        expect(onRedo).toHaveBeenCalledTimes(1);

        fireEvent.keyDown(document, {key: 'y', ctrlKey: true});
        expect(onRedo).toHaveBeenCalledTimes(2);
        expect(onUndo).not.toHaveBeenCalled();
    });

    it('ignores Ctrl+Z when canUndo is false', async () => {
        const onUndo = vi.fn();
        const {container} = renderGrid({
            onUndo,
            canUndo: false,
        });

        fireEvent.mouseDown(container.querySelector('table')!);
        fireEvent.keyDown(document, {key: 'z', ctrlKey: true});
        expect(onUndo).not.toHaveBeenCalled();
    });

    it('ignores Ctrl+Z while editing a cell inline', async () => {
        const onUndo = vi.fn();
        const {container} = renderGrid({
            onUndo,
            canUndo: true,
            readonly: false,
        });

        fireEvent.mouseDown(container.querySelector('table')!);
        const targetCell = cellAt(container, 0, 1);
        fireEvent.doubleClick(targetCell);

        // Editing cell is active with inline text input
        fireEvent.keyDown(document, {key: 'z', ctrlKey: true});
        expect(onUndo).not.toHaveBeenCalled();
    });

    it('ignores Ctrl+Z when an editable text input has focus', async () => {
        const onUndo = vi.fn();
        const {container} = renderGrid({
            onUndo,
            canUndo: true,
        });

        fireEvent.mouseDown(container.querySelector('table')!);
        const input = document.createElement('input');
        document.body.appendChild(input);
        input.focus();

        fireEvent.keyDown(input, {key: 'z', ctrlKey: true});
        expect(onUndo).not.toHaveBeenCalled();

        document.body.removeChild(input);
    });

    it('calls onBeginBatchEdit and onEndBatchEdit around batch cell writes', async () => {
        const onBeginBatchEdit = vi.fn();
        const onEndBatchEdit = vi.fn();
        const {container, onPendingChange} = renderGrid({
            onBeginBatchEdit,
            onEndBatchEdit,
        });

        selectColumn(1);
        fireEvent.contextMenu(cellAt(container, 0, 1));
        await openEditSelection();
        fireEvent.click(await screen.findByText('dataGrid.upperCase'));

        expect(onBeginBatchEdit).toHaveBeenCalledTimes(1);
        expect(onEndBatchEdit).toHaveBeenCalledTimes(1);
        expect(onPendingChange).toHaveBeenCalledTimes(3);
    });
});

describe('DataGrid Edit selection on a result without a row identity', () => {
    const columns = ['id', 'name', 'city'];
    const metadata = [
        {
            name: 'id',
            data_type: 'integer',
            is_pk: true,
            is_nullable: false,
            is_auto_increment: false,
        },
        {
            name: 'name',
            data_type: 'varchar(50)',
            is_pk: false,
            is_nullable: false,
            is_auto_increment: false,
        },
        {
            name: 'city',
            data_type: 'varchar(50)',
            is_pk: false,
            is_nullable: true,
            is_auto_increment: false,
        },
    ];
    const data: unknown[][] = [
        [1, ' alice ', 'Portland'],
        [2, 'Bob', null],
    ];
    const cellAt = (container: HTMLElement, rowIndex: number, colIndex: number) =>
        container.querySelector(
            `tr[data-row-index="${rowIndex}"] td[data-col-index="${colIndex}"]`,
        )!;

    const renderGrid = (overrides: Partial<ComponentProps<typeof DataGrid>> = {}) => {
        const onPendingChange = vi.fn();
        const onPendingInsertionChange = vi.fn();
        const utils = render(
            <DataGrid
                columns={columns}
                data={data}
                tableName="people"
                // A result without a usable row identity: the existing rows
                // cannot be staged, only the pending insertions can.
                pkColumns={[]}
                columnMetadata={metadata}
                nullableColumns={['city']}
                onPendingChange={onPendingChange}
                onPendingInsertionChange={onPendingInsertionChange}
                pendingInsertions={{
                    'tmp-1': {
                        tempId: 'tmp-1',
                        data: {id: null, name: 'New', city: 'Oslo'},
                        displayIndex: 2,
                    },
                }}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                {...overrides}
            />,
        );
        return {...utils, onPendingChange, onPendingInsertionChange};
    };

    const openEditSelection = async () => {
        fireEvent.mouseEnter(await screen.findByText('dataGrid.editSelection'));
    };

    beforeEach(() => {
        showToastMock.mockClear();
        translationMock.mockClear();
        readClipboardMock.mockReset();
    });

    it('refuses the edit selection of an existing row', async () => {
        const {container, onPendingChange} = renderGrid();

        fireEvent.contextMenu(cellAt(container, 0, 1));

        // The submenu is disabled, with the reason.
        expect(
            (await screen.findByText('dataGrid.editSelectionUnavailable')).closest('button'),
        ).toBeDisabled();
        expect(screen.queryByText('dataGrid.editSelection')).toBeNull();
        expect(onPendingChange).not.toHaveBeenCalled();
        expect(showToastMock).not.toHaveBeenCalled();
    });

    it('edits a pending insertion', async () => {
        const {container, onPendingChange, onPendingInsertionChange} = renderGrid();

        fireEvent.contextMenu(cellAt(container, 2, 1));
        await openEditSelection();
        fireEvent.click(await screen.findByText('dataGrid.setToValue'));

        fireEvent.change(screen.getByLabelText('dataGrid.setToValueLabel'), {
            target: {value: 'n/a'},
        });
        fireEvent.click(screen.getByText('dataGrid.setToValueApply'));

        expect(onPendingInsertionChange.mock.calls).toEqual([['tmp-1', 'name', 'n/a']]);
        expect(onPendingChange).not.toHaveBeenCalled();
        expect(showToastMock).toHaveBeenCalledWith('dataGrid.editedCells', {kind: 'success'});
    });

    it('refuses the edit selection that mixes an existing row and a pending insertion', async () => {
        const {container, onPendingChange, onPendingInsertionChange} = renderGrid();

        // The first row is an existing row, the last one a pending insertion.
        fireEvent.click(cellAt(container, 0, 1));
        fireEvent.click(cellAt(container, 2, 1), {shiftKey: true});
        fireEvent.contextMenu(cellAt(container, 1, 1));

        // The existing row would be skipped silently, so the whole selection
        // is refused instead of reporting success for a part of it.
        expect(
            (await screen.findByText('dataGrid.editSelectionUnavailable')).closest('button'),
        ).toBeDisabled();
        expect(screen.queryByText('dataGrid.editSelection')).toBeNull();
        expect(onPendingChange).not.toHaveBeenCalled();
        expect(onPendingInsertionChange).not.toHaveBeenCalled();
        expect(showToastMock).not.toHaveBeenCalled();
    });

    it('refuses a paste that reaches a row without a row identity', async () => {
        readClipboardMock.mockResolvedValue('a\nb\nc');
        const {container, onPendingChange, onPendingInsertionChange} = renderGrid();

        // The paste reaches the existing rows and the pending insertion.
        fireEvent.mouseDown(cellAt(container, 0, 1));
        fireEvent.click(cellAt(container, 0, 1));
        fireEvent.click(cellAt(container, 2, 1), {shiftKey: true});
        fireEvent.keyDown(document, {key: 'v', metaKey: true});

        await waitFor(() =>
            expect(showToastMock).toHaveBeenCalledWith('dataGrid.pasteNotEditable', {
                kind: 'info',
            }),
        );
        expect(onPendingChange).not.toHaveBeenCalled();
        expect(onPendingInsertionChange).not.toHaveBeenCalled();
    });
});

describe('DataGrid copy column names as SQL list', () => {
    const writeText = vi.fn().mockResolvedValue(undefined);

    beforeEach(() => {
        writeText.mockClear();
        showToastMock.mockClear();
        translationMock.mockClear();
        databaseMock.mockReset();
        databaseMock.mockReturnValue({
            activeSchema: null,
            connections: [],
            getConnectionData: vi.fn(),
        });
        Object.defineProperty(navigator, 'clipboard', {
            value: {writeText},
            configurable: true,
        });
    });

    it('copies all column names as a quoted SQL list in result-column order and shows the toast', async () => {
        const {container} = render(
            <DataGrid
                columns={['select', 'full name', 'col"quote']}
                data={[[1, 'Alice', 'x']]}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                readonly
            />,
        );

        fireEvent.contextMenu(container.querySelectorAll('th')[1]);
        fireEvent.click(await screen.findByText('dataGrid.copyColumnNames'));
        fireEvent.click(await screen.findByText('dataGrid.copyColumnNamesSqlList'));

        await waitFor(() =>
            expect(writeText).toHaveBeenCalledWith('"select", "full name", "col""quote"'),
        );
        expect(showToastMock).toHaveBeenCalledWith('dataGrid.copiedColumnNames', {
            kind: 'success',
        });
        expect(translationMock).toHaveBeenCalledWith('dataGrid.copiedColumnNames', {
            count: 3,
        });
    });

    it('copies a quoted column name with the active driver quote and escaping', async () => {
        databaseMock.mockReturnValue({
            activeSchema: null,
            connections: [],
            activeDriver: 'postgres',
            getConnectionData: vi.fn(),
        });

        const {container} = render(
            <DataGrid
                columns={['we"ird']}
                data={[[1]]}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                readonly
            />,
        );

        fireEvent.contextMenu(container.querySelectorAll('th')[1]);
        fireEvent.click(await screen.findByText('dataGrid.copyColumnNameQuoted'));

        await waitFor(() => expect(writeText).toHaveBeenCalledWith('"we""ird"'));
    });

    it("honors the grid connection's own capabilities and driver over the globally active connection", async () => {
        databaseMock.mockReturnValue({
            activeSchema: null,
            connections: [],
            activeDriver: 'postgres',
            activeCapabilities: {
                schemas: true,
                views: true,
                routines: false,
                file_based: false,
                folder_based: false,
                identifier_quote: '"',
                alter_primary_key: false,
            },
            getConnectionData: vi.fn((id: string) =>
                id === 'mysql-conn'
                    ? {
                          driver: 'mysql',
                          capabilities: null,
                      }
                    : undefined,
            ),
        });

        const {container} = render(
            <DataGrid
                connectionId="mysql-conn"
                columns={['id', 'user`name']}
                data={[[1, 'Alice']]}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                readonly
            />,
        );

        fireEvent.contextMenu(container.querySelectorAll('th')[1]);
        fireEvent.click(await screen.findByText('dataGrid.copyColumnNames'));
        fireEvent.click(await screen.findByText('dataGrid.copyColumnNamesSqlList'));

        await waitFor(() => expect(writeText).toHaveBeenCalledWith('`id`, `user``name`'));
    });

    it('falls back to the active connection when the grid connection data is missing', async () => {
        databaseMock.mockReturnValue({
            activeSchema: null,
            connections: [],
            activeDriver: 'postgres',
            activeCapabilities: {
                schemas: true,
                views: true,
                routines: false,
                file_based: false,
                folder_based: false,
                identifier_quote: '"',
                alter_primary_key: false,
            },
            getConnectionData: vi.fn(() => undefined),
        });

        const {container} = render(
            <DataGrid
                connectionId="missing-conn"
                columns={['col1', 'col2']}
                data={[[1, 2]]}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                readonly
            />,
        );

        fireEvent.contextMenu(container.querySelectorAll('th')[1]);
        fireEvent.click(await screen.findByText('dataGrid.copyColumnNames'));
        fireEvent.click(await screen.findByText('dataGrid.copyColumnNamesSqlList'));

        await waitFor(() => expect(writeText).toHaveBeenCalledWith('"col1", "col2"'));
    });
});

describe('DataGrid column resizing (#1151)', () => {
    const columns = ['id', 'name', 'email'];
    const data = [
        [1, 'Alice', 'alice@example.com'],
        [2, 'Bob', 'bob@example.com'],
    ];
    // Every measured header cell (the row-number column included) is 100px.
    const MEASURED = 100;
    let frames: FrameRequestCallback[];
    let clientWidthDescriptor: PropertyDescriptor | undefined;
    const originalRaf = window.requestAnimationFrame;
    const originalCancelRaf = window.cancelAnimationFrame;

    const flushFrames = () =>
        act(() => {
            const pending = frames;
            frames = [];
            pending.forEach((cb) => cb(0));
        });

    beforeEach(() => {
        frames = [];
        // Frames run only when a test flushes them, like a real browser would.
        window.requestAnimationFrame = (cb: FrameRequestCallback) => {
            frames.push(cb);
            return frames.length;
        };
        window.cancelAnimationFrame = vi.fn();
        // JSDOM has no layout: give the grid a viewport and the headers a width
        // so the widths get measured and locked like in the app (#844).
        clientWidthDescriptor = Object.getOwnPropertyDescriptor(
            HTMLElement.prototype,
            'clientWidth',
        );
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
            configurable: true,
            get: () => 800,
        });
        vi.spyOn(HTMLTableCellElement.prototype, 'getBoundingClientRect').mockReturnValue({
            width: MEASURED,
        } as DOMRect);
    });

    afterEach(() => {
        vi.restoreAllMocks();
        window.requestAnimationFrame = originalRaf;
        window.cancelAnimationFrame = originalCancelRaf;
        if (clientWidthDescriptor) {
            Object.defineProperty(HTMLElement.prototype, 'clientWidth', clientWidthDescriptor);
        } else {
            delete (HTMLElement.prototype as {clientWidth?: number}).clientWidth;
        }
    });

    const renderGrid = (props: Partial<ComponentProps<typeof DataGrid>> = {}) => {
        const onSort = vi.fn();
        const utils = render(
            <DataGrid
                columns={columns}
                data={data}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                onSort={onSort}
                readonly
                {...props}
            />,
        );
        const table = utils.container.querySelector('table')!;
        const col = (index: number) => table.querySelectorAll('col')[index] as HTMLTableColElement;
        return {...utils, onSort, table, col};
    };

    const separators = () => screen.getAllByRole('separator');

    it('adds a focusable, labelled resize separator to each data column', () => {
        renderGrid();

        expect(separators()).toHaveLength(columns.length);
        const handle = separators()[1];
        expect(handle).toHaveAttribute('tabindex', '0');
        expect(handle).toHaveAttribute('aria-orientation', 'vertical');
        expect(handle).toHaveAttribute('aria-valuenow', String(MEASURED));
        expect(handle).toHaveAttribute('aria-valuemin', '48');
        expect(handle).toHaveAttribute('aria-valuemax', '2000');
        expect(handle).toHaveAttribute('aria-label', 'dataGrid.resizeColumn');
        expect(translationMock).toHaveBeenCalledWith('dataGrid.resizeColumn', {
            col: 'name',
        });
        expect(handle.className).toContain('cursor-col-resize');
        expect(handle.className).toContain('focus-visible:outline-focus');
    });

    it('drags only the target column wider and narrower', () => {
        const {col, table} = renderGrid();
        expect(table.style.width).toBe('');

        fireEvent.mouseDown(separators()[1], {button: 0, clientX: 300});
        fireEvent.mouseMove(window, {clientX: 360});
        flushFrames();
        // Painted straight to the column while dragging.
        expect(col(2).style.width).toBe('160px');
        fireEvent.mouseUp(window);

        expect(col(2).style.width).toBe('160px');
        expect(separators()[1]).toHaveAttribute('aria-valuenow', '160');
        expect(col(0).style.width).toBe(`${MEASURED}px`);
        expect(col(1).style.width).toBe(`${MEASURED}px`);
        expect(col(3).style.width).toBe(`${MEASURED}px`);
        // The table is exactly as wide as its columns, so the others keep theirs.
        expect(table.style.width).toBe('460px');

        fireEvent.mouseDown(separators()[1], {button: 0, clientX: 300});
        fireEvent.mouseMove(window, {clientX: 220});
        fireEvent.mouseUp(window);
        expect(col(2).style.width).toBe('80px');
        expect(table.style.width).toBe('380px');
    });

    it('keeps a drag within the minimum and maximum widths', () => {
        const {col} = renderGrid();

        fireEvent.mouseDown(separators()[0], {button: 0, clientX: 300});
        fireEvent.mouseMove(window, {clientX: -1000});
        fireEvent.mouseUp(window);
        expect(col(1).style.width).toBe('48px');

        fireEvent.mouseDown(separators()[0], {button: 0, clientX: 0});
        fireEvent.mouseMove(window, {clientX: 9000});
        fireEvent.mouseUp(window);
        expect(col(1).style.width).toBe('2000px');
    });

    it('does not sort or select the column while resizing', () => {
        const {container, onSort} = renderGrid();
        const handle = separators()[0];

        fireEvent.mouseDown(handle, {button: 0, clientX: 300});
        fireEvent.mouseMove(window, {clientX: 340});
        fireEvent.mouseUp(handle);
        fireEvent.click(handle);
        fireEvent.doubleClick(handle);

        expect(onSort).not.toHaveBeenCalled();
        expect(container.querySelectorAll('th')[1]).not.toHaveClass('bg-accent-primary/20');
    });

    it('resizes from the keyboard in steps, Shift for larger steps, Home/End for the limits', () => {
        const {col} = renderGrid();
        const handle = () => separators()[2];

        fireEvent.keyDown(handle(), {key: 'ArrowRight'});
        expect(col(3).style.width).toBe('110px');
        expect(handle()).toHaveAttribute('aria-valuenow', '110');

        fireEvent.keyDown(handle(), {key: 'ArrowLeft', shiftKey: true});
        expect(col(3).style.width).toBe('60px');

        fireEvent.keyDown(handle(), {key: 'Home'});
        expect(handle()).toHaveAttribute('aria-valuenow', '48');
        fireEvent.keyDown(handle(), {key: 'ArrowLeft'});
        expect(handle()).toHaveAttribute('aria-valuenow', '48');

        fireEvent.keyDown(handle(), {key: 'End'});
        expect(handle()).toHaveAttribute('aria-valuenow', '2000');
        expect(col(1).style.width).toBe(`${MEASURED}px`);
    });

    it("keeps keys on the separator away from the grid's keyboard model", () => {
        const onSelectionChange = vi.fn();
        const {container} = renderGrid({onSelectionChange});
        fireEvent.click(container.querySelector('td[data-col-index="0"]')!);
        const focusedBefore = container.querySelector('.ring-accent-primary');
        expect(focusedBefore).toHaveAttribute('data-col-index', '0');
        onSelectionChange.mockClear();

        // Arrow keys resize instead of moving the focused cell, and Shift+Space
        // does not select the focused cell's row.
        fireEvent.keyDown(separators()[0], {key: 'ArrowRight'});
        fireEvent.keyDown(separators()[0], {key: ' ', shiftKey: true});

        expect(container.querySelector('.ring-accent-primary')).toBe(focusedBefore);
        expect(onSelectionChange).not.toHaveBeenCalled();
    });

    it('keeps the resized widths while rows change and re-measures for new columns', () => {
        const {col, rerender} = renderGrid();
        fireEvent.keyDown(separators()[0], {key: 'ArrowRight', shiftKey: true});
        expect(col(1).style.width).toBe('150px');

        // More rows for the same columns (scrolling, paging, refreshing).
        rerender(
            <DataGrid
                columns={columns}
                data={[...data, [3, 'Carol', 'carol@example.com']]}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                readonly
            />,
        );
        expect(col(1).style.width).toBe('150px');

        rerender(
            <DataGrid
                columns={['sku', 'price']}
                data={[['a', 1]]}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                readonly
            />,
        );
        expect(col(1).style.width).toBe(`${MEASURED}px`);
        expect(separators()).toHaveLength(2);
    });

    it('moves the next frozen column and its boundary when a leading column is resized', async () => {
        const {container, col, rerender} = renderGrid();
        const header = (index: number) =>
            container.querySelector<HTMLElement>(`th[data-col-index="${index}"]`)!;
        const grid = container.querySelector<HTMLElement>('div[tabindex="0"]')!;
        fireEvent.contextMenu(header(1));
        fireEvent.click(await screen.findByText('dataGrid.freezeThroughColumn'));

        // The sticky cell is the handle's containing block, so it is not also
        // made relative; the other headers still are.
        expect(header(0)).toHaveClass('sticky');
        expect(header(0)).not.toHaveClass('relative');
        expect(header(2)).toHaveClass('relative');
        expect(header(0)).toContainElement(separators()[0]);
        // Right after the gutter, under its 1px collapsed border.
        const frozenLeft = `${MEASURED - 1}px`;
        expect(header(0).style.left).toBe(frozenLeft);
        expect(header(1).style.left).toBe(`${MEASURED * 2 - 1}px`);
        expect(header(1)).toHaveClass('after:border-r-2', 'after:border-strong');
        expect(grid.style.scrollPaddingLeft).toBe(`${MEASURED * 3}px`);

        fireEvent.mouseDown(separators()[0], {button: 0, clientX: 300});
        fireEvent.mouseMove(window, {clientX: 360});
        fireEvent.mouseUp(window);
        expect(col(1).style.width).toBe('160px');
        // The column still starts right after the gutter; the padding follows its width.
        expect(header(0).style.left).toBe(frozenLeft);
        expect(container.querySelector<HTMLElement>('td[data-col-index="0"]')!.style.left).toBe(
            frozenLeft,
        );
        expect(header(1).style.left).toBe(`${MEASURED + 160 - 1}px`);
        expect(container.querySelector<HTMLElement>('td[data-col-index="1"]')!.style.left).toBe(
            header(1).style.left,
        );
        expect(grid.style.scrollPaddingLeft).toBe(`${MEASURED * 2 + 160}px`);

        fireEvent.keyDown(separators()[0], {key: 'ArrowLeft', shiftKey: true});
        expect(col(1).style.width).toBe('110px');
        expect(grid.style.scrollPaddingLeft).toBe(`${MEASURED * 2 + 110}px`);

        const hideColumns = (hiddenColumns: Set<number>) =>
            rerender(
                <DataGrid
                    columns={columns}
                    data={data}
                    selectedRows={new Set()}
                    onSelectionChange={vi.fn()}
                    readonly
                    hiddenColumns={hiddenColumns}
                />,
            );
        hideColumns(new Set([0]));
        expect(header(1).style.left).toBe(frozenLeft);
        expect(grid.style.scrollPaddingLeft).toBe(`${MEASURED * 2}px`);
        hideColumns(new Set([0, 1]));
        expect(header(2)).not.toHaveClass('sticky');
        expect(header(2)).not.toHaveClass('after:border-r-2');
        expect(grid.style.scrollPaddingLeft).toBe('');
        fireEvent.contextMenu(header(2));
        fireEvent.click(await screen.findByText('dataGrid.unfreezeColumns'));
        hideColumns(new Set());
        expect(header(0)).not.toHaveClass('sticky');
    });

    describe('fit to content on double-click (#1295)', () => {
        // JSDOM has no canvas: every character measures 10px. The outer
        // afterEach (vi.restoreAllMocks) removes this spy again.
        beforeEach(() => {
            vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
                font: '',
                measureText: (text: string) => ({width: text.length * 10}),
            } as unknown as CanvasRenderingContext2D);
        });

        // The horizontal padding the grid reads from a rendered cell of the column.
        const cellPadding = (cell: HTMLElement) => {
            const style = getComputedStyle(cell);
            const px = (value: string) => Number.parseFloat(value) || 0;
            return px(style.paddingLeft) + px(style.paddingRight) + px(style.borderRightWidth);
        };
        const fittedWidth = (container: HTMLElement, colIndex: number, text: string) => {
            const cell = container.querySelector<HTMLElement>(
                `tbody td[data-col-index="${colIndex}"]`,
            )!;
            const padding = cellPadding(cell) || 33;
            return `${Math.max(48, Math.ceil(text.length * 10 + padding))}px`;
        };

        it('fits only the double-clicked column to its widest value', () => {
            const {container, col} = renderGrid();

            fireEvent.doubleClick(separators()[2]);

            expect(col(3).style.width).toBe(fittedWidth(container, 2, 'alice@example.com'));
            expect(col(0).style.width).toBe(`${MEASURED}px`);
            expect(col(1).style.width).toBe(`${MEASURED}px`);
            expect(col(2).style.width).toBe(`${MEASURED}px`);
        });

        it('fits a frozen first column', async () => {
            const {container, col} = renderGrid({
                columns: ['name', 'id'],
                data: [
                    ['Alexandra', 1],
                    ['Bob', 2],
                ],
            });
            fireEvent.contextMenu(container.querySelector('th[data-col-index="0"]')!);
            fireEvent.click(await screen.findByText('dataGrid.freezeThroughColumn'));

            fireEvent.doubleClick(separators()[0]);

            expect(col(1).style.width).toBe(fittedWidth(container, 0, 'Alexandra'));
            expect(col(2).style.width).toBe(`${MEASURED}px`);
        });

        it('resets the fitted widths to the measured layout from the header menu', async () => {
            const {container, col, table} = renderGrid();
            fireEvent.doubleClick(separators()[2]);
            expect(col(3).style.width).not.toBe(`${MEASURED}px`);

            fireEvent.contextMenu(container.querySelector('th[data-col-index="0"]')!);
            fireEvent.click(await screen.findByText('dataGrid.resetColumnWidths'));

            [0, 1, 2, 3].forEach((index) => expect(col(index).style.width).toBe(`${MEASURED}px`));
            expect(table.style.width).toBe('');
        });
    });
});

describe('DataGrid freeze through a column (#1717)', () => {
    beforeAll(() => {
        vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(800);
        vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(400);
    });
    afterAll(() => {
        vi.restoreAllMocks();
    });

    const cellAt = (container: HTMLElement, rowIndex: number, colIndex: number) =>
        container.querySelector<HTMLElement>(
            `td[data-row-index="${rowIndex}"][data-col-index="${colIndex}"]`,
        )!;
    const headerAt = (container: HTMLElement, colIndex: number) =>
        container.querySelector<HTMLElement>(`th[data-col-index="${colIndex}"]`)!;
    const gridOf = (container: HTMLElement) =>
        container.querySelector<HTMLElement>('div[tabindex="0"]')!;

    const renderGrid = (props: Partial<ComponentProps<typeof DataGrid>> = {}) =>
        render(
            <DataGrid
                columns={['id', 'name', 'city']}
                data={[
                    [1, 'Alice', 'Portland'],
                    [2, 'Bob', 'Seattle'],
                ]}
                tableName="users"
                pkColumns={['id']}
                onPendingChange={vi.fn()}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                {...props}
            />,
        );

    const toggleFreeze = async (container: HTMLElement, label: string, through = 0) => {
        fireEvent.contextMenu(headerAt(container, through));
        fireEvent.click(await screen.findByText(label));
    };

    it('freezes the first data column from the header menu and unfreezes it again', async () => {
        const {container} = renderGrid();
        expect(headerAt(container, 0)).not.toHaveClass('sticky');
        expect(cellAt(container, 0, 0)).not.toHaveClass('sticky');

        await toggleFreeze(container, 'dataGrid.freezeThroughColumn');

        for (const cell of [
            headerAt(container, 0),
            cellAt(container, 0, 0),
            cellAt(container, 1, 0),
        ]) {
            expect(cell).toHaveClass('sticky');
            expect(cell.style.left).toBe('49px');
        }
        // The cell's own tint is repainted above the opaque backdrop.
        expect(cellAt(container, 0, 0)).toHaveClass('after:bg-inherit');
        // Only the first data column is frozen.
        expect(headerAt(container, 1)).not.toHaveClass('sticky');
        expect(cellAt(container, 0, 1)).not.toHaveClass('sticky');

        await toggleFreeze(container, 'dataGrid.unfreezeColumns');

        expect(headerAt(container, 0)).not.toHaveClass('sticky');
        expect(cellAt(container, 0, 0)).not.toHaveClass('sticky');
        expect(cellAt(container, 0, 0).style.left).toBe('');
    });

    it('keeps keyboard scrolling clear of the frozen column', async () => {
        const {container} = renderGrid();
        expect(gridOf(container).style.scrollPaddingLeft).toBe('');

        await toggleFreeze(container, 'dataGrid.freezeThroughColumn');
        expect(gridOf(container).style.scrollPaddingLeft).toBe('98px');

        await toggleFreeze(container, 'dataGrid.unfreezeColumns');
        expect(gridOf(container).style.scrollPaddingLeft).toBe('');
    });

    it('preserves horizontal scroll even for the second frozen column', async () => {
        const {container} = renderGrid();
        await toggleFreeze(container, 'dataGrid.freezeThroughColumn', 1);
        const grid = gridOf(container);
        grid.scrollLeft = 300;
        // Scroll padding makes the browser scroll a sticky cell back to the start.
        const scrollIntoView = vi
            .spyOn(Element.prototype, 'scrollIntoView')
            .mockImplementation(() => {
                grid.scrollLeft = 0;
            });

        fireEvent.click(cellAt(container, 1, 1));
        await waitFor(() => expect(scrollIntoView).toHaveBeenCalled());
        expect(grid.scrollLeft).toBe(300);

        // Other columns still scroll into view.
        fireEvent.click(cellAt(container, 1, 2));
        await waitFor(() => expect(grid.scrollLeft).toBe(0));
        scrollIntoView.mockRestore();
    });

    it('keeps a frozen cell sticky while it is edited', async () => {
        const {container} = renderGrid();
        await toggleFreeze(container, 'dataGrid.freezeThroughColumn');

        fireEvent.doubleClick(cellAt(container, 0, 0));

        expect(cellAt(container, 0, 0).querySelector('textarea')).toBeInTheDocument();
        expect(cellAt(container, 0, 0)).toHaveClass('sticky');
        expect(cellAt(container, 0, 0)).not.toHaveClass('relative');
    });

    it("focuses a frozen cell's editor without scrolling the grid", async () => {
        const {container} = renderGrid();
        await toggleFreeze(container, 'dataGrid.freezeThroughColumn');
        const focus = vi.spyOn(HTMLTextAreaElement.prototype, 'focus');

        fireEvent.doubleClick(cellAt(container, 0, 0));
        expect(focus).toHaveBeenLastCalledWith({preventScroll: true});

        fireEvent.keyDown(container.querySelector('textarea')!, {key: 'Escape'});
        fireEvent.doubleClick(cellAt(container, 0, 1));
        expect(cellAt(container, 0, 1).querySelector('textarea')).toHaveFocus();
        focus.mockRestore();
    });

    it.each([false, true])(
        'selects, navigates and edits across the boundary (transposed=%s)',
        async (transposed) => {
            const onPendingChange = vi.fn();
            const {container} = renderGrid({transposed, onPendingChange});
            await toggleFreeze(
                container,
                transposed ? 'dataGrid.freezeThroughRow' : 'dataGrid.freezeThroughColumn',
                1,
            );
            const grid = gridOf(container);
            const edge = cellAt(container, 0, 1);
            const moving = cellAt(container, 0, 2);
            const direction = transposed ? 'ArrowDown' : 'ArrowRight';

            expect(edge).toHaveClass(
                transposed ? 'after:border-b-2' : 'after:border-r-2',
                'after:border-strong',
            );
            expect(moving).not.toHaveClass('sticky');
            fireEvent.click(edge);
            fireEvent.click(cellAt(container, 1, 2), {shiftKey: true});
            expect(edge).toHaveClass('bg-accent-primary/15');
            expect(cellAt(container, 1, 2)).toHaveClass('bg-accent-primary/15');
            expect(cellAt(container, 0, 0)).not.toHaveClass('bg-accent-primary/15');

            fireEvent.click(edge);
            fireEvent.keyDown(grid, {key: direction, shiftKey: true});
            expect(moving).toHaveClass('bg-accent-primary/15');
            fireEvent.keyDown(grid, {key: direction});
            expect(moving).toHaveClass('ring-accent-primary');
            fireEvent.keyDown(grid, {key: 'Home', ctrlKey: true});
            expect(cellAt(container, 0, 0)).toHaveClass('outline-accent-primary');
            fireEvent.keyDown(grid, {key: 'End', ctrlKey: true});
            expect(cellAt(container, 1, 2)).toHaveClass('ring-accent-primary');

            fireEvent.doubleClick(edge);
            const editor = edge.querySelector('textarea')!;
            expect(editor).toHaveFocus();
            expect(edge).toHaveClass('sticky', 'z-[7]');
            fireEvent.change(editor, {target: {value: 'Alicia'}});
            fireEvent.keyDown(editor, {key: 'Tab'});
            await waitFor(() => expect(moving.querySelector('textarea')).toHaveFocus());
            expect(moving).toHaveClass('relative', 'z-[4]');
            expect(onPendingChange).toHaveBeenCalledWith({id: 1}, 'name', 'Alicia');
        },
    );

    it('draws the focus indicator of a frozen cell above its backdrop', async () => {
        const {container} = renderGrid();
        await toggleFreeze(container, 'dataGrid.freezeThroughColumn');

        fireEvent.click(cellAt(container, 0, 0));

        // An inset ring is a box-shadow, painted under the backdrop layers; an
        // outline is painted above them.
        expect(cellAt(container, 0, 0)).toHaveClass('outline-accent-primary');
        expect(cellAt(container, 0, 0)).not.toHaveClass('ring-2');

        fireEvent.click(cellAt(container, 0, 1));
        expect(cellAt(container, 0, 1)).toHaveClass('ring-2');
    });
});

describe('DataGrid selected-row export (#1154)', () => {
    const columns = ['id', 'name'];
    const data: unknown[][] = [
        [1, 'Alice'],
        [2, 'Bob'],
        [3, 'Carol'],
    ];

    const renderWithSelection = (selectedRows: Set<number>) =>
        render(
            <DataGrid
                columns={columns}
                data={data}
                selectedRows={selectedRows}
                onSelectionChange={vi.fn()}
            />,
        );

    const openExportEntry = async (container: HTMLElement) => {
        fireEvent.contextMenu(container.querySelector('td[data-col-index="0"]')!);
        fireEvent.click(await screen.findByText('dataGrid.exportSelectedRows'));
    };

    const decodedDownload = (call: number) =>
        new TextDecoder().decode(downloadFileMock.mock.calls[call][0].contents);

    beforeEach(() => {
        downloadFileMock.mockReset().mockResolvedValue(true);
        showToastMock.mockClear();
    });

    it('downloads the selected rows as CSV, in grid order', async () => {
        const {container} = renderWithSelection(new Set([2, 0]));

        await openExportEntry(container);
        fireEvent.click(await screen.findByText('dataGrid.exportSelectedRowsCsv'));

        await waitFor(() => expect(downloadFileMock).toHaveBeenCalledOnce());
        expect(decodedDownload(0)).toBe('id,name\n1,Alice\n3,Carol\n');
        expect(downloadFileMock.mock.calls[0][0]).toMatchObject({
            fileName: expect.stringMatching(/^result_\d{4}-\d{2}-\d{2}_\d{4}\.csv$/),
            mimeType: 'text/csv',
            filters: [{name: 'CSV', extensions: ['csv']}],
        });
        expect(showToastMock).toHaveBeenCalledWith(expect.anything(), {
            kind: 'success',
        });
    });

    it('downloads the selected rows as JSON keyed by column name', async () => {
        const {container} = renderWithSelection(new Set([2, 0]));

        await openExportEntry(container);
        fireEvent.click(await screen.findByText('dataGrid.exportSelectedRowsJson'));

        await waitFor(() => expect(downloadFileMock).toHaveBeenCalledOnce());
        expect(JSON.parse(decodedDownload(0))).toEqual([
            {id: 1, name: 'Alice'},
            {id: 3, name: 'Carol'},
        ]);
        expect(downloadFileMock.mock.calls[0][0]).toMatchObject({
            mimeType: 'application/json',
            filters: [{name: 'JSON', extensions: ['json']}],
        });
    });

    it('downloads only the right-clicked row when nothing is selected', async () => {
        const {container} = renderWithSelection(new Set());

        await openExportEntry(container);
        fireEvent.click(await screen.findByText('dataGrid.exportSelectedRowsCsv'));

        await waitFor(() => expect(downloadFileMock).toHaveBeenCalledOnce());
        expect(decodedDownload(0)).toBe('id,name\n1,Alice\n');
    });

    it('writes nothing when the download is cancelled', async () => {
        downloadFileMock.mockResolvedValue(false);
        const {container} = renderWithSelection(new Set([1]));

        await openExportEntry(container);
        fireEvent.click(await screen.findByText('dataGrid.exportSelectedRowsCsv'));

        await waitFor(() => expect(downloadFileMock).toHaveBeenCalledOnce());
        expect(showToastMock).not.toHaveBeenCalled();
    });

    it('exports the rows captured when the entry was clicked', async () => {
        // The grid can be re-rendered with other rows while the download is
        // being prepared; the export has to stay the snapshot the user asked for.
        let resolveDownload: (downloaded: boolean) => void = () => {};
        downloadFileMock.mockImplementation(
            () =>
                new Promise<boolean>((resolve) => {
                    resolveDownload = resolve;
                }),
        );

        const {container, rerender} = renderWithSelection(new Set([0]));

        await openExportEntry(container);
        fireEvent.click(await screen.findByText('dataGrid.exportSelectedRowsCsv'));

        rerender(
            <DataGrid
                columns={columns}
                data={[[9, 'Replaced']]}
                selectedRows={new Set([0])}
                onSelectionChange={vi.fn()}
            />,
        );

        await act(async () => {
            resolveDownload(true);
        });

        await waitFor(() => expect(downloadFileMock).toHaveBeenCalledOnce());
        expect(decodedDownload(0)).toBe('id,name\n1,Alice\n');
    });
});

describe('DataGrid touch actions (#1587)', () => {
    let width: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
        width = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(320);
        openRowEditorMock.mockClear();
        scrollToIndexMock.mockClear();
    });
    afterEach(() => width.mockRestore());

    const up = {pointerType: 'touch', pointerId: 1, clientX: 50, clientY: 50};
    const tap = (element: Element) => {
        fireEvent.pointerDown(element, up);
        fireEvent.pointerUp(element, up);
        fireEvent.click(element, {detail: 1});
    };
    const props = {
        columns: ['id', 'hidden', 'name'],
        data: [
            [1, 'A', 'Alice'],
            [2, 'B', 'Bob'],
        ],
        hiddenColumns: new Set([1]),
        pkColumns: ['id'],
        tableName: 'users',
    };
    const cell = (container: HTMLElement, row: number, col: number) =>
        container.querySelector(`td[data-row-index="${row}"][data-col-index="${col}"]`)!;

    it.each([false, true])(
        'ignores real swipes and touch double taps (transposed=%s)',
        (transposed) => {
            const onSelectionChange = vi.fn();
            const onPendingChange = vi.fn();
            const {container} = render(
                <DataGrid
                    {...props}
                    transposed={transposed}
                    onSelectionChange={onSelectionChange}
                    onPendingChange={onPendingChange}
                />,
            );
            const target = cell(container, 1, 2);
            const grid = target.closest('div[tabindex="0"]')!;
            expect(grid).toHaveClass('min-w-0', 'overflow-auto');
            fireEvent.pointerDown(target, up);
            fireEvent.pointerMove(target, {...up, clientX: 10});
            fireEvent.pointerUp(target, up); // Returning to the origin doesn't make this a tap.
            fireEvent.click(target, {detail: 1});
            fireEvent.pointerDown(target, up);
            fireEvent.pointerCancel(target, up);
            fireEvent.click(target, {detail: 1});
            expect(target).not.toHaveClass('ring-2');
            expect(onSelectionChange).not.toHaveBeenCalled();
            expect(screen.queryByRole('button', {name: 'dataGrid.touch.actions'})).toBeNull();

            tap(target);
            tap(target);
            fireEvent.doubleClick(target, {detail: 2});
            fireEvent(
                target,
                new PointerEvent('contextmenu', {...up, bubbles: true, cancelable: true}),
            );
            expect(target).toHaveClass('ring-2');
            expect(screen.queryByRole('textbox')).toBeNull();
            expect(screen.queryByText('dataGrid.selectAllN')).toBeNull();
            expect(onPendingChange).not.toHaveBeenCalled();
            expect(openRowEditorMock).not.toHaveBeenCalled();
        },
    );

    it('addresses the same visible record and field after transposing a narrow edited grid', async () => {
        const writeText = vi.fn().mockResolvedValue(undefined);
        const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
        Object.defineProperty(navigator, 'clipboard', {configurable: true, value: {writeText}});
        try {
            const onPendingChange = vi.fn();
            const pendingChanges = {
                [serializePkKey({id: 2})]: {
                    pkOriginalValue: {id: 2},
                    changes: {name: 'Pending Bob'},
                },
            };
            const onHiddenColumnsChange = vi.fn();
            const onSelectionChange = vi.fn();
            const withEdits = {
                ...props,
                onPendingChange,
                pendingChanges,
                onHiddenColumnsChange,
                onSelectionChange,
            };
            function Grid({transposed = false}: {transposed?: boolean}) {
                const [selectedRows, setSelectedRows] = useState(new Set<number>());
                return (
                    <DataGrid
                        {...withEdits}
                        transposed={transposed}
                        selectedRows={selectedRows}
                        onSelectionChange={(next) => {
                            onSelectionChange(next);
                            setSelectedRows(next);
                        }}
                    />
                );
            }
            const {container, rerender} = render(<Grid />);
            tap(cell(container, 1, 2));
            expect(cell(container, 1, 2)).toHaveTextContent('Pending Bob');
            rerender(<Grid transposed />);
            expect(virtualizerOptionsMock).toHaveBeenLastCalledWith(
                expect.objectContaining({
                    horizontal: true,
                    paddingStart: 128,
                    scrollPaddingStart: 128,
                }),
            );
            expect(container.querySelector('th[scope="row"][data-col-index="2"]')).toHaveStyle({
                width: '128px',
            });
            expect(cell(container, 1, 1)).toBeNull();
            expect(cell(container, 1, 2)).toHaveClass('ring-2');
            expect(cell(container, 1, 2)).toHaveTextContent('Pending Bob');
            await waitFor(() =>
                expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts).toContain(
                    cell(container, 1, 2),
                ),
            );
            expect(scrollToIndexMock).not.toHaveBeenCalled();

            tap(screen.getByRole('button', {name: 'dataGrid.copyCell'}));
            await waitFor(() => expect(writeText).toHaveBeenCalledWith('Bob'));
            tap(screen.getByRole('button', {name: 'dataGrid.touch.editCell'}));
            expect(onSelectionChange).toHaveBeenLastCalledWith(new Set([1]));
            expect(openRowEditorMock).toHaveBeenLastCalledWith(
                expect.objectContaining({
                    rowIndex: 1,
                    focusField: 'name',
                    rowData: {id: 2, hidden: 'B', name: 'Pending Bob'},
                }),
            );
            tap(screen.getByRole('button', {name: 'rowEditor.title'}));
            expect(openRowEditorMock).toHaveBeenLastCalledWith(
                expect.objectContaining({rowIndex: 1, focusField: undefined}),
            );
            tap(screen.getByRole('button', {name: 'dataGrid.copyRow'}));
            await waitFor(() =>
                expect(writeText).toHaveBeenLastCalledWith(expect.stringContaining('Bob')),
            );
            tap(screen.getByRole('button', {name: 'dataGrid.touch.actions'}));
            expect(screen.getByRole('button', {name: 'contextMenu.openSidebar'})).toBeVisible();
            fireEvent.keyDown(document, {key: 'Escape'});
            tap(screen.getByRole('button', {name: 'dataGrid.columnVisibility.title'}));
            expect(screen.getByRole('dialog')).toBeVisible();
            expect(onPendingChange).not.toHaveBeenCalled();
        } finally {
            if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
            else Reflect.deleteProperty(navigator, 'clipboard');
        }
    });

    it('exposes labeled FK and blob controls without making a read-only row editable', () => {
        const fk = {name: 'author_fk', column_name: 'author', ref_table: 'users', ref_column: 'id'};
        const onForeignKeyNavigate = vi.fn();
        const onPendingChange = vi.fn();
        const {container} = render(
            <DataGrid
                columns={['author', 'attachment']}
                data={[[42, null]]}
                tableName="posts"
                pkColumns={['author']}
                readonly
                onPendingChange={onPendingChange}
                columnMetadata={['author', 'attachment'].map((name) => ({
                    name,
                    data_type: name === 'attachment' ? 'blob' : 'integer',
                    is_pk: name === 'author',
                    is_nullable: true,
                    is_auto_increment: false,
                }))}
                foreignKeys={[fk]}
                onForeignKeyNavigate={onForeignKeyNavigate}
            />,
        );
        tap(cell(container, 0, 0));
        expect(screen.queryByRole('button', {name: 'dataGrid.touch.editCell'})).toBeNull();
        expect(screen.queryByRole('button', {name: 'rowEditor.title'})).toBeNull();
        tap(screen.getByRole('button', {name: 'dataGrid.openReferenced'}));
        expect(onForeignKeyNavigate).toHaveBeenCalledWith(fk, 42);
        tap(screen.getByRole('button', {name: 'blobInput.openSidebar'}));
        expect(openRowEditorMock).toHaveBeenCalledWith(
            expect.objectContaining({readOnly: true, focusField: 'attachment'}),
        );
        expect(onPendingChange).not.toHaveBeenCalled();
    });
});

describe('DataGrid transposed layout (#561)', () => {
    const columns = ['id', 'name'];
    const data: unknown[][] = [
        [1, 'Alice'],
        [2, 'Bob'],
        [3, 'Carol'],
    ];

    // Cells keep their logical (result row, result column) address.
    const cellAt = (container: HTMLElement, rowIndex: number, colIndex: number) =>
        container.querySelector(`td[data-row-index="${rowIndex}"][data-col-index="${colIndex}"]`)!;

    const gridOf = (container: HTMLElement) => container.querySelector('div[tabindex="0"]')!;

    const renderTransposed = (props: Partial<ComponentProps<typeof DataGrid>> = {}) =>
        render(
            <DataGrid
                columns={columns}
                data={data}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                readonly
                transposed
                {...props}
            />,
        );

    it('renders one visual row per field and one column per record', () => {
        const {container} = renderTransposed();

        const fieldRows = container.querySelectorAll('tbody tr[data-field-index]');
        expect(fieldRows).toHaveLength(2);
        expect(fieldRows[0].querySelector('th')).toHaveTextContent('id');
        expect(fieldRows[1].querySelector('th')).toHaveTextContent('name');

        const recordHeaders = container.querySelectorAll('thead th[data-record-index]');
        expect(Array.from(recordHeaders, (th) => th.textContent)).toEqual(['1', '2', '3']);

        expect(cellAt(container, 1, 1)).toHaveTextContent('Bob');
        expect(cellAt(container, 1, 1).closest('tr')).toHaveAttribute('data-field-index', '1');
    });

    it("moves the focus along what's on screen", () => {
        const {container} = renderTransposed();

        fireEvent.click(cellAt(container, 0, 0));
        // Down = next field of the same record.
        fireEvent.keyDown(gridOf(container), {key: 'ArrowDown'});
        expect(cellAt(container, 0, 1)).toHaveClass('ring-2');
        // Right = same field of the next record.
        fireEvent.keyDown(gridOf(container), {key: 'ArrowRight'});
        expect(cellAt(container, 1, 1)).toHaveClass('ring-2');
        // End = last record.
        fireEvent.keyDown(gridOf(container), {key: 'End'});
        expect(cellAt(container, 2, 1)).toHaveClass('ring-2');
    });

    it('extends a range across records with Shift+ArrowRight', () => {
        const {container} = renderTransposed();

        fireEvent.click(cellAt(container, 0, 1));
        fireEvent.keyDown(gridOf(container), {key: 'ArrowRight', shiftKey: true});

        expect(cellAt(container, 0, 1)).toHaveClass('bg-accent-primary/15');
        expect(cellAt(container, 1, 1)).toHaveClass('bg-accent-primary/15');
        expect(cellAt(container, 1, 0)).not.toHaveClass('bg-accent-primary/15');
    });

    it('summarizes a logical range across records', () => {
        const {container} = renderTransposed({
            columns: ['amount', 'label'],
            data: [
                [10, 'A'],
                [20, 'B'],
                [30, 'C'],
            ],
        });

        fireEvent.click(cellAt(container, 0, 0));
        fireEvent.click(cellAt(container, 2, 0), {shiftKey: true});

        expect(screen.getByLabelText('dataGrid.selectionSummary')).toBeInTheDocument();
        expect(screen.getByText('dataGrid.selectionCount').nextElementSibling).toHaveTextContent(
            '3',
        );
        expect(screen.getByText('dataGrid.selectionSum').nextElementSibling).toHaveTextContent(
            '60',
        );
        expect(screen.getByText('dataGrid.selectionAverage').nextElementSibling).toHaveTextContent(
            '20',
        );
    });

    it('summarizes null counts in transposed records', () => {
        const {container} = renderTransposed({
            columns: ['amount', 'label'],
            data: [
                [10, 'A'],
                [null, 'B'],
                [30, 'C'],
            ],
        });

        fireEvent.click(cellAt(container, 0, 0));
        fireEvent.click(cellAt(container, 2, 0), {shiftKey: true});

        expect(screen.getByText('dataGrid.selectionCount').nextElementSibling).toHaveTextContent(
            '3',
        );
        expect(
            screen.getByText('dataGrid.selectionNullCount').nextElementSibling,
        ).toHaveTextContent('1');
        expect(screen.getByText('dataGrid.selectionSum').nextElementSibling).toHaveTextContent(
            '40',
        );
        expect(screen.getByText('dataGrid.selectionAverage').nextElementSibling).toHaveTextContent(
            '20',
        );
    });

    describe('zebra stripes', () => {
        afterEach(() => {
            delete settingsState.resultZebraStripes;
        });

        const fieldLabel = (container: HTMLElement, colIndex: number) =>
            container.querySelector(`th[scope="row"][data-col-index="${colIndex}"]`)!;
        const stripedFields = (container: HTMLElement) =>
            Array.from(
                container.querySelectorAll<HTMLElement>('tbody tr.bg-surface-secondary\\/40'),
                (tr) => Number(tr.dataset.fieldIndex),
            );
        const threeFields = {
            columns: ['id', 'name', 'city'],
            data: [
                [1, 'Alice', 'Rome'],
                [2, 'Bob', 'Oslo'],
            ],
        };

        it('stripes every other field row, label included, when enabled', () => {
            settingsState.resultZebraStripes = true;
            const {container} = renderTransposed(threeFields);

            expect(stripedFields(container)).toEqual([1]);
            expect(fieldLabel(container, 1)).toHaveClass('bg-surface-secondary/40');
            expect(fieldLabel(container, 0)).not.toHaveClass('bg-surface-secondary/40');
        });

        it('stripes nothing when disabled', () => {
            const {container} = renderTransposed(threeFields);

            expect(stripedFields(container)).toEqual([]);
            expect(fieldLabel(container, 1)).not.toHaveClass('bg-surface-secondary/40');
        });

        it('alternates over the visible fields when one is hidden', () => {
            settingsState.resultZebraStripes = true;
            const {container} = renderTransposed({
                ...threeFields,
                hiddenColumns: new Set([1]),
            });

            expect(stripedFields(container)).toEqual([2]);
        });

        it('keeps striping records in the normal layout', () => {
            settingsState.resultZebraStripes = true;
            const {container} = renderTransposed({...threeFields, transposed: false});

            expect(container.querySelector('tr[data-row-index="0"]')).not.toHaveClass(
                'bg-surface-secondary/40',
            );
            expect(container.querySelector('tr[data-row-index="1"]')).toHaveClass(
                'bg-surface-secondary/40',
            );
        });
    });

    it('selects a record from its column header', () => {
        const onSelectionChange = vi.fn();
        const {container} = renderTransposed({onSelectionChange});

        fireEvent.click(container.querySelector('th[data-record-index="1"]')!);

        expect(onSelectionChange).toHaveBeenCalledWith(new Set([1]));
    });

    it('opens the column menu from a field label, offering to freeze through that row', async () => {
        const {container} = renderTransposed();

        fireEvent.contextMenu(container.querySelector('th[scope="row"][data-col-index="1"]')!);

        expect(await screen.findByText('dataGrid.copyColumnName')).toBeInTheDocument();
        expect(screen.getByText('dataGrid.freezeThroughRow')).toBeInTheDocument();
        expect(screen.queryByText('dataGrid.freezeThroughColumn')).not.toBeInTheDocument();
        expect(screen.queryByText('dataGrid.resetColumnWidths')).not.toBeInTheDocument();
    });

    it('keeps the same fields frozen across layouts and moves the separator when a field is hidden', async () => {
        const props = {
            columns: ['id', 'name', 'city'],
            data: [
                [1, 'Alice', 'Rome'],
                [2, 'Bob', 'Oslo'],
            ],
            selectedRows: new Set<number>(),
            onSelectionChange: vi.fn(),
            readonly: true,
        };
        const {container, rerender} = render(<DataGrid {...props} transposed />);
        const label = (index: number) =>
            container.querySelector(`th[scope="row"][data-col-index="${index}"]`)!;

        fireEvent.contextMenu(label(1));
        fireEvent.click(await screen.findByText('dataGrid.freezeThroughRow'));
        expect(label(0)).toHaveStyle({top: '35px'});
        expect(label(1)).toHaveStyle({top: '70px'});
        expect(label(1)).toHaveClass('after:border-b-2', 'after:border-strong');
        expect(cellAt(container, 1, 1)).toHaveStyle({top: '70px'});
        expect(cellAt(container, 1, 2)).not.toHaveClass('sticky');
        expect(gridOf(container)).toHaveStyle({scrollPaddingTop: '105px'});

        rerender(<DataGrid {...props} transposed hiddenColumns={new Set([0])} />);
        expect(label(1)).toHaveStyle({top: '35px'});
        expect(gridOf(container)).toHaveStyle({scrollPaddingTop: '70px'});
        rerender(<DataGrid {...props} transposed hiddenColumns={new Set([1])} />);
        expect(label(0)).toHaveClass('after:border-b-2');

        rerender(<DataGrid {...props} />);
        expect(cellAt(container, 1, 0)).toHaveClass('sticky');
        expect(cellAt(container, 1, 1)).toHaveClass('sticky', 'after:border-r-2');
        expect(cellAt(container, 1, 2)).not.toHaveClass('sticky');

        rerender(<DataGrid {...props} transposed />);
        fireEvent.contextMenu(label(2));
        fireEvent.click(await screen.findByText('dataGrid.unfreezeRows'));
        expect(cellAt(container, 1, 0)).not.toHaveClass('sticky');
        expect(cellAt(container, 1, 1)).not.toHaveClass('sticky');
        expect(cellAt(container, 1, 1)).not.toHaveClass('after:border-b-2');
        expect(gridOf(container)).toHaveStyle({scrollPaddingTop: '35px'});
    });

    it('recomputes the frozen top offsets when a rendered field grows', async () => {
        const notifyByTarget = new Map<Element, () => void>();
        vi.stubGlobal(
            'ResizeObserver',
            class extends ResizeObserverMock {
                constructor(private notify: () => void) {
                    super();
                }
                override observe(target?: Element) {
                    if (target) notifyByTarget.set(target, this.notify);
                }
            },
        );
        try {
            const {container} = renderTransposed({
                columns: ['id', 'name', 'city'],
                data: [[1, 'Alice', 'Rome']],
            });
            const firstRow = container.querySelector('tr[data-field-index="0"]')!;
            const firstHeight = vi
                .spyOn(firstRow, 'getBoundingClientRect')
                .mockReturnValue(DOMRect.fromRect({height: 38}));
            fireEvent.contextMenu(container.querySelector('th[data-col-index="1"]')!);
            fireEvent.click(await screen.findByText('dataGrid.freezeThroughRow'));
            const stickyCell = cellAt(container, 0, 1);
            expect(stickyCell).toHaveStyle({top: '73px'});
            firstHeight.mockReturnValue(DOMRect.fromRect({height: 45}));
            act(() => notifyByTarget.get(firstRow)!());
            expect(stickyCell).toHaveStyle({top: '80px'});
            expect(gridOf(container)).toHaveStyle({scrollPaddingTop: '115px'});
        } finally {
            vi.stubGlobal('ResizeObserver', ResizeObserverMock);
        }
    });

    it('edits the logical cell under the cursor', () => {
        const onPendingChange = vi.fn();
        const {container} = renderTransposed({
            readonly: false,
            tableName: 'users',
            pkColumns: ['id'],
            onPendingChange,
        });

        fireEvent.click(cellAt(container, 1, 1));
        fireEvent.keyDown(gridOf(container), {key: 'Enter'});
        const editor = container.querySelector('textarea')!;
        expect(editor).toHaveValue('Bob');

        fireEvent.change(editor, {target: {value: 'Robert'}});
        fireEvent.blur(editor);

        expect(onPendingChange).toHaveBeenCalledWith(
            buildPkMap(['id'], [2, 'Bob'], [0]),
            'name',
            'Robert',
        );
    });

    it('keeps scrolled-to records clear of the sticky field labels', () => {
        virtualizerOptionsMock.mockClear();
        renderTransposed();

        const recordOptions = virtualizerOptionsMock.mock.calls
            .map(([options]) => options)
            .find((options) => options.horizontal);
        expect(recordOptions).toMatchObject({
            enabled: true,
            paddingStart: 220,
            scrollPaddingStart: 220,
        });
    });

    it('keeps focused fields clear of the sticky record headers', () => {
        const {container} = renderTransposed();

        expect(gridOf(container)).toHaveStyle({scrollPaddingTop: '35px'});
    });

    describe('with the compact row density (#339)', () => {
        afterEach(() => {
            delete settingsState.resultGridDensity;
        });

        const fieldRow = (container: HTMLElement, colIndex: number) =>
            container.querySelector<HTMLElement>(`tbody tr[data-field-index="${colIndex}"]`)!;
        const fieldLabel = (container: HTMLElement, colIndex: number) =>
            container.querySelector(`th[scope="row"][data-col-index="${colIndex}"]`)!;

        it('shortens the field rows and keeps the record header row at 35 px', () => {
            settingsState.resultGridDensity = 'compact';
            const {container} = renderTransposed();

            expect(fieldRow(container, 0).style.height).toBe('25px');
            expect(fieldLabel(container, 0)).toHaveClass('py-0.5');
            expect(cellAt(container, 0, 1)).toHaveClass('py-0.5');
            expect(container.querySelector<HTMLElement>('thead tr')!.style.height).toBe('35px');
        });

        it('pins the frozen first field under the 35 px header and pads by one compact row', async () => {
            settingsState.resultGridDensity = 'compact';
            const {container} = renderTransposed();

            fireEvent.contextMenu(fieldLabel(container, 0));
            fireEvent.click(await screen.findByText('dataGrid.freezeThroughRow'));

            expect(fieldLabel(container, 0)).toHaveStyle({top: '35px'});
            expect(gridOf(container)).toHaveStyle({scrollPaddingTop: '60px'});
        });
    });

    it('starts at the top-left after switching layouts', () => {
        const props = {
            columns,
            data,
            selectedRows: new Set<number>(),
            onSelectionChange: vi.fn(),
            readonly: true,
        };
        const {container, rerender} = render(<DataGrid {...props} />);
        const grid = gridOf(container) as HTMLElement;
        grid.scrollTop = 120;
        grid.scrollLeft = 80;

        rerender(<DataGrid {...props} transposed />);

        expect(grid.scrollTop).toBe(0);
        expect(grid.scrollLeft).toBe(0);
    });

    it('copies the same row-based text as the normal layout', async () => {
        const writeText = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, 'clipboard', {
            value: {writeText},
            configurable: true,
        });
        const copyAll = async (transposed: boolean) => {
            const commandTargetRef = createRef<DataGridCommandTarget>();
            const {unmount} = renderTransposed({ref: commandTargetRef, transposed});
            await act(async () => {
                await commandTargetRef.current?.getResultCommands().copyAllRows?.execute();
            });
            unmount();
            return writeText.mock.calls.at(-1)![0] as string;
        };

        const transposedText = await copyAll(true);
        expect(transposedText).toContain('Carol');
        expect(transposedText).toBe(await copyAll(false));
    });
});

describe('DataGrid foreign keys of a result without a table (#1946)', () => {
    const fk = {
        name: 'orders_user_fk',
        column_name: 'user_id',
        ref_table: 'users',
        ref_column: 'id',
    };

    it("offers each column's own foreign key and navigates with its value", async () => {
        const onForeignKeyNavigate = vi.fn();
        const {container} = render(
            <DataGrid
                columns={['buyer', 'name']}
                data={[[2, 'Bob']]}
                readonly
                columnForeignKeys={new Map([['buyer', fk]])}
                onForeignKeyNavigate={onForeignKeyNavigate}
            />,
        );
        fireEvent.contextMenu(container.querySelector('td[data-col-index="0"]')!);
        fireEvent.click(await screen.findByText('dataGrid.openReferenced'));
        expect(onForeignKeyNavigate).toHaveBeenCalledWith(fk, 2);

        fireEvent.contextMenu(container.querySelector('td[data-col-index="1"]')!);
        await screen.findByText('dataGrid.copyColumnValues');
        expect(screen.queryByText('dataGrid.openReferenced')).toBeNull();
    });

    it('keeps a table result on its own foreign keys', async () => {
        const {container} = render(
            <DataGrid
                columns={['buyer']}
                data={[[2]]}
                tableName="orders"
                readonly
                foreignKeys={[]}
                columnForeignKeys={new Map([['buyer', fk]])}
                onForeignKeyNavigate={vi.fn()}
            />,
        );
        fireEvent.contextMenu(container.querySelector('td[data-col-index="0"]')!);
        await screen.findByText('dataGrid.copyColumnValues');
        expect(screen.queryByText('dataGrid.openReferenced')).toBeNull();
    });
});
