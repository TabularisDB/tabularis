import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import {invoke} from '@tauri-apps/api/core';
import type {ComponentProps} from 'react';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {DataGrid} from '@/components/ui/DataGrid';
import {KeybindingsContext} from '@/contexts/KeybindingsContext';
import {buildPkMap, serializePkKey} from '@/utils/dataGrid';
import {findDuplicateKeys} from '@/utils/duplicateKeys';
import en from '@/i18n/locales/en.json';

// Duplicate key check (#1864), end to end through the grid, in both layouts.
// The mocks follow DataGrid.find.test.tsx.

vi.mock('lucide-react', async (importOriginal) => await importOriginal());

const {clientCall, scrollToIndexMock} = vi.hoisted(() => ({
    clientCall: vi.fn(),
    scrollToIndexMock: vi.fn(),
}));

vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => ({activeSchema: null, connections: [], getConnectionData: vi.fn()}),
}));
vi.mock('@/hooks/useAlert', () => ({useAlert: () => ({showAlert: vi.fn()})}));
vi.mock('@/hooks/useTabularisClient', () => ({useTabularisClient: () => ({call: clientCall})}));
vi.mock('@/hooks/usePlatformCapabilities', () => ({usePlatformCapabilities: () => ({})}));
vi.mock('@/platform/secondaryWindowSessions', () => ({
    getJsonViewerSessionHost: () => ({open: vi.fn()}),
}));
vi.mock('@/hooks/useToast', () => ({useToast: () => ({showToast: vi.fn()})}));
// English text with its values filled in, so assertions read like the UI.
vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string, options: Record<string, unknown> = {}) => {
            const text = key
                .split('.')
                .reduce<unknown>(
                    (node, part) => (node as Record<string, unknown> | undefined)?.[part],
                    en,
                );
            return typeof text === 'string'
                ? text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(options[name]))
                : key;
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
// Spied on to see when the loaded rows are checked again.
vi.mock('@/utils/duplicateKeys', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/utils/duplicateKeys')>();
    return {...actual, findDuplicateKeys: vi.fn(actual.findDuplicateKeys)};
});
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

// A mounted target must be revealed directly, without starting virtualizer reconciliation.
async function expectRevealed(row: number, col: number) {
    const target = document.querySelector(`td[data-row-index="${row}"][data-col-index="${col}"]`);
    expect(target).toBeInTheDocument();
    await waitFor(() =>
        expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts).toContain(target),
    );
    expect(scrollToIndexMock).not.toHaveBeenCalled();
}

const COLUMNS = ['order_id', 'line_no', 'note', 'email'];
// (42, 7) is on rows 1, 4 and 7, (NULL, 2) on rows 6 and 8. The number 1 and
// the text "1", NULL and empty text, are different keys.
const LINES = [
    [42, 7, 'first', 'a@example.com'],
    [42, 8, 'other line', 'b@example.com'],
    [1, 1, 'number one', 'c@example.com'],
    [42, 7, 'second', 'd@example.com'],
    ['1', 1, 'text one', 'e@example.com'],
    [null, 2, 'null a', 'f@example.com'],
    [42, 7, 'third', 'g@example.com'],
    [null, 2, 'null b', 'h@example.com'],
    ['', 2, 'empty', 'i@example.com'],
];

const keybindings = {
    shortcuts: [],
    matchesShortcut: (event: KeyboardEvent, id: string) =>
        id === 'find_in_grid' && event.ctrlKey && event.key.toLowerCase() === 'f',
    saveOverride: async () => {},
    resetOverride: async () => {},
    overrides: {},
    isMac: false,
};

