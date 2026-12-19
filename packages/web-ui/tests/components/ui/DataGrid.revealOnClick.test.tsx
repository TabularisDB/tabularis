import {act, fireEvent, render} from '@testing-library/react';
import type {ComponentProps} from 'react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {DataGrid} from '@/components/ui/DataGrid';
import {KeybindingsContext} from '@/contexts/KeybindingsContext';
import type {Settings} from '@/contexts/SettingsContext';

// Revealing the focused cell: a click may only move the grid when the cell is
// actually out of view, can opt out entirely, and must land the cell inside the
// scrollport even when the engine snaps scroll offsets to device pixels.
//
// The virtualizer's own model is not used to scroll a mounted row: with the
// sticky header left out of it, a clipped row can look visible, and
// `scrollToIndex` to a row that "is already there" arms
// @tanstack/virtual-core's reconcile loop for five seconds. At a fractional
// device scale that loop walks the grid to the top, ignoring the wheel.

vi.mock('lucide-react', async (importOriginal) => await importOriginal());

const {scrollToIndexMock, state} = vi.hoisted(() => ({
    scrollToIndexMock: vi.fn(),
    state: {settings: {} as Partial<Settings>, virtualRows: null as number | null},
}));

vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => ({activeSchema: null, connections: [], getConnectionData: vi.fn()}),
}));
vi.mock('@/hooks/useAlert', () => ({useAlert: () => ({showAlert: vi.fn()})}));
vi.mock('@/hooks/useToast', () => ({useToast: () => ({showToast: vi.fn()})}));
vi.mock('@/hooks/useTabularisClient', () => ({useTabularisClient: () => ({call: vi.fn()})}));
vi.mock('@/hooks/usePlatformCapabilities', () => ({usePlatformCapabilities: () => ({})}));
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
vi.mock('@/platform/secondaryWindowSessions', () => ({
    getJsonViewerSessionHost: () => ({open: vi.fn()}),
}));
vi.mock('@tauri-apps/api/event', () => ({listen: vi.fn().mockResolvedValue(vi.fn())}));
vi.mock('@/hooks/useSettings', () => ({useSettings: () => ({settings: state.settings})}));
vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string) => key,
        i18n: {language: 'en'},
    }),
    initReactI18next: {type: '3rdParty', init: vi.fn()},
}));

