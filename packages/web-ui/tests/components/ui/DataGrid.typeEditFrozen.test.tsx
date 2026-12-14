import {act, fireEvent, render, screen} from '@testing-library/react';
import type {ComponentProps} from 'react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {DataGrid} from '@/components/ui/DataGrid';

// Typing a value into a grid whose columns are frozen (#1692 + #1734). The
// typed edit itself is covered in DataGrid.typeEdit.test.tsx and the frozen
// geometry in DataGrid.freezeResize.test.tsx; these tests pin the interplay of
// the two: a single commit on Enter, and a column resize that neither closes
// nor commits an open typed editor.

vi.mock('lucide-react', async (importOriginal) => await importOriginal());

const {showToastMock, translationMock, scrollToIndexMock} = vi.hoisted(() => ({
    showToastMock: vi.fn(),
    translationMock: vi.fn((key: string, options?: Record<string, unknown>) =>
        options ? `${key} ${JSON.stringify(options)}` : key,
    ),
    scrollToIndexMock: vi.fn(),
}));

vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => ({
        activeSchema: null,
        connections: [],
        getConnectionData: vi.fn(),
        activeDriver: null,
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
            scrollToIndex: scrollToIndexMock,
            scrollToOffset: vi.fn(),
        };
    },
}));

const COLUMNS = ['id', 'name', 'note'];
const ROWS = [
    [1, 'Alice', 'first'],
    [2, 'Bob', 'second'],
];
const METADATA = [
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
        name: 'note',
        data_type: 'character varying(255)',
        is_pk: false,
        is_nullable: true,
        is_auto_increment: false,
    },
];

let viewportWidth: number;
let viewportHeight: number;

beforeEach(() => {
    viewportWidth = 800;
    viewportHeight = 400;
    vi.stubGlobal(
        'ResizeObserver',
        class {
            observe() {}
            unobserve() {}
            disconnect() {}
        },
    );
    // JSDOM supplies no layout: give the grid a viewport and its columns a width.
    for (const key of ['clientWidth', 'offsetWidth'] as const) {
        vi.spyOn(HTMLElement.prototype, key, 'get').mockImplementation(() => viewportWidth);
    }
    for (const key of ['clientHeight', 'offsetHeight'] as const) {
        vi.spyOn(HTMLElement.prototype, key, 'get').mockImplementation(() => viewportHeight);
    }
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
        this: HTMLElement,
    ) {
        if (this.matches('div[tabindex="0"]')) {
            return DOMRect.fromRect({width: viewportWidth, height: viewportHeight});
        }
        return DOMRect.fromRect({width: 100, height: 35});
    });
});

