import {act, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {createRef, useState, type ComponentProps} from 'react';
import {vi} from 'vitest';
import type {DataGridCommandTarget} from '@/components/ui/DataGrid';
import {OrderedDataGrid} from '@/components/ui/OrderedDataGrid';
import {KeybindingsContext} from '@/contexts/KeybindingsContext';

// Column order in the data grid (#1709), through the real grid. Mocks mirror DataGrid.test.tsx.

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

const {showToastMock, downloadFileMock, readClipboardMock, translate} = vi.hoisted(() => ({
    showToastMock: vi.fn(),
    downloadFileMock: vi.fn(),
    readClipboardMock: vi.fn(),
    // Stable like react-i18next's own `t`: the grid's column definitions depend on it.
    // Keys come back as they are, with the count when there is one.
    translate: (key: string, options?: {count?: number}) =>
        options?.count === undefined ? key : `${key}:${options.count}`,
}));

vi.mock('@/hooks/usePlatformCapabilities', () => ({
    usePlatformCapabilities: () => ({
        writeClipboardHtml: vi.fn(),
        downloadFile: downloadFileMock,
        readClipboard: readClipboardMock,
    }),
}));

vi.mock('@/platform/secondaryWindowSessions', () => ({
    getJsonViewerSessionHost: () => ({open: vi.fn()}),
}));

vi.mock('@/hooks/useToast', () => ({
    useToast: () => ({showToast: showToastMock}),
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

const scrollToOffset = vi.hoisted(() => vi.fn());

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
            scrollToOffset,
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

const columns = ['id', 'customer_id', 'created_by', 'updated_at', 'total'];
const data: unknown[][] = [
    [1, 10, 'ann', '2026-01-01', 99.5],
    [2, 11, 'bob', '2026-01-02', 12],
];
// Screen: id, total, customer_id, created_by, updated_at.
const order = [0, 4, 1, 2, 3];

type GridProps = ComponentProps<typeof OrderedDataGrid>;

function HostedGrid({
    initialHidden = new Set<number>(),
    onHiddenChange,
    ...props
}: Partial<GridProps> & {
    initialHidden?: ReadonlySet<number>;
    onHiddenChange?: (hidden: ReadonlySet<number>) => void;
}) {
    const [hidden, setHidden] = useState(initialHidden);
    return (
        <OrderedDataGrid
            columns={columns}
            data={data}
            selectedRows={new Set()}
            onSelectionChange={vi.fn()}
            readonly
            columnOrder={order}
            hiddenColumns={hidden}
            onHiddenColumnsChange={(next) => {
                setHidden(next);
                onHiddenChange?.(next);
            }}
            {...props}
        />
    );
}

const headerNames = (container: HTMLElement) =>
    Array.from(container.querySelectorAll('thead th[data-col-index]')).map((th) =>
        (th.textContent ?? '').trim(),
    );

const recordCells = (container: HTMLElement, rowIndex: number) =>
    Array.from(container.querySelectorAll(`td[data-row-index="${rowIndex}"][data-col-index]`)).map(
        (td) => (td.textContent ?? '').trim(),
    );

const cellAt = (container: HTMLElement, rowIndex: number, colIndex: number) =>
    container.querySelector(`tr[data-row-index="${rowIndex}"] td[data-col-index="${colIndex}"]`)!;

const headerOf = (container: HTMLElement, colIndex: number) =>
    container.querySelector(`th[data-col-index="${colIndex}"]`)!;

describe('OrderedDataGrid (#1709)', () => {
    const writeText = vi.fn().mockResolvedValue(undefined);

    beforeEach(() => {
        writeText.mockClear();
        readClipboardMock.mockReset();
        Object.defineProperty(navigator, 'clipboard', {
            value: {writeText},
            configurable: true,
        });
    });

    it('shows the columns and every cell in the order', () => {
        const {container} = render(<HostedGrid />);
        expect(headerNames(container)).toEqual([
            'id',
            'total',
            'customer_id',
            'created_by',
            'updated_at',
        ]);
        expect(recordCells(container, 0)).toEqual(['1', '99.5', '10', 'ann', '2026-01-01']);
        expect(recordCells(container, 1)).toEqual(['2', '12', '11', 'bob', '2026-01-02']);
    });

    it('shows the result order without an order, or with the result order', () => {
        for (const columnOrder of [undefined, [0, 1, 2, 3, 4]]) {
            const {container, unmount} = render(<HostedGrid columnOrder={columnOrder} />);
            expect(headerNames(container)).toEqual(columns);
            expect(recordCells(container, 0)).toEqual(['1', '10', 'ann', '2026-01-01', '99.5']);
            unmount();
        }
    });

    it('copies a cell range in the order it is shown', async () => {
        const ref = createRef<DataGridCommandTarget>();
        const {container} = render(<HostedGrid ref={ref} />);

        // Screen columns 1 and 2: total and customer_id, which are 4 and 1 in the result.
        fireEvent.click(cellAt(container, 0, 1));
        fireEvent.click(cellAt(container, 1, 2), {shiftKey: true});
        const command = ref.current?.getResultCommands().copySelectedCells;
        expect(command?.count).toBe(4);
        await act(async () => {
            await command?.execute();
        });

        expect(writeText.mock.calls[0][0]).toBe('total,customer_id\n99.5,10\n12,11');
    });

    it('extends a range with Shift+Arrow across moved columns', async () => {
        const ref = createRef<DataGridCommandTarget>();
        const {container} = render(<HostedGrid ref={ref} />);

        fireEvent.click(cellAt(container, 0, 1));
        const grid = container.querySelector('div[tabindex="0"]')!;
        fireEvent.keyDown(grid, {key: 'ArrowRight', shiftKey: true});
        fireEvent.keyDown(grid, {key: 'ArrowRight', shiftKey: true});
        await act(async () => {
            await ref.current?.getResultCommands().copySelectedCells?.execute();
        });

        expect(writeText.mock.calls[0][0]).toBe('total,customer_id,created_by\n99.5,10,ann');
    });

    it('translates hidden columns in both directions', () => {
        const onHiddenChange = vi.fn();
        const wideColumns = [
            'id',
            'customer_id',
            'created_by',
            'updated_at',
            'customer_name',
            'total',
            'status',
            'date',
        ];
        const rows = [[1, 10, 'ann', '2026-01-01', 'Alice', 99.5, 'open', 'today']];
        // total moves to second place on screen.
        const wideOrder = [0, 5, 1, 2, 3, 4, 6, 7];
        // customer_id is column 1 of the result and sits third on screen.
        const {container} = render(
            <HostedGrid
                columns={wideColumns}
                data={rows}
                columnOrder={wideOrder}
                initialHidden={new Set([1])}
                selectedRows={new Set([0])}
                onHiddenChange={onHiddenChange}
            />,
        );
        expect(headerNames(container)).toEqual([
            'id',
            'total',
            'created_by',
            'updated_at',
            'customer_name',
            'status',
            'date',
        ]);

        fireEvent.contextMenu(headerOf(container, 0));
        fireEvent.click(screen.getByText('dataGrid.columnVisibility.chooseColumns'));
        fireEvent.change(screen.getByRole('searchbox'), {target: {value: 'customer'}});
        fireEvent.click(
            screen.getByRole('button', {name: 'dataGrid.columnVisibility.showOnlyMatching'}),
        );
        // customer_id and customer_name (columns 1 and 4 of the result) stay visible.
        expect([...onHiddenChange.mock.lastCall![0]].sort()).toEqual([0, 2, 3, 5, 6, 7]);
        expect(recordCells(container, 0)).toEqual(['10', 'Alice']);
    });

    it('follows the order in the transposed layout', () => {
        const {container} = render(<HostedGrid transposed />);
        expect(recordCells(container, 0)).toEqual(['1', '99.5', '10', 'ann', '2026-01-01']);
    });

    it('reports edits by column name', async () => {
        const onPendingChange = vi.fn();
        const {container} = render(
            <HostedGrid
                readonly={false}
                tableName="orders"
                pkColumns={['id']}
                onPendingChange={onPendingChange}
            />,
        );
        // Screen column 1 is total.
        const cell = cellAt(container, 0, 1);
        fireEvent.doubleClick(cell);
        const input = await waitFor(() => {
            const el = container.querySelector('input, textarea');
            expect(el).not.toBeNull();
            return el as HTMLInputElement;
        });
        fireEvent.change(input, {target: {value: '5'}});
        fireEvent.keyDown(input, {key: 'Enter'});
        await waitFor(() => expect(onPendingChange).toHaveBeenCalled());
        expect(onPendingChange.mock.calls[0][0]).toEqual({id: 1});
        expect(onPendingChange.mock.calls[0][1]).toBe('total');
    });
});

// Keeps the order like a result view does, so a move shows up in the grid.
function OrderHost({
    initialOrder = [0, 1, 2, 3, 4],
    initialHidden = new Set<number>(),
    onOrderChange,
    ...props
}: Partial<GridProps> & {
    initialOrder?: readonly number[];
    initialHidden?: ReadonlySet<number>;
    onOrderChange?: (order: readonly number[]) => void;
}) {
    const [columnOrder, setColumnOrder] = useState(initialOrder);
    const [hidden, setHidden] = useState(initialHidden);
    return (
        <OrderedDataGrid
            columns={columns}
            data={data}
            selectedRows={new Set()}
            onSelectionChange={vi.fn()}
            readonly
            columnOrder={columnOrder}
            onColumnOrderChange={(next) => {
                setColumnOrder(next);
                onOrderChange?.(next);
            }}
            hiddenColumns={hidden}
            onHiddenColumnsChange={setHidden}
            {...props}
        />
    );
}

const menuItem = (label: string) => screen.getByText(label).closest('button')!;

describe('OrderedDataGrid header menu (#1709)', () => {
    it('moves a column left', () => {
        const onOrderChange = vi.fn();
        const {container} = render(<OrderHost onOrderChange={onOrderChange} />);
        fireEvent.contextMenu(headerOf(container, 2));
        fireEvent.click(menuItem('dataGrid.columnOrder.moveLeft'));
        expect(onOrderChange).toHaveBeenLastCalledWith([0, 2, 1, 3, 4]);
        expect(headerNames(container)).toEqual([
            'id',
            'created_by',
            'customer_id',
            'updated_at',
            'total',
        ]);
    });

    it('moves a column right', () => {
        const onOrderChange = vi.fn();
        const {container} = render(<OrderHost onOrderChange={onOrderChange} />);
        fireEvent.contextMenu(headerOf(container, 1));
        fireEvent.click(menuItem('dataGrid.columnOrder.moveRight'));
        expect(onOrderChange).toHaveBeenLastCalledWith([0, 2, 1, 3, 4]);
    });

    it('moves a column that is already out of place by its screen position', () => {
        const onOrderChange = vi.fn();
        // Screen: id, total, customer_id, created_by, updated_at. Move customer_id left.
        const {container} = render(
            <OrderHost initialOrder={[0, 4, 1, 2, 3]} onOrderChange={onOrderChange} />,
        );
        fireEvent.contextMenu(headerOf(container, 2));
        fireEvent.click(menuItem('dataGrid.columnOrder.moveLeft'));
        expect(onOrderChange).toHaveBeenLastCalledWith([0, 1, 4, 2, 3]);
    });

    it('cannot move the first column left or the last one right', () => {
        const {container, unmount} = render(<OrderHost />);
        fireEvent.contextMenu(headerOf(container, 0));
        expect(menuItem('dataGrid.columnOrder.moveLeft')).toBeDisabled();
        expect(menuItem('dataGrid.columnOrder.moveRight')).toBeEnabled();
        unmount();

        const last = render(<OrderHost />);
        fireEvent.contextMenu(headerOf(last.container, 4));
        expect(menuItem('dataGrid.columnOrder.moveRight')).toBeDisabled();
    });

    it('steps over a hidden column', () => {
        const onOrderChange = vi.fn();
        // customer_id is hidden: created_by moves left past id only.
        const {container} = render(
            <OrderHost initialHidden={new Set([1])} onOrderChange={onOrderChange} />,
        );
        expect(headerNames(container)).toEqual(['id', 'created_by', 'updated_at', 'total']);
        // Headers keep their column numbers, so created_by is header 2 though it is second on screen.
        fireEvent.contextMenu(headerOf(container, 2));
        fireEvent.click(menuItem('dataGrid.columnOrder.moveLeft'));
        expect(onOrderChange).toHaveBeenLastCalledWith([2, 0, 1, 3, 4]);
        expect(headerNames(container)).toEqual(['created_by', 'id', 'updated_at', 'total']);
    });

    it('offers to reset the order only while it differs, and resets it', () => {
        const onOrderChange = vi.fn();
        const {container, unmount} = render(<OrderHost onOrderChange={onOrderChange} />);
        fireEvent.contextMenu(headerOf(container, 1));
        expect(screen.queryByText('dataGrid.columnOrder.reset')).toBeNull();
        unmount();

        const moved = render(
            <OrderHost initialOrder={[0, 4, 1, 2, 3]} onOrderChange={onOrderChange} />,
        );
        fireEvent.contextMenu(headerOf(moved.container, 1));
        fireEvent.click(menuItem('dataGrid.columnOrder.reset'));
        expect(onOrderChange).toHaveBeenLastCalledWith([0, 1, 2, 3, 4]);
        expect(headerNames(moved.container)).toEqual(columns);
    });

    it('offers no moves without a handler for the new order', () => {
        const {container} = render(<HostedGrid />);
        fireEvent.contextMenu(headerOf(container, 1));
        expect(screen.queryByText('dataGrid.columnOrder.moveLeft')).toBeNull();
        expect(screen.queryByText('dataGrid.columnOrder.reset')).toBeNull();
    });

    it('says up and down for the fields of the transposed layout', () => {
        const {container} = render(<OrderHost transposed />);
        fireEvent.contextMenu(headerOf(container, 1));
        expect(screen.getByText('dataGrid.columnOrder.moveUp')).toBeInTheDocument();
        expect(screen.getByText('dataGrid.columnOrder.moveDown')).toBeInTheDocument();
        expect(screen.queryByText('dataGrid.columnOrder.moveLeft')).toBeNull();
    });
});

const dragData = () => ({setData: vi.fn(), getData: vi.fn(), effectAllowed: '', dropEffect: ''});

// A header dragged onto another one, with the events a browser sends.
function dragHeader(container: HTMLElement, from: number, to: number) {
    const dataTransfer = dragData();
    const source = headerOf(container, from);
    const target = headerOf(container, to);
    fireEvent.dragStart(source, {dataTransfer});
    fireEvent.dragEnter(target, {dataTransfer});
    fireEvent.dragOver(target, {dataTransfer});
    fireEvent.drop(target, {dataTransfer});
    fireEvent.dragEnd(source, {dataTransfer});
}

describe('OrderedDataGrid drag and drop (#1709)', () => {
    it('moves a column left by dropping it on an earlier header', () => {
        const onOrderChange = vi.fn();
        const {container} = render(<OrderHost onOrderChange={onOrderChange} />);
        dragHeader(container, 3, 1);
        expect(onOrderChange).toHaveBeenLastCalledWith([0, 3, 1, 2, 4]);
        expect(headerNames(container)).toEqual([
            'id',
            'updated_at',
            'customer_id',
            'created_by',
            'total',
        ]);
    });

    it('moves a column right by dropping it on a later header', () => {
        const onOrderChange = vi.fn();
        const {container} = render(<OrderHost onOrderChange={onOrderChange} />);
        dragHeader(container, 1, 3);
        expect(onOrderChange).toHaveBeenLastCalledWith([0, 2, 3, 1, 4]);
    });

    it('drags by screen position when the columns are already out of place', () => {
        const onOrderChange = vi.fn();
        // Screen: id, total, customer_id, created_by, updated_at. Drag updated_at to second place.
        const {container} = render(
            <OrderHost initialOrder={[0, 4, 1, 2, 3]} onOrderChange={onOrderChange} />,
        );
        dragHeader(container, 4, 1);
        expect(onOrderChange).toHaveBeenLastCalledWith([0, 3, 4, 1, 2]);
    });

    it('does nothing when a header is dropped on itself', () => {
        const onOrderChange = vi.fn();
        const {container} = render(<OrderHost onOrderChange={onOrderChange} />);
        dragHeader(container, 2, 2);
        expect(onOrderChange).not.toHaveBeenCalled();
    });

    it('counts only visible columns', () => {
        const onOrderChange = vi.fn();
        // customer_id is hidden. Drag total (screen position 3) onto created_by (header 2).
        const {container} = render(
            <OrderHost initialHidden={new Set([1])} onOrderChange={onOrderChange} />,
        );
        dragHeader(container, 4, 2);
        expect(onOrderChange).toHaveBeenLastCalledWith([0, 1, 4, 2, 3]);
        expect(headerNames(container)).toEqual(['id', 'total', 'created_by', 'updated_at']);
    });

    it('does not offer dragging without a handler for the new order', () => {
        const {container} = render(<HostedGrid />);
        expect(headerOf(container, 1)).not.toHaveAttribute('draggable', 'true');
    });

    it('offers dragging with one', () => {
        const {container} = render(<OrderHost />);
        expect(headerOf(container, 1)).toHaveAttribute('draggable', 'true');
    });

    it('does not start a drag from the resize handle', () => {
        const {container} = render(<OrderHost />);
        const header = headerOf(container, 1);
        // jsdom measures no widths, so the grid draws no handle: stand one in.
        const handle = document.createElement('div');
        handle.setAttribute('role', 'separator');
        header.appendChild(handle);
        fireEvent.mouseDown(handle);
        const started = fireEvent.dragStart(header, {dataTransfer: dragData()});
        // fireEvent returns false when the event was cancelled, which stops the drag.
        expect(started).toBe(false);
    });

    it('lets an ordinary drag start', () => {
        const {container} = render(<OrderHost />);
        fireEvent.mouseDown(headerOf(container, 1));
        expect(fireEvent.dragStart(headerOf(container, 1), {dataTransfer: dragData()})).toBe(true);
    });

    // A drop target outside the grid can read whatever the drag carries.
    it.each([
        ['header', false],
        ['field label', true],
    ])('puts a fixed marker in the drag of a %s, not the column name', (_, transposed) => {
        const {container} = render(<OrderHost transposed={transposed} />);
        const dataTransfer = dragData();
        fireEvent.dragStart(headerOf(container, 1), {dataTransfer});
        expect(dataTransfer.setData.mock.calls).toEqual([
            ['application/x-tabularis-column', 'column'],
        ]);
    });
});

describe('OrderedDataGrid in the transposed layout and with frozen columns (#1709)', () => {
    it('offers dragging the field labels', () => {
        const {container} = render(<OrderHost transposed />);
        expect(headerOf(container, 1)).toHaveAttribute('draggable', 'true');
    });

    it('moves a field by dropping its label on another', () => {
        const onOrderChange = vi.fn();
        const {container} = render(<OrderHost transposed onOrderChange={onOrderChange} />);
        dragHeader(container, 3, 1);
        expect(onOrderChange).toHaveBeenLastCalledWith([0, 3, 1, 2, 4]);
        expect(recordCells(container, 0)).toEqual(['1', '2026-01-01', '10', 'ann', '99.5']);
    });

    it('does not offer dragging the field labels without a handler', () => {
        const {container} = render(<HostedGrid transposed />);
        expect(headerOf(container, 1)).not.toHaveAttribute('draggable', 'true');
    });

    it('freezes the first columns as they are shown', () => {
        // Screen: id, total, customer_id, created_by, updated_at.
        const {container} = render(<OrderHost initialOrder={[0, 4, 1, 2, 3]} />);
        fireEvent.contextMenu(headerOf(container, 1));
        fireEvent.click(screen.getByText('dataGrid.freezeThroughColumn'));
        expect(cellAt(container, 0, 0)).toHaveClass('sticky');
        expect(cellAt(container, 0, 1)).toHaveClass('sticky');
        expect(cellAt(container, 0, 2)).not.toHaveClass('sticky');
    });
});

describe('OrderedDataGrid keeps the scroll position across a new order (#1709)', () => {
    const scrollTo = vi.fn();

    beforeEach(() => {
        scrollTo.mockClear();
        scrollToOffset.mockClear();
        // jsdom has no Element.scrollTo.
        Element.prototype.scrollTo = scrollTo as unknown as typeof Element.prototype.scrollTo;
    });

    afterEach(() => {
        // @ts-expect-error restoring jsdom, which does not define it
        delete Element.prototype.scrollTo;
    });

    const scroller = (container: HTMLElement) =>
        container.querySelector('table')!.closest<HTMLElement>('[tabindex="0"]')!;

    function scrollRightTo(container: HTMLElement, left: number) {
        const el = scroller(container);
        Object.defineProperty(el, 'scrollLeft', {value: left, configurable: true});
        fireEvent.scroll(el);
    }

    function scrollDownTo(container: HTMLElement, top: number) {
        const el = scroller(container);
        Object.defineProperty(el, 'scrollTop', {value: top, configurable: true});
        fireEvent.scroll(el);
    }

    it('hands the offset to the grid that a header menu move creates', () => {
        const {container} = render(<OrderHost />);
        const before = scroller(container);
        scrollRightTo(container, 420);
        expect(scrollTo).not.toHaveBeenCalled();
        fireEvent.contextMenu(headerOf(container, 1));
        fireEvent.click(menuItem('dataGrid.columnOrder.moveRight'));
        expect(scroller(container)).not.toBe(before);
        expect(scrollTo).toHaveBeenCalledWith({left: 420});
    });

    it('hands the offset to the grid that a drop creates, in the transposed layout too', () => {
        for (const transposed of [false, true]) {
            scrollTo.mockClear();
            const {container, unmount} = render(<OrderHost transposed={transposed} />);
            scrollRightTo(container, 310);
            dragHeader(container, 3, 1);
            expect(scrollTo).toHaveBeenCalledWith({left: 310});
            unmount();
        }
    });

    it('hands over the latest offset, not the first one', () => {
        const {container} = render(<OrderHost />);
        scrollRightTo(container, 100);
        scrollRightTo(container, 640);
        dragHeader(container, 3, 1);
        expect(scrollTo).toHaveBeenCalledWith({left: 640});
    });

    it('does not scroll a grid that was not scrolled', () => {
        const {container} = render(<OrderHost />);
        dragHeader(container, 3, 1);
        expect(scrollTo).not.toHaveBeenCalled();
    });

    it('keeps a carried offset of zero instead of falling back to the caller one', () => {
        const {container} = render(<OrderHost initialScrollLeft={200} />);
        expect(scrollTo).toHaveBeenCalledTimes(1);
        scrollRightTo(container, 0);
        dragHeader(container, 3, 1);
        expect(scrollTo).toHaveBeenCalledTimes(1);
    });

    it('hands the vertical offset on although the caller holds none, in both layouts', () => {
        // A reorder re-renders the grid from the order store alone, so a caller
        // that keeps the offset in a ref hands in what it had at its last render.
        for (const transposed of [false, true]) {
            scrollTo.mockClear();
            scrollToOffset.mockClear();
            const {container, unmount} = render(<OrderHost transposed={transposed} />);
            scrollDownTo(container, 275);
            dragHeader(container, 3, 1);
            if (transposed) expect(scrollTo).toHaveBeenCalledWith({top: 275});
            else expect(scrollToOffset).toHaveBeenCalledWith(275);
            unmount();
        }
    });

    it('prefers the vertical offset it carried over the stale one of the caller', () => {
        const {container} = render(<OrderHost initialScrollTop={40} />);
        expect(scrollToOffset).toHaveBeenLastCalledWith(40);
        scrollDownTo(container, 275);
        dragHeader(container, 3, 1);
        expect(scrollToOffset).toHaveBeenLastCalledWith(275);
    });

    it('keeps a carried vertical offset of zero instead of falling back to the caller one', () => {
        const {container} = render(<OrderHost initialScrollTop={40} />);
        expect(scrollToOffset).toHaveBeenCalledTimes(1);
        scrollDownTo(container, 0);
        dragHeader(container, 3, 1);
        expect(scrollToOffset).toHaveBeenCalledTimes(1);
    });

    it('does not scroll vertically a grid that was not scrolled', () => {
        const {container} = render(<OrderHost />);
        dragHeader(container, 3, 1);
        expect(scrollToOffset).not.toHaveBeenCalled();
    });

    it('still reports the vertical offset to the caller', () => {
        const onScrollTopChange = vi.fn();
        const {container} = render(<OrderHost onScrollTopChange={onScrollTopChange} />);
        scrollDownTo(container, 90);
        expect(onScrollTopChange).toHaveBeenLastCalledWith(90);
    });

    it('still reports the offset to the caller, and restores the one it hands in', () => {
        const onScrollLeftChange = vi.fn();
        const {container} = render(
            <OrderHost initialScrollLeft={200} onScrollLeftChange={onScrollLeftChange} />,
        );
        expect(scrollTo).toHaveBeenCalledWith({left: 200});
        scrollRightTo(container, 250);
        expect(onScrollLeftChange).toHaveBeenLastCalledWith(250);
    });
});
