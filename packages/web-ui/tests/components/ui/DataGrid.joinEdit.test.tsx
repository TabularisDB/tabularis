import {fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import type {ComponentProps} from 'react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {DataGrid} from '@/components/ui/DataGrid';
import type {JoinEditGridBinding} from '@/utils/columnEditability';
import {serializePkKey} from '@/utils/dataGrid';

// A JOIN result (#690): a column that can't be edited shows a lock in its
// header with the reason as the tooltip, in both layouts, and the editable
// columns of several tables are edited in one grid. The mocks follow
// DataGrid.duplicateKeys.test.tsx.

const mocks = vi.hoisted(() => ({
    settings: {} as Record<string, unknown>,
    openJson: vi.fn(),
}));

vi.mock('lucide-react', async (importOriginal) => await importOriginal());

vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => ({activeSchema: null, connections: [], getConnectionData: vi.fn()}),
}));
vi.mock('@/hooks/useAlert', () => ({useAlert: () => ({showAlert: vi.fn()})}));
vi.mock('@/hooks/useTabularisClient', () => ({useTabularisClient: () => ({call: vi.fn()})}));
vi.mock('@/hooks/usePlatformCapabilities', () => ({usePlatformCapabilities: () => ({})}));
vi.mock('@/platform/secondaryWindowSessions', () => ({
    getJsonViewerSessionHost: () => ({open: mocks.openJson}),
}));
vi.mock('@/hooks/useToast', () => ({useToast: () => ({showToast: vi.fn()})}));
vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string) => key,
        i18n: {language: 'en', changeLanguage: vi.fn()},
    }),
    initReactI18next: {type: '3rdParty', init: vi.fn()},
}));
// The expansion editors bring a code editor that needs the theme; the lock, not the editor, is under test.
vi.mock('@/components/ui/CellCodeEditor', () => ({CellCodeEditor: () => null}));
vi.mock('@/components/ui/CellDiffEditor', () => ({CellDiffEditor: () => null}));
vi.mock('@/hooks/useSettings', () => ({useSettings: () => ({settings: mocks.settings})}));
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
vi.mock('@tauri-apps/api/event', () => ({listen: vi.fn().mockResolvedValue(vi.fn())}));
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

// SELECT o.id, o.total, c.id, c.name FROM orders o LEFT JOIN customers c ...
// The repeated "id" column is labelled "id (2)".
const COLUMNS = ['id', 'total', 'id (2)', 'name'];
const ROWS = [
    [1, '10.50', 7, 'Ann'],
    [2, '20.00', null, null],
];
const LOCKS = new Map([
    ['id', 'Primary key of "orders"'],
    ['id (2)', 'Primary key of "customers"'],
]);

const metadata = (name: string, extra: Record<string, unknown> = {}) => ({
    name,
    data_type: 'varchar(50)',
    is_pk: false,
    is_nullable: true,
    is_auto_increment: false,
    ...extra,
});
const METADATA = [
    metadata('id', {data_type: 'integer', is_pk: true, is_generated: true}),
    metadata('total'),
    metadata('id (2)', {data_type: 'integer', is_pk: true, is_generated: true}),
    metadata('name'),
];

// The primary keys are locked; a cell of `customers` is locked in a row with no customer.
const JOIN_EDIT: JoinEditGridBinding = {
    isCellLocked: (rowIndex, columnLabel) =>
        columnLabel === 'id' ||
        columnLabel === 'id (2)' ||
        (columnLabel === 'name' && ROWS[rowIndex][2] === null),
};

function renderJoinGrid(props: Partial<ComponentProps<typeof DataGrid>> = {}) {
    const view = render(
        <DataGrid
            columns={COLUMNS}
            data={ROWS}
            columnLocks={LOCKS}
            joinEdit={JOIN_EDIT}
            pkColumns={['id', 'id (2)']}
            isKeyless={false}
            columnMetadata={METADATA}
            selectedRows={new Set()}
            onSelectionChange={vi.fn()}
            {...props}
        />,
    );
    const grid = view.container.querySelector<HTMLElement>('div[tabindex="0"]')!;
    const cell = (rowIndex: number, colIndex: number) =>
        view.container.querySelector<HTMLElement>(
            `td[data-row-index="${rowIndex}"][data-col-index="${colIndex}"]`,
        )!;
    const header = (colIndex: number) =>
        view.container.querySelector<HTMLElement>(`th[data-col-index="${colIndex}"]`)!;
    const bulkEditor = () =>
        view.container.querySelector<HTMLInputElement>('input[data-bulk-edit]');
    return {...view, grid, cell, header, bulkEditor};
}

