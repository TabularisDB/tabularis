import {act, fireEvent, render} from '@testing-library/react';
import {invoke} from '@tauri-apps/api/core';
import {useState, type ComponentProps} from 'react';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {DataGrid} from '@/components/ui/DataGrid';
import {KeybindingsContext} from '@/contexts/KeybindingsContext';

// Reveal a record from the result map (#1863), through the grid. The grid's own
// behaviour is covered in DataGrid.test.tsx; these tests share its mocks.

vi.mock('lucide-react', async (importOriginal) => await importOriginal());

const {clientCall, readClipboardMock, scrollToIndexMock, virtualRows} = vi.hoisted(() => ({
    clientCall: vi.fn(),
    readClipboardMock: vi.fn(),
    scrollToIndexMock: vi.fn(),
    // False until the test lets rows render, like a grid that has not been measured yet.
    virtualRows: {rendered: true},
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
vi.mock('@/hooks/usePlatformCapabilities', () => ({
    usePlatformCapabilities: () => ({readClipboard: readClipboardMock}),
}));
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
            getVirtualItems: () => (virtualRows.rendered ? items : []),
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
    delete (HTMLElement.prototype as {scrollTo?: unknown}).scrollTo;
    virtualRows.rendered = true;
    clientCall.mockClear();
    readClipboardMock.mockReset();
    scrollToIndexMock.mockClear();
    vi.mocked(invoke).mockClear();
});

const PLACES = [
    [1, 'Oslo', 59.9, 10.7],
    [2, 'Lima', -12.0, -77.0],
    [3, 'Tokyo', 35.7, 139.7],
];

const FOCUS = /ring-accent-primary|outline-accent-primary/;

function renderGrid(props: Partial<ComponentProps<typeof DataGrid>> = {}) {
    const view = render(
        <DataGrid
            columns={['id', 'city', 'lat', 'lng']}
            data={PLACES}
            selectedRows={new Set()}
            onSelectionChange={vi.fn()}
            readonly
            {...props}
        />,
    );
    const cell = (rowIndex: number, colIndex: number) =>
        view.container.querySelector<HTMLElement>(
            `td[data-row-index="${rowIndex}"][data-col-index="${colIndex}"]`,
        )!;
    const focusedCells = () =>
        Array.from(view.container.querySelectorAll<HTMLElement>('td[data-row-index]')).filter(
            (td) => FOCUS.test(td.className),
        );
    return {...view, cell, focusedCells};
}

describe('DataGrid revealRowRequest (#1863)', () => {
    it.each([false, true])(
        'scrolls to the record and focuses its first cell (transposed=%s)',
        (transposed) => {
            const onHandled = vi.fn();
            const {cell, focusedCells} = renderGrid({
                transposed,
                revealRowRequest: {rowIndex: 2, id: 1},
                onRevealRowHandled: onHandled,
            });
            expect(focusedCells()).toEqual([cell(2, 0)]);
            expect(onHandled).toHaveBeenCalledTimes(1);
            if (!transposed) expect(scrollToIndexMock).toHaveBeenCalledWith(2, {align: 'center'});
        },
    );

    it('uses the first visible column when the first one is hidden', () => {
        const {cell, focusedCells} = renderGrid({
            hiddenColumns: new Set([0]),
            revealRowRequest: {rowIndex: 1, id: 1},
        });
        expect(focusedCells()).toEqual([cell(1, 1)]);
    });

    it('answers a new request for the same record', () => {
        const {rerender, focusedCells, cell} = renderGrid({
            revealRowRequest: {rowIndex: 1, id: 1},
        });
        expect(focusedCells()).toEqual([cell(1, 0)]);
        scrollToIndexMock.mockClear();
        rerender(
            <DataGrid
                columns={['id', 'city', 'lat', 'lng']}
                data={PLACES}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                readonly
                revealRowRequest={{rowIndex: 1, id: 2}}
            />,
        );
        expect(scrollToIndexMock).toHaveBeenCalledWith(1, {align: 'center'});
    });

    it('does not scroll or focus again when the grid renders again after a reveal', () => {
        const grid = (onRevealRowHandled: () => void, data = PLACES) => (
            <DataGrid
                columns={['id', 'city', 'lat', 'lng']}
                data={data}
                selectedRows={new Set()}
                onSelectionChange={vi.fn()}
                readonly
                revealRowRequest={{rowIndex: 1, id: 1}}
                onRevealRowHandled={onRevealRowHandled}
            />
        );
        const {rerender} = render(grid(vi.fn()));
        expect(scrollToIndexMock).toHaveBeenCalledWith(1, {align: 'center'});
        scrollToIndexMock.mockClear();
        const later = vi.fn();
        rerender(grid(later));
        rerender(grid(later, [...PLACES]));
        expect(scrollToIndexMock).not.toHaveBeenCalled();
        expect(later).not.toHaveBeenCalled();
    });

    it('takes Ctrl/Cmd+A over from a grid clicked before the reveal', () => {
        const selectA = vi.fn();
        const selectB = vi.fn();
        const grids = (request?: {rowIndex: number; id: number}) => (
            <>
                <div data-testid="a">
                    <DataGrid
                        columns={['id', 'city', 'lat', 'lng']}
                        data={PLACES}
                        selectedRows={new Set()}
                        onSelectionChange={selectA}
                        readonly
                    />
                </div>
                <div data-testid="b">
                    <DataGrid
                        columns={['id', 'city', 'lat', 'lng']}
                        data={PLACES}
                        selectedRows={new Set()}
                        onSelectionChange={selectB}
                        readonly
                        revealRowRequest={request}
                    />
                </div>
            </>
        );
        const view = render(grids());
        const cellOf = (grid: string) =>
            view
                .getByTestId(grid)
                .querySelector<HTMLElement>('td[data-row-index="0"][data-col-index="1"]')!;
        fireEvent.mouseDown(cellOf('a'));
        view.rerender(grids({rowIndex: 2, id: 1}));
        selectA.mockClear();
        selectB.mockClear();

        fireEvent.keyDown(document, {key: 'a', ctrlKey: true});
        expect(selectA).not.toHaveBeenCalled();
        expect(selectB).toHaveBeenCalledWith(new Set([0, 1, 2]));
    });

    it.each([false, true])(
        'takes Ctrl/Cmd+V over from a grid clicked before the reveal (readonly=%s)',
        async (readonly) => {
            readClipboardMock.mockResolvedValue('Paris');
            const changedA = vi.fn();
            const changedB = vi.fn();
            const grids = (request?: {rowIndex: number; id: number}) => (
                <>
                    <div data-testid="a">
                        <DataGrid
                            columns={['id', 'city', 'lat', 'lng']}
                            data={PLACES}
                            tableName="places"
                            pkColumns={['id']}
                            onPendingChange={changedA}
                        />
                    </div>
                    <div data-testid="b">
                        <DataGrid
                            columns={['id', 'city', 'lat', 'lng']}
                            data={PLACES}
                            tableName="places"
                            pkColumns={['id']}
                            onPendingChange={changedB}
                            readonly={readonly}
                            revealRowRequest={request}
                            hiddenColumns={new Set([0])}
                        />
                    </div>
                </>
            );
            const view = render(grids());
            const cellA = view
                .getByTestId('a')
                .querySelector<HTMLElement>('td[data-row-index="0"][data-col-index="1"]')!;
            fireEvent.mouseDown(cellA);
            fireEvent.click(cellA);
            view.rerender(grids({rowIndex: 2, id: 1}));
            changedA.mockClear();
            changedB.mockClear();

            await act(async () => {
                fireEvent.keyDown(document, {key: 'v', ctrlKey: true});
            });
            expect(changedA).not.toHaveBeenCalled();
            if (readonly) {
                expect(readClipboardMock).not.toHaveBeenCalled();
            } else {
                expect(readClipboardMock).toHaveBeenCalledTimes(1);
                expect(changedB).toHaveBeenCalled();
            }
        },
    );

    it('takes Ctrl/Cmd+V over when its find bar closes', async () => {
        readClipboardMock.mockResolvedValue('Paris');
        const changedA = vi.fn();
        const changedB = vi.fn();
        const editable = {
            columns: ['id', 'city', 'lat', 'lng'],
            data: PLACES,
            tableName: 'places',
            pkColumns: ['id'],
        };
        const view = render(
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
                <div data-testid="a">
                    <DataGrid {...editable} onPendingChange={changedA} />
                </div>
                <div data-testid="b">
                    <DataGrid {...editable} onPendingChange={changedB} />
                </div>
            </KeybindingsContext.Provider>,
        );
        const cellOf = (grid: string) =>
            view
                .getByTestId(grid)
                .querySelector<HTMLElement>('td[data-row-index="0"][data-col-index="1"]')!;
        fireEvent.mouseDown(cellOf('a'));
        fireEvent.click(cellOf('a'));
        fireEvent.click(cellOf('b'));
        const gridB = view.getByTestId('b').querySelector<HTMLElement>('div[tabindex="0"]')!;
        fireEvent.keyDown(gridB, {key: 'f', ctrlKey: true});
        fireEvent.click(view.getByRole('button', {name: 'dataGrid.find.close'}));
        changedA.mockClear();
        changedB.mockClear();

        await act(async () => {
            fireEvent.keyDown(document, {key: 'v', ctrlKey: true});
        });
        expect(changedA).not.toHaveBeenCalled();
        expect(changedB).toHaveBeenCalled();
    });

    it.each([false, true])(
        'waits for rows to render, so the saved scroll offset does not undo the reveal (transposed=%s)',
        (transposed) => {
            // Transposed, the saved offset is restored on the grid node; JSDOM has no scrollTo.
            const scrollTo = vi.fn();
            Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
                value: scrollTo,
                configurable: true,
            });
            virtualRows.rendered = false;
            const onHandled = vi.fn();
            const grid = () => (
                <DataGrid
                    columns={['id', 'city', 'lat', 'lng']}
                    data={PLACES}
                    selectedRows={new Set()}
                    onSelectionChange={vi.fn()}
                    readonly
                    transposed={transposed}
                    initialScrollTop={500}
                    revealRowRequest={{rowIndex: 2, id: 1}}
                    onRevealRowHandled={onHandled}
                />
            );
            const {rerender} = render(grid());
            expect(scrollToIndexMock).not.toHaveBeenCalledWith(2, {align: 'center'});
            expect(onHandled).not.toHaveBeenCalled();
            virtualRows.rendered = true;
            rerender(grid());
            if (transposed) {
                expect(scrollTo).toHaveBeenCalledWith({top: 500});
            } else {
                expect(scrollToIndexMock).toHaveBeenCalledWith(2, {align: 'center'});
            }
            expect(onHandled).toHaveBeenCalledTimes(1);
        },
    );

    it('drops an older row selection, so Ctrl/Cmd+V pastes into the revealed row', async () => {
        readClipboardMock.mockResolvedValue('Paris');
        const changed = vi.fn();
        function Grid({request}: {request?: {rowIndex: number; id: number}}) {
            const [selected, setSelected] = useState(new Set([0]));
            return (
                <DataGrid
                    columns={['id', 'city', 'lat', 'lng']}
                    data={PLACES}
                    tableName="places"
                    pkColumns={['id']}
                    onPendingChange={changed}
                    selectedRows={selected}
                    onSelectionChange={setSelected}
                    revealRowRequest={request}
                    hiddenColumns={new Set([0])}
                />
            );
        }
        const view = render(<Grid />);
        view.rerender(<Grid request={{rowIndex: 2, id: 1}} />);
        changed.mockClear();

        await act(async () => {
            fireEvent.keyDown(document, {key: 'v', ctrlKey: true});
        });
        expect(changed).toHaveBeenCalled();
        expect(changed.mock.calls).toEqual([[{id: 3}, 'city', 'Paris']]);
    });

    it('drops a row selection the grid owns itself when a row is revealed', async () => {
        readClipboardMock.mockResolvedValue('Paris');
        const changed = vi.fn();
        const grid = (request?: {rowIndex: number; id: number}) => (
            <DataGrid
                columns={['id', 'city', 'lat', 'lng']}
                data={PLACES}
                tableName="places"
                pkColumns={['id']}
                onPendingChange={changed}
                revealRowRequest={request}
                hiddenColumns={new Set([0])}
            />
        );
        const view = render(grid());
        const row = (index: number) =>
            view.container.querySelector<HTMLElement>(`tr[data-row-index="${index}"]`)!;
        fireEvent.click(row(0).querySelector('td')!);
        expect(row(0).className).toContain('border-accent-primary');

        view.rerender(grid({rowIndex: 2, id: 1}));
        expect(row(0).className).not.toContain('border-accent-primary');
        changed.mockClear();
        await act(async () => {
            fireEvent.keyDown(document, {key: 'v', ctrlKey: true});
        });
        expect(changed.mock.calls).toEqual([[{id: 3}, 'city', 'Paris']]);
    });

    it('drops an older row selection when Find closes on a match, so Ctrl/Cmd+V pastes there', async () => {
        readClipboardMock.mockResolvedValue('Paris');
        const changed = vi.fn();
        function Grid() {
            const [selected, setSelected] = useState(new Set([0]));
            return (
                <DataGrid
                    columns={['id', 'city', 'lat', 'lng']}
                    data={PLACES}
                    tableName="places"
                    pkColumns={['id']}
                    onPendingChange={changed}
                    selectedRows={selected}
                    onSelectionChange={setSelected}
                />
            );
        }
        const view = render(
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
                <Grid />
            </KeybindingsContext.Provider>,
        );
        const grid = view.container.querySelector<HTMLElement>('div[tabindex="0"]')!;
        fireEvent.keyDown(grid, {key: 'f', ctrlKey: true});
        fireEvent.change(view.getByRole('searchbox', {name: 'dataGrid.find.label'}), {
            target: {value: 'Tokyo'},
        });
        fireEvent.click(view.getByRole('button', {name: 'dataGrid.find.close'}));
        changed.mockClear();

        await act(async () => {
            fireEvent.keyDown(document, {key: 'v', ctrlKey: true});
        });
        expect(changed.mock.calls).toEqual([[{id: 3}, 'city', 'Paris']]);
    });

    it('ignores a record that is not in the result', () => {
        const onHandled = vi.fn();
        const {focusedCells} = renderGrid({
            revealRowRequest: {rowIndex: 9, id: 1},
            onRevealRowHandled: onHandled,
        });
        expect(focusedCells()).toEqual([]);
        expect(onHandled).not.toHaveBeenCalled();
    });

    it('does nothing without a request', () => {
        const {focusedCells} = renderGrid();
        expect(focusedCells()).toEqual([]);
        expect(scrollToIndexMock).not.toHaveBeenCalled();
    });
});