function renderGrid(props: Partial<ComponentProps<typeof DataGrid>> = {}) {
    const onPendingChange = vi.fn();
    const gridProps = {
        columns: COLUMNS,
        data: LINES,
        selectedRows: new Set<number>(),
        onSelectionChange: vi.fn(),
        tableName: 'order_lines',
        pkColumns: ['order_id', 'line_no'],
        onPendingChange,
        ...props,
    };
    const view = render(
        <KeybindingsContext.Provider value={keybindings}>
            <DataGrid {...gridProps} />
        </KeybindingsContext.Provider>,
    );
    const grid = view.container.querySelector<HTMLElement>('div[tabindex="0"]')!;
    const header = (colIndex: number) =>
        view.container.querySelector<HTMLElement>(`th[data-col-index="${colIndex}"]`)!;
    const headerMenu = (colIndex: number, item: string) => {
        fireEvent.contextMenu(header(colIndex));
        fireEvent.click(screen.getByText(item));
    };
    // Cells by logical address, the same in both layouts.
    const highlight = () =>
        Array.from(view.container.querySelectorAll<HTMLElement>('td[data-find-match]'))
            .map((td) => `${td.dataset.rowIndex}:${td.dataset.colIndex}:${td.dataset.findMatch}`)
            .sort();
    const checkKey = (...colIndices: number[]) => {
        for (const colIndex of colIndices) headerMenu(colIndex, en.dataGrid.selectColumn);
        headerMenu(
            colIndices[0],
            colIndices.length > 1
                ? en.dataGrid.duplicateKeys.menuColumns.replace(
                      '{{count}}',
                      String(colIndices.length),
                  )
                : en.dataGrid.duplicateKeys.menu,
        );
        return screen.getByRole('search', {name: en.dataGrid.duplicateKeys.label});
    };
    const rerender = (next: Partial<ComponentProps<typeof DataGrid>>) =>
        view.rerender(
            <KeybindingsContext.Provider value={keybindings}>
                <DataGrid {...gridProps} {...next} />
            </KeybindingsContext.Provider>,
        );
    return {...view, grid, header, highlight, checkKey, rerender, onPendingChange};
}

const KEY_CELLS = ['0', '3', '5', '6', '7'].flatMap((row) => [`${row}:0:match`, `${row}:1:match`]);
const withCurrent = (current: string) =>
    KEY_CELLS.map((cell) => (cell === current ? cell.replace('match', 'current') : cell)).sort();

