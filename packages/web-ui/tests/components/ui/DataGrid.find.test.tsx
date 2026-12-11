import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import {chooseOption} from '../../support/select';
import {invoke} from '@tauri-apps/api/core';
import {useRef, useState, type ComponentProps, type ComponentType} from 'react';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {DataGrid} from '@/components/ui/DataGrid';
import {KeybindingsContext} from '@/contexts/KeybindingsContext';
import {buildPkMap, serializePkKey, USE_DEFAULT_SENTINEL} from '@/utils/dataGrid';
import en from '@/i18n/locales/en.json';
import {recordGridEdit, undoGridEdit, type PendingChangesMap} from '@/utils/gridUndo';
import {resolveRowIdentity} from '@/utils/rowIdentity';

// Find in results (#1298), end to end through the grid. The grid's own
// behaviour is covered in DataGrid.test.tsx; these tests share its mocks.

vi.mock('lucide-react', async (importOriginal) => await importOriginal());

const {clientCall, scrollToIndexMock} = vi.hoisted(() => ({
    clientCall: vi.fn(),
    scrollToIndexMock: vi.fn(),
}));

vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => ({
        activeSchema: null,
        connections: [{id: 'protected', params: {read_only: true}}],
        getConnectionData: vi.fn(),
    }),
}));
vi.mock('@/hooks/useAlert', () => ({useAlert: () => ({showAlert: vi.fn()})}));
vi.mock('@/hooks/useTabularisClient', () => ({useTabularisClient: () => ({call: clientCall})}));
vi.mock('@/hooks/usePlatformCapabilities', () => ({usePlatformCapabilities: () => ({})}));
vi.mock('@/platform/secondaryWindowSessions', () => ({
    getJsonViewerSessionHost: () => ({open: vi.fn()}),
}));
vi.mock('@/hooks/useToast', () => ({useToast: () => ({showToast: vi.fn()})}));
vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string, options?: Record<string, unknown>) => {
            if (key === 'dataGrid.find.position') return `${options?.current} of ${options?.total}`;
            if (key === 'dataGrid.find.replaceSummary') {
                return en.dataGrid.find.replaceSummary
                    .replace('{{replaced}}', String(options?.replaced))
                    .replace('{{skipped}}', String(options?.skipped));
            }
            return key;
        },
        i18n: {language: 'en', changeLanguage: vi.fn()},
    }),
    initReactI18next: {type: '3rdParty', init: vi.fn()},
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

afterEach(() => {
    clientCall.mockClear();
    scrollToIndexMock.mockClear();
    vi.mocked(invoke).mockClear();
});

const ORDERS = [
    [1, 'REFUND requested', 'alice@example.com'],
    [2, 'paid', 'refund@example.com'],
    [3, 'refund', null],
    [4, 'Refunded', 'carol@example.com'],
];

function renderFindGrid(
    props: Partial<ComponentProps<typeof DataGrid>> = {},
    Grid: ComponentType<ComponentProps<typeof DataGrid>> = DataGrid,
) {
    const view = render(
        <KeybindingsContext.Provider
            value={{
                shortcuts: [],
                matchesShortcut: (event, id) =>
                    id === 'find_in_grid' &&
                    event.ctrlKey &&
                    !event.shiftKey &&
                    event.key.toLowerCase() === 'f',
                saveOverride: async () => {},
                resetOverride: async () => {},
                overrides: {},
                isMac: false,
            }}
        >
            <Grid
                columns={['id', 'status', 'email']}
                data={ORDERS}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                readonly
                {...props}
            />
        </KeybindingsContext.Provider>,
    );
    const grid = view.container.querySelector<HTMLElement>('div[tabindex="0"]')!;
    const cell = (rowIndex: number, colIndex: number) =>
        view.container.querySelector<HTMLElement>(
            `td[data-row-index="${rowIndex}"][data-col-index="${colIndex}"]`,
        )!;
    const findState = () =>
        Array.from(view.container.querySelectorAll<HTMLElement>('td[data-find-match]')).map(
            (td) =>
                `${td.closest('tr')!.dataset.rowIndex}:${td.dataset.colIndex}:${td.dataset.findMatch}`,
        );
    const openFind = () => {
        fireEvent.keyDown(grid, {key: 'f', ctrlKey: true});
        return screen.getByRole('searchbox', {name: 'dataGrid.find.label'});
    };
    const search = (query: string) => fireEvent.change(openFind(), {target: {value: query}});
    return {...view, grid, cell, findState, openFind, search};
}

