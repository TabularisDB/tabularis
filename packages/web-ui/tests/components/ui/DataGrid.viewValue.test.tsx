import {fireEvent, render, screen} from '@testing-library/react';
import type {ComponentProps} from 'react';
import {describe, expect, it, vi} from 'vitest';
import {DataGrid} from '@/components/ui/DataGrid';
import {serializePkKey, USE_DEFAULT_SENTINEL} from '@/utils/dataGrid';

// "View value" in the cell menu. The mocks follow DataGrid.joinEdit.test.tsx.

vi.mock('lucide-react', async (importOriginal) => await importOriginal());
vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => ({activeSchema: null, connections: [], getConnectionData: vi.fn()}),
}));
vi.mock('@/hooks/useAlert', () => ({useAlert: () => ({showAlert: vi.fn()})}));
vi.mock('@/hooks/useToast', () => ({useToast: () => ({showToast: vi.fn()})}));
vi.mock('@/hooks/useTabularisClient', () => ({useTabularisClient: () => ({call: vi.fn()})}));
vi.mock('@/hooks/usePlatformCapabilities', () => ({usePlatformCapabilities: () => ({})}));
vi.mock('@/platform/secondaryWindowSessions', () => ({
    getJsonViewerSessionHost: () => ({open: vi.fn()}),
}));
// Masking stays on with its default patterns: an "email" column is masked.
vi.mock('@/hooks/useSettings', () => ({useSettings: () => ({settings: {}})}));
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
vi.mock('@/components/ui/CellCodeEditor', () => ({
    CellCodeEditor: (props: {value: string; language: string; readOnly: boolean}) => (
        <pre data-testid="viewer" data-language={props.language} data-readonly={props.readOnly}>
            {props.value}
        </pre>
    ),
}));
// JSDOM has no layout: render every row.
vi.mock('@tanstack/react-virtual', () => ({
    useVirtualizer: ({count}: {count: number}) => ({
        getVirtualItems: () =>
            Array.from({length: count}, (_, index) => ({
                index,
                key: index,
                start: index * 35,
                end: (index + 1) * 35,
                size: 35,
            })),
        getTotalSize: () => count * 35,
        scrollToIndex: vi.fn(),
        scrollToOffset: vi.fn(),
    }),
}));

vi.mock('@/hooks/useRightSidebarResize', () => ({
    useRightSidebarResize: () => ({width: 360, startResize: vi.fn()}),
}));

const COLUMNS = ['id', 'payload', 'email', 'file', 'note'];
const ROWS = [
    [1, '{"a":1}', 'ann@example.com', 'BLOB:3:image/png:AAAA', null],
    [2, '<a><b/></a>', 'bob@example.com', null, null],
    [3, 'plain', 'cid@example.com', null, null],
];

function renderGrid(props: Partial<ComponentProps<typeof DataGrid>> = {}) {
    const {container} = render(
        <DataGrid
            columns={COLUMNS}
            data={ROWS}
            tableName="events"
            pkColumns={['id']}
            selectedRows={new Set()}
            onSelectionChange={vi.fn()}
            {...props}
        />,
    );
    const grid = container.querySelector<HTMLElement>('div[tabindex="0"]')!;
    const openMenu = (rowIndex: number, colIndex: number) =>
        fireEvent.contextMenu(
            container.querySelector(
                `td[data-row-index="${rowIndex}"][data-col-index="${colIndex}"]`,
            )!,
        );
    const viewValue = (rowIndex: number, colIndex: number) => {
        openMenu(rowIndex, colIndex);
        fireEvent.click(screen.getByText('contextMenu.viewValue'));
    };
    return {grid, openMenu, viewValue};
}

const viewer = () => screen.getByTestId('viewer');
const button = (name: string) => screen.getByRole('button', {name});
const chooseFormat = (label: string) => {
    fireEvent.click(screen.getByRole('button', {name: /cellValueView\.format/}));
    fireEvent.click(screen.getByRole('option', {name: label}));
};
const pendingPayload = (value: unknown) => ({
    onPendingChange: vi.fn(),
    pendingChanges: {
        [serializePkKey({id: 1})]: {pkOriginalValue: {id: 1}, changes: {payload: value}},
    },
});