describe('DataGrid join result (#690)', () => {
    it('shows a lock icon with the reason on locked columns only', () => {
        const {header} = renderJoinGrid();

        expect(header(0).querySelector('[role="img"]')).toHaveAttribute(
            'title',
            'Primary key of "orders"',
        );
        expect(header(0).querySelector('[role="img"]')).toHaveAttribute(
            'aria-label',
            'Primary key of "orders"',
        );
        expect(header(2).querySelector('[role="img"]')).toHaveAttribute(
            'title',
            'Primary key of "customers"',
        );
        expect(header(1).querySelector('[role="img"]')).toBeNull();
        expect(header(3).querySelector('[role="img"]')).toBeNull();
    });

    it('shows the lock icons in the transposed layout too', () => {
        const {container} = renderJoinGrid({transposed: true});

        const titles = [...container.querySelectorAll('[role="img"][title]')].map((icon) =>
            icon.getAttribute('title'),
        );
        expect(titles).toEqual(['Primary key of "orders"', 'Primary key of "customers"']);
    });

    it('shows no lock without column locks', () => {
        const {container} = renderJoinGrid({columnLocks: undefined, joinEdit: undefined});

        expect(container.querySelector('[role="img"]')).toBeNull();
    });

    it('opens the editor on an editable cell', () => {
        const {cell} = renderJoinGrid({onPendingChange: vi.fn()});

        fireEvent.doubleClick(cell(0, 3));

        expect(document.querySelector('textarea')).not.toBeNull();
    });

    it('does not open the editor on a locked column', () => {
        const {cell} = renderJoinGrid({onPendingChange: vi.fn()});

        fireEvent.doubleClick(cell(0, 0));
        fireEvent.doubleClick(cell(0, 2));

        expect(document.querySelector('textarea')).toBeNull();
    });

    it('does not open the editor on the cell of a table with no row (LEFT JOIN)', () => {
        const {cell} = renderJoinGrid({onPendingChange: vi.fn()});

        fireEvent.doubleClick(cell(1, 3));
        expect(document.querySelector('textarea')).toBeNull();

        // The same column is editable where the customer exists.
        fireEvent.doubleClick(cell(0, 3));
        expect(document.querySelector('textarea')).not.toBeNull();
    });

    it('stages a typed value under the row identity of every editable table', () => {
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderJoinGrid({onPendingChange});

        fireEvent.click(cell(0, 3));
        fireEvent.keyDown(grid, {key: 'X'});
        fireEvent.keyDown(bulkEditor()!, {key: 'Enter'});

        expect(onPendingChange).toHaveBeenCalledTimes(1);
        expect(onPendingChange).toHaveBeenCalledWith({id: 1, 'id (2)': 7}, 'name', 'X');
    });

    it('stages nothing for a locked column', () => {
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderJoinGrid({onPendingChange});

        fireEvent.click(cell(0, 0));
        fireEvent.keyDown(grid, {key: 'X'});

        expect(bulkEditor()).toBeNull();
        expect(onPendingChange).not.toHaveBeenCalled();
    });

    it('stages nothing for the cell of a table with no row', () => {
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderJoinGrid({onPendingChange});

        fireEvent.click(cell(1, 3));
        fireEvent.keyDown(grid, {key: 'X'});
        const editor = bulkEditor();
        if (editor) fireEvent.keyDown(editor, {key: 'Enter'});

        expect(onPendingChange).not.toHaveBeenCalled();
    });

    it('offers no row insert, duplicate or delete on a join result', () => {
        const {cell} = renderJoinGrid({
            onPendingChange: vi.fn(),
            onMarkForDeletion: vi.fn(),
            onDuplicateRow: vi.fn(),
        });

        fireEvent.contextMenu(cell(0, 1));

        expect(screen.queryByText('dataGrid.deleteRow')).toBeNull();
        expect(screen.queryByText('dataGrid.duplicateRow')).toBeNull();
        expect(screen.queryByText('contextMenu.openSidebar')).toBeNull();
        expect(screen.getByText('dataGrid.revertSelected')).toBeInTheDocument();
    });

    it('offers value shortcuts on an editable cell but not on a locked one', () => {
        const {cell} = renderJoinGrid({
            onPendingChange: vi.fn(),
            nullableColumns: ['total', 'name'],
        });

        fireEvent.contextMenu(cell(0, 3));
        expect(screen.getByText('dataGrid.setNull')).toBeInTheDocument();
        fireEvent.keyDown(document, {key: 'Escape'});
        fireEvent.contextMenu(cell(1, 3));

        expect(screen.queryByText('dataGrid.setNull')).toBeNull();
    });

    it('does not offer SQL UPDATE for a join result', () => {
        const {cell} = renderJoinGrid({onPendingChange: vi.fn()});

        fireEvent.contextMenu(cell(0, 1));

        expect(screen.queryByText('dataGrid.copyAsSqlUpdate')).toBeNull();
        expect(
            screen.getByText((text) => text.startsWith('dataGrid.copyAsSqlUpdateUnavailable')),
        ).toBeInTheDocument();
    });

    describe('paths that skip the double-click guard', () => {
        beforeEach(() => {
            mocks.settings = {};
            mocks.openJson.mockClear();
        });

        it('edits inline when the double-click preference is the sidebar, which a join result has none of', () => {
            mocks.settings = {cellDoubleClickAction: 'sidebar'};
            const {cell} = renderJoinGrid({onPendingChange: vi.fn()});

            fireEvent.doubleClick(cell(0, 3));

            expect(document.querySelector('textarea')).not.toBeNull();
        });

        it('skips a locked cell when Tab moves to the next one', async () => {
            const {cell} = renderJoinGrid({onPendingChange: vi.fn()});

            fireEvent.doubleClick(cell(0, 1));
            fireEvent.keyDown(document.querySelector('textarea')!, {key: 'Tab'});

            // `id (2)` is locked: the editor lands on `name`.
            await waitFor(() => expect(cell(0, 3).querySelector('textarea')).not.toBeNull());
            expect(cell(0, 2).querySelector('textarea')).toBeNull();
        });

        it('skips the locked cells of the next row, including a table with no row there', async () => {
            const {cell} = renderJoinGrid({onPendingChange: vi.fn()});

            fireEvent.doubleClick(cell(0, 3));
            fireEvent.keyDown(document.querySelector('textarea')!, {key: 'Tab'});

            // Row 1 starts with the locked `id`, so the editor lands on `total`.
            await waitFor(() => expect(cell(1, 1).querySelector('textarea')).not.toBeNull());
            expect(cell(1, 0).querySelector('textarea')).toBeNull();
        });

        it('opens the JSON editor read-only on a cell whose table has no row', () => {
            const json = METADATA.map((m) => (m.name === 'name' ? {...m, data_type: 'json'} : m));
            const {cell} = renderJoinGrid({onPendingChange: vi.fn(), columnMetadata: json});

            fireEvent.contextMenu(cell(1, 3));
            fireEvent.click(screen.getByText('contextMenu.openJsonEditor'));

            expect(mocks.openJson).toHaveBeenCalledOnce();
            expect(mocks.openJson.mock.calls[0][0]).toMatchObject({readOnly: true});
        });

        it('opens the JSON editor writable where the row exists', () => {
            const json = METADATA.map((m) => (m.name === 'name' ? {...m, data_type: 'json'} : m));
            const {cell} = renderJoinGrid({onPendingChange: vi.fn(), columnMetadata: json});

            fireEvent.contextMenu(cell(0, 3));
            fireEvent.click(screen.getByText('contextMenu.openJsonEditor'));

            expect(mocks.openJson.mock.calls[0][0]).toMatchObject({readOnly: false});
        });

        it('seeds the editor Tab opens with the pending value, not the raw one', async () => {
            const pending = {
                [serializePkKey({id: 1, 'id (2)': 7})]: {
                    pkOriginalValue: {id: 1, 'id (2)': 7},
                    changes: {name: 'Beth'},
                },
            };
            const {cell} = renderJoinGrid({onPendingChange: vi.fn(), pendingChanges: pending});

            fireEvent.doubleClick(cell(0, 1));
            fireEvent.keyDown(document.querySelector('textarea')!, {key: 'Tab'});

            await waitFor(() => expect(cell(0, 3).querySelector('textarea')).not.toBeNull());
            expect(cell(0, 3).querySelector('textarea')).toHaveValue('Beth');
        });

        describe('a locked cell with a JSON value', () => {
            const jsonRows = [
                [1, '10.50', 7, {a: 1}],
                [2, '20.00', null, {b: 2}],
            ];
            const json = METADATA.map((m) => (m.name === 'name' ? {...m, data_type: 'json'} : m));
            const render = () =>
                renderJoinGrid({onPendingChange: vi.fn(), data: jsonRows, columnMetadata: json});

            it('opens the viewer read-only, and writable where the row exists', () => {
                const {cell} = render();

                fireEvent.click(within(cell(1, 3)).getByTitle('jsonCell.openViewer'));
                fireEvent.click(within(cell(0, 3)).getByTitle('jsonCell.openViewer'));

                expect(mocks.openJson.mock.calls[0][0]).toMatchObject({readOnly: true});
                expect(mocks.openJson.mock.calls[1][0]).toMatchObject({readOnly: false});
            });

            it('expands to a read-only editor, and a writable one where the row exists', () => {
                const {cell} = render();

                fireEvent.click(within(cell(1, 3)).getByTitle('jsonCell.expand'));
                expect(screen.queryByText('jsonViewer.save')).toBeNull();

                fireEvent.click(within(cell(0, 3)).getByTitle('jsonCell.expand'));
                expect(screen.getByText('jsonViewer.save')).toBeInTheDocument();
            });
        });
    });
});