describe('DataGrid find in results (#1298)', () => {
    it('opens with Ctrl+F from the grid, with focus in the search field', () => {
        const {openFind} = renderFindGrid();
        expect(screen.queryByRole('search')).not.toBeInTheDocument();
        expect(openFind()).toHaveFocus();
        expect(screen.getByRole('search', {name: 'dataGrid.find.label'})).toBeInTheDocument();
    });

    it('highlights the matching cells and marks the first as current', () => {
        const {search, findState} = renderFindGrid();
        search('refund');
        expect(findState()).toEqual(['0:1:current', '2:1:match', '3:1:match']);
        expect(screen.getByText('1 of 3')).toBeInTheDocument();
    });

    it('updates the count while typing', () => {
        const {search, findState} = renderFindGrid();
        search('r');
        expect(screen.getByText('1 of 3')).toBeInTheDocument();
        search('refunded');
        expect(findState()).toEqual(['3:1:current']);
        expect(screen.getByText('1 of 1')).toBeInTheDocument();
    });

    it('moves with Enter and Shift+Enter and wraps around', () => {
        const {search, findState} = renderFindGrid();
        search('refund');
        const field = screen.getByRole('searchbox');

        fireEvent.keyDown(field, {key: 'Enter'});
        expect(findState()).toContain('2:1:current');
        expect(screen.getByText('2 of 3')).toBeInTheDocument();
        fireEvent.keyDown(field, {key: 'Enter'});
        fireEvent.keyDown(field, {key: 'Enter'});
        expect(findState()).toContain('0:1:current');
        fireEvent.keyDown(field, {key: 'Enter', shiftKey: true});
        expect(findState()).toContain('3:1:current');
        expect(screen.getByText('3 of 3')).toBeInTheDocument();
    });

    it('moves with the arrow buttons', () => {
        const {search, findState} = renderFindGrid();
        search('refund');
        fireEvent.click(screen.getByRole('button', {name: 'dataGrid.find.previous'}));
        expect(findState()).toContain('3:1:current');
        fireEvent.click(screen.getByRole('button', {name: 'dataGrid.find.next'}));
        expect(findState()).toContain('0:1:current');
    });

    it('starts from the focused cell', () => {
        const {cell, search, findState} = renderFindGrid();
        fireEvent.click(cell(1, 0));
        search('refund');
        expect(findState()).toEqual(['0:1:match', '2:1:current', '3:1:match']);
    });

    it.each([false, true])(
        'keeps a scrolled viewport on freeze and unfreeze until the selection moves (transposed=%s)',
        async (transposed) => {
            const {container, grid, cell} = renderFindGrid({transposed});
            const header = container.querySelector('th[data-col-index="1"]')!;
            const recordAxis = transposed ? 'scrollLeft' : 'scrollTop';
            const fieldAxis = transposed ? 'scrollTop' : 'scrollLeft';
            const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
            const scrollIntoView = vi.spyOn(Element.prototype, 'scrollIntoView');
            try {
                fireEvent.click(cell(0, 0));
                await nextFrame();
                // A mounted row is revealed without asking the virtualizer to
                // scroll: scrollToIndex to an in-view row arms its reconcile.
                expect(scrollToIndexMock).not.toHaveBeenCalled();
                expect(scrollIntoView.mock.contexts).toContain(cell(0, 0));
                scrollToIndexMock.mockClear();
                scrollIntoView.mockClear();
                grid[recordAxis] = 17_500;
                grid[fieldAxis] = 200;

                fireEvent.contextMenu(header);
                fireEvent.click(
                    screen.getByText(
                        transposed ? 'dataGrid.freezeThroughRow' : 'dataGrid.freezeThroughColumn',
                    ),
                );
                expect(cell(0, 1)).toHaveClass('sticky');
                await nextFrame();
                expect(scrollToIndexMock).not.toHaveBeenCalled();
                expect(grid[recordAxis]).toBe(17_500);

                // Model scrollIntoView perturbing the pinned axis. Navigation to
                // the newly frozen cell must reveal its record but preserve that axis.
                scrollIntoView.mockClear();
                scrollIntoView.mockImplementation(function (this: Element) {
                    if (this === cell(0, 1)) grid[fieldAxis] = 0;
                });
                expect(grid[fieldAxis], 'before navigation').toBe(200);
                fireEvent.keyDown(grid, {key: transposed ? 'ArrowDown' : 'ArrowRight'});
                expect(cell(0, 1)).toHaveClass('sticky');
                await nextFrame();
                expect(scrollToIndexMock).not.toHaveBeenCalled();
                expect(scrollIntoView.mock.contexts).toContain(cell(0, 1));
                expect(grid[fieldAxis]).toBe(200);

                scrollToIndexMock.mockClear();
                fireEvent.contextMenu(header);
                fireEvent.click(
                    screen.getByText(
                        transposed ? 'dataGrid.unfreezeRows' : 'dataGrid.unfreezeColumns',
                    ),
                );
                expect(cell(0, 1)).not.toHaveClass('sticky');
                await nextFrame();
                expect(scrollToIndexMock).not.toHaveBeenCalled();
                expect(grid[recordAxis]).toBe(17_500);

                scrollIntoView.mockClear();
                scrollIntoView.mockImplementation(function (this: Element) {
                    if (this === cell(0, 0)) grid[fieldAxis] = 0;
                });
                fireEvent.keyDown(grid, {key: transposed ? 'ArrowUp' : 'ArrowLeft'});
                await nextFrame();
                expect(scrollToIndexMock).not.toHaveBeenCalled();
                expect(scrollIntoView.mock.contexts).toContain(cell(0, 0));
                expect(grid[fieldAxis]).toBe(0);
            } finally {
                scrollIntoView.mockRestore();
            }
        },
    );

    it.each([false, true])(
        'reveals a match behind the frozen prefix (transposed=%s)',
        async (transposed) => {
            const {container, grid, search} = renderFindGrid({
                transposed,
                columns: ['id', 'status', 'note'],
                data: [[1, 'needle', 'needle']],
            });
            fireEvent.contextMenu(container.querySelector('th[data-col-index="1"]')!);
            fireEvent.click(
                screen.getByText(
                    transposed ? 'dataGrid.freezeThroughRow' : 'dataGrid.freezeThroughColumn',
                ),
            );
            Object.defineProperties(grid, {
                clientWidth: {value: 800},
                clientHeight: {value: 400},
            });
            vi.spyOn(grid, 'getBoundingClientRect').mockReturnValue(
                DOMRect.fromRect({width: 800, height: 400}),
            );
            const frozen = container.querySelector('td[data-row-index="0"][data-col-index="1"]')!;
            const moving = container.querySelector('td[data-row-index="0"][data-col-index="2"]')!;
            vi.spyOn(frozen, 'getBoundingClientRect').mockReturnValue(
                DOMRect.fromRect(
                    transposed
                        ? {x: 400, y: 38, width: 220, height: 30}
                        : {x: 60, y: 70, width: 60, height: 35},
                ),
            );
            vi.spyOn(moving, 'getBoundingClientRect').mockReturnValue(
                DOMRect.fromRect(
                    transposed
                        ? {x: 400, y: 74, width: 220, height: 35}
                        : {x: 110, y: 50, width: 100, height: 35},
                ),
            );
            const scrollIntoView = vi.spyOn(Element.prototype, 'scrollIntoView');
            grid.scrollLeft = 500;
            try {
                search('needle');
                await new Promise((resolve) => requestAnimationFrame(resolve));
                expect(frozen).toHaveAttribute('data-find-match', 'current');
                expect(grid.scrollLeft).toBe(500);
                expect(scrollIntoView.mock.contexts).not.toContain(frozen);
                fireEvent.keyDown(screen.getByRole('searchbox'), {key: 'Enter'});
                expect(moving).toHaveAttribute('data-find-match', 'current');
                if (transposed) {
                    expect(scrollIntoView.mock.contexts).toContain(moving);
                } else {
                    // Center x=160 in the pane between the prefix (146px) and the right edge (800px).
                    await waitFor(() => expect(grid.scrollLeft).toBe(187));
                }
            } finally {
                scrollIntoView.mockRestore();
            }
        },
    );

    describe('transposed (#561)', () => {
        const transposedState = (container: HTMLElement) =>
            Array.from(container.querySelectorAll<HTMLElement>('td[data-find-match]')).map(
                (td) => `${td.dataset.rowIndex}:${td.dataset.colIndex}:${td.dataset.findMatch}`,
            );

        it('highlights the matching cells', () => {
            const {container, search} = renderFindGrid({transposed: true});
            search('refund');
            expect(transposedState(container).sort()).toEqual([
                '0:1:current',
                '2:1:match',
                '3:1:match',
            ]);
        });

        // JSDOM has no layout: give the grid an 800x400 view, under a 35px
        // sticky record header and beside 220px field labels, and the next
        // match (record 2, field 1) a 220x35 box at `matchRect`.
        const moveToMatchAt = async (
            matchRect: {left: number; top: number},
            {freezeFirstField = false} = {},
        ) => {
            const scrollIntoView = vi
                .spyOn(Element.prototype, 'scrollIntoView')
                .mockImplementation(() => {});
            const {container, grid, search} = renderFindGrid({transposed: true});
            if (freezeFirstField) {
                fireEvent.contextMenu(
                    container.querySelector('th[scope="row"][data-col-index="0"]')!,
                );
                fireEvent.click(await screen.findByText('dataGrid.freezeThroughRow'));
            }
            Object.defineProperty(grid, 'clientWidth', {configurable: true, value: 800});
            Object.defineProperty(grid, 'clientHeight', {configurable: true, value: 400});
            const match = container.querySelector<HTMLElement>(
                'td[data-row-index="2"][data-col-index="1"]',
            )!;
            const {left, top} = matchRect;
            vi.spyOn(match, 'getBoundingClientRect').mockReturnValue(
                DOMRect.fromRect({x: left, y: top, width: 220, height: 35}),
            );
            vi.spyOn(grid, 'getBoundingClientRect').mockReturnValue(
                DOMRect.fromRect({x: 0, y: 0, width: 800, height: 400}),
            );
            search('refund');
            scrollToIndexMock.mockClear();
            scrollIntoView.mockClear();
            fireEvent.keyDown(screen.getByRole('searchbox'), {key: 'Enter'});
            return {match, scrollIntoView};
        };

        afterEach(() => vi.restoreAllMocks());

        it('does not scroll when the match is fully visible', async () => {
            const {scrollIntoView} = await moveToMatchAt({left: 400, top: 100});

            await new Promise((resolve) => requestAnimationFrame(resolve));
            expect(scrollToIndexMock).not.toHaveBeenCalled();
            expect(scrollIntoView).not.toHaveBeenCalled();
        });

        it.each([
            ['beyond the right edge', {left: 700, top: 100}],
            ['under the sticky field labels', {left: 100, top: 100}],
        ])(
            "centers the match's record, then scrolls its cell into view, when it is %s",
            async (_, matchRect) => {
                const {match, scrollIntoView} = await moveToMatchAt(matchRect);

                expect(scrollToIndexMock).toHaveBeenCalledWith(2, {align: 'center'});
                await waitFor(() => expect(scrollIntoView.mock.contexts).toContain(match));
            },
        );

        it.each([
            ['below the view', {left: 400, top: 380}],
            ['under the sticky record header', {left: 400, top: 10}],
        ])(
            'scrolls only the field into view when the record is visible and the match is %s',
            async (_, matchRect) => {
                const {match, scrollIntoView} = await moveToMatchAt(matchRect);

                expect(scrollToIndexMock).not.toHaveBeenCalled();
                expect(scrollIntoView.mock.contexts).toEqual([match]);
            },
        );

        it('keeps the match clear of a frozen first field', async () => {
            // Visible below the record header, but under the frozen row (35-70px).
            const {match, scrollIntoView} = await moveToMatchAt(
                {left: 400, top: 50},
                {freezeFirstField: true},
            );

            expect(scrollToIndexMock).not.toHaveBeenCalled();
            expect(scrollIntoView.mock.contexts).toEqual([match]);
        });
    });

    it('matches case-sensitively when asked', () => {
        const {search, findState} = renderFindGrid();
        search('Refund');
        fireEvent.click(screen.getByRole('button', {name: 'dataGrid.find.matchCase'}));
        expect(findState()).toEqual(['3:1:current']);
    });

    it('does not match masked cells until they are revealed', () => {
        const {container, search, findState} = renderFindGrid();
        search('example');
        expect(findState()).toEqual([]);
        expect(screen.getAllByText('dataGrid.find.noResults').length).toBeGreaterThan(0);

        fireEvent.click(container.querySelector('button[title="dataGrid.revealColumn"]')!);
        expect(findState()).toEqual(['0:2:current', '1:2:match', '3:2:match']);
    });

    it('never matches cells of hidden columns', () => {
        const {search, findState} = renderFindGrid({hiddenColumns: new Set([1])});
        search('refund');
        expect(findState()).toEqual([]);
        expect(screen.getAllByText('dataGrid.find.noResults').length).toBeGreaterThan(0);
    });

    it('never matches NULL cells', () => {
        const {search, findState} = renderFindGrid({columns: ['id', 'status', 'note']});
        search('null');
        expect(findState()).toEqual([]);
    });

    it('searches the values the grid shows, pending edits included', () => {
        const pkKey = serializePkKey(buildPkMap(['id'], ORDERS[1], [0]));
        const {search, findState} = renderFindGrid({
            columns: ['id', 'status', 'note'],
            tableName: 'orders',
            pkColumns: ['id'],
            readonly: false,
            pendingChanges: {[pkKey]: {pkOriginalValue: {id: 2}, changes: {status: 'chargeback'}}},
        });
        search('chargeback');
        expect(findState()).toEqual(['1:1:current']);
        search('paid');
        expect(findState()).toEqual([]);
    });

    it('closes on Escape, clears the highlight and focuses the current match', () => {
        const {grid, cell, search, findState} = renderFindGrid();
        search('refund');
        fireEvent.keyDown(screen.getByRole('searchbox'), {key: 'Enter'});
        fireEvent.keyDown(screen.getByRole('searchbox'), {key: 'Escape'});

        expect(screen.queryByRole('search')).not.toBeInTheDocument();
        expect(findState()).toEqual([]);
        expect(grid).toHaveFocus();
        expect(cell(2, 1)).toHaveClass('ring-2');
    });

    it('closes on Escape from the grid without moving its focused cell', () => {
        const {grid, cell, search, findState} = renderFindGrid();
        search('refund');
        fireEvent.click(cell(1, 0));
        fireEvent.keyDown(grid, {key: 'Escape'});

        expect(screen.queryByRole('search')).not.toBeInTheDocument();
        expect(findState()).toEqual([]);
        expect(cell(1, 0)).toHaveClass('ring-2');
    });

    it('returns focus to the grid when closed without a match', () => {
        const {grid, search} = renderFindGrid();
        search('chargeback');
        fireEvent.click(screen.getByRole('button', {name: 'dataGrid.find.close'}));
        expect(screen.queryByRole('search')).not.toBeInTheDocument();
        expect(grid).toHaveFocus();
    });

    it('refocuses the open bar on Ctrl+F from the grid', () => {
        const {grid, search} = renderFindGrid();
        search('refund');
        grid.focus();
        fireEvent.keyDown(grid, {key: 'f', ctrlKey: true});
        expect(screen.getByRole('searchbox')).toHaveFocus();
        expect(screen.getAllByRole('search')).toHaveLength(1);
    });

    it('keeps the grid shortcut out of editors inside the grid', () => {
        const {grid} = renderFindGrid();
        const editor = document.createElement('textarea');
        grid.appendChild(editor);
        fireEvent.keyDown(editor, {key: 'f', ctrlKey: true});
        expect(screen.queryByRole('search')).not.toBeInTheDocument();
    });

    it('follows refreshed rows without running a query', () => {
        const {search, findState, rerender} = renderFindGrid();
        search('refund');
        rerender(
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
                <DataGrid
                    columns={['id', 'status', 'email']}
                    data={[...ORDERS, [5, 'refund pending', null]]}
                    selectedRows={new Set()}
                    onSelectionChange={vi.fn()}
                    readonly
                />
            </KeybindingsContext.Provider>,
        );
        expect(findState()).toEqual(['0:1:current', '2:1:match', '3:1:match', '4:1:match']);
        expect(clientCall).not.toHaveBeenCalled();
        expect(invoke).not.toHaveBeenCalled();
    });

    it('says when only the loaded rows are searched', () => {
        const {openFind} = renderFindGrid({hasMore: true});
        openFind();
        expect(screen.getByText('dataGrid.find.loadedRowsOnly')).toBeInTheDocument();
    });
});