describe.each([false, true])('DataGrid duplicate keys (#1864, transposed=%s)', (transposed) => {
    it('reports the repeated multi-column keys of the loaded rows', () => {
        const {checkKey, highlight} = renderGrid({transposed});
        const bar = checkKey(0, 1);
        expect(bar).toHaveTextContent('order_id, line_no');
        expect(bar).toHaveTextContent('Repeated keys: 2 · Rows: 5');
        expect(bar).toHaveTextContent('Loaded rows only (9)');
        expect(highlight()).toEqual([...KEY_CELLS].sort());
    });

    it('moves between the rows of each key, keeping focus in the bar', async () => {
        const {checkKey, highlight} = renderGrid({transposed});
        const bar = checkKey(0, 1);
        const next = screen.getByRole('button', {name: en.dataGrid.duplicateKeys.next});
        expect(next).toHaveFocus();

        fireEvent.click(next);
        expect(highlight()).toEqual(withCurrent('0:0:match'));
        expect(bar).toHaveTextContent('Key 1 of 2 (42, 7) in rows 1, 4, 7');
        expect(screen.getByRole('status')).toHaveTextContent('Row 1, key 1 of 2');
        await expectRevealed(0, 0);
        expect(next).toHaveFocus();

        fireEvent.click(next);
        fireEvent.click(next);
        fireEvent.click(next);
        expect(highlight()).toEqual(withCurrent('5:0:match'));
        expect(bar).toHaveTextContent('Key 2 of 2 (null, 2) in rows 6, 8');
        await expectRevealed(5, 0);

        // Previous wraps from the first row to the last.
        const previous = screen.getByRole('button', {name: en.dataGrid.duplicateKeys.previous});
        fireEvent.click(next);
        fireEvent.click(next);
        expect(highlight()).toEqual(withCurrent('0:0:match'));
        fireEvent.click(previous);
        expect(highlight()).toEqual(withCurrent('7:0:match'));
    });

    it('never edits a row or runs a query', () => {
        const {checkKey, onPendingChange} = renderGrid({transposed});
        checkKey(0, 1);
        const next = screen.getByRole('button', {name: en.dataGrid.duplicateKeys.next});
        for (let step = 0; step < 6; step++) fireEvent.click(next);
        expect(onPendingChange).not.toHaveBeenCalled();
        expect(clientCall).not.toHaveBeenCalled();
        expect(invoke).not.toHaveBeenCalled();
    });

    it('refuses a masked key column', () => {
        const {checkKey, highlight} = renderGrid({transposed});
        const bar = checkKey(0, 3);
        expect(bar).toHaveTextContent("Masked columns can't be a key: email");
        expect(highlight()).toEqual([]);
        expect(screen.getByRole('button', {name: en.dataGrid.duplicateKeys.next})).toBeDisabled();
        expect(screen.getByRole('button', {name: en.dataGrid.duplicateKeys.close})).toHaveFocus();
    });

    it('closes on Escape and returns focus to the grid', () => {
        const {checkKey, grid, highlight} = renderGrid({transposed});
        checkKey(0, 1);
        fireEvent.keyDown(screen.getByRole('button', {name: en.dataGrid.duplicateKeys.next}), {
            key: 'Escape',
        });
        expect(screen.queryByRole('search')).not.toBeInTheDocument();
        expect(highlight()).toEqual([]);
        expect(grid).toHaveFocus();
    });

    it('closes on Escape pressed in the grid', () => {
        const {checkKey, grid, highlight} = renderGrid({transposed});
        checkKey(0, 1);
        fireEvent.keyDown(grid, {key: 'Escape'});
        expect(screen.queryByRole('search')).not.toBeInTheDocument();
        expect(highlight()).toEqual([]);
    });

    it('leaves out a row waiting to be deleted', () => {
        const {checkKey, highlight} = renderGrid({
            transposed,
            pkColumns: ['email'],
            pendingDeletions: {
                [serializePkKey({email: 'g@example.com'})]: {email: 'g@example.com'},
            },
        });
        checkKey(0, 1);
        // (42, 7) stays on rows 0 and 3; row 6 is deleted on save.
        expect(highlight()).not.toContain('6:0:match');
        expect(highlight()).toContain('3:0:match');
    });

    // Occurrences in order: rows 0, 3, 6 (42, 7), then 5, 7 (NULL, 2).
    const deleting = (...emails: string[]) => ({
        pendingDeletions: Object.fromEntries(
            emails.map((email) => [serializePkKey({email}), {email}]),
        ),
    });

    it('does not check the loaded rows again when a pending insertion is edited', () => {
        const inserting = (note: string) => ({
            pendingInsertions: {
                tmp: {
                    tempId: 'tmp',
                    displayIndex: LINES.length,
                    data: {order_id: 42, line_no: 7, note},
                },
            },
        });
        const {checkKey, highlight, rerender} = renderGrid({transposed, ...inserting('new')});
        checkKey(0, 1);
        const before = highlight();
        vi.mocked(findDuplicateKeys).mockClear();
        rerender({transposed, ...inserting('newer')});
        expect(findDuplicateKeys).not.toHaveBeenCalled();
        expect(highlight()).toEqual(before);
    });

    it('stays on the current row when another row is staged for deletion', () => {
        const {checkKey, highlight, rerender} = renderGrid({transposed, pkColumns: ['email']});
        const bar = checkKey(0, 1);
        const next = screen.getByRole('button', {name: en.dataGrid.duplicateKeys.next});
        for (let step = 0; step < 5; step++) fireEvent.click(next);
        expect(bar).toHaveTextContent('5 of 5');

        // Row 1 leaves the check: the last occurrence is now the fourth, still row 8.
        rerender({transposed, pkColumns: ['email'], ...deleting('a@example.com')});
        expect(bar).toHaveTextContent('4 of 4');
        expect(highlight()).toContain('7:0:current');
    });

    it('does not move to another row when an earlier row is staged for deletion', () => {
        const {checkKey, highlight, rerender} = renderGrid({transposed, pkColumns: ['email']});
        const bar = checkKey(0, 1);
        const next = screen.getByRole('button', {name: en.dataGrid.duplicateKeys.next});
        fireEvent.click(next);
        fireEvent.click(next);
        expect(highlight()).toContain('3:0:current');

        rerender({transposed, pkColumns: ['email'], ...deleting('a@example.com')});
        expect(bar).toHaveTextContent('1 of 4');
        expect(highlight()).toContain('3:0:current');
        expect(highlight()).not.toContain('6:0:current');
    });

    it('clears the current row when it is staged for deletion', () => {
        const {checkKey, highlight, rerender} = renderGrid({transposed, pkColumns: ['email']});
        const bar = checkKey(0, 1);
        const next = screen.getByRole('button', {name: en.dataGrid.duplicateKeys.next});
        fireEvent.click(next);
        fireEvent.click(next);
        expect(highlight()).toContain('3:0:current');

        rerender({transposed, pkColumns: ['email'], ...deleting('d@example.com')});
        expect(bar).not.toHaveTextContent(/\d of 4/);
        expect(highlight().filter((cell) => cell.endsWith(':current'))).toEqual([]);
        fireEvent.click(next);
        expect(highlight()).toContain('0:0:current');
    });

    it('keeps Escape working when deleting the last repeated key disables Next', () => {
        const {checkKey, grid, rerender} = renderGrid({transposed, pkColumns: ['email']});
        checkKey(0, 1);
        const next = screen.getByRole('button', {name: en.dataGrid.duplicateKeys.next});
        fireEvent.click(next);
        expect(next).toHaveFocus();

        rerender({
            transposed,
            pkColumns: ['email'],
            ...deleting('d@example.com', 'g@example.com', 'h@example.com'),
        });
        expect(next).toBeDisabled();
        const close = screen.getByRole('button', {name: en.dataGrid.duplicateKeys.close});
        expect(close).toHaveFocus();
        fireEvent.keyDown(close, {key: 'Escape'});
        expect(screen.queryByRole('search')).not.toBeInTheDocument();
        expect(grid).toHaveFocus();
    });

    it('leaves focus where the user put it when Next is disabled', () => {
        const {checkKey, grid, rerender} = renderGrid({transposed, pkColumns: ['email']});
        checkKey(0, 1);
        grid.focus();
        rerender({
            transposed,
            pkColumns: ['email'],
            ...deleting('d@example.com', 'g@example.com', 'h@example.com'),
        });
        expect(grid).toHaveFocus();
    });

    it('moves focus to Next again when the same check runs once more', () => {
        const {checkKey, grid, header} = renderGrid({transposed});
        checkKey(0, 1);
        grid.focus();
        // Both columns are still selected: the same menu item checks them again.
        fireEvent.contextMenu(header(0));
        fireEvent.click(
            screen.getByText(en.dataGrid.duplicateKeys.menuColumns.replace('{{count}}', '2')),
        );
        expect(screen.getByRole('button', {name: en.dataGrid.duplicateKeys.next})).toHaveFocus();
    });

    it('clears its matches when the result is replaced', () => {
        const {checkKey, highlight, rerender} = renderGrid({transposed});
        checkKey(0, 1);
        rerender({data: [...LINES]});
        expect(screen.queryByRole('search')).not.toBeInTheDocument();
        expect(highlight()).toEqual([]);
    });

    it('gives way to Find', () => {
        const {checkKey, grid} = renderGrid({transposed});
        checkKey(0, 1);
        fireEvent.keyDown(grid, {key: 'f', ctrlKey: true});
        expect(
            screen.queryByRole('search', {name: en.dataGrid.duplicateKeys.label}),
        ).not.toBeInTheDocument();
        expect(screen.getByRole('search', {name: en.dataGrid.find.label})).toBeInTheDocument();
    });

    it('gives way to Find when the shortcut is pressed in the bar', () => {
        const {checkKey} = renderGrid({transposed});
        checkKey(0, 1);
        const next = screen.getByRole('button', {name: en.dataGrid.duplicateKeys.next});
        expect(next).toHaveFocus();
        fireEvent.keyDown(next, {key: 'f', ctrlKey: true});
        expect(
            screen.queryByRole('search', {name: en.dataGrid.duplicateKeys.label}),
        ).not.toBeInTheDocument();
        expect(screen.getByRole('search', {name: en.dataGrid.find.label})).toBeInTheDocument();
    });

    it('opens from the keyboard through the cell menu', () => {
        const {grid, highlight} = renderGrid({transposed});
        grid.focus();
        // The first arrow focuses the first cell (row 1, order_id).
        fireEvent.keyDown(grid, {key: transposed ? 'ArrowRight' : 'ArrowDown'});
        fireEvent.keyDown(grid, {key: 'F10', shiftKey: true});
        fireEvent.click(screen.getByText(en.dataGrid.duplicateKeys.menu));
        expect(
            screen.getByRole('search', {name: en.dataGrid.duplicateKeys.label}),
        ).toHaveTextContent('Repeated keys: 2 · Rows: 6');
        // order_id alone: 42 on rows 1, 2, 4, 7 and NULL on rows 6, 8.
        expect(highlight()).toEqual(
            ['0', '1', '3', '5', '6', '7'].map((row) => `${row}:0:match`).sort(),
        );
    });

    it('scrolls back to the first row when the cursor is already on it', async () => {
        const {grid} = renderGrid({transposed});
        grid.focus();
        fireEvent.keyDown(grid, {key: transposed ? 'ArrowRight' : 'ArrowDown'});
        fireEvent.keyDown(grid, {key: 'F10', shiftKey: true});
        fireEvent.click(screen.getByText(en.dataGrid.duplicateKeys.menu));
        // The user scrolled away; the first duplicate is still the focused cell.
        await expectRevealed(0, 0);
        vi.mocked(Element.prototype.scrollIntoView).mockClear();
        fireEvent.click(screen.getByRole('button', {name: en.dataGrid.duplicateKeys.next}));
        await expectRevealed(0, 0);
    });
});

