import {act, fireEvent, render, screen, within} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {DataGrid} from '@/components/ui/DataGrid';
import {KeybindingsContext} from '@/contexts/KeybindingsContext';

vi.mock('lucide-react', async (importOriginal) => await importOriginal());
vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => ({activeSchema: null, connections: [], getConnectionData: vi.fn()}),
}));
vi.mock('@/hooks/useAlert', () => ({useAlert: () => ({showAlert: vi.fn()})}));
vi.mock('@/hooks/useToast', () => ({useToast: () => ({showToast: vi.fn()})}));
vi.mock('@/hooks/useTabularisClient', () => ({useTabularisClient: () => ({call: vi.fn()})}));
vi.mock('@/hooks/usePlatformCapabilities', () => ({usePlatformCapabilities: () => ({})}));
vi.mock('@/hooks/useSettings', () => ({useSettings: () => ({settings: {}})}));
vi.mock('@/hooks/useRightSidebar', () => ({useRightSidebar: () => ({isOpen: false})}));
vi.mock('@tauri-apps/api/event', () => ({listen: vi.fn().mockResolvedValue(vi.fn())}));

const columns = ['id', 'status', 'note'];
const data = [[1, 'needle', 'needle']];
const selectedRows = new Set<number>();
const onSelectionChange = vi.fn();
const dateColumns = ['id', 'created', 'note'];
const dateData = [[1, '2026-12-02', 'scheduled']];
const dateMetadata = dateColumns.map((name, index) => ({
    name,
    data_type: ['INTEGER', 'DATE', 'TEXT'][index],
    is_pk: index === 0,
    is_nullable: false,
    is_auto_increment: false,
}));

function renderGrid(
    transposed: boolean,
    {hasColumns = true, withPreviousResult = false, withDateEditor = false} = {},
) {
    const currentColumns = withDateEditor ? dateColumns : columns;
    const currentData = withDateEditor ? dateData : data;
    const result = (
        loaded: boolean,
        hiddenColumns?: ReadonlySet<number>,
        isTransposed = transposed,
    ) => (
        <KeybindingsContext.Provider
            value={{
                shortcuts: [],
                matchesShortcut: (event, id) =>
                    id === 'find_in_grid' && event.ctrlKey && event.key === 'f',
                saveOverride: async () => {},
                resetOverride: async () => {},
                overrides: {},
                isMac: false,
            }}
        >
            {withPreviousResult && (
                <section aria-label="Previous result">
                    <DataGrid
                        columns={columns}
                        data={data}
                        selectedRows={selectedRows}
                        onSelectionChange={onSelectionChange}
                        readonly
                    />
                </section>
            )}
            <section aria-label="Current result">
                <DataGrid
                    columns={loaded ? currentColumns : []}
                    data={loaded ? currentData : []}
                    selectedRows={selectedRows}
                    onSelectionChange={onSelectionChange}
                    transposed={isTransposed}
                    hiddenColumns={hiddenColumns}
                    readonly={!withDateEditor}
                    tableName={withDateEditor ? 'events' : undefined}
                    pkColumns={withDateEditor ? ['id'] : undefined}
                    columnMetadata={withDateEditor ? dateMetadata : undefined}
                />
            </section>
        </KeybindingsContext.Provider>
    );
    const view = render(result(hasColumns));
    const current = screen.getByRole('region', {name: 'Current result'});
    const grid = () => current.querySelector<HTMLDivElement>('div[tabindex="0"]')!;
    const header = (index: number) =>
        current.querySelector<HTMLTableCellElement>(`th[data-col-index="${index}"]`)!;
    const cell = (index: number) =>
        current.querySelector<HTMLTableCellElement>(
            `td[data-row-index="0"][data-col-index="${index}"]`,
        )!;
    const freezeThroughSecond = async () => {
        fireEvent.contextMenu(header(1));
        fireEvent.click(
            await screen.findByText(
                transposed ? 'dataGrid.freezeThroughRow' : 'dataGrid.freezeThroughColumn',
            ),
        );
    };
    return {
        grid,
        header,
        cell,
        freezeThroughSecond,
        load: (loaded: boolean) => view.rerender(result(loaded)),
        hideColumn: (index: number) => view.rerender(result(true, new Set([index]))),
        transpose: () => view.rerender(result(true, undefined, true)),
        unmount: view.unmount,
    };
}