// Connect the grid to real history with the same begin/write/end contract as the editor.
function UndoableGrid(props: ComponentProps<typeof DataGrid>) {
    const [state, setState] = useState(() => ({
        pending: props.pendingChanges ?? {},
        history: recordGridEdit(undefined, undefined, props.pendingChanges, 1000),
    }));
    const before = useRef<PendingChangesMap | null>(null);
    return (
        <DataGrid
            {...props}
            pendingChanges={state.pending}
            onBeginBatchEdit={() => {
                before.current = state.pending;
            }}
            onPendingChange={(pk, column, value) => {
                expect(before.current).not.toBeNull();
                const key = serializePkKey(pk as Record<string, unknown>);
                setState((current) => {
                    const changes = {...current.pending[key]?.changes};
                    if (value === undefined) delete changes[column];
                    else changes[column] = value;
                    const pending = {...current.pending};
                    if (Object.keys(changes).length === 0) delete pending[key];
                    else pending[key] = {pkOriginalValue: pk, changes};
                    return {...current, pending};
                });
            }}
            onEndBatchEdit={() => {
                const snapshot = before.current!;
                before.current = null;
                setState((current) => ({
                    ...current,
                    history: recordGridEdit(current.history, snapshot, current.pending, 1001, {
                        coalesce: false,
                    }),
                }));
            }}
            canUndo={state.history.past.length > 0}
            onUndo={() =>
                setState((current) => {
                    const step = undoGridEdit(current.history, current.pending)!;
                    return {pending: step.pendingChanges ?? {}, history: step.history};
                })
            }
        />
    );
}

