import {act, fireEvent, render, renderHook, screen, waitFor} from '@testing-library/react';
import {useState, type ComponentProps} from 'react';
import {vi} from 'vitest';
import {DataGrid} from '@/components/ui/DataGrid';
import {OrderedDataGrid} from '@/components/ui/OrderedDataGrid';
import {resetDateTimeColumns, useDateTimeColumns} from '@/hooks/useDateTimeColumns';
import type {ColumnOrder} from '@/utils/columnOrder';

// Integer columns shown as date/time in the data grid (#693). Mocks mirror
// DataGrid.hiddenColumns.test.tsx and OrderedDataGrid.test.tsx.

vi.mock('lucide-react', async (importOriginal) => await importOriginal());

vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => ({
        activeSchema: null,
        connections: [],
        getConnectionData: (id: string) => (id === 'mysql' ? {driver: 'mysql'} : undefined),
    }),
}));

vi.mock('@/hooks/useAlert', () => ({
    useAlert: () => ({showAlert: vi.fn()}),
}));

vi.mock('@/hooks/useTabularisClient', () => ({
    useTabularisClient: () => ({call: vi.fn()}),
}));

const {translate} = vi.hoisted(() => ({
    // Stable like react-i18next's own `t`: the grid's column definitions depend on it.
    // Keys come back as they are, with the count when there is one.
    translate: (key: string, options?: {count?: number}) =>
        options?.count === undefined ? key : `${key}:${options.count}`,
}));

vi.mock('@/hooks/usePlatformCapabilities', () => ({
    usePlatformCapabilities: () => ({
        writeClipboardHtml: vi.fn(),
        downloadFile: vi.fn(),
        readClipboard: vi.fn(),
    }),
}));

vi.mock('@/platform/secondaryWindowSessions', () => ({
    getJsonViewerSessionHost: () => ({open: vi.fn()}),
}));

vi.mock('@/hooks/useToast', () => ({
    useToast: () => ({showToast: vi.fn()}),
}));

vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: translate,
        i18n: {language: 'en', changeLanguage: vi.fn()},
    }),
    initReactI18next: {type: '3rdParty', init: vi.fn()},
}));

vi.mock('@/hooks/useSettings', () => ({
    useSettings: () => ({settings: {}}),
}));

vi.mock('@/hooks/useRightSidebar', () => ({
    useRightSidebar: () => ({
        isOpen: false,
        activePanel: null,
        rowEditorData: null,
        isPinned: false,
        openRowEditor: vi.fn(),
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

// JSDOM has no layout: render every row.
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
        };
    },
}));

vi.stubGlobal(
    'ResizeObserver',
    class {
        observe() {}
        unobserve() {}
        disconnect() {}
    },
);

// Expected text comes from local Date parts, so the tests pass in any time zone.
const createdAt = new Date(2024, 0, 15, 10, 30, 45).getTime() / 1000;
const createdText = '2024-01-15 10:30:45';
const updatedAt = createdAt + 3600;

const columns = ['id', 'created_at', 'note', 'price'];
const data: unknown[][] = [
    [1, createdAt, 'hello', 9.5],
    [2, null, 'bye', 12],
];
const metadata = [
    {name: 'id', data_type: 'integer'},
    {name: 'created_at', data_type: 'INTEGER'},
    {name: 'note', data_type: 'text'},
    {name: 'price', data_type: 'real'},
].map((col) => ({
    ...col,
    is_pk: col.name === 'id',
    is_nullable: col.name !== 'id',
    is_auto_increment: false,
}));

type GridProps = ComponentProps<typeof DataGrid>;
type OrderedGridProps = ComponentProps<typeof OrderedDataGrid>;

// Keeps the date/time set like the editor does.
function HostedGrid({
    initialDateTime = new Set<string>(),
    onDateTimeChange,
    ...props
}: Partial<GridProps> & {
    initialDateTime?: ReadonlySet<string>;
    onDateTimeChange?: (next: ReadonlySet<string>) => void;
}) {
    const [dateTime, setDateTime] = useState(initialDateTime);
    return (
        <DataGrid
            columns={columns}
            data={data}
            columnMetadata={metadata}
            selectedRows={new Set()}
            onSelectionChange={vi.fn()}
            readonly
            dateTimeColumns={dateTime}
            onDateTimeColumnsChange={(next) => {
                setDateTime(next);
                onDateTimeChange?.(next);
            }}
            {...props}
        />
    );
}