// JSDOM supplies no layout or ResizeObserver delivery. Provide those browser
// inputs while exercising the real grid, virtualizers and resize/find handlers.
let width: number;
let height: number;
let movingMatchRect: DOMRect | undefined;
let clipThirdCell: boolean;
const observers = new Set<LayoutObserver>();
class LayoutObserver implements ResizeObserver {
    readonly targets = new Set<Element>();
    constructor(private readonly callback: ResizeObserverCallback) {}
    observe(target: Element) {
        this.targets.add(target);
        observers.add(this);
    }
    unobserve(target: Element) {
        this.targets.delete(target);
        if (this.targets.size === 0) this.disconnect();
    }
    disconnect() {
        this.targets.clear();
        observers.delete(this);
    }
    notify(target: Element) {
        this.callback([{target} as ResizeObserverEntry], this);
    }
}

const observing = (target: Element) => [...observers].filter((o) => o.targets.has(target));
const resizeViewports = (nextWidth: number, nextHeight: number, ...grids: HTMLDivElement[]) => {
    width = nextWidth;
    height = nextHeight;
    return act(async () => {
        for (const grid of grids) {
            observing(grid).forEach((observer) => observer.notify(grid));
        }
    });
};

const nextFrame = () => act(() => new Promise<void>((done) => requestAnimationFrame(() => done())));

beforeEach(() => {
    width = 800;
    height = 400;
    movingMatchRect = undefined;
    clipThirdCell = false;
    vi.stubGlobal('ResizeObserver', LayoutObserver);
    for (const key of ['clientWidth', 'offsetWidth'] as const) {
        vi.spyOn(HTMLElement.prototype, key, 'get').mockImplementation(() => width);
    }
    for (const key of ['clientHeight', 'offsetHeight'] as const) {
        vi.spyOn(HTMLElement.prototype, key, 'get').mockImplementation(() => height);
    }
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
        this: HTMLElement,
    ) {
        if (this.matches('div[tabindex="0"]')) return DOMRect.fromRect({width, height});
        if (this.matches('td[data-row-index="0"][data-col-index="2"]')) {
            if (movingMatchRect) return movingMatchRect;
            if (clipThirdCell) {
                const offset = this.closest('div[tabindex="0"]')?.scrollLeft ?? 0;
                return DOMRect.fromRect({x: 730 - offset, y: 180, width: 100, height: 35});
            }
        }
        return DOMRect.fromRect({width: 100, height: 35});
    });
});

