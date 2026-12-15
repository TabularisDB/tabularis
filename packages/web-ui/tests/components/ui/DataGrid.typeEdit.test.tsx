import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import {createRef} from 'react';
import type {ComponentProps} from 'react';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {DataGrid, type DataGridCommandTarget} from '@/components/ui/DataGrid';

// Editing several cells at once by typing into the grid (#1692), end to end
// through the grid. The grid's own behaviour is covered in DataGrid.test.tsx;
// these tests share its mocks.

vi.mock('lucide-react', async (importOriginal) => await importOriginal());

const {
    showToastMock,
    translationMock,
    scrollToIndexMock,
    virtualizerRenderControl,
    databaseControl,
    settingsControl,
} = vi.hoisted(() => ({
    showToastMock: vi.fn(),
    translationMock: vi.fn((key: string, options?: Record<string, unknown>) =>
        options ? `${key} ${JSON.stringify(options)}` : key,
    ),
    scrollToIndexMock: vi.fn(),
    // Lets a test simulate a virtualized grid that renders only some of
    // its rows, so the editor's cell can be mounted away.
    virtualizerRenderControl: {renderedIndexes: null as number[] | null},
    // The driver the grid's connection speaks, when a test needs one.
    databaseControl: {driver: null as string | null},
    // The grid settings a test needs, when the default is not enough.
    settingsControl: {resultGridDensity: null as string | null},
}));

vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => ({
        activeSchema: null,
        connections: [],
        getConnectionData: vi.fn(),
        activeDriver: databaseControl.driver,
    }),
}));
vi.mock('@/hooks/useAlert', () => ({useAlert: () => ({showAlert: vi.fn()})}));
vi.mock('@/hooks/useTabularisClient', () => ({useTabularisClient: () => ({call: vi.fn()})}));
vi.mock('@/hooks/usePlatformCapabilities', () => ({usePlatformCapabilities: () => ({})}));
vi.mock('@/platform/secondaryWindowSessions', () => ({
    getJsonViewerSessionHost: () => ({open: vi.fn()}),
}));
vi.mock('@/hooks/useToast', () => ({useToast: () => ({showToast: showToastMock})}));
vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: translationMock,
        i18n: {language: 'en', changeLanguage: vi.fn()},
    }),
    initReactI18next: {type: '3rdParty', init: vi.fn()},
}));
vi.mock('@/hooks/useSettings', () => ({
    useSettings: () => ({
        settings: settingsControl.resultGridDensity
            ? {resultGridDensity: settingsControl.resultGridDensity}
            : {},
    }),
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
vi.mock('@tauri-apps/api/event', () => ({listen: vi.fn().mockResolvedValue(vi.fn())}));
// JSDOM has no layout: render every row.
vi.mock('@tanstack/react-virtual', () => ({
    useVirtualizer: ({count}: {count: number}) => {
        const indexes =
            virtualizerRenderControl.renderedIndexes ??
            Array.from({length: count}, (_, index) => index);
        const items = indexes.map((index) => ({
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

afterEach(() => {
    showToastMock.mockClear();
    translationMock.mockClear();
    scrollToIndexMock.mockClear();
    virtualizerRenderControl.renderedIndexes = null;
    databaseControl.driver = null;
    settingsControl.resultGridDensity = null;
});

const METADATA = [
    {
        name: 'id',
        data_type: 'integer',
        is_pk: true,
        is_nullable: false,
        is_auto_increment: false,
    },
    {
        name: 'active',
        data_type: 'boolean',
        is_pk: false,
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
];

const ROWS = [
    [1, true, 'Alice'],
    [2, false, 'Bob'],
    [3, true, 'Carol'],
];

function renderGrid(props: Partial<ComponentProps<typeof DataGrid>> = {}) {
    const view = render(
        <DataGrid
            columns={['id', 'active', 'name']}
            data={ROWS}
            tableName="users"
            pkColumns={['id']}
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
    const rowGutter = (rowIndex: number) =>
        view.container.querySelector<HTMLElement>(`tr[data-row-index="${rowIndex}"] td`)!;
    const header = (colIndex: number) =>
        view.container.querySelector<HTMLElement>(`th[data-col-index="${colIndex}"]`)!;
    const bulkEditor = () =>
        view.container.querySelector<HTMLInputElement>('input[data-bulk-edit]');
    return {...view, grid, cell, rowGutter, header, bulkEditor};
}

/** The exact rows and columns a staged edit writes to. */
const stagedWrites = (onPendingChange: ReturnType<typeof vi.fn>) =>
    onPendingChange.mock.calls.map(([pk, column, value]) => ({
        pk,
        column,
        value,
    }));

describe('DataGrid type to edit the selection (#1692)', () => {
    it('applies a typed value to every cell of a selected range', () => {
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGrid({onPendingChange});

        // Select the "name" column of the first two rows, then type.
        fireEvent.click(cell(0, 2));
        fireEvent.click(cell(1, 2), {shiftKey: true});
        fireEvent.keyDown(grid, {key: 'X'});

        const input = bulkEditor();
        expect(input).not.toBeNull();
        expect(input!.value).toBe('X');

        fireEvent.keyDown(input!, {key: 'Enter'});

        expect(stagedWrites(onPendingChange)).toEqual([
            {pk: {id: 1}, column: 'name', value: 'X'},
            {pk: {id: 2}, column: 'name', value: 'X'},
        ]);
    });

    it('applies a typed value to every row of a selected column', () => {
        const onPendingChange = vi.fn();
        const {grid, header, bulkEditor} = renderGrid({onPendingChange});

        // The header's select button picks the whole column.
        fireEvent.click(header(2).querySelector('div[role="button"]')!);
        fireEvent.keyDown(grid, {key: '1'});

        const input = bulkEditor();
        expect(input).not.toBeNull();
        fireEvent.keyDown(input!, {key: 'Enter'});

        expect(stagedWrites(onPendingChange)).toEqual([
            {pk: {id: 1}, column: 'name', value: '1'},
            {pk: {id: 2}, column: 'name', value: '1'},
            {pk: {id: 3}, column: 'name', value: '1'},
        ]);
    });

    it('reads a boolean column as a boolean', () => {
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGrid({onPendingChange});

        fireEvent.click(cell(0, 1));
        fireEvent.click(cell(2, 1), {shiftKey: true});
        fireEvent.keyDown(grid, {key: '0'});

        const input = bulkEditor();
        fireEvent.keyDown(input!, {key: 'Enter'});

        // The row that already holds false keeps it, so it is not written.
        expect(stagedWrites(onPendingChange)).toEqual([
            {pk: {id: 1}, column: 'active', value: false},
            {pk: {id: 3}, column: 'active', value: false},
        ]);
    });

    it('never fans a typed value out over the columns of a selected row', () => {
        const onPendingChange = vi.fn();
        const {grid, rowGutter, bulkEditor} = renderGrid({onPendingChange});

        fireEvent.click(rowGutter(0));
        fireEvent.keyDown(grid, {key: 'X'});

        expect(bulkEditor()).toBeNull();
        expect(onPendingChange).not.toHaveBeenCalled();
    });

    it('refuses a selected primary key column', () => {
        const onPendingChange = vi.fn();
        const {grid, header, bulkEditor} = renderGrid({onPendingChange});

        fireEvent.click(header(0).querySelector('div[role="button"]')!);
        fireEvent.keyDown(grid, {key: '7'});

        expect(bulkEditor()).toBeNull();
        expect(onPendingChange).not.toHaveBeenCalled();
        expect(showToastMock).toHaveBeenCalledWith(
            expect.stringContaining('dataGrid.typedEditPrimaryKey'),
            {kind: 'warning'},
        );
    });

    it('refuses a cell range that holds the primary key', () => {
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGrid({onPendingChange});

        fireEvent.click(cell(0, 0));
        fireEvent.click(cell(1, 2), {shiftKey: true});
        fireEvent.keyDown(grid, {key: '7'});

        expect(bulkEditor()).toBeNull();
        expect(onPendingChange).not.toHaveBeenCalled();
        expect(showToastMock).toHaveBeenCalledWith(
            expect.stringContaining('dataGrid.typedEditPrimaryKey'),
            {kind: 'warning'},
        );
    });

    it('refuses the identity column when the metadata does not flag it', () => {
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGrid({
            onPendingChange,
            // The driver reports the key column through `pkColumns`, the row
            // identity the update is built from, but its metadata does not
            // flag it as a primary key.
            columnMetadata: [{...METADATA[0], is_pk: false}, METADATA[1], METADATA[2]],
        });

        fireEvent.click(cell(0, 0));
        fireEvent.keyDown(grid, {key: '7'});

        expect(bulkEditor()).toBeNull();
        expect(onPendingChange).not.toHaveBeenCalled();
        expect(showToastMock).toHaveBeenCalledWith(
            expect.stringContaining('dataGrid.typedEditPrimaryKey'),
            {kind: 'warning'},
        );
    });

    it('does not open an editor for a plain Space', () => {
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGrid({onPendingChange});

        fireEvent.click(cell(0, 2));
        fireEvent.keyDown(grid, {key: ' '});

        expect(bulkEditor()).toBeNull();
        fireEvent.blur(cell(0, 2));
        expect(onPendingChange).not.toHaveBeenCalled();
    });

    it.each([
        ['an IME composition', {key: 'a', keyCode: 229}],
        ['a dead key', {key: 'Dead'}],
        ['an IME process key', {key: 'Process'}],
        ['an unidentified key', {key: 'Unidentified'}],
    ])('does not open an editor for %s', (_label, init) => {
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGrid({onPendingChange});

        fireEvent.click(cell(0, 2));
        fireEvent.keyDown(grid, init);

        expect(bulkEditor()).toBeNull();
        expect(onPendingChange).not.toHaveBeenCalled();
    });

    it('edits only the focused cell when the selection does not hold it', () => {
        const onPendingChange = vi.fn();
        const view = render(
            <DataGrid
                columns={['name', 'active', 'id']}
                data={[
                    ['Alice', true, 1],
                    ['Bob', false, 2],
                    ['Carol', true, 3],
                ]}
                tableName="users"
                pkColumns={['id']}
                columnMetadata={METADATA}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                onPendingChange={onPendingChange}
            />,
        );
        const grid = view.container.querySelector<HTMLElement>('div[tabindex="0"]')!;
        const header = (colIndex: number) =>
            view.container.querySelector<HTMLElement>(`th[data-col-index="${colIndex}"]`)!;

        // Select the "active" column, then move the focus to another column:
        // the selection is stale and must not capture the typing.
        fireEvent.click(header(1).querySelector('div[role="button"]')!);
        fireEvent.keyDown(grid, {key: 'ArrowDown'});
        fireEvent.keyDown(grid, {key: 'X'});

        const input = view.container.querySelector<HTMLInputElement>('input[data-bulk-edit]');
        expect(input).not.toBeNull();
        fireEvent.keyDown(input!, {key: 'Enter'});

        expect(stagedWrites(onPendingChange)).toEqual([{pk: {id: 1}, column: 'name', value: 'X'}]);
    });

    it('refuses a result without a usable row identity before the editor opens', () => {
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGrid({onPendingChange, pkColumns: []});

        fireEvent.click(cell(0, 2));
        fireEvent.keyDown(grid, {key: 'X'});

        expect(bulkEditor()).toBeNull();
        expect(onPendingChange).not.toHaveBeenCalled();
        expect(showToastMock).toHaveBeenCalledWith(
            expect.stringContaining('dataGrid.typedEditNotEditable'),
            {kind: 'warning'},
        );
    });

    it('refuses a value that is not valid JSON, atomically', () => {
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGrid({
            onPendingChange,
            columns: ['id', 'payload'],
            data: [
                [1, '{"a": 1}'],
                [2, '{"b": 2}'],
            ],
            columnMetadata: [
                METADATA[0],
                {
                    name: 'payload',
                    data_type: 'json',
                    is_pk: false,
                    is_nullable: true,
                    is_auto_increment: false,
                },
            ],
        });

        fireEvent.click(cell(0, 1));
        fireEvent.click(cell(1, 1), {shiftKey: true});
        fireEvent.keyDown(grid, {key: '{'});

        const input = bulkEditor();
        fireEvent.change(input!, {target: {value: '{oops'}});
        fireEvent.keyDown(input!, {key: 'Enter'});

        // Nothing is staged, and the editor stays open so the value can be
        // corrected.
        expect(onPendingChange).not.toHaveBeenCalled();
        expect(bulkEditor()).not.toBeNull();
        expect(showToastMock).toHaveBeenCalledWith(
            expect.stringContaining('dataGrid.typedEditTypeMismatch'),
            {kind: 'error'},
        );
    });

    it('refuses a value that is not an allowed ENUM member, atomically', () => {
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGrid({
            onPendingChange,
            columns: ['id', 'status'],
            data: [
                [1, 'pending'],
                [2, 'approved'],
            ],
            columnMetadata: [
                METADATA[0],
                {
                    name: 'status',
                    data_type: "enum('pending','approved')",
                    is_pk: false,
                    is_nullable: true,
                    is_auto_increment: false,
                },
            ],
        });

        fireEvent.click(cell(0, 1));
        fireEvent.click(cell(1, 1), {shiftKey: true});
        fireEvent.keyDown(grid, {key: 'x'});

        const input = bulkEditor();
        fireEvent.change(input!, {target: {value: 'rejected'}});
        fireEvent.keyDown(input!, {key: 'Enter'});

        expect(onPendingChange).not.toHaveBeenCalled();
        expect(bulkEditor()).not.toBeNull();
        expect(showToastMock).toHaveBeenCalledWith(
            expect.stringContaining('dataGrid.typedEditTypeMismatch'),
            {kind: 'error'},
        );
    });

    it('writes nothing when the typed value is cancelled with Escape', () => {
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGrid({onPendingChange});

        fireEvent.click(cell(0, 2));
        fireEvent.click(cell(1, 2), {shiftKey: true});
        fireEvent.keyDown(grid, {key: 'X'});

        const input = bulkEditor();
        fireEvent.keyDown(input!, {key: 'Escape'});

        expect(onPendingChange).not.toHaveBeenCalled();
        expect(bulkEditor()).toBeNull();
    });

    it('does not start a typed edit in a read-only result', () => {
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGrid({onPendingChange, readonly: true});

        fireEvent.click(cell(0, 2));
        fireEvent.keyDown(grid, {key: 'X'});

        expect(bulkEditor()).toBeNull();
        expect(onPendingChange).not.toHaveBeenCalled();
    });

    it('keeps the typed value in the editor until it is submitted', () => {
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGrid({onPendingChange});

        fireEvent.click(cell(0, 2));
        fireEvent.keyDown(grid, {key: '1'});

        const input = bulkEditor();
        fireEvent.change(input!, {target: {value: '12'}});
        fireEvent.keyDown(input!, {key: 'Enter'});

        expect(stagedWrites(onPendingChange)).toEqual([{pk: {id: 1}, column: 'name', value: '12'}]);
    });

    it('scrolls the anchor into view before the editor opens', () => {
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGrid({onPendingChange});

        fireEvent.click(cell(2, 2));
        fireEvent.keyDown(grid, {key: 'X'});

        expect(scrollToIndexMock).toHaveBeenCalledWith(2, {align: 'auto'});
    });

    it('gives the bulk editor the focus when it opens', () => {
        const {grid, cell, bulkEditor} = renderGrid({onPendingChange: vi.fn()});

        fireEvent.click(cell(0, 2));
        fireEvent.click(cell(1, 2), {shiftKey: true});
        fireEvent.keyDown(grid, {key: 'X'});

        expect(bulkEditor()).not.toBeNull();
        expect(document.activeElement).toBe(bulkEditor());
    });

    it('closes the editor when its cell is never rendered', async () => {
        // A virtualized grid that scrolled past the focused cell: the
        // editor's input never mounts, so the editor closes itself instead of
        // leaving the grid without a focused input.
        const onPendingChange = vi.fn();
        const ref = createRef<DataGridCommandTarget>();
        const {grid, cell, bulkEditor} = renderGrid({onPendingChange, ref});

        fireEvent.click(cell(2, 2));
        virtualizerRenderControl.renderedIndexes = [0];
        fireEvent.keyDown(grid, {key: 'X'});

        expect(ref.current?.isEditing()).toBe(true);
        await waitFor(() => expect(ref.current?.isEditing()).toBe(false), {timeout: 3000});
        expect(bulkEditor()).toBeNull();
        expect(onPendingChange).not.toHaveBeenCalled();
    });

    it('closes the editor when the transposed anchor is not rendered', async () => {
        const onPendingChange = vi.fn();
        const ref = createRef<DataGridCommandTarget>();
        const {grid, cell, bulkEditor} = renderGrid({
            onPendingChange,
            ref,
            transposed: true,
        });

        fireEvent.click(cell(2, 2));
        virtualizerRenderControl.renderedIndexes = [0];
        fireEvent.keyDown(grid, {key: 'X'});

        expect(ref.current?.isEditing()).toBe(true);
        await waitFor(() => expect(ref.current?.isEditing()).toBe(false), {timeout: 3000});
        expect(bulkEditor()).toBeNull();
        expect(onPendingChange).not.toHaveBeenCalled();
    });

    it('keeps the Boolean editor open, it has no text input to focus', async () => {
        const {cell} = renderGrid({onPendingChange: vi.fn()});

        fireEvent.doubleClick(cell(0, 1));
        // The edited cell shows the editor instead of its value, so the number
        // of checkboxes stays the same.
        const checkboxes = screen.getAllByRole('checkbox', {name: 'active'}).length;
        expect(checkboxes).toBe(3);

        // The editor waits for an input that never comes; it must survive it.
        await new Promise((resolve) => setTimeout(resolve, 700));
        expect(screen.getAllByRole('checkbox', {name: 'active'}).length).toBe(checkboxes);
    });

    it('selects the value of a cell opened with a double click', () => {
        const {cell, bulkEditor} = renderGrid();

        fireEvent.doubleClick(cell(0, 2));

        const textarea = document.querySelector('textarea') as HTMLTextAreaElement;
        expect(textarea).not.toBeNull();
        expect(textarea.selectionStart).toBe(0);
        expect(textarea.selectionEnd).toBe('Alice'.length);
    });

    it.each([
        ['Enter', {key: 'Enter'}],
        ['F2', {key: 'F2'}],
    ])('does not select the value when the editor opens with %s', (_label, init) => {
        const {grid, cell, bulkEditor} = renderGrid();

        fireEvent.click(cell(0, 2));
        fireEvent.keyDown(grid, init);

        const textarea = document.querySelector('textarea') as HTMLTextAreaElement;
        expect(textarea).not.toBeNull();
        // The value is not selected, so typing appends to it instead of
        // replacing it.
        expect(textarea.selectionStart === 0 && textarea.selectionEnd === 'Alice'.length).toBe(
            false,
        );
    });

    it('edits the transposed layout the same way', () => {
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGrid({onPendingChange, transposed: true});

        fireEvent.click(cell(0, 2));
        fireEvent.click(cell(1, 2), {shiftKey: true});
        fireEvent.keyDown(grid, {key: 'X'});

        const input = bulkEditor();
        expect(input).not.toBeNull();
        fireEvent.keyDown(input!, {key: 'Enter'});

        expect(stagedWrites(onPendingChange)).toEqual([
            {pk: {id: 1}, column: 'name', value: 'X'},
            {pk: {id: 2}, column: 'name', value: 'X'},
        ]);
    });

    it('names the selection scope and count in the editor label', () => {
        const {grid, cell, bulkEditor} = renderGrid({onPendingChange: vi.fn()});

        fireEvent.click(cell(0, 2));
        fireEvent.click(cell(2, 2), {shiftKey: true});
        fireEvent.keyDown(grid, {key: 'X'});

        expect(screen.getByRole('textbox')).toHaveAccessibleName(
            'dataGrid.typeEditValueSelected {"count":3,"columns":"name"}',
        );
    });

    it('edits a cell in a compact density row', () => {
        // A compact row is shorter, so the editor opens in a shorter cell: the
        // typed edit works the same way there.
        settingsControl.resultGridDensity = 'compact';
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGrid({onPendingChange});

        // The row follows the density setting.
        expect(cell(0, 2)).toHaveClass('py-0.5');

        fireEvent.click(cell(0, 2));
        fireEvent.keyDown(grid, {key: 'X'});

        const input = bulkEditor();
        expect(input).not.toBeNull();
        expect(input!.value).toBe('X');
        fireEvent.keyDown(input!, {key: 'Enter'});

        expect(stagedWrites(onPendingChange)).toEqual([{pk: {id: 1}, column: 'name', value: 'X'}]);
    });

    it('names the column in the editor label of a single cell', () => {
        const {grid, cell, bulkEditor} = renderGrid({onPendingChange: vi.fn()});

        fireEvent.click(cell(0, 2));
        fireEvent.keyDown(grid, {key: 'X'});

        expect(screen.getByRole('textbox')).toHaveAccessibleName(
            'dataGrid.typeEditValue {"column":"name"}',
        );
    });

    it('refuses a masked column, its value stays hidden', () => {
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGrid({
            onPendingChange,
            columns: ['id', 'password', 'name'],
            data: [
                [1, 'secret', 'Alice'],
                [2, 'other', 'Bob'],
            ],
            columnMetadata: [
                METADATA[0],
                {
                    name: 'password',
                    data_type: 'character varying(255)',
                    is_pk: false,
                    is_nullable: true,
                    is_auto_increment: false,
                },
                METADATA[2],
            ],
        });

        fireEvent.click(cell(0, 1));
        fireEvent.click(cell(1, 1), {shiftKey: true});
        fireEvent.keyDown(grid, {key: 'X'});

        // A masked cell is not edited by typing: the editor would write over
        // a value the user never saw, and the masked cell renders no input
        // to focus, which would leave the grid without one.
        expect(bulkEditor()).toBeNull();
        expect(onPendingChange).not.toHaveBeenCalled();
        expect(showToastMock).toHaveBeenCalledWith(
            expect.stringContaining('dataGrid.typedEditMaskedColumn'),
            {kind: 'warning'},
        );
    });

    it.each([['a blob column', 'blob']])(
        'refuses %s, whose value is not a text',
        (_label, dataType) => {
            const onPendingChange = vi.fn();
            const {grid, cell, bulkEditor} = renderGrid({
                onPendingChange,
                columns: ['id', 'payload'],
                data: [
                    [1, 'value'],
                    [2, 'other'],
                ],
                columnMetadata: [
                    METADATA[0],
                    {
                        name: 'payload',
                        data_type: dataType,
                        is_pk: false,
                        is_nullable: true,
                        is_auto_increment: false,
                    },
                ],
            });

            fireEvent.click(cell(0, 1));
            fireEvent.click(cell(1, 1), {shiftKey: true});
            fireEvent.keyDown(grid, {key: 'X'});

            expect(bulkEditor()).toBeNull();
            expect(onPendingChange).not.toHaveBeenCalled();
            expect(showToastMock).toHaveBeenCalledWith(
                expect.stringContaining('dataGrid.typedEditUnsupportedColumn'),
                {kind: 'warning'},
            );
        },
    );

    it('refuses a selection that mixes an existing row and an insertion', () => {
        const onPendingChange = vi.fn();
        const onPendingInsertionChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGrid({
            onPendingChange,
            onPendingInsertionChange,
            // A keyless result: the existing rows cannot be staged.
            pkColumns: [],
            pendingInsertions: {
                'tmp-1': {tempId: 'tmp-1', data: {id: null, name: 'New'}, displayIndex: 3},
            },
        });

        // The first row is an existing row, the last one a pending insertion.
        fireEvent.click(cell(0, 2));
        fireEvent.click(cell(3, 2), {shiftKey: true});
        fireEvent.keyDown(grid, {key: 'X'});

        // The existing row would be skipped silently, so the whole scope is
        // refused instead of reporting success for a part of it.
        expect(bulkEditor()).toBeNull();
        expect(onPendingChange).not.toHaveBeenCalled();
        expect(onPendingInsertionChange).not.toHaveBeenCalled();
        expect(showToastMock).toHaveBeenCalledWith(
            expect.stringContaining('dataGrid.typedEditNotEditable'),
            {kind: 'warning'},
        );
    });

    it('still edits a pending insertion on a keyless result', () => {
        const onPendingChange = vi.fn();
        const onPendingInsertionChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGrid({
            onPendingChange,
            onPendingInsertionChange,
            pkColumns: [],
            pendingInsertions: {
                'tmp-1': {tempId: 'tmp-1', data: {id: null, name: 'New'}, displayIndex: 3},
            },
        });

        fireEvent.click(cell(3, 2));
        fireEvent.keyDown(grid, {key: 'X'});

        const input = bulkEditor();
        expect(input).not.toBeNull();
        fireEvent.keyDown(input!, {key: 'Enter'});

        expect(onPendingInsertionChange).toHaveBeenCalledWith('tmp-1', 'name', 'X');
        expect(onPendingChange).not.toHaveBeenCalled();
    });

    it('does not submit the typed value when an IME composition confirms it', () => {
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGrid({onPendingChange});

        fireEvent.click(cell(0, 2));
        fireEvent.click(cell(1, 2), {shiftKey: true});
        fireEvent.keyDown(grid, {key: 'X'});

        const input = bulkEditor();
        // The composition is confirmed with Enter, and the text is not
        // finished then.
        fireEvent.keyDown(input!, {key: 'Enter', keyCode: 229});

        expect(onPendingChange).not.toHaveBeenCalled();
        expect(bulkEditor()).not.toBeNull();
    });
});

describe('DataGrid type to edit a geometry column (#1692)', () => {
    const geometryMetadata = (dataType: string, fullType?: string) => [
        {
            name: 'id',
            data_type: 'integer',
            is_pk: true,
            is_nullable: false,
            is_auto_increment: false,
        },
        {
            name: 'geom',
            data_type: dataType,
            ...(fullType ? {full_type: fullType} : {}),
            is_pk: false,
            is_nullable: true,
            is_auto_increment: false,
        },
    ];

    /** A grid with a geometry column and two rows. */
    const renderGeometryGrid = (
        props: Partial<ComponentProps<typeof DataGrid>> = {},
        dataType = 'geometry',
        fullType?: string,
    ) =>
        renderGrid({
            columns: ['id', 'geom'],
            data: [
                [1, 'POINT(0 0)'],
                [2, 'POINT(1 1)'],
            ],
            columnMetadata: geometryMetadata(dataType, fullType),
            ...props,
        });

    it('stages a WKT value in every cell of a geometry scope', () => {
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGeometryGrid({onPendingChange});

        fireEvent.click(cell(0, 1));
        fireEvent.click(cell(1, 1), {shiftKey: true});
        fireEvent.keyDown(grid, {key: 'P'});

        const input = bulkEditor();
        expect(input).not.toBeNull();
        fireEvent.change(input!, {target: {value: 'point(5 5)'}});
        fireEvent.keyDown(input!, {key: 'Enter'});

        // The value is staged in the form the drivers write.
        expect(stagedWrites(onPendingChange)).toEqual([
            {pk: {id: 1}, column: 'geom', value: 'POINT(5 5)'},
            {pk: {id: 2}, column: 'geom', value: 'POINT(5 5)'},
        ]);
    });

    it('stages nothing when the value already holds the WKT value', () => {
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGeometryGrid({onPendingChange});

        fireEvent.click(cell(0, 1));
        fireEvent.keyDown(grid, {key: 'P'});

        const input = bulkEditor();
        fireEvent.change(input!, {target: {value: 'POINT(0 0)'}});
        fireEvent.keyDown(input!, {key: 'Enter'});

        expect(onPendingChange).not.toHaveBeenCalled();
    });

    it('refuses a value that is not a WKT value, atomically', () => {
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGeometryGrid({onPendingChange});

        fireEvent.click(cell(0, 1));
        fireEvent.click(cell(1, 1), {shiftKey: true});
        fireEvent.keyDown(grid, {key: 'P'});

        const input = bulkEditor();
        fireEvent.change(input!, {target: {value: 'POINT(5 5'}});
        fireEvent.keyDown(input!, {key: 'Enter'});

        // Nothing is staged, and the editor stays open so the value can be
        // corrected.
        expect(onPendingChange).not.toHaveBeenCalled();
        expect(bulkEditor()).not.toBeNull();
        expect(showToastMock).toHaveBeenCalledWith(
            expect.stringContaining('dataGrid.typedEditTypeMismatch'),
            {kind: 'error'},
        );
    });

    it('refuses a geometry type the column does not declare', () => {
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGeometryGrid({onPendingChange}, 'point');

        fireEvent.click(cell(0, 1));
        fireEvent.keyDown(grid, {key: 'L'});

        const input = bulkEditor();
        fireEvent.change(input!, {target: {value: 'LINESTRING(0 0,1 1)'}});
        fireEvent.keyDown(input!, {key: 'Enter'});

        expect(onPendingChange).not.toHaveBeenCalled();
        expect(bulkEditor()).not.toBeNull();
    });

    it('refuses every value in a column with an unknown geometry subtype', () => {
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGeometryGrid(
            {onPendingChange},
            'geometry',
            'geometry(CircularString,4326)',
        );

        fireEvent.click(cell(0, 1));
        fireEvent.keyDown(grid, {key: 'P'});

        const input = bulkEditor();
        fireEvent.change(input!, {target: {value: 'POINT(5 5)'}});
        fireEvent.keyDown(input!, {key: 'Enter'});

        expect(onPendingChange).not.toHaveBeenCalled();
        expect(bulkEditor()).not.toBeNull();
    });

    it('edits a geometry column and a text column in the same scope', () => {
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGrid({
            onPendingChange,
            columns: ['id', 'geom', 'name'],
            data: [
                [1, 'POINT(0 0)', 'Alice'],
                [2, 'POINT(1 1)', 'Bob'],
            ],
            columnMetadata: [
                ...geometryMetadata('geometry'),
                {
                    name: 'name',
                    data_type: 'character varying(255)',
                    is_pk: false,
                    is_nullable: true,
                    is_auto_increment: false,
                },
            ],
        });

        fireEvent.click(cell(0, 1));
        fireEvent.click(cell(1, 2), {shiftKey: true});
        fireEvent.keyDown(grid, {key: 'P'});

        const input = bulkEditor();
        fireEvent.change(input!, {target: {value: 'POINT(5 5)'}});
        fireEvent.keyDown(input!, {key: 'Enter'});

        // The geometry column takes the WKT value, the text column the text.
        expect(stagedWrites(onPendingChange)).toEqual([
            {pk: {id: 1}, column: 'geom', value: 'POINT(5 5)'},
            {pk: {id: 2}, column: 'geom', value: 'POINT(5 5)'},
            {pk: {id: 1}, column: 'name', value: 'POINT(5 5)'},
            {pk: {id: 2}, column: 'name', value: 'POINT(5 5)'},
        ]);
    });

    it('refuses the whole scope when only the geometry column refuses the value', () => {
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGrid({
            onPendingChange,
            columns: ['id', 'geom', 'name'],
            data: [
                [1, 'POINT(0 0)', 'Alice'],
                [2, 'POINT(1 1)', 'Bob'],
            ],
            columnMetadata: [
                ...geometryMetadata('geometry'),
                {
                    name: 'name',
                    data_type: 'character varying(255)',
                    is_pk: false,
                    is_nullable: true,
                    is_auto_increment: false,
                },
            ],
        });

        fireEvent.click(cell(0, 1));
        fireEvent.click(cell(1, 2), {shiftKey: true});
        fireEvent.keyDown(grid, {key: 'P'});

        const input = bulkEditor();
        fireEvent.change(input!, {target: {value: 'POINT(5 5'}});
        fireEvent.keyDown(input!, {key: 'Enter'});

        // The text column would take the value, but the geometry column does
        // not: the whole scope is refused.
        expect(onPendingChange).not.toHaveBeenCalled();
        expect(bulkEditor()).not.toBeNull();
    });

    it('edits a geometry column in the transposed layout', () => {
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGeometryGrid({
            onPendingChange,
            transposed: true,
        });

        fireEvent.click(cell(0, 1));
        fireEvent.click(cell(1, 1), {shiftKey: true});
        fireEvent.keyDown(grid, {key: 'P'});

        const input = bulkEditor();
        expect(input).not.toBeNull();
        fireEvent.change(input!, {target: {value: 'POINT(5 5)'}});
        fireEvent.keyDown(input!, {key: 'Enter'});

        expect(stagedWrites(onPendingChange)).toEqual([
            {pk: {id: 1}, column: 'geom', value: 'POINT(5 5)'},
            {pk: {id: 2}, column: 'geom', value: 'POINT(5 5)'},
        ]);
    });

    it('refuses a column that declares a coordinate system', () => {
        // The write path builds the value without a reference system, so the
        // database would refuse it: the edit never reaches it.
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGeometryGrid(
            {onPendingChange},
            'geometry',
            'geometry(Point,4326)',
        );

        fireEvent.click(cell(0, 1));
        fireEvent.click(cell(1, 1), {shiftKey: true});
        fireEvent.keyDown(grid, {key: 'P'});

        const input = bulkEditor();
        expect(input).not.toBeNull();
        fireEvent.change(input!, {target: {value: 'POINT(5 5)'}});
        fireEvent.keyDown(input!, {key: 'Enter'});

        // Nothing is staged, and the editor stays open and focused so the
        // value can be corrected.
        expect(onPendingChange).not.toHaveBeenCalled();
        expect(bulkEditor()).not.toBeNull();
        expect(document.activeElement).toBe(bulkEditor());
        expect(showToastMock).toHaveBeenCalledWith(
            expect.stringContaining('dataGrid.typedEditSridColumn'),
            {kind: 'error'},
        );
    });

    it('refuses the realistic PostgreSQL metadata, whose base type is USER-DEFINED', () => {
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGeometryGrid(
            {onPendingChange},
            'USER-DEFINED',
            'geometry(Point,4326)',
        );

        fireEvent.click(cell(0, 1));
        fireEvent.keyDown(grid, {key: 'P'});

        const input = bulkEditor();
        fireEvent.change(input!, {target: {value: 'POINT(5 5)'}});
        fireEvent.keyDown(input!, {key: 'Enter'});

        expect(onPendingChange).not.toHaveBeenCalled();
        expect(bulkEditor()).not.toBeNull();
        expect(showToastMock).toHaveBeenCalledWith(
            expect.stringContaining('dataGrid.typedEditSridColumn'),
            {kind: 'error'},
        );
    });

    it('refuses a geography column, which always has a coordinate system', () => {
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGeometryGrid({onPendingChange}, 'geography');

        fireEvent.click(cell(0, 1));
        fireEvent.keyDown(grid, {key: 'P'});

        const input = bulkEditor();
        fireEvent.change(input!, {target: {value: 'POINT(5 5)'}});
        fireEvent.keyDown(input!, {key: 'Enter'});

        expect(onPendingChange).not.toHaveBeenCalled();
        expect(bulkEditor()).not.toBeNull();
        expect(showToastMock).toHaveBeenCalledWith(
            expect.stringContaining('dataGrid.typedEditSridColumn'),
            {kind: 'error'},
        );
    });

    it('accepts a column with SRID 0', () => {
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGeometryGrid(
            {onPendingChange},
            'geometry',
            'geometry(Point,0)',
        );

        fireEvent.click(cell(0, 1));
        fireEvent.click(cell(1, 1), {shiftKey: true});
        fireEvent.keyDown(grid, {key: 'P'});

        const input = bulkEditor();
        fireEvent.change(input!, {target: {value: 'POINT(5 5)'}});
        fireEvent.keyDown(input!, {key: 'Enter'});

        expect(stagedWrites(onPendingChange)).toEqual([
            {pk: {id: 1}, column: 'geom', value: 'POINT(5 5)'},
            {pk: {id: 2}, column: 'geom', value: 'POINT(5 5)'},
        ]);
    });

    it('refuses the whole scope when only the column with a coordinate system refuses it', () => {
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGrid({
            onPendingChange,
            columns: ['id', 'geom', 'name'],
            data: [
                [1, 'POINT(0 0)', 'Alice'],
                [2, 'POINT(1 1)', 'Bob'],
            ],
            columnMetadata: [
                ...geometryMetadata('geometry', 'geometry(Point,4326)'),
                {
                    name: 'name',
                    data_type: 'character varying(255)',
                    is_pk: false,
                    is_nullable: true,
                    is_auto_increment: false,
                },
            ],
        });

        fireEvent.click(cell(0, 1));
        fireEvent.click(cell(1, 2), {shiftKey: true});
        fireEvent.keyDown(grid, {key: 'P'});

        const input = bulkEditor();
        fireEvent.change(input!, {target: {value: 'POINT(5 5)'}});
        fireEvent.keyDown(input!, {key: 'Enter'});

        // The text column would take the value, but the spatial column has a
        // coordinate system: the whole scope is refused.
        expect(onPendingChange).not.toHaveBeenCalled();
        expect(bulkEditor()).not.toBeNull();
    });

    it('refuses a native PostgreSQL point column, whose value is not WKT', () => {
        // PostgreSQL has a native `point` type that takes `(1,2)`, not WKT: a
        // WKT value would be refused by the database.
        databaseControl.driver = 'postgres';
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGrid({
            onPendingChange,
            columns: ['id', 'p'],
            data: [
                [1, '(1,2)'],
                [2, '(3,4)'],
            ],
            columnMetadata: [
                METADATA[0],
                {
                    name: 'p',
                    data_type: 'point',
                    is_pk: false,
                    is_nullable: true,
                    is_auto_increment: false,
                },
            ],
        });

        fireEvent.click(cell(0, 1));
        fireEvent.keyDown(grid, {key: 'P'});

        const input = bulkEditor();
        expect(input).not.toBeNull();
        fireEvent.change(input!, {target: {value: 'POINT(1 2)'}});
        fireEvent.keyDown(input!, {key: 'Enter'});

        // Nothing is staged, and the editor stays open.
        expect(onPendingChange).not.toHaveBeenCalled();
        expect(bulkEditor()).not.toBeNull();
    });

    it('refuses a MySQL point column that declares a reference system', () => {
        // MySQL keeps the reference system of a spatial column in an
        // attribute of its type: the write path builds the value without it,
        // so the database would refuse it.
        databaseControl.driver = 'mysql';
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGrid({
            onPendingChange,
            columns: ['id', 'p'],
            data: [
                [1, '0x0101000000'],
                [2, '0x0101000000'],
            ],
            columnMetadata: [
                METADATA[0],
                {
                    name: 'p',
                    data_type: 'point',
                    full_type: 'point SRID 4326',
                    is_pk: false,
                    is_nullable: true,
                    is_auto_increment: false,
                },
            ],
        });

        fireEvent.click(cell(0, 1));
        fireEvent.click(cell(1, 1), {shiftKey: true});
        fireEvent.keyDown(grid, {key: 'P'});

        const input = bulkEditor();
        expect(input).not.toBeNull();
        fireEvent.change(input!, {target: {value: 'POINT(5 5)'}});
        fireEvent.keyDown(input!, {key: 'Enter'});

        // Nothing is staged, and the editor stays open.
        expect(onPendingChange).not.toHaveBeenCalled();
        expect(bulkEditor()).not.toBeNull();
        expect(showToastMock).toHaveBeenCalledWith(
            expect.stringContaining('dataGrid.typedEditSridColumn'),
            {kind: 'error'},
        );
    });

    it('edits an ENUM column whose member names a reference system', () => {
        // MySQL keeps the ENUM declaration in the base type, so a member that
        // says "SRID" must not make the column a spatial one.
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGrid({
            onPendingChange,
            columns: ['id', 'status'],
            data: [
                [1, 'none'],
                [2, 'uses SRID'],
            ],
            columnMetadata: [
                METADATA[0],
                {
                    name: 'status',
                    data_type: "enum('uses SRID','none')",
                    is_pk: false,
                    is_nullable: true,
                    is_auto_increment: false,
                },
            ],
        });

        fireEvent.click(cell(0, 1));
        fireEvent.click(cell(1, 1), {shiftKey: true});
        fireEvent.keyDown(grid, {key: 'n'});

        const input = bulkEditor();
        expect(input).not.toBeNull();
        fireEvent.change(input!, {target: {value: 'none'}});
        fireEvent.keyDown(input!, {key: 'Enter'});

        // The first row already holds the member, so only the second one is
        // written.
        expect(stagedWrites(onPendingChange)).toEqual([
            {pk: {id: 2}, column: 'status', value: 'none'},
        ]);
    });

    it('refuses a spatial column whose reference system could not be read', () => {
        // The marker says the column may carry a reference system that the
        // app could not read: nothing is written into it blind.
        databaseControl.driver = 'mysql';
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGrid({
            onPendingChange,
            columns: ['id', 'p'],
            data: [
                [1, '0x0101000000'],
                [2, '0x0101000000'],
            ],
            columnMetadata: [
                METADATA[0],
                {
                    name: 'p',
                    data_type: 'point',
                    full_type: 'point SRID unknown',
                    is_pk: false,
                    is_nullable: true,
                    is_auto_increment: false,
                },
            ],
        });

        fireEvent.click(cell(0, 1));
        fireEvent.click(cell(1, 1), {shiftKey: true});
        fireEvent.keyDown(grid, {key: 'P'});

        const input = bulkEditor();
        expect(input).not.toBeNull();
        fireEvent.change(input!, {target: {value: 'POINT(5 5)'}});
        fireEvent.keyDown(input!, {key: 'Enter'});

        expect(onPendingChange).not.toHaveBeenCalled();
        expect(bulkEditor()).not.toBeNull();
        expect(document.activeElement).toBe(bulkEditor());
        expect(showToastMock).toHaveBeenCalledWith(
            expect.stringContaining('dataGrid.typedEditSridColumn'),
            {kind: 'error'},
        );
    });

    it('refuses a MySQL geometry column that declares a reference system', () => {
        // The generic geometry type carries the attribute too.
        databaseControl.driver = 'mysql';
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGrid({
            onPendingChange,
            columns: ['id', 'g'],
            data: [
                [1, '0x0101000000'],
                [2, '0x0101000000'],
            ],
            columnMetadata: [
                METADATA[0],
                {
                    name: 'g',
                    data_type: 'geometry',
                    full_type: 'geometry SRID 4326',
                    is_pk: false,
                    is_nullable: true,
                    is_auto_increment: false,
                },
            ],
        });

        fireEvent.click(cell(0, 1));
        fireEvent.click(cell(1, 1), {shiftKey: true});
        fireEvent.keyDown(grid, {key: 'P'});

        const input = bulkEditor();
        expect(input).not.toBeNull();
        fireEvent.change(input!, {target: {value: 'POINT(5 5)'}});
        fireEvent.keyDown(input!, {key: 'Enter'});

        expect(onPendingChange).not.toHaveBeenCalled();
        expect(bulkEditor()).not.toBeNull();
        expect(showToastMock).toHaveBeenCalledWith(
            expect.stringContaining('dataGrid.typedEditSridColumn'),
            {kind: 'error'},
        );
    });

    it('keeps a MySQL point column a WKT column', () => {
        databaseControl.driver = 'mysql';
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGrid({
            onPendingChange,
            columns: ['id', 'p'],
            data: [
                [1, '0x0101000000'],
                [2, '0x0101000000'],
            ],
            columnMetadata: [
                METADATA[0],
                {
                    name: 'p',
                    data_type: 'point',
                    is_pk: false,
                    is_nullable: true,
                    is_auto_increment: false,
                },
            ],
        });

        fireEvent.click(cell(0, 1));
        fireEvent.click(cell(1, 1), {shiftKey: true});
        fireEvent.keyDown(grid, {key: 'P'});

        const input = bulkEditor();
        expect(input).not.toBeNull();
        fireEvent.change(input!, {target: {value: 'POINT(5 5)'}});
        fireEvent.keyDown(input!, {key: 'Enter'});

        expect(stagedWrites(onPendingChange)).toEqual([
            {pk: {id: 1}, column: 'p', value: 'POINT(5 5)'},
            {pk: {id: 2}, column: 'p', value: 'POINT(5 5)'},
        ]);
    });

    it('refuses a column with a coordinate system in the transposed layout', () => {
        const onPendingChange = vi.fn();
        const {grid, cell, bulkEditor} = renderGeometryGrid(
            {onPendingChange, transposed: true},
            'geometry',
            'geometry(Point,4326)',
        );

        fireEvent.click(cell(0, 1));
        fireEvent.click(cell(1, 1), {shiftKey: true});
        fireEvent.keyDown(grid, {key: 'P'});

        const input = bulkEditor();
        expect(input).not.toBeNull();
        fireEvent.change(input!, {target: {value: 'POINT(5 5)'}});
        fireEvent.keyDown(input!, {key: 'Enter'});

        expect(onPendingChange).not.toHaveBeenCalled();
        expect(bulkEditor()).not.toBeNull();
        expect(showToastMock).toHaveBeenCalledWith(
            expect.stringContaining('dataGrid.typedEditSridColumn'),
            {kind: 'error'},
        );
    });
});