// JSDOM has no layout: render every row (or a subset of them), and record
// scrolls to a row.
vi.mock('@tanstack/react-virtual', () => ({
    useVirtualizer: ({count}: {count: number}) => {
        const rendered = Math.min(count, state.virtualRows ?? count);
        const items = Array.from({length: rendered}, (_, index) => ({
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

const ROWS = 16;
const COLUMNS = ['id', 'name'];
const DATA = Array.from({length: ROWS}, (_, index) => [index + 1, `row ${index + 1}`]);

const VIEW = {width: 800, height: 400};
/** Sticky header row height. */
const HEADER = 33;
const ROW = 35;
/** Transposed layout: pinned field-label column and record width. */
const LABEL = 220;
const RECORD = 150;
/** WebKitGTK at a 0.9 device scale snaps offsets to whole device pixels. */
const DEVICE_PIXEL = 1 / 0.9;

let scrollTop = 0;
let scrollLeft = 0;
const snap = (value: number) => Math.floor(value / DEVICE_PIXEL + 1e-9) * DEVICE_PIXEL;

const rowTop = (rowIndex: number) => HEADER + rowIndex * ROW - scrollTop;
const recordLeft = (rowIndex: number) => LABEL + rowIndex * RECORD - scrollLeft;

/** Gives the grid a measured 800 x 400 viewport whose rows follow the scroll. */
function mockLayout(transposed: boolean) {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(VIEW.width);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(VIEW.height);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
        this: HTMLElement,
    ) {
        if (this.matches('div[tabindex="0"]')) {
            return DOMRect.fromRect({width: VIEW.width, height: VIEW.height});
        }
        if (this.matches('thead')) {
            return DOMRect.fromRect({width: VIEW.width, height: HEADER});
        }
        const rowIndex = Number(this.dataset.rowIndex);
        if (this.matches('tr[data-row-index]')) {
            return DOMRect.fromRect({
                x: 0,
                y: transposed ? HEADER : rowTop(rowIndex),
                width: VIEW.width,
                height: ROW,
            });
        }
        if (this.matches('td[data-row-index]')) {
            return DOMRect.fromRect({
                x: transposed ? recordLeft(rowIndex) : 0,
                y: transposed ? HEADER + Number(this.dataset.colIndex) * ROW : rowTop(rowIndex),
                width: transposed ? RECORD : 120,
                height: ROW,
            });
        }
        return DOMRect.fromRect({width: 100, height: ROW});
    });
}

/** Models a scrolling element whose offsets snap to the device pixel grid. */
function installScrollPosition(grid: HTMLElement) {
    Object.defineProperty(grid, 'scrollTop', {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
            scrollTop = snap(value);
        },
    });
    Object.defineProperty(grid, 'scrollLeft', {
        configurable: true,
        get: () => scrollLeft,
        set: (value: number) => {
            scrollLeft = snap(value);
        },
    });
    Object.defineProperty(grid, 'scrollBy', {
        configurable: true,
        value: (options: ScrollToOptions) => {
            // WebKitGTK can round even the untouched axis down.
            scrollLeft = snap(scrollLeft + (options.left ?? 0) - 0.1);
            scrollTop = snap(scrollTop + (options.top ?? 0) - 0.1);
        },
    });
}

const nextFrame = () =>
    act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
/** Allow for virtualized mounts and check that scrolling stays settled. */
const settle = async () => {
    for (let frame = 0; frame < 5; frame++) await nextFrame();
};

function renderGrid({
    transposed = false,
    settings = {},
}: {transposed?: boolean; settings?: Partial<Settings>} = {}) {
    state.settings = settings;
    const props: ComponentProps<typeof DataGrid> = {
        columns: COLUMNS,
        data: DATA,
        selectedRows: new Set<number>(),
        onSelectionChange: vi.fn(),
        readonly: true,
        transposed,
    };
    const view = render(
        <KeybindingsContext.Provider
            value={{
                shortcuts: [],
                matchesShortcut: () => false,
                saveOverride: async () => {},
                resetOverride: async () => {},
                overrides: {},
                isMac: false,
            }}
        >
            <DataGrid {...props} />
        </KeybindingsContext.Provider>,
    );
    const grid = view.container.querySelector<HTMLElement>('div[tabindex="0"]')!;
    // JSDOM reports no cascade; mark the header sticky as the grid renders it.
    const header = view.container.querySelector<HTMLElement>('thead')!;
    header.style.position = 'sticky';
    installScrollPosition(grid);
    return {
        ...view,
        grid,
        cell: (rowIndex: number, colIndex: number) =>
            view.container.querySelector<HTMLTableCellElement>(
                `td[data-row-index="${rowIndex}"][data-col-index="${colIndex}"]`,
            )!,
    };
}

const cellRect = (cell: HTMLElement) => cell.getBoundingClientRect();

let scrollIntoView: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
    scrollTop = 0;
    scrollLeft = 0;
    scrollToIndexMock.mockClear();
    state.virtualRows = null;
    scrollIntoView = vi.spyOn(Element.prototype, 'scrollIntoView');
    scrollIntoView.mockClear();
});

afterEach(async () => {
    // Let a scheduled reveal land before the spies are torn down.
    await nextFrame();
    vi.restoreAllMocks();
});

describe('DataGrid focused-cell reveal on click', () => {
    it('brings a partly visible row fully into view despite device-pixel snapping', async () => {
        scrollTop = 100;
        mockLayout(false);
        const {cell} = renderGrid();

        // Row 13 spans 388..423 in the viewport: 23 px clipped at the bottom.
        expect(cellRect(cell(13, 0)).bottom).toBeGreaterThan(VIEW.height);
        fireEvent.click(cell(13, 0));
        await settle();

        expect(scrollTop).toBeGreaterThan(100);
        // The reveal asks for one pixel more than the gap, so the row lands inside.
        expect(cellRect(cell(13, 0)).bottom).toBeLessThanOrEqual(VIEW.height);
        // A mounted row is revealed without arming the virtualizer's reconcile.
        expect(scrollToIndexMock).not.toHaveBeenCalled();
    });

    it('reveals the focused cell again after scrolling it partly out of view', async () => {
        scrollTop = 140;
        mockLayout(false);
        const {cell} = renderGrid();
        fireEvent.click(cell(13, 0));
        await settle();
        scrollTop = 100;
        fireEvent.click(cell(13, 0));
        await settle();
        expect(cellRect(cell(13, 0)).bottom).toBeLessThanOrEqual(VIEW.height);
    });

    it('counts the scrollport border when a row ends exactly at the client edge', async () => {
        mockLayout(false);
        const {grid, cell} = renderGrid();
        Object.defineProperty(grid, 'clientTop', {value: 1});
        scrollTop = HEADER + 14 * ROW - VIEW.height - 1;
        const initial = scrollTop;
        fireEvent.click(cell(13, 0));
        await settle();
        expect(scrollTop).toBe(initial);
    });

    it.each([false, true])(
        'preserves the frozen axis while correcting clipping (transposed: %s)',
        async (transposed) => {
            mockLayout(transposed);
            const {container, cell, getByText} = renderGrid({transposed});
            fireEvent.contextMenu(container.querySelector('th[data-col-index="0"]')!);
            fireEvent.click(
                getByText(
                    transposed ? 'dataGrid.freezeThroughRow' : 'dataGrid.freezeThroughColumn',
                ),
            );
            scrollTop = 100;
            scrollLeft = 100;
            const target = cell(transposed ? 4 : 13, 0);
            expect(target).toHaveClass('sticky');
            fireEvent.click(target);
            await settle();
            if (transposed) {
                expect(scrollTop).toBe(100);
                expect(cellRect(target).right).toBeLessThanOrEqual(VIEW.width);
            } else {
                expect(scrollLeft).toBe(100);
                expect(cellRect(target).bottom).toBeLessThanOrEqual(VIEW.height);
            }
        },
    );

    it('reveals a row hidden behind the sticky header', async () => {
        scrollTop = 80;
        mockLayout(false);
        const {cell} = renderGrid();

        // Row 2 starts at 23, above the header's bottom edge at 33.
        expect(cellRect(cell(2, 0)).top).toBeLessThan(HEADER);
        fireEvent.click(cell(2, 0));
        await settle();

        expect(cellRect(cell(2, 0)).top).toBeGreaterThanOrEqual(HEADER);
    });

    it.each([false, true])(
        'aligns both edges when the cell fills the available axis (transposed: %s)',
        async (transposed) => {
            mockLayout(transposed);
            const {grid, cell} = renderGrid({transposed});
            const target = cell(transposed ? 4 : 12, 0);
            // At 100% scale a spare pixel cannot disappear into device rounding.
            Object.defineProperty(grid, transposed ? 'scrollLeft' : 'scrollTop', {
                get: () => (transposed ? scrollLeft : scrollTop),
                set: (value: number) => {
                    if (transposed) scrollLeft = value;
                    else scrollTop = value;
                },
            });
            if (transposed) {
                Object.defineProperty(grid, 'clientWidth', {value: LABEL + RECORD});
                scrollLeft = 4 * RECORD - 20;
            } else {
                Object.defineProperty(grid, 'clientHeight', {value: HEADER + ROW});
                scrollTop = 12 * ROW - 20;
            }
            fireEvent.click(target);
            await settle();

            const rect = cellRect(target);
            if (transposed) {
                expect(rect.left).toBeCloseTo(LABEL);
                expect(rect.right).toBeCloseTo(grid.clientWidth);
            } else {
                expect(rect.top).toBeCloseTo(HEADER);
                expect(rect.bottom).toBeCloseTo(grid.clientHeight);
            }
        },
    );

    it('does not undo a wheel scroll after the initial reveal', async () => {
        mockLayout(false);
        scrollTop = 100;
        const {grid, cell} = renderGrid();
        fireEvent.click(cell(13, 0));
        await nextFrame();
        expect(scrollTop).toBeGreaterThan(100);

        fireEvent.wheel(grid, {deltaY: -30});
        scrollTop = 90;
        fireEvent.scroll(grid);
        await settle();
        expect(scrollTop).toBe(90);
    });

    it('leaves a fully visible cell alone', async () => {
        scrollTop = 100;
        mockLayout(false);
        const {cell} = renderGrid();

        fireEvent.click(cell(5, 1));
        await settle();

        expect(scrollTop).toBe(100);
        expect(scrollToIndexMock).not.toHaveBeenCalled();
        expect(scrollIntoView).not.toHaveBeenCalled();
    });

    it('leaves the grid alone on click when the setting is off', async () => {
        scrollTop = 100;
        mockLayout(false);
        const {cell} = renderGrid({settings: {scrollToClickedCell: false}});

        fireEvent.click(cell(13, 1));
        await settle();

        expect(scrollTop).toBe(100);
        expect(scrollToIndexMock).not.toHaveBeenCalled();
        expect(scrollIntoView).not.toHaveBeenCalled();
    });

    it('still reveals keyboard navigation when the setting is off', async () => {
        scrollTop = 100;
        mockLayout(false);
        const {cell, grid} = renderGrid({settings: {scrollToClickedCell: false}});

        fireEvent.click(cell(12, 0));
        await settle();
        expect(scrollTop).toBe(100);

        fireEvent.keyDown(grid, {key: 'ArrowDown'});
        await settle();

        expect(scrollTop).toBeGreaterThan(100);
        expect(cellRect(cell(13, 0)).bottom).toBeLessThanOrEqual(VIEW.height);
    });

    it('measures the record axis in the transposed layout', async () => {
        mockLayout(true);
        const {cell} = renderGrid({transposed: true});

        // Record 4 spans 820..970 in the viewport: clipped at the right edge.
        expect(cellRect(cell(4, 0)).right).toBeGreaterThan(VIEW.width);
        fireEvent.click(cell(4, 0));
        await settle();

        expect(scrollLeft).toBeGreaterThan(0);
        expect(cellRect(cell(4, 0)).right).toBeLessThanOrEqual(VIEW.width);
        expect(scrollToIndexMock).not.toHaveBeenCalled();
    });

    it('asks the virtualizer only for a row outside its rendered window', async () => {
        state.virtualRows = 3;
        mockLayout(false);
        const {cell, grid} = renderGrid();

        fireEvent.click(cell(0, 0));
        fireEvent.keyDown(grid, {key: 'ArrowDown'});
        fireEvent.keyDown(grid, {key: 'ArrowDown'});
        fireEvent.keyDown(grid, {key: 'ArrowDown'});

        expect(scrollToIndexMock).toHaveBeenCalledWith(3, {align: 'auto'});
    });
});