afterEach(() => {
    showToastMock.mockClear();
    translationMock.mockClear();
    scrollToIndexMock.mockClear();
    vi.mocked(Element.prototype.scrollIntoView).mockReset();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

function renderGrid(props: Partial<ComponentProps<typeof DataGrid>> = {}) {
    const view = render(
        <DataGrid
            columns={COLUMNS}
            data={ROWS}
            tableName="users"
            pkColumns={['id']}
            columnMetadata={METADATA}
            selectedRows={new Set()}
            onSelectionChange={vi.fn()}
            {...props}
        />,
    );
    const container = view.container;
    const grid = container.querySelector<HTMLElement>('div[tabindex="0"]')!;
    const cell = (rowIndex: number, colIndex: number) =>
        container.querySelector<HTMLElement>(
            `td[data-row-index="${rowIndex}"][data-col-index="${colIndex}"]`,
        )!;
    const header = (colIndex: number) =>
        container.querySelector<HTMLElement>(`th[data-col-index="${colIndex}"]`)!;
    const handle = (colIndex: number) =>
        header(colIndex).querySelector<HTMLElement>('[role="separator"]')!;
    const bulkEditor = () => container.querySelector<HTMLInputElement>('input[data-bulk-edit]');
    const freezeThrough = async (colIndex: number) => {
        fireEvent.contextMenu(header(colIndex));
        fireEvent.click(await screen.findByText('dataGrid.freezeThroughColumn'));
    };
    return {...view, grid, cell, header, handle, bulkEditor, freezeThrough};
}

const nextFrame = () => act(() => new Promise<void>((done) => requestAnimationFrame(() => done())));
const flushFrames = async () => {
    await nextFrame();
    await nextFrame();
};

const stagedWrites = (onPendingChange: ReturnType<typeof vi.fn>) =>
    onPendingChange.mock.calls.map(([pkVal, column, value]) => ({pk: pkVal, column, value}));

describe('DataGrid typed edit with frozen columns (#1692 + #1734)', () => {
    it('stages a typed value once on Enter when columns are frozen', async () => {
        const onPendingChange = vi.fn();
        const onBeginBatchEdit = vi.fn();
        const onEndBatchEdit = vi.fn();
        const {grid, cell, header, bulkEditor, freezeThrough} = renderGrid({
            onPendingChange,
            onBeginBatchEdit,
            onEndBatchEdit,
        });
        await freezeThrough(1);
        expect(header(1).classList.contains('sticky')).toBe(true);

        fireEvent.click(cell(0, 2));
        fireEvent.click(cell(1, 2), {shiftKey: true});
        fireEvent.keyDown(grid, {key: 'X'});

        const input = bulkEditor();
        expect(input).not.toBeNull();
        fireEvent.keyDown(input!, {key: 'Enter'});
        // A commit that arrives later (a blur after the editor closed) would
        // show up here as a second batch.
        await flushFrames();

        expect(stagedWrites(onPendingChange)).toEqual([
            {pk: {id: 1}, column: 'note', value: 'X'},
            {pk: {id: 2}, column: 'note', value: 'X'},
        ]);
        expect(onBeginBatchEdit).toHaveBeenCalledTimes(1);
        expect(onEndBatchEdit).toHaveBeenCalledTimes(1);
        expect(bulkEditor()).toBeNull();
    });

    it('keeps an open typed editor through a column resize and reveals its cell afterwards', async () => {
        const onPendingChange = vi.fn();
        const {grid, cell, handle, bulkEditor, freezeThrough} = renderGrid({onPendingChange});
        await freezeThrough(1);

        fireEvent.click(cell(0, 2));
        fireEvent.click(cell(1, 2), {shiftKey: true});
        fireEvent.keyDown(grid, {key: 'X'});
        const input = bulkEditor();
        expect(input).not.toBeNull();
        expect(document.activeElement).toBe(input);
        // Let the reveals of the selection settle before the drag starts.
        await flushFrames();

        const reveal = vi.mocked(Element.prototype.scrollIntoView);
        reveal.mockClear();
        scrollToIndexMock.mockClear();

        // A drag on a frozen column: the preview re-renders the whole grid.
        fireEvent.mouseDown(handle(0), {button: 0, clientX: 200});
        fireEvent.mouseMove(window, {clientX: 260});
        await flushFrames();

        // The press takes no focus, so the editor is neither closed nor
        // committed, and nothing is scrolled while the preview is active.
        expect(bulkEditor()).not.toBeNull();
        expect(document.activeElement).toBe(bulkEditor());
        expect(onPendingChange).not.toHaveBeenCalled();
        expect(
            reveal.mock.contexts.map(
                (el) =>
                    `${(el as HTMLElement).tagName}[${(el as HTMLElement).dataset.rowIndex},${(el as HTMLElement).dataset.colIndex}]`,
            ),
        ).toEqual([]);

        fireEvent.mouseUp(window);
        await flushFrames();

        // Ending the preview keeps the editor open and scrolls its cell into
        // view; the typed anchor is not scrolled a second time.
        expect(bulkEditor()).not.toBeNull();
        expect(document.activeElement).toBe(bulkEditor());
        expect(onPendingChange).not.toHaveBeenCalled();
        expect(reveal.mock.contexts).toContain(cell(0, 2));
        expect(scrollToIndexMock).not.toHaveBeenCalled();
    });

    it('applies a typed value to a frozen column without unpinning the scroll', async () => {
        const onPendingChange = vi.fn();
        const {grid, cell, header, bulkEditor, freezeThrough} = renderGrid({onPendingChange});
        await freezeThrough(1);
        expect(header(1).classList.contains('sticky')).toBe(true);

        // The browser scrolls the container to the start when a frozen cell is
        // scrolled into view; the grid must keep the pinned axis (#1152).
        grid.scrollLeft = 30;
        vi.mocked(Element.prototype.scrollIntoView).mockImplementation(function (this: Element) {
            const parent = (this as HTMLElement).closest('div[tabindex="0"]');
            if (parent) parent.scrollLeft = 0;
        });

        fireEvent.click(cell(0, 1));
        fireEvent.click(cell(1, 1), {shiftKey: true});
        fireEvent.keyDown(grid, {key: 'X'});

        const input = bulkEditor();
        expect(input).not.toBeNull();
        await flushFrames();
        expect(grid.scrollLeft).toBe(30);

        fireEvent.keyDown(input!, {key: 'Enter'});
        await flushFrames();
        expect(stagedWrites(onPendingChange)).toEqual([
            {pk: {id: 1}, column: 'name', value: 'X'},
            {pk: {id: 2}, column: 'name', value: 'X'},
        ]);
    });

    it('applies a typed value to a column right of the frozen ones', async () => {
        const onPendingChange = vi.fn();
        const {grid, cell, header, bulkEditor, freezeThrough} = renderGrid({onPendingChange});
        await freezeThrough(1);
        expect(header(1).classList.contains('sticky')).toBe(true);
        expect(header(2).classList.contains('sticky')).toBe(false);

        fireEvent.click(cell(0, 2));
        fireEvent.click(cell(1, 2), {shiftKey: true});
        // The selection reveals of the clicks are not the typed anchor's scroll.
        scrollToIndexMock.mockClear();
        fireEvent.keyDown(grid, {key: 'X'});

        // The anchor is scrolled into view before the editor opens.
        expect(scrollToIndexMock).toHaveBeenCalledWith(0, {align: 'auto'});
        const input = bulkEditor();
        expect(input).not.toBeNull();
        fireEvent.keyDown(input!, {key: 'Enter'});
        await flushFrames();

        expect(stagedWrites(onPendingChange)).toEqual([
            {pk: {id: 1}, column: 'note', value: 'X'},
            {pk: {id: 2}, column: 'note', value: 'X'},
        ]);
    });
});