// Keeps both column order and date/time columns like a result view does.
function OrderedDateTimeHost({
    initialOrder,
    initialDateTime = new Set<string>(),
    onOrderChange,
    onDateTimeChange,
    ...props
}: Partial<OrderedGridProps> & {
    initialOrder: ColumnOrder;
    initialDateTime?: ReadonlySet<string>;
    onOrderChange?: (order: ColumnOrder) => void;
    onDateTimeChange?: (next: ReadonlySet<string>) => void;
}) {
    const [columnOrder, setColumnOrder] = useState<ColumnOrder>(initialOrder);
    const [dateTime, setDateTime] = useState(initialDateTime);
    return (
        <OrderedDataGrid
            selectedRows={new Set()}
            onSelectionChange={vi.fn()}
            readonly
            columnOrder={columnOrder}
            onColumnOrderChange={(next) => {
                setColumnOrder(next);
                onOrderChange?.(next);
            }}
            dateTimeColumns={dateTime}
            onDateTimeColumnsChange={(next) => {
                setDateTime(next);
                onDateTimeChange?.(next);
            }}
            {...(props as Pick<OrderedGridProps, 'columns' | 'data'>)}
        />
    );
}

const originalMatchMedia = window.matchMedia;

const cellAt = (container: HTMLElement, rowIndex: number, colIndex: number) =>
    container.querySelector(`td[data-row-index="${rowIndex}"][data-col-index="${colIndex}"]`)!;

const headerOf = (container: HTMLElement, colIndex: number) =>
    container.querySelector(`th[data-col-index="${colIndex}"]`)!;

const headerNames = (container: HTMLElement) =>
    Array.from(container.querySelectorAll('thead th[data-col-index]')).map(
        (th) => th.querySelector('span.truncate')?.textContent ?? '',
    );

const menuItem = (label: string) => screen.getByText(label).closest('button')!;

const toggleItem = () => screen.queryByText('dataGrid.showAsDateTime')?.closest('button') ?? null;