describe('DataGrid view value', () => {
    it('formats JSON in a text column without JSON detection', () => {
        const {openMenu} = renderGrid();
        openMenu(0, 1);
        expect(screen.queryByText('contextMenu.openJsonEditor')).toBeNull();

        fireEvent.click(screen.getByText('contextMenu.viewValue'));
        expect(viewer().textContent).toBe('{\n  "a": 1\n}');
        expect(viewer().dataset.language).toBe('json');
        expect(viewer().dataset.readonly).toBe('true');
    });

    it.each([
        ['normal', false, 'ArrowDown', 'ArrowUp'],
        ['transposed', true, 'ArrowRight', 'ArrowLeft'],
    ])('follows the arrow keys from row to row (%s)', (_name, transposed, next, previous) => {
        const {grid, viewValue} = renderGrid({transposed});
        viewValue(0, 1);
        expect(grid).toHaveFocus();

        fireEvent.keyDown(grid, {key: next});
        expect(viewer().textContent).toBe('<a>\n  <b/>\n</a>');
        expect(viewer().dataset.language).toBe('xml');
        fireEvent.keyDown(grid, {key: next});
        expect(viewer().textContent).toBe('plain');
        fireEvent.keyDown(grid, {key: previous});
        expect(viewer().dataset.language).toBe('xml');
    });

    it('steps with its own buttons and stops at the first and last row', () => {
        const {viewValue} = renderGrid();
        viewValue(1, 1);

        fireEvent.click(button('cellValueView.previousRow'));
        expect(viewer().dataset.language).toBe('json');
        expect(button('cellValueView.previousRow')).toBeDisabled();
        fireEvent.click(button('cellValueView.nextRow'));
        fireEvent.click(button('cellValueView.nextRow'));
        expect(viewer().textContent).toBe('plain');
        expect(button('cellValueView.nextRow')).toBeDisabled();
    });

    it('goes on with the arrow keys after a format is chosen or a button clicked', () => {
        const {grid, viewValue} = renderGrid();
        viewValue(0, 1);
        chooseFormat('cellValueView.text');
        expect(grid).toHaveFocus();

        for (const name of ['cellValueView.nextRow', 'textViewer.wrapLines', 'common.copy']) {
            const control = button(name);
            control.focus();
            // `false`: the click does not move the focus to the button either.
            expect(fireEvent.mouseDown(control)).toBe(false);
            expect(grid).toHaveFocus();
        }
    });

    it('keeps the grid shortcuts after a panel button or a format choice', () => {
        const onUndo = vi.fn();
        const {viewValue} = renderGrid({onUndo, canUndo: true});
        const undo = () => fireEvent.keyDown(document.activeElement!, {key: 'z', metaKey: true});
        viewValue(0, 1);

        fireEvent.mouseDown(button('cellValueView.nextRow'));
        undo();
        expect(onUndo).toHaveBeenCalledTimes(1);

        fireEvent.mouseDown(document.body);
        undo();
        expect(onUndo).toHaveBeenCalledTimes(1);

        chooseFormat('cellValueView.text');
        undo();
        expect(onUndo).toHaveBeenCalledTimes(2);
    });

    it('formats a JSON array, also of empty objects', () => {
        const {viewValue} = renderGrid({data: [[1, '[{},{}]', 'a@example.com', null, null]]});
        viewValue(0, 1);
        expect(viewer().dataset.language).toBe('json');
        expect(viewer().textContent).toBe('[\n  {},\n  {}\n]');
    });

    it('keeps a chosen format and says when a value is not valid in it', () => {
        const {viewValue} = renderGrid();
        viewValue(0, 1);
        chooseFormat('JSON');
        expect(screen.getByRole('status').textContent).toBe('');

        fireEvent.click(button('cellValueView.nextRow'));
        expect(screen.getByRole('status').textContent).toBe('cellValueView.invalidJson');
        expect(viewer().textContent).toBe('<a><b/></a>');
        chooseFormat('cellValueView.auto');
        expect(viewer().dataset.language).toBe('xml');
    });

    it('is a toggle in the cell menu', () => {
        const {openMenu, viewValue} = renderGrid();
        viewValue(0, 1);
        openMenu(0, 4);
        fireEvent.click(screen.getByText('contextMenu.viewValue'));
        expect(screen.queryByTestId('viewer')).toBeNull();
    });

    // Covering a compact grid made it wide again, so the panel flipped between both on every frame.
    it('stays docked when the grid itself turns compact', () => {
        vi.stubGlobal('matchMedia', (query: string) =>
            Object.assign(new EventTarget(), {matches: query === '(pointer: coarse)'}),
        );
        renderGrid().viewValue(0, 1);
        const panel = screen.getByRole('complementary', {name: 'contextMenu.viewValue'});
        expect(panel).not.toHaveClass('absolute');
        vi.unstubAllGlobals();
    });

    it('closes with its button', () => {
        const {grid, viewValue} = renderGrid();
        viewValue(0, 1);
        button('common.close').focus();
        fireEvent.click(button('common.close'));
        expect(screen.queryByTestId('viewer')).toBeNull();
        expect(grid).toHaveFocus();
    });

    it('shows no value for masked cells, BLOBs and NULL', () => {
        const {grid, viewValue} = renderGrid();
        viewValue(0, 1);
        for (let colIndex = 2; colIndex <= 4; colIndex += 1) {
            fireEvent.keyDown(grid, {key: 'ArrowRight'});
            expect(screen.queryByTestId('viewer')).toBeNull();
            expect(screen.getByText('cellValueView.empty')).toBeTruthy();
        }
    });

    it.each([
        ['masked cells', 2],
        ['BLOBs', 3],
        ['NULL', 4],
    ])('opens on %s without a value, ready to step on', (_name, colIndex) => {
        const {grid, viewValue} = renderGrid();
        viewValue(0, colIndex);
        expect(screen.getByText('cellValueView.empty')).toBeTruthy();
        expect(screen.queryByTestId('viewer')).toBeNull();
        expect(grid).toHaveFocus();
    });

    it('shows a value without a known format as plain text', () => {
        renderGrid().viewValue(0, 0);
        expect(viewer().textContent).toBe('1');
    });

    it('is available in read-only results', () => {
        renderGrid({readonly: true, tableName: null, pkColumns: null}).viewValue(0, 1);
        expect(viewer()).toBeTruthy();
    });

    it('shows the pending edit, as the cell does', () => {
        renderGrid(pendingPayload('<a/>')).viewValue(0, 1);
        expect(viewer().textContent).toBe('<a/>');
    });

    it('shows no value for a pending default', () => {
        renderGrid(pendingPayload(USE_DEFAULT_SENTINEL)).viewValue(0, 1);
        expect(screen.getByText('cellValueView.empty')).toBeTruthy();
        expect(screen.queryByTestId('viewer')).toBeNull();
    });
});
