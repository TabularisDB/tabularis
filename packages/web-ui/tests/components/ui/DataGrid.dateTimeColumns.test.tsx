import {act, fireEvent, render, renderHook, screen, waitFor} from '@testing-library/react';
import {useState, type ComponentProps} from 'react';
import {vi} from 'vitest';
import {DataGrid} from '@/components/ui/DataGrid';
import {resetDateTimeColumns, useDateTimeColumns} from '@/hooks/useDateTimeColumns';

// Integer columns shown as date/time in the data grid (#693). Mocks mirror
// DataGrid.hiddenColumns.test.tsx.

vi.mock('lucide-react', async (importOriginal) => await importOriginal());

vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => ({activeSchema: null, connections: [], getConnectionData: vi.fn()}),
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

// Keeps the date/time set like the editor does.
function HostedGrid({
    initialDateTime = new Set<number>(),
    onDateTimeChange,
    ...props
}: Partial<GridProps> & {
    initialDateTime?: ReadonlySet<number>;
    onDateTimeChange?: (next: ReadonlySet<number>) => void;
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

const cellAt = (container: HTMLElement, rowIndex: number, colIndex: number) =>
    container.querySelector(`td[data-row-index="${rowIndex}"][data-col-index="${colIndex}"]`)!;

const headerOf = (container: HTMLElement, colIndex: number) =>
    container.querySelector(`th[data-col-index="${colIndex}"]`)!;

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

            expect([...onDateTimeChange.mock.lastCall![0]]).toEqual([1]);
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

    it('renders values that are not integers unchanged', () => {
        const {container} = render(
            <HostedGrid
                columnMetadata={undefined}
                data={[[1, 'soon', 'x', 1]]}
                initialDateTime={new Set([1])}
            />,
        );
        expect(cellAt(container, 0, 1).textContent).toBe('soon');
    });

    describe('display only', () => {
        it('copies the raw integer', async () => {
            const {container} = render(<HostedGrid initialDateTime={new Set([1])} />);
            expect(cellAt(container, 0, 1).textContent).toBe(createdText);

            fireEvent.contextMenu(cellAt(container, 0, 1));
            fireEvent.click(await screen.findByText('dataGrid.copyCell'));

            await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
            expect(writeText.mock.calls[0][0]).toBe(String(createdAt));
        });

        it('copies the selected rows with the raw integer', async () => {
            const {container} = render(
                <HostedGrid initialDateTime={new Set([1])} selectedRows={new Set([0])} />,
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
                    initialDateTime={new Set([1])}
                    tableName="events"
                    onFilterByValue={onFilterByValue}
                />,
            );

            fireEvent.contextMenu(cellAt(container, 0, 1));
            fireEvent.mouseEnter(await screen.findByText('dataGrid.filterByValue'));
            fireEvent.click(await screen.findByText('dataGrid.filterEquals'));

            expect(onFilterByValue).toHaveBeenCalledWith('created_at', '=', createdAt, 'INTEGER');
        });

        it('edits the raw integer', async () => {
            const {container} = render(
                <HostedGrid
                    initialDateTime={new Set([1])}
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

describe('useDateTimeColumns (#693)', () => {
    afterEach(() => resetDateTimeColumns());

    it('keeps the set per key while the columns are the same', () => {
        const first = renderHook(({cols}) => useDateTimeColumns('tab-1', cols), {
            initialProps: {cols: columns},
        });
        act(() => first.result.current.setDateTime(new Set([1])));
        expect([...first.result.current.dateTime]).toEqual([1]);

        // Another mount with the same key sees the set; another key does not.
        const same = renderHook(() => useDateTimeColumns('tab-1', columns));
        expect([...same.result.current.dateTime]).toEqual([1]);
        const other = renderHook(() => useDateTimeColumns('tab-2', columns));
        expect(other.result.current.dateTime.size).toBe(0);

        // A result with other columns shows none.
        first.rerender({cols: ['a', 'b']});
        expect(first.result.current.dateTime.size).toBe(0);
    });

    it('ignores writes without a key', () => {
        const {result} = renderHook(() => useDateTimeColumns(null, columns));
        act(() => result.current.setDateTime(new Set([1])));
        expect(result.current.dateTime.size).toBe(0);
    });
});
