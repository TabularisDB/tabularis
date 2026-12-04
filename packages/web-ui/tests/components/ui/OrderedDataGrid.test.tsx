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