const findButton = (key: string) => screen.getByRole('button', {name: `dataGrid.find.${key}`});
const editableOrders = {tableName: 'orders', pkColumns: ['id'], readonly: false};

function openReplace(value: string, scope = 'dataGrid.find.loadedRowsOnly') {
    const toggle = findButton('replaceOptions');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const replacement = screen.getByRole('textbox', {name: 'dataGrid.find.replacement'});
    expect(replacement).toHaveAccessibleDescription(scope);
    fireEvent.change(replacement, {target: {value}});
    return replacement;
}

function expectReplaceSummary(replaced: number, skipped: number) {
    expect(screen.getByRole('status')).toHaveTextContent(
        `Cells replaced: ${replaced} · Skipped: ${skipped}`,
    );
}

function expectNoDatabaseCalls() {
    expect(clientCall).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
}

describe('DataGrid replace in loaded results (#1710)', () => {
    it.each([false, true])(
        'replaces across the frozen boundary and undoes both changes together (transposed=%s)',
        (transposed) => {
            const {container, grid, search, cell} = renderFindGrid(
                {
                    ...editableOrders,
                    transposed,
                    columns: ['id', 'status', 'note'],
                    data: [[1, 'refund requested', 'refund pending']],
                },
                UndoableGrid,
            );
            fireEvent.contextMenu(container.querySelector('th[data-col-index="1"]')!);
            fireEvent.click(
                screen.getByText(
                    transposed ? 'dataGrid.freezeThroughRow' : 'dataGrid.freezeThroughColumn',
                ),
            );
            expect(cell(0, 1)).toHaveClass('sticky');
            expect(cell(0, 2)).not.toHaveClass('sticky');

            search('refund');
            const replacement = openReplace('review');
            fireEvent.mouseDown(findButton('replaceAll'));
            fireEvent.click(findButton('replaceAll'));
            expectReplaceSummary(2, 0);
            expect(cell(0, 1)).toHaveTextContent('review requested');
            expect(cell(0, 2)).toHaveTextContent('review pending');

            fireEvent.keyDown(replacement, {key: 'Escape'});
            expect(grid).toHaveFocus();
            fireEvent.keyDown(grid, {key: 'z', ctrlKey: true});
            expect(cell(0, 1)).toHaveTextContent('refund requested');
            expect(cell(0, 2)).toHaveTextContent('refund pending');
            expectNoDatabaseCalls();
        },
    );

    it.each([false, true])(
        'replaces only the current match on a page with a primary key (transposed=%s)',
        (transposed) => {
            const events: unknown[] = [];
            const {search, grid} = renderFindGrid({
                ...editableOrders,
                hasMore: true,
                transposed,
                onBeginBatchEdit: () => events.push('begin'),
                onPendingChange: (...args) => events.push(args),
                onEndBatchEdit: () => events.push('end'),
            });
            search('(refund)(ed)?');
            fireEvent.click(findButton('regex'));
            expect(findButton('regex')).toHaveAttribute('aria-pressed', 'true');
            const replacement = openReplace('[$1]-$&-$$');
            expect(screen.getByText('dataGrid.find.loadedRowsOnly')).toBeVisible();
            fireEvent.keyDown(replacement, {key: 'Enter', isComposing: true});
            expect(events).toEqual([]);
            fireEvent.keyDown(replacement, {key: 'Enter'});
            expect(events).toEqual([
                'begin',
                [{id: 1}, 'status', '[REFUND]-REFUND-$ requested'],
                'end',
            ]);
            expectReplaceSummary(1, 0);
            expect(screen.getByText('2 of 3')).toBeInTheDocument();
            fireEvent.keyDown(replacement, {key: 'Escape'});
            expect(screen.queryByRole('search')).not.toBeInTheDocument();
            expect(grid).toHaveFocus();
            expectNoDatabaseCalls();
        },
    );

    it.each([false, true])(
        'undoes all writes in one step and restores earlier pending text (transposed=%s)',
        (transposed) => {
            const pendingChanges = {
                [serializePkKey({id: 2})]: {
                    pkOriginalValue: {id: 2},
                    changes: {status: 'refund queued'},
                },
            };
            const {grid, search, cell} = renderFindGrid(
                {...editableOrders, pendingChanges, transposed, hasMore: true},
                UndoableGrid,
            );
            search('refund');
            openReplace('review');
            fireEvent.mouseDown(findButton('replaceAll'));
            fireEvent.click(findButton('replaceAll'));
            expectReplaceSummary(4, 0);
            expect(cell(0, 1)).toHaveTextContent('review requested');
            expect(cell(1, 1)).toHaveTextContent('review queued');
            expect(cell(2, 1)).toHaveTextContent('review');
            expect(cell(3, 1)).toHaveTextContent('reviewed');
            fireEvent.keyDown(screen.getByRole('searchbox'), {key: 'Escape'});
            fireEvent.keyDown(grid, {key: 'z', ctrlKey: true});
            expect(cell(0, 1)).toHaveTextContent('REFUND requested');
            expect(cell(1, 1)).toHaveTextContent('refund queued');
            expect(cell(2, 1)).toHaveTextContent('refund');
            expect(cell(3, 1)).toHaveTextContent('Refunded');
            fireEvent.keyDown(grid, {key: 'z', ctrlKey: true});
            expect(cell(1, 1)).toHaveTextContent('paid');
            expectNoDatabaseCalls();
        },
    );

    it.each([false, true])(
        'uses the selected logical column and whole-cell matching (transposed=%s)',
        (transposed) => {
            const onPendingChange = vi.fn();
            const {search} = renderFindGrid({
                ...editableOrders,
                transposed,
                columns: ['id', 'status', 'note'],
                data: [
                    [1, 'refund', 'refund'],
                    [2, 'refund', 'refund requested'],
                ],
                onPendingChange,
            });
            search('refund');
            openReplace('review');
            fireEvent.click(findButton('wholeCell'));
            expect(findButton('wholeCell')).toHaveAttribute('aria-pressed', 'true');
            chooseOption(
                screen.getByRole('button', {name: 'dataGrid.find.scope'}),
                'dataGrid.find.selectedColumns',
            );
            expect(findButton('replaceAll')).toBeDisabled();
            fireEvent.click(screen.getByText('note'));
            fireEvent.click(findButton('replaceAll'));
            expect(onPendingChange).toHaveBeenCalledExactlyOnceWith({id: 1}, 'note', 'review');
            expectReplaceSummary(1, 0);
        },
    );

    it('clears pending edits when a replacement restores the loaded value, while preserving undo', () => {
        const pendingChanges = {
            [serializePkKey({id: 2})]: {pkOriginalValue: {id: 2}, changes: {status: 'review'}},
        };
        const {grid, search, cell} = renderFindGrid(
            {...editableOrders, pendingChanges},
            UndoableGrid,
        );
        expect(cell(1, 1)).toHaveClass('bg-semantic-modified/30');
        search('review');
        openReplace('paid');
        fireEvent.click(findButton('replaceCurrent'));
        expectReplaceSummary(1, 0);
        expect(cell(1, 1)).toHaveTextContent('paid');
        expect(cell(1, 1)).not.toHaveClass('bg-semantic-modified/30');
        fireEvent.keyDown(findButton('close'), {key: 'Escape'});
        fireEvent.keyDown(grid, {key: 'z', ctrlKey: true});
        expect(cell(1, 1)).toHaveTextContent('review');
    });

    describe.each([false, true])('keyless pagination (transposed=%s)', (transposed) => {
        const duplicate = ['same', 'a'];
        const pages = [
            {name: 'first page', data: [duplicate, ['same', null]], hasMore: true, totalRows: 3},
            {
                name: 'last page with unknown total',
                data: [duplicate],
                hasMore: false,
                totalRows: null,
            },
        ];

        describe.each(pages)('$name', ({data, hasMore, totalRows}) => {
            it.each(['replaceCurrent', 'replaceAll'])(
                'skips %s without staging edits',
                (action) => {
                    const columns = ['note', 'tag'];
                    const columnMetadata = columns.map((name) => ({
                        name,
                        data_type: 'text',
                        is_pk: false,
                        is_nullable: true,
                        is_auto_increment: false,
                    }));
                    const identity = resolveRowIdentity(null, columnMetadata, columns)!;
                    const onPendingChange = vi.fn();
                    const onBeginBatchEdit = vi.fn();
                    const onEndBatchEdit = vi.fn();
                    const {search, cell} = renderFindGrid({
                        ...editableOrders,
                        columns,
                        // Cover both metadata fallback and an explicitly supplied identity.
                        ...(hasMore ? {columnMetadata} : {isKeyless: identity.isKeyless}),
                        pkColumns: identity.columns,
                        data,
                        onPendingChange,
                        onBeginBatchEdit,
                        onEndBatchEdit,
                        transposed,
                        hasMore,
                        totalRows,
                    });
                    search('same');
                    expect(cell(0, 0)).toHaveAttribute('data-find-match', 'current');
                    openReplace(
                        'new',
                        totalRows === null
                            ? 'dataGrid.find.loadedRowsOnly'
                            : 'dataGrid.find.loadedRowsOfTotal',
                    );
                    fireEvent.click(findButton(action));
                    expectReplaceSummary(0, action === 'replaceAll' ? data.length : 1);
                    expect(onPendingChange).not.toHaveBeenCalled();
                    expect(onBeginBatchEdit).not.toHaveBeenCalled();
                    expect(onEndBatchEdit).not.toHaveBeenCalled();
                    expectNoDatabaseCalls();
                    if (hasMore) {
                        fireEvent.click(findButton('next'));
                        expect(cell(1, 0)).toHaveAttribute('data-find-match', 'current');
                    }
                },
            );
        });
    });

    it.each([false, true])(
        'checks the identity of loaded rows outside the current match set (transposed=%s)',
        (transposed) => {
            const onPendingChange = vi.fn();
            const {search} = renderFindGrid({
                ...editableOrders,
                columns: ['id', 'note'],
                data: [
                    [1, 'find me'],
                    [1, 'other row'],
                ],
                onPendingChange,
                transposed,
            });
            search('find me');
            openReplace('new');
            fireEvent.click(findButton('replaceAll'));
            expectReplaceSummary(0, 1);
            expect(onPendingChange).not.toHaveBeenCalled();
            expectNoDatabaseCalls();
        },
    );

    it.each([false, true])(
        'stages literal null over SQL NULL, clears a true restore to text null and undoes both (transposed=%s)',
        (transposed) => {
            const pendingChanges = Object.fromEntries(
                [1, 2].map((id) => [
                    serializePkKey({id}),
                    {pkOriginalValue: {id}, changes: {note: 'draft'}},
                ]),
            );
            const {grid, search, cell} = renderFindGrid(
                {
                    ...editableOrders,
                    columns: ['id', 'note'],
                    data: [
                        [1, null],
                        [2, 'null'],
                    ],
                    pendingChanges,
                    transposed,
                },
                UndoableGrid,
            );
            search('draft');
            openReplace('null');
            fireEvent.click(findButton('replaceAll'));
            expectReplaceSummary(2, 0);
            expect(cell(0, 1)).toHaveTextContent(/^null$/);
            expect(cell(0, 1)).toHaveClass('bg-semantic-modified/30');
            expect(cell(1, 1)).toHaveTextContent(/^null$/);
            expect(cell(1, 1)).not.toHaveClass('bg-semantic-modified/30');

            fireEvent.keyDown(screen.getByRole('searchbox'), {key: 'Escape'});
            fireEvent.keyDown(grid, {key: 'z', ctrlKey: true});
            expect(cell(0, 1)).toHaveTextContent('draft');
            expect(cell(1, 1)).toHaveTextContent('draft');
            expect(cell(0, 1)).toHaveClass('bg-semantic-modified/30');
            expect(cell(1, 1)).toHaveClass('bg-semantic-modified/30');

            fireEvent.click(cell(0, 1));
            search('draft');
            openReplace('null');
            fireEvent.click(findButton('replaceCurrent'));
            expectReplaceSummary(1, 0);
            expect(cell(0, 1)).toHaveTextContent(/^null$/);
            expect(cell(0, 1)).toHaveClass('bg-semantic-modified/30');
            expect(cell(1, 1)).toHaveTextContent('draft');
            expectNoDatabaseCalls();
        },
    );

    describe.each([false, true])('DEFAULT marker output (transposed=%s)', (transposed) => {
        it.each([
            {
                mode: 'whole-cell marker',
                draft: 'draft',
                replacement: USE_DEFAULT_SENTINEL,
                wholeCell: true,
                skipped: 1,
            },
            {
                mode: 'partial marker',
                draft: '__USE_draft__',
                replacement: 'DEFAULT',
                wholeCell: false,
                skipped: 1,
            },
            {
                mode: 'literal text with the marker as a prefix',
                draft: 'draft',
                replacement: `${USE_DEFAULT_SENTINEL}x`,
                wholeCell: true,
                skipped: 0,
            },
        ])('handles $mode when replacing the current match', (testCase) => {
            const {draft, replacement, wholeCell, skipped} = testCase;
            const {search, cell} = renderFindGrid(
                {
                    ...editableOrders,
                    columns: ['id', 'note'],
                    data: [[1, null]],
                    pendingChanges: {
                        [serializePkKey({id: 1})]: {
                            pkOriginalValue: {id: 1},
                            changes: {note: draft},
                        },
                    },
                    transposed,
                },
                UndoableGrid,
            );
            search('draft');
            if (wholeCell) fireEvent.click(findButton('wholeCell'));
            openReplace(replacement);
            fireEvent.click(findButton('replaceCurrent'));

            expectReplaceSummary(1 - skipped, skipped);
            expect(cell(0, 1).textContent).toBe(skipped ? draft : replacement);
            expect(cell(0, 1)).not.toHaveTextContent('<default>');
            expect(cell(0, 1)).toHaveClass('bg-semantic-modified/30');
            expectNoDatabaseCalls();
        });
    });

    it('announces malformed regex and disables replacement without staging writes', () => {
        const onPendingChange = vi.fn();
        const {search} = renderFindGrid({...editableOrders, onPendingChange});
        search('[');
        openReplace('review');
        fireEvent.click(findButton('regex'));
        expect(screen.getByRole('searchbox')).toHaveAccessibleErrorMessage(
            'dataGrid.find.invalidRegex',
        );
        expect(screen.getByRole('status')).toHaveTextContent('dataGrid.find.invalidRegex');
        expect(findButton('replaceCurrent')).toBeDisabled();
        expect(findButton('replaceAll')).toBeDisabled();
        expect(onPendingChange).not.toHaveBeenCalled();
    });

    it.each([
        {readonly: true},
        {connectionId: 'protected'},
        {pkColumns: null},
        {pkColumns: ['id', 'missing']},
    ])(
        'counts all matching cells as skipped when the result cannot be changed (%j)',
        (overrides) => {
            const onPendingChange = vi.fn();
            const onBeginBatchEdit = vi.fn();
            const {search} = renderFindGrid({
                ...editableOrders,
                ...overrides,
                onPendingChange,
                onBeginBatchEdit,
            });
            search('refund');
            openReplace('review');
            fireEvent.click(findButton('replaceAll'));
            expectReplaceSummary(0, 3);
            expect(onPendingChange).not.toHaveBeenCalled();
            expect(onBeginBatchEdit).not.toHaveBeenCalled();
            expectNoDatabaseCalls();
        },
    );

    it('skips generated, computed, typed, unidentified, pending-deleted and pending-inserted cells', () => {
        const onPendingChange = vi.fn();
        const onPendingInsertionChange = vi.fn();
        const onBeginBatchEdit = vi.fn();
        const onEndBatchEdit = vi.fn();
        const {search} = renderFindGrid({
            ...editableOrders,
            columns: ['id', 'status', 'generated', 'alias'],
            columnMetadata: [
                {
                    name: 'id',
                    data_type: 'int',
                    is_pk: true,
                    is_nullable: false,
                    is_auto_increment: false,
                },
                {
                    name: 'status',
                    data_type: 'text',
                    is_pk: false,
                    is_nullable: true,
                    is_auto_increment: false,
                },
                {
                    name: 'generated',
                    data_type: 'text',
                    is_pk: false,
                    is_nullable: true,
                    is_auto_increment: false,
                    is_generated: true,
                },
            ],
            data: [
                [1, 'refund', 'refund', 'refund'],
                [2, 42, null, null],
                [null, 'refund', null, null],
                [4, 'refund', null, null],
            ],
            pendingDeletions: {[serializePkKey({id: 4})]: {id: 4}},
            pendingInsertions: {
                newRow: {tempId: 'newRow', displayIndex: 0, data: {id: 5, status: 'refund'}},
            },
            onPendingChange,
            onPendingInsertionChange,
            onBeginBatchEdit,
            onEndBatchEdit,
        });
        search('refund|42');
        fireEvent.click(findButton('regex'));
        openReplace('review');
        fireEvent.click(findButton('replaceAll'));
        expectReplaceSummary(1, 6);
        expect(onPendingChange).toHaveBeenCalledExactlyOnceWith({id: 1}, 'status', 'review');
        expect(onPendingInsertionChange).not.toHaveBeenCalled();
        expect(onBeginBatchEdit).toHaveBeenCalledTimes(1);
        expect(onEndBatchEdit).toHaveBeenCalledTimes(1);
        expectNoDatabaseCalls();
    });
});