afterEach(() => {
    observers.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe('DataGrid frozen geometry against the mounted viewport (#1717)', () => {
    it('restores a non-frozen drag when another column is resized by keyboard', async () => {
        const {grid, header} = renderGrid(false);
        const firstHandle = within(header(0)).getByRole('separator');
        const secondHandle = within(header(1)).getByRole('separator');
        const table = grid().querySelector('table')!;
        const [, first, second] = table.querySelectorAll('col');
        expect(header(0)).not.toHaveClass('sticky');
        expect(first.style.width).toBe('100px');
        expect(second.style.width).toBe('100px');
        secondHandle.focus();
        fireEvent.mouseDown(firstHandle, {button: 0, clientX: 200});
        fireEvent.mouseMove(window, {clientX: 260});
        await nextFrame();
        expect(first.style.width).toBe('160px');
        expect(firstHandle).toHaveAttribute('aria-valuenow', '160');
        expect(table.style.width).toBe('460px');
        expect(secondHandle).toHaveFocus();

        fireEvent.keyDown(secondHandle, {key: 'ArrowRight'});
        const expectCommittedWidths = () => {
            expect(second.style.width).toBe('110px');
            expect(secondHandle).toHaveAttribute('aria-valuenow', '110');
            expect(table.style.width).toBe('410px');
            expect(first.style.width).toBe('100px');
            expect(firstHandle).toHaveAttribute('aria-valuenow', '100');
        };
        expectCommittedWidths();
        fireEvent.mouseUp(window);
        await nextFrame();
        expectCommittedWidths();
    });

    it('updates widths, both sticky edges and the divider during drag, and rolls back on Escape', async () => {
        width = 420;
        const {grid, header, cell, freezeThroughSecond} = renderGrid(false);
        await freezeThroughSecond();
        const handle = screen.getAllByRole('separator')[0];
        const table = grid().querySelector('table')!;
        const col = table.querySelectorAll('col')[1];
        grid().scrollLeft = 30;
        const expectFrame = (
            firstWidth: number,
            secondLeft: string,
            boundary: number | null,
            padding: string,
        ) => {
            expect(col.style.width).toBe(`${firstWidth}px`);
            expect(table.style.width).toBe(`${firstWidth + 300}px`);
            expect(handle).toHaveAttribute('aria-valuenow', String(firstWidth));
            expect(header(0).style.left).toBe(boundary === null ? '' : '99px');
            expect(cell(0).style.left).toBe(header(0).style.left);
            expect(header(1).style.left).toBe(secondLeft);
            expect(cell(1).style.left).toBe(secondLeft);
            expect(grid().style.scrollPaddingLeft).toBe(padding);
            for (const index of [0, 1, 2]) {
                for (const element of [header(index), cell(index)]) {
                    expect(element.classList.contains('sticky')).toBe(
                        boundary !== null && index <= boundary,
                    );
                    expect(element.classList.contains('after:border-r-2')).toBe(index === boundary);
                    expect(element.classList.contains('after:border-strong')).toBe(
                        index === boundary,
                    );
                }
            }
        };
        expectFrame(100, '199px', 1, '300px');
        fireEvent.mouseDown(handle, {button: 0, clientX: 300});
        for (const [x, firstWidth, secondLeft, boundary, padding] of [
            [360, 160, '259px', 1, '360px'],
            [420, 220, '', 0, '320px'],
            [650, 450, '', null, ''],
            [260, 60, '159px', 1, '260px'],
        ] as const) {
            fireEvent.mouseMove(window, {clientX: x});
            await nextFrame();
            expectFrame(firstWidth, secondLeft, boundary, padding);
        }
        // A pending move cannot repaint after Escape. Mouseup must not commit it.
        fireEvent.mouseMove(window, {clientX: 420});
        fireEvent.keyDown(handle, {key: 'Escape'});
        fireEvent.mouseUp(window);
        await nextFrame();
        expectFrame(100, '199px', 1, '300px');
        expect(grid().scrollLeft).toBe(30);
    });

    it.each(['mouseup', 'Escape'])(
        'reveals only the latest selection when the resize preview ends via %s',
        async (end) => {
            const {grid, header, cell, freezeThroughSecond} = renderGrid(false);
            await freezeThroughSecond();
            const handle = within(header(0)).getByRole('separator');
            clipThirdCell = true;
            fireEvent.click(cell(0));
            await nextFrame();
            grid().scrollLeft = 0;

            fireEvent.mouseDown(handle, {button: 0, clientX: 200});
            fireEvent.mouseMove(window, {clientX: 260});
            await nextFrame();
            expect(handle).toHaveAttribute('aria-valuenow', '160');

            fireEvent.keyDown(grid(), {key: 'ArrowRight'});
            fireEvent.keyDown(grid(), {key: 'ArrowRight'});
            expect(cell(2)).toHaveClass('ring-accent-primary');
            await nextFrame();
            expect(grid().scrollLeft).toBe(0);

            if (end === 'Escape') fireEvent.keyDown(window, {key: 'Escape'});
            else fireEvent.mouseUp(window);
            expect(handle).toHaveAttribute('aria-valuenow', end === 'Escape' ? '100' : '160');
            await nextFrame();
            expect(grid().scrollLeft).toBeGreaterThanOrEqual(30);
        },
    );

    it('does not reveal an unchanged selection when a resize preview ends', async () => {
        const {grid, header, cell, freezeThroughSecond} = renderGrid(false);
        await freezeThroughSecond();
        const handle = within(header(0)).getByRole('separator');
        clipThirdCell = true;
        fireEvent.click(cell(2));
        await nextFrame();
        expect(grid().scrollLeft).toBeGreaterThanOrEqual(30);
        // Let the correction confirm the cell is visible before scrolling away.
        await nextFrame();
        grid().scrollLeft = 0;

        fireEvent.mouseDown(handle, {button: 0, clientX: 200});
        fireEvent.mouseMove(window, {clientX: 260});
        await nextFrame();
        expect(handle).toHaveAttribute('aria-valuenow', '160');
        fireEvent.mouseUp(window);
        await nextFrame();
        expect(grid().scrollLeft).toBe(0);
    });

    it('drops the deferred selection reveal when Find takes focus before the preview ends', async () => {
        const {grid, header, cell, freezeThroughSecond} = renderGrid(false);
        await freezeThroughSecond();
        const handle = within(header(0)).getByRole('separator');
        clipThirdCell = true;
        fireEvent.click(cell(0));
        await nextFrame();
        grid().scrollLeft = 0;

        fireEvent.mouseDown(handle, {button: 0, clientX: 200});
        fireEvent.mouseMove(window, {clientX: 260});
        await nextFrame();
        expect(handle).toHaveAttribute('aria-valuenow', '160');
        fireEvent.keyDown(grid(), {key: 'ArrowRight'});
        fireEvent.keyDown(grid(), {key: 'ArrowRight'});
        fireEvent.keyDown(grid(), {key: 'f', ctrlKey: true});
        const input = screen.getByRole('searchbox');
        expect(input).toHaveFocus();
        fireEvent.mouseUp(window);
        await nextFrame();
        expect(grid().scrollLeft).toBe(0);
        expect(input).toHaveFocus();
    });

    it('reveals the current cell once in the transposed layout when the switch ends the preview', async () => {
        const {grid, header, cell, freezeThroughSecond, transpose} = renderGrid(false);
        await freezeThroughSecond();
        const handle = within(header(0)).getByRole('separator');
        clipThirdCell = true;
        fireEvent.click(cell(1));
        await nextFrame();
        grid().scrollLeft = 0;

        fireEvent.mouseDown(handle, {button: 0, clientX: 200});
        fireEvent.mouseMove(window, {clientX: 260});
        await nextFrame();
        expect(handle).toHaveAttribute('aria-valuenow', '160');
        fireEvent.keyDown(grid(), {key: 'ArrowRight'});
        await nextFrame();
        expect(grid().scrollLeft).toBe(0);

        const normalCell = cell(2);
        transpose();
        fireEvent.mouseUp(window);
        await nextFrame();
        expect(cell(2)).not.toBe(normalCell);
        expect(cell(2)).toHaveClass('ring-accent-primary');
        expect(grid().scrollLeft).toBeGreaterThanOrEqual(30);
    });

    it.each([false, true])(
        'observes a scrollport mounted after empty columns and replaces its observation (transposed=%s)',
        async (transposed) => {
            width = 220;
            height = 80;
            const {grid, header, cell, freezeThroughSecond, load, unmount} = renderGrid(
                transposed,
                {
                    hasColumns: false,
                },
            );
            expect(grid()).toBeNull();
            load(true);
            const first = grid();
            await freezeThroughSecond();
            const expectPrefix = (count: number, padding: string) => {
                const offset = transposed ? 'top' : 'left';
                expect(grid().style[transposed ? 'scrollPaddingTop' : 'scrollPaddingLeft']).toBe(
                    padding,
                );
                for (const index of [0, 1, 2]) {
                    const expectedOffset =
                        index >= count
                            ? ''
                            : `${transposed ? 35 * (index + 1) : 99 + 100 * index}px`;
                    expect(header(index).style[offset]).toBe(expectedOffset);
                    expect(cell(index).style[offset]).toBe(expectedOffset);
                    expect(
                        header(index).classList.contains(
                            transposed ? 'after:border-b-2' : 'after:border-r-2',
                        ),
                    ).toBe(index === count - 1);
                }
            };
            const emptyPadding = transposed ? '35px' : '';
            expectPrefix(0, emptyPadding);
            if (!transposed) expect(first.querySelectorAll('colgroup col')).toHaveLength(4);
            expect(observing(first).length).toBeGreaterThan(0);
            await resizeViewports(420, 160, first);
            expectPrefix(2, transposed ? '105px' : '300px');
            await resizeViewports(260, 110, first);
            expectPrefix(1, transposed ? '70px' : '200px');
            await resizeViewports(420, 160, first);
            expectPrefix(2, transposed ? '105px' : '300px');

            load(false);
            expect(grid()).toBeNull();
            expect(observing(first)).toHaveLength(0);
            width = 220;
            height = 80;
            load(true);
            const second = grid();
            expect(second).not.toBe(first);
            expect(observing(second).length).toBeGreaterThan(0);
            expect(observing(first)).toHaveLength(0);
            expectPrefix(0, emptyPadding);
            await resizeViewports(420, 160, second);
            expectPrefix(2, transposed ? '105px' : '300px');
            unmount();
            expect(observing(second)).toHaveLength(0);
        },
    );

    it.each([false, true])(
        'keeps Find focused on viewport resize and accepts typing and Enter across the frozen edge (transposed=%s)',
        async (transposed) => {
            const user = userEvent.setup();
            const {grid, cell, freezeThroughSecond} = renderGrid(transposed);
            await freezeThroughSecond();
            const frozen = cell(1);
            const moving = cell(2);
            expect(frozen).toHaveClass('sticky');
            expect(moving).not.toHaveClass('sticky');
            // Put the moving match under the pinned prefix while leaving its
            // other axis visible. JSDOM records scroll requests without layout.
            movingMatchRect = transposed
                ? DOMRect.fromRect({x: 300, y: 84, width: 220, height: 35})
                : DOMRect.fromRect({x: 180, y: 70, width: 100, height: 35});
            const scrollIntoView = vi.mocked(Element.prototype.scrollIntoView);
            if (!transposed) grid().scrollLeft = 400;
            await user.click(frozen);
            expect(grid()).toHaveFocus();
            await user.keyboard('{Control>}f{/Control}');
            const input = screen.getByRole('searchbox');
            expect(input).toHaveFocus();
            await resizeViewports(800, 365, grid());
            expect(input).toHaveFocus();
            await user.keyboard('needle');
            expect(input).toHaveValue('needle');
            expect(frozen).toHaveAttribute('data-find-match', 'current');
            if (!transposed) expect(grid().scrollLeft).toBe(400);
            expect(scrollIntoView.mock.contexts).not.toContain(moving);
            await user.keyboard('{Enter}');
            await nextFrame();
            expect(moving).toHaveAttribute('data-find-match', 'current');
            if (transposed) {
                expect(scrollIntoView.mock.contexts).toContain(moving);
            } else {
                expect(grid().scrollLeft).toBe(80);
            }
            expect(input).toHaveFocus();
            await user.keyboard('{Escape}');
            expect(grid()).toHaveFocus();
        },
    );

    it.each([false, true])(
        'keeps typing in Find when a sibling with an old selection resizes (transposed=%s)',
        async (transposed) => {
            const user = userEvent.setup();
            const {grid, cell, freezeThroughSecond} = renderGrid(transposed, {
                withPreviousResult: true,
            });
            const previous = screen.getByRole('region', {name: 'Previous result'});
            const previousGrid = previous.querySelector<HTMLDivElement>('div[tabindex="0"]')!;
            const previousCell = previousGrid.querySelector<HTMLTableCellElement>(
                'td[data-row-index="0"][data-col-index="0"]',
            )!;
            await freezeThroughSecond();
            expect(previousCell).not.toHaveClass('sticky');
            expect(cell(1)).toHaveClass('sticky');
            expect(cell(2)).not.toHaveClass('sticky');
            await user.click(previousCell);
            expect(previousGrid).toHaveFocus();
            await user.click(cell(1));
            expect(grid()).toHaveFocus();
            await user.keyboard('{Control>}f{/Control}');
            const input = screen.getByRole('searchbox');
            expect(input).toHaveFocus();
            await user.keyboard('nee');
            expect(input).toHaveValue('nee');
            expect(cell(1)).toHaveAttribute('data-find-match', 'current');

            const previousFocus = vi.spyOn(previousGrid, 'focus');
            const currentFocus = vi.spyOn(grid(), 'focus');
            await resizeViewports(760, 400, previousGrid, grid());
            await nextFrame();
            await user.keyboard('dle');
            expect(input).toHaveValue('needle');
            expect(input).toHaveFocus();
            await user.keyboard('{Enter}');
            await nextFrame();
            expect(cell(2)).toHaveAttribute('data-find-match', 'current');
            expect(input).toHaveFocus();
            expect(previousFocus).not.toHaveBeenCalled();
            expect(currentFocus).not.toHaveBeenCalled();
        },
    );

    it.each([false, true])(
        'keeps the DATE month focused during viewport resize (transposed=%s)',
        async (transposed) => {
            const user = userEvent.setup();
            const {grid, cell, freezeThroughSecond} = renderGrid(transposed, {
                withDateEditor: true,
            });
            await freezeThroughSecond();
            const dateCell = cell(1);
            expect(dateCell).toHaveClass('sticky');
            await user.dblClick(dateCell);
            const year = within(dateCell).getByRole('spinbutton');
            expect(year).toHaveValue(2026);
            expect(year).toHaveFocus();
            const [, month] = within(dateCell).getAllByRole('button', {expanded: false});
            expect(month).toHaveTextContent(/dec/i);
            act(() => month.focus());
            await nextFrame();
            expect(month).toHaveFocus();

            await resizeViewports(800, 400, grid());
            await nextFrame();
            expect(month, 'same-size observer notification').toHaveFocus();
            await resizeViewports(760, 400, grid());
            await nextFrame();
            expect(document.activeElement).toBe(month);

            vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
            await user.keyboard('{Tab}');
            const noteCell = cell(2);
            const note = await within(noteCell).findByRole('textbox');
            expect(note).toHaveValue('scheduled');
            expect(note).toHaveFocus();

            const reveal = vi.mocked(Element.prototype.scrollIntoView);
            reveal.mockClear();
            await resizeViewports(720, 400, grid());
            await nextFrame();
            expect(reveal.mock.contexts).toContain(noteCell);
            expect(note).toHaveFocus();
        },
    );

    it('does not reveal an unchanged selection or take focus from another control on viewport resize', async () => {
        const user = userEvent.setup();
        const {grid, cell, freezeThroughSecond} = renderGrid(false);
        await freezeThroughSecond();
        render(<input aria-label="Query name" />);
        const input = screen.getByRole('textbox', {name: 'Query name'});
        const selected = cell(2);
        await user.click(selected);
        expect(grid()).toHaveFocus();
        await user.click(input);
        await nextFrame();
        expect(input).toHaveFocus();
        const reveal = vi.mocked(Element.prototype.scrollIntoView);
        reveal.mockClear();
        await resizeViewports(760, 400, grid());
        await nextFrame();
        expect(reveal.mock.contexts).not.toContain(selected);
        expect(input).toHaveFocus();
    });

    it.each(['dialog', 'search'])(
        'keeps focus within an external %s when hiding a field moves the selection',
        async (role) => {
            const user = userEvent.setup();
            const {grid, cell, hideColumn} = renderGrid(false);
            await user.click(cell(2));
            expect(grid()).toHaveFocus();
            render(
                <div role={role} aria-label="External controls">
                    <input aria-label="Filter" />
                </div>,
            );
            const input = screen.getByRole('textbox', {name: 'Filter'});
            await user.click(input);
            hideColumn(2);
            expect(cell(1)).toHaveClass('ring-accent-primary');
            expect(input).toHaveFocus();
        },
    );

    it('returns keyboard focus to the grid when Find closes on the already selected cell', async () => {
        const user = userEvent.setup();
        const {grid, cell} = renderGrid(false);
        await user.click(cell(1));
        await user.keyboard('{Control>}f{/Control}');
        const input = screen.getByRole('searchbox');
        expect(input).toHaveFocus();
        await user.keyboard('needle');
        expect(cell(1)).toHaveAttribute('data-find-match', 'current');
        await user.keyboard('{Escape}');
        expect(grid()).toHaveFocus();
        await user.keyboard('{ArrowRight}');
        expect(cell(2)).toHaveClass('ring-accent-primary');
    });
});