describe('DataGrid date/time columns (#693)', () => {
    const writeText = vi.fn().mockResolvedValue(undefined);

    beforeEach(() => {
        writeText.mockClear();
        Object.defineProperty(navigator, 'clipboard', {
            value: {writeText},
            configurable: true,
        });
    });

    describe('header menu', () => {
        it('offers the toggle on integer columns only, by declared type', () => {
            const {container} = render(<HostedGrid />);

            fireEvent.contextMenu(headerOf(container, 1));
            expect(toggleItem()).toHaveAttribute('aria-pressed', 'false');
            fireEvent.keyDown(document, {key: 'Escape'});

            fireEvent.contextMenu(headerOf(container, 2));
            expect(screen.getByText('dataGrid.copyColumnName')).toBeInTheDocument();
            expect(toggleItem()).toBeNull();
        });

        it('offers the toggle by the values when the type is unknown', () => {
            const {container} = render(<HostedGrid columnMetadata={undefined} />);

            fireEvent.contextMenu(headerOf(container, 1));
            expect(toggleItem()).not.toBeNull();
            fireEvent.keyDown(document, {key: 'Escape'});

            // 9.5 is not an integer.
            fireEvent.contextMenu(headerOf(container, 3));
            expect(screen.getByText('dataGrid.copyColumnName')).toBeInTheDocument();
            expect(toggleItem()).toBeNull();
        });

        it('offers no toggle when the host keeps no set', () => {
            const {container} = render(
                <DataGrid
                    columns={columns}
                    data={data}
                    columnMetadata={metadata}
                    selectedRows={new Set()}
                    onSelectionChange={vi.fn()}
                    readonly
                />,
            );

            fireEvent.contextMenu(headerOf(container, 1));
            expect(screen.getByText('dataGrid.copyColumnName')).toBeInTheDocument();
            expect(toggleItem()).toBeNull();
        });
    });

    it.each([false, true])(
        'shows the column as date/time and back (transposed=%s)',
        (transposed) => {
            const onDateTimeChange = vi.fn();
            const {container} = render(
                <HostedGrid transposed={transposed} onDateTimeChange={onDateTimeChange} />,
            );
            const nullText = cellAt(container, 1, 1).textContent;
            expect(cellAt(container, 0, 1).textContent).toBe(String(createdAt));

            fireEvent.contextMenu(headerOf(container, 1));
            fireEvent.click(toggleItem()!);

            expect([...onDateTimeChange.mock.lastCall![0]]).toEqual(['created_at']);
            const cell = cellAt(container, 0, 1);
            expect(cell.textContent).toBe(createdText);
            // The tooltip keeps the raw integer.
            expect(cell).toHaveAttribute('title', String(createdAt));
            // Null stays null, and the other columns are unchanged.
            expect(cellAt(container, 1, 1).textContent).toBe(nullText);
            expect(cellAt(container, 0, 0).textContent).toBe('1');

            fireEvent.contextMenu(headerOf(container, 1));
            expect(toggleItem()).toHaveAttribute('aria-pressed', 'true');
            fireEvent.click(toggleItem()!);

            expect(onDateTimeChange.mock.lastCall![0].size).toBe(0);
            expect(cellAt(container, 0, 1).textContent).toBe(String(createdAt));
        },
    );

    it('offers the toggle in the touch actions sheet, which has no header menu', () => {
        vi.stubGlobal('matchMedia', (media: string) =>
            Object.assign(new EventTarget(), {matches: media === '(pointer: coarse)'}),
        );
        const touch = {pointerType: 'touch', pointerId: 1, clientX: 90, clientY: 40};
        const openActions = (container: HTMLElement, colIndex: number) => {
            const cell = cellAt(container, 0, colIndex);
            fireEvent.pointerDown(cell, touch);
            fireEvent.pointerUp(cell, touch);
            fireEvent.click(cell, {detail: 1});
            fireEvent.click(screen.getByRole('button', {name: 'dataGrid.touch.actions'}));
        };
        try {
            const {container} = render(<HostedGrid />);
            openActions(container, 1);
            fireEvent.click(toggleItem()!);
            expect(cellAt(container, 0, 1).textContent).toBe(createdText);
            expect(toggleItem()).toBeNull();

            openActions(container, 2);
            expect(screen.getByText('dataGrid.selectAllN:2')).toBeInTheDocument();
            expect(toggleItem()).toBeNull();
        } finally {
            vi.stubGlobal('matchMedia', originalMatchMedia);
        }
    });

    it('shows the date instead of the checkbox in a tinyint(1) column', () => {
        const flags = [
            {...metadata[0], name: 'flag', data_type: 'tinyint', full_type: 'tinyint(1)'},
        ];
        const props = {
            columns: ['flag'],
            data: [[1], [null]],
            columnMetadata: flags,
            connectionId: 'mysql',
        };
        const {container, unmount} = render(<HostedGrid {...props} />);
        expect(cellAt(container, 0, 0).querySelector('[role="checkbox"], input')).not.toBeNull();
        unmount();

        const shown = render(<HostedGrid {...props} initialDateTime={new Set(['flag'])} />);
        const cell = cellAt(shown.container, 0, 0);
        expect(cell.querySelector('[role="checkbox"], input')).toBeNull();
        expect(cell.textContent).toMatch(/^19(69|70)-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    });

    it('renders values that are not integers unchanged', () => {
        const {container} = render(
            <HostedGrid
                columnMetadata={undefined}
                data={[[1, 'soon', 'x', 1]]}
                initialDateTime={new Set(['created_at'])}
            />,
        );
        expect(cellAt(container, 0, 1).textContent).toBe('soon');
    });

    it('toggles only the moved integer column when reordered', () => {
        const orderedCols = ['id', 'created_at', 'updated_at', 'note'];
        const orderedData: unknown[][] = [[1, createdAt, updatedAt, 'hello']];
        const orderedMeta = [
            {name: 'id', data_type: 'integer'},
            {name: 'created_at', data_type: 'INTEGER'},
            {name: 'updated_at', data_type: 'INTEGER'},
            {name: 'note', data_type: 'text'},
        ].map((col) => ({
            ...col,
            is_pk: col.name === 'id',
            is_nullable: col.name !== 'id',
            is_auto_increment: false,
        }));
        const onOrderChange = vi.fn();
        const onDateTimeChange = vi.fn();

        const {container} = render(
            <OrderedDateTimeHost
                columns={orderedCols}
                data={orderedData}
                columnMetadata={orderedMeta}
                initialOrder={[0, 1, 2, 3]}
                onOrderChange={onOrderChange}
                onDateTimeChange={onDateTimeChange}
            />,
        );

        // Move created_at one place right, past updated_at.
        fireEvent.contextMenu(headerOf(container, 1));
        fireEvent.click(menuItem('dataGrid.columnOrder.moveRight'));
        expect(onOrderChange).toHaveBeenLastCalledWith([0, 2, 1, 3]);
        expect(headerNames(container)).toEqual(['id', 'updated_at', 'created_at', 'note']);

        // Switch on "Show as date/time" from the new position (colIndex 2).
        fireEvent.contextMenu(headerOf(container, 2));
        fireEvent.click(toggleItem()!);

        expect([...onDateTimeChange.mock.lastCall![0]]).toEqual(['created_at']);
        // Only created_at formats as date/time; updated_at (at the old index 1) and id stay integers.
        expect(cellAt(container, 0, 0).textContent).toBe('1');
        expect(cellAt(container, 0, 1).textContent).toBe(String(updatedAt));
        expect(cellAt(container, 0, 2).textContent).toBe(createdText);
        expect(cellAt(container, 0, 3).textContent).toBe('hello');

        // Move created_at again; its state follows the column name.
        fireEvent.contextMenu(headerOf(container, 2));
        fireEvent.click(menuItem('dataGrid.columnOrder.moveRight'));
        expect(onOrderChange).toHaveBeenLastCalledWith([0, 2, 3, 1]);
        expect(headerNames(container)).toEqual(['id', 'updated_at', 'note', 'created_at']);
        expect(cellAt(container, 0, 1).textContent).toBe(String(updatedAt));
        expect(cellAt(container, 0, 3).textContent).toBe(createdText);
    });

    describe('display only', () => {
        it('copies the raw integer', async () => {
            const {container} = render(<HostedGrid initialDateTime={new Set(['created_at'])} />);
            expect(cellAt(container, 0, 1).textContent).toBe(createdText);

            fireEvent.contextMenu(cellAt(container, 0, 1));
            fireEvent.click(await screen.findByText('dataGrid.copyCell'));

            await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
            expect(writeText.mock.calls[0][0]).toBe(String(createdAt));
        });

        it('copies the selected rows with the raw integer', async () => {
            const {container} = render(
                <HostedGrid
                    initialDateTime={new Set(['created_at'])}
                    selectedRows={new Set([0])}
                />,
            );

            fireEvent.contextMenu(cellAt(container, 0, 1));
            fireEvent.click(await screen.findByText('dataGrid.copySelectedN:1'));

            await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
            expect(writeText.mock.calls[0][0]).toBe(
                `id,created_at,note,price\n1,${createdAt},hello,9.5`,
            );
        });

        it('filters by the raw integer', async () => {
            const onFilterByValue = vi.fn();
            const {container} = render(
                <HostedGrid
                    initialDateTime={new Set(['created_at'])}
                    tableName="events"
                    onFilterByValue={onFilterByValue}
                />,
            );

            fireEvent.contextMenu(cellAt(container, 0, 1));
            fireEvent.mouseEnter(await screen.findByText('dataGrid.filterByValue'));
            fireEvent.click(await screen.findByText('dataGrid.filterEquals'));

            expect(onFilterByValue).toHaveBeenCalledWith('created_at', '=', createdAt, 'INTEGER', {
                storedValue: createdAt,
            });
        });

        it('edits the raw integer', async () => {
            const {container} = render(
                <HostedGrid
                    initialDateTime={new Set(['created_at'])}
                    readonly={false}
                    tableName="events"
                    pkColumns={['id']}
                    nullableColumns={columns.slice(1)}
                />,
            );

            fireEvent.doubleClick(cellAt(container, 0, 1));
            await act(async () => {});

            const editor = cellAt(container, 0, 1).querySelector<
                HTMLInputElement | HTMLTextAreaElement
            >('input, textarea')!;
            expect(editor.value).toBe(String(createdAt));
        });
    });
});

describe('date/time columns with repeated names (#693)', () => {
    afterEach(() => resetDateTimeColumns());

    const rows: unknown[][] = [[createdAt, updatedAt]];

    // Keeps the set in the store, like the editor does.
    function StoredGrid({cols, columnOrder}: {cols: string[]; columnOrder?: ColumnOrder}) {
        const {dateTime, setDateTime} = useDateTimeColumns('tab-1', cols);
        return (
            <OrderedDataGrid
                columns={cols}
                data={rows}
                columnOrder={columnOrder}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                readonly
                dateTimeColumns={dateTime}
                onDateTimeColumnsChange={setDateTime}
            />
        );
    }
    const raw = ['id', 'id'];
    const labelled = ['id', 'id (2)'];

    it('changes only the second column, before and after the labels load', () => {
        const {container, rerender} = render(<StoredGrid cols={raw} />);
        fireEvent.contextMenu(headerOf(container, 1));
        fireEvent.click(toggleItem()!);
        const updatedText = '2024-01-15 11:30:45';
        expect(cellAt(container, 0, 0).textContent).toBe(String(createdAt));
        expect(cellAt(container, 0, 1).textContent).toBe(updatedText);

        rerender(<StoredGrid cols={labelled} />);
        expect(cellAt(container, 0, 0).textContent).toBe(String(createdAt));
        expect(cellAt(container, 0, 1).textContent).toBe(updatedText);
    });

    it('keeps the choice on a moved column', () => {
        const {container, rerender} = render(<StoredGrid cols={raw} columnOrder={[1, 0]} />);
        // Screen position 1 is the first result column.
        fireEvent.contextMenu(headerOf(container, 1));
        fireEvent.click(toggleItem()!);
        expect(cellAt(container, 0, 0).textContent).toBe(String(updatedAt));
        expect(cellAt(container, 0, 1).textContent).toBe(createdText);

        rerender(<StoredGrid cols={labelled} columnOrder={[1, 0]} />);
        expect(cellAt(container, 0, 0).textContent).toBe(String(updatedAt));
        expect(cellAt(container, 0, 1).textContent).toBe(createdText);
    });
});

describe('useDateTimeColumns (#693)', () => {
    afterEach(() => resetDateTimeColumns());

    it('keeps the set per key while the columns are the same', () => {
        const first = renderHook(({cols}) => useDateTimeColumns('tab-1', cols), {
            initialProps: {cols: columns},
        });
        act(() => first.result.current.setDateTime(new Set(['created_at'])));
        expect([...first.result.current.dateTime]).toEqual(['created_at']);

        // Another mount with the same key sees the set; another key does not.
        const same = renderHook(() => useDateTimeColumns('tab-1', columns));
        expect([...same.result.current.dateTime]).toEqual(['created_at']);
        const other = renderHook(() => useDateTimeColumns('tab-2', columns));
        expect(other.result.current.dateTime.size).toBe(0);

        // A result with other columns shows none.
        first.rerender({cols: ['a', 'b']});
        expect(first.result.current.dateTime.size).toBe(0);
    });

    it('keeps the set when repeated names get unique labels', () => {
        const {result, rerender} = renderHook(({cols}) => useDateTimeColumns('tab-1', cols), {
            initialProps: {cols: ['created_at', 'id', 'id']},
        });
        act(() => result.current.setDateTime(new Set(['created_at'])));
        rerender({cols: ['created_at', 'id', 'id (2)']});
        expect([...result.current.dateTime]).toEqual(['created_at']);
    });

    it('ignores writes without a key', () => {
        const {result} = renderHook(() => useDateTimeColumns(null, columns));
        act(() => result.current.setDateTime(new Set(['created_at'])));
        expect(result.current.dateTime.size).toBe(0);
    });
});