describe.each([false, true])(
    'DataGrid duplicate keys by keyboard and in query results (#1864, transposed=%s)',
    (transposed) => {
        it('builds a multi-column key from the keyboard', () => {
            const {grid, highlight} = renderGrid({transposed});
            grid.focus();
            // Focus row 1, order_id; widen the range to line_no; turn it into a
            // column selection with Ctrl+Space; open the cell menu with Shift+F10.
            fireEvent.keyDown(grid, {key: transposed ? 'ArrowRight' : 'ArrowDown'});
            fireEvent.keyDown(grid, {key: transposed ? 'ArrowDown' : 'ArrowRight', shiftKey: true});
            fireEvent.keyDown(grid, {key: ' ', ctrlKey: true});
            fireEvent.keyDown(grid, {key: 'F10', shiftKey: true});
            fireEvent.click(
                screen.getByText(en.dataGrid.duplicateKeys.menuColumns.replace('{{count}}', '2')),
            );
            expect(
                screen.getByRole('search', {name: en.dataGrid.duplicateKeys.label}),
            ).toHaveTextContent('Repeated keys: 2 · Rows: 5');
            expect(highlight()).toEqual([...KEY_CELLS].sort());
        });

        it('works on a read-only query result with no table or primary key', () => {
            const {checkKey, highlight, header} = renderGrid({
                transposed,
                readonly: true,
                tableName: undefined,
                pkColumns: undefined,
            });
            fireEvent.contextMenu(header(0));
            expect(screen.getByText(en.dataGrid.duplicateKeys.menu)).toBeInTheDocument();
            fireEvent.keyDown(document.activeElement ?? document.body, {key: 'Escape'});
            expect(checkKey(0, 1)).toHaveTextContent('Repeated keys: 2 · Rows: 5');
            expect(highlight()).toEqual([...KEY_CELLS].sort());
        });

        it('closes Find when it opens', () => {
            const {checkKey, grid} = renderGrid({transposed});
            fireEvent.keyDown(grid, {key: 'f', ctrlKey: true});
            expect(screen.getByRole('search', {name: en.dataGrid.find.label})).toBeInTheDocument();
            checkKey(0, 1);
            expect(
                screen.queryByRole('search', {name: en.dataGrid.find.label}),
            ).not.toBeInTheDocument();
            expect(
                screen.getByRole('search', {name: en.dataGrid.duplicateKeys.label}),
            ).toBeInTheDocument();
        });

        it('checks the loaded values, not pending edits', () => {
            // Row 2 is edited from (42, 8) to (42, 7) but not saved: the check
            // still reads (42, 8), as the edit may never be saved.
            const pkKey = serializePkKey(buildPkMap(['order_id', 'line_no'], LINES[1], [0, 1]));
            const {checkKey} = renderGrid({
                transposed,
                pendingChanges: {
                    [pkKey]: {pkOriginalValue: {order_id: 42, line_no: 8}, changes: {line_no: 7}},
                },
            });
            expect(checkKey(0, 1)).toHaveTextContent('Repeated keys: 2 · Rows: 5');
        });

        it('moves to a visible cell when every key column is hidden', async () => {
            const {checkKey, highlight, rerender} = renderGrid({transposed});
            checkKey(0, 1);
            rerender({hiddenColumns: new Set([0, 1])});
            const noteCells = ['0', '3', '5', '6', '7'].map((row) => `${row}:2:match`);
            // Every duplicate row is marked in its first visible cell, note.
            expect(highlight()).toEqual(noteCells);
            fireEvent.click(screen.getByRole('button', {name: en.dataGrid.duplicateKeys.next}));
            expect(highlight()).toEqual(
                noteCells.map((cell) => (cell === '0:2:match' ? '0:2:current' : cell)),
            );
            await expectRevealed(0, 2);
        });
    },
);

describe('DataGrid duplicate keys with repeated column names (#1864)', () => {
    it('tells the columns apart by position', () => {
        const {checkKey, highlight} = renderGrid({
            columns: ['id', 'id'],
            data: [
                [1, 5],
                [1, 6],
                [2, 5],
            ],
            pkColumns: undefined,
        });
        const bar = checkKey(1);
        expect(bar).toHaveTextContent('id (column 2)');
        expect(highlight()).toEqual(['0:1:match', '2:1:match']);
    });
});
