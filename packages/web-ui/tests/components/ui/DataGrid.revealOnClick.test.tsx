import {act, fireEvent, render} from '@testing-library/react';
import type {ComponentProps} from 'react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {DataGrid} from '@/components/ui/DataGrid';
import {KeybindingsContext} from '@/contexts/KeybindingsContext';
import type {Settings} from '@/contexts/SettingsContext';

// Revealing the focused cell (#): a click may only move the grid when the cell
// is actually out of view, and can opt out entirely.
//
// Scrolling the virtualizer to a row that is already on screen looks like a
// no-op but arms @tanstack/virtual-core's scroll reconcile for five seconds.
// Engines that snap scroll offsets to device pixels then land a pixel short on
// every attempt, and the reconcile walks the grid to the top, ignoring the
// wheel. These tests pinch the virtualizer's "scroll to a row" call.

vi.mock('lucide-react', async (importOriginal) => await importOriginal());

const {scrollToIndexMock, state} = vi.hoisted(() => ({
    scrollToIndexMock: vi.fn(),
    state: {settings: {} as Partial<Settings>},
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

// JSDOM has no layout: render every row, and record scrolls to a row.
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

vi.stubGlobal(
    'ResizeObserver',
    class {
        observe() {}
        unobserve() {}
        disconnect() {}
    },
);

const ROWS = 3;
const COLUMNS = ['id', 'name'];
const DATA = Array.from({length: ROWS}, (_, index) => [index + 1, `row ${index + 1}`]);

/** Row 2 sits below (normal) or right of (transposed) the 800 x 400 viewport. */
const rowTop = (rowIndex: number) => 100 + rowIndex * 200;
const recordLeft = (rowIndex: number) => 260 + rowIndex * 350;

/**
 * Gives the grid a measured 800 x 400 viewport and places record 0 on screen,
 * record 1 near the edge and record 2 outside it.
 */
function mockLayout(transposed: boolean) {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
        this: HTMLElement,
    ) {
        if (this.matches('div[tabindex="0"]')) {
            return DOMRect.fromRect({width: 800, height: 400});
        }
        const rowIndex = Number(this.dataset.rowIndex);
        if (this.matches('tr[data-row-index]')) {
            return DOMRect.fromRect({
                x: 0,
                y: transposed ? 0 : rowTop(rowIndex),
                width: 800,
                height: 35,
            });
        }
        if (this.matches('td[data-row-index]')) {
            return DOMRect.fromRect({
                x: transposed ? recordLeft(rowIndex) : 0,
                y: transposed ? 0 : rowTop(rowIndex),
                width: 120,
                height: 35,
            });
        }
        return DOMRect.fromRect({width: 100, height: 35});
    });
}

const nextFrame = () =>
    act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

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
    return {
        ...view,
        grid: view.container.querySelector<HTMLElement>('div[tabindex="0"]')!,
        cell: (rowIndex: number, colIndex: number) =>
            view.container.querySelector<HTMLTableCellElement>(
                `td[data-row-index="${rowIndex}"][data-col-index="${colIndex}"]`,
            )!,
    };
}

let scrollIntoView: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
    scrollToIndexMock.mockClear();
    scrollIntoView = vi.spyOn(Element.prototype, 'scrollIntoView');
    scrollIntoView.mockClear();
});

afterEach(async () => {
    // Let a scheduled reveal land before the spies are torn down.
    await nextFrame();
    vi.restoreAllMocks();
});

describe('DataGrid focused-cell reveal on click', () => {
    it('does not ask the virtualizer to scroll to a cell that is already visible', async () => {
        mockLayout(false);
        const {cell} = renderGrid();

        fireEvent.click(cell(0, 1));
        await nextFrame();

        expect(scrollToIndexMock).not.toHaveBeenCalled();
        // The cell itself is still revealed (the cross axis stays cheap).
        expect(scrollIntoView.mock.contexts).toContain(cell(0, 1));
    });

    it('scrolls to a clicked cell that is out of view', async () => {
        mockLayout(false);
        const {cell} = renderGrid();

        fireEvent.click(cell(2, 1));
        await nextFrame();

        expect(scrollToIndexMock).toHaveBeenCalledWith(2, {align: 'auto'});
    });

    it('leaves the grid alone on click when the setting is off', async () => {
        mockLayout(false);
        const {cell} = renderGrid({settings: {scrollToClickedCell: false}});

        fireEvent.click(cell(2, 1));
        await nextFrame();

        expect(scrollToIndexMock).not.toHaveBeenCalled();
        expect(scrollIntoView).not.toHaveBeenCalled();
    });

    it('still reveals keyboard navigation when the setting is off', async () => {
        mockLayout(false);
        const {cell, grid} = renderGrid({settings: {scrollToClickedCell: false}});

        fireEvent.click(cell(0, 0));
        expect(scrollToIndexMock).not.toHaveBeenCalled();

        fireEvent.keyDown(grid, {key: 'ArrowDown'});
        expect(scrollToIndexMock).not.toHaveBeenCalled();
        fireEvent.keyDown(grid, {key: 'ArrowDown'});

        expect(scrollToIndexMock).toHaveBeenCalledWith(2, {align: 'auto'});
        await nextFrame();
    });

    it('measures the record axis in the transposed layout', async () => {
        mockLayout(true);
        const {cell} = renderGrid({transposed: true});

        fireEvent.click(cell(0, 1));
        expect(scrollToIndexMock).not.toHaveBeenCalled();

        fireEvent.click(cell(2, 1));
        expect(scrollToIndexMock).toHaveBeenCalledWith(2, {align: 'auto'});
        await nextFrame();
    });
});
