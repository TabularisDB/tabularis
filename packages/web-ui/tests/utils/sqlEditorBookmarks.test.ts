import {beforeAll, describe, expect, it, vi} from 'vitest';
import type * as Monaco from 'monaco-editor';
import {
    SQL_BOOKMARK_ACTIONS,
    createSqlBookmarks,
    forgetSqlBookmarks,
    getAdjacentBookmarkLine,
    installSqlEditorBookmarks,
    isLineDeletedByEdit,
    runSqlBookmarkCommand,
} from '@/utils/sqlEditorBookmarks';

// The real text model, so marks move with edits exactly as in the editor.
// Loading it can take well over the default hook timeout when the whole suite runs.
vi.unmock('monaco-editor');
let monaco: typeof Monaco;
beforeAll(async () => {
    monaco =
        (await import('monaco-editor/esm/vs/editor/editor.api.js')) as unknown as typeof Monaco;
}, 60_000);

const SQL = [
    'WITH recent AS (', // 1
    '  SELECT * FROM orders', // 2
    ')', // 3
    'SELECT o.id', // 4
    'FROM recent o', // 5
    'JOIN customers c ON c.id = o.customer_id', // 6
    'WHERE o.total > 10;', // 7
].join('\n');

const edit = (
    model: Monaco.editor.ITextModel,
    range: [number, number, number, number],
    text: string,
) => {
    model.pushEditOperations([], [{range: new monaco.Range(...range), text}], () => null);
};

describe('getAdjacentBookmarkLine', () => {
    it('finds the next and previous mark and wraps at both ends', () => {
        expect(getAdjacentBookmarkLine([85, 12, 310], 50, 1)).toBe(85);
        expect(getAdjacentBookmarkLine([85, 12, 310], 50, -1)).toBe(12);
        expect(getAdjacentBookmarkLine([85, 12, 310], 310, 1)).toBe(12);
        expect(getAdjacentBookmarkLine([85, 12, 310], 12, -1)).toBe(310);
    });

    it('stays on a single mark and returns null without marks', () => {
        expect(getAdjacentBookmarkLine([7], 7, 1)).toBe(7);
        expect(getAdjacentBookmarkLine([7], 7, -1)).toBe(7);
        expect(getAdjacentBookmarkLine([], 3, 1)).toBeNull();
    });
});

describe('runSqlBookmarkCommand', () => {
    const fakeEditor = () => {
        const calls: string[] = [];
        return {
            calls,
            focus: vi.fn(() => calls.push('focus')),
            layout: vi.fn(() => calls.push('layout')),
            trigger: vi.fn((_source: string, id: string) => calls.push(id)),
        };
    };

    it('runs the action at once while the editor is shown', () => {
        const editor = fakeEditor();
        const openEditor = vi.fn();
        runSqlBookmarkCommand(editor as never, 'next', {isEditorOpen: true, openEditor});
        expect(editor.calls).toEqual(['focus', SQL_BOOKMARK_ACTIONS.next]);
        expect(openEditor).not.toHaveBeenCalled();
    });

    it('shows a hidden editor before moving to a mark, and moves once it has its size', () => {
        vi.useFakeTimers({toFake: ['requestAnimationFrame']});
        try {
            const editor = fakeEditor();
            const openEditor = vi.fn();
            runSqlBookmarkCommand(editor as never, 'previous', {isEditorOpen: false, openEditor});
            expect(openEditor).toHaveBeenCalledTimes(1);
            expect(editor.calls).toEqual([]);
            vi.advanceTimersToNextFrame();
            expect(editor.calls).toEqual(['layout', 'focus', SQL_BOOKMARK_ACTIONS.previous]);
        } finally {
            vi.useRealTimers();
        }
    });

    it('toggles and clears without showing a hidden editor', () => {
        const editor = fakeEditor();
        const openEditor = vi.fn();
        runSqlBookmarkCommand(editor as never, 'clear', {isEditorOpen: false, openEditor});
        expect(openEditor).not.toHaveBeenCalled();
        expect(editor.calls).toEqual(['focus', SQL_BOOKMARK_ACTIONS.clear]);
    });
});

describe('isLineDeletedByEdit', () => {
    const change = (range: [number, number, number, number]) => ({
        range: {
            startLineNumber: range[0],
            startColumn: range[1],
            endLineNumber: range[2],
            endColumn: range[3],
        },
    });

    it('counts a removed line, but not a line whose text was cleared', () => {
        expect(isLineDeletedByEdit(change([3, 1, 4, 1]), 3, 9)).toBe(true);
        expect(isLineDeletedByEdit(change([2, 5, 3, 9]), 3, 9)).toBe(true);
        expect(isLineDeletedByEdit(change([3, 1, 3, 9]), 3, 9)).toBe(false);
        expect(isLineDeletedByEdit(change([2, 5, 3, 4]), 3, 9)).toBe(false);
        expect(isLineDeletedByEdit(change([4, 1, 5, 1]), 3, 9)).toBe(false);
    });
});

describe('createSqlBookmarks', () => {
    it('toggles marks on lines', () => {
        const model = monaco.editor.createModel(SQL, 'sql');
        const marks = createSqlBookmarks(model, monaco);
        marks.toggle(6);
        marks.toggle(2);
        expect(marks.lines()).toEqual([2, 6]);
        marks.toggle(6);
        expect(marks.lines()).toEqual([2]);
        model.dispose();
    });

    it('moves marks with lines inserted above them', () => {
        const model = monaco.editor.createModel(SQL, 'sql');
        const marks = createSqlBookmarks(model, monaco);
        marks.toggle(5);
        marks.toggle(7);
        edit(model, [1, 1, 1, 1], '-- tuning\n-- step 2\n');
        expect(marks.lines()).toEqual([7, 9]);
        // A line break typed at the start of a marked line moves the mark with its text.
        edit(model, [7, 1, 7, 1], '\n');
        expect(marks.lines()).toEqual([8, 10]);
        // One typed at the end, or text typed on the line, leaves it in place.
        edit(model, [8, 14, 8, 14], '\n');
        edit(model, [11, 1, 11, 1], 'AND ');
        expect(marks.lines()).toEqual([8, 11]);
        model.dispose();
    });

    it('drops the mark of a deleted line instead of moving it to a neighbour', () => {
        const model = monaco.editor.createModel(SQL, 'sql');
        const marks = createSqlBookmarks(model, monaco);
        marks.toggle(4);
        marks.toggle(6);
        edit(model, [6, 1, 7, 1], '');
        expect(marks.lines()).toEqual([4]);
        // Joining a line with all of its text into the one above removes it too.
        edit(model, [3, 2, 4, 12], '');
        expect(marks.lines()).toEqual([]);
        // Undo brings the lines back, but not their marks.
        model.undo();
        model.undo();
        expect(model.getValue()).toBe(SQL);
        expect(marks.lines()).toEqual([]);
        model.dispose();
    });

    it('clears every mark when the whole text is replaced, as Format SQL does', () => {
        const model = monaco.editor.createModel(SQL, 'sql');
        const marks = createSqlBookmarks(model, monaco);
        marks.toggle(2);
        marks.toggle(7);
        const {startLineNumber, startColumn, endLineNumber, endColumn} = model.getFullModelRange();
        edit(model, [startLineNumber, startColumn, endLineNumber, endColumn], SQL.toLowerCase());
        expect(marks.lines()).toEqual([]);
        model.dispose();
    });

    it('clears the mark when a single-line text is replaced as a whole', () => {
        const model = monaco.editor.createModel('select 1;', 'sql');
        const marks = createSqlBookmarks(model, monaco);
        marks.toggle(1);
        edit(model, [1, 1, 1, 10], 'SELECT 1;');
        expect(marks.lines()).toEqual([]);
        model.dispose();
    });

    it('keeps the mark while typing into an empty text or at the end of one line', () => {
        const model = monaco.editor.createModel('', 'sql');
        const marks = createSqlBookmarks(model, monaco);
        marks.toggle(1);
        edit(model, [1, 1, 1, 1], 's');
        edit(model, [1, 2, 1, 2], 'elect 1;');
        expect(model.getValue()).toBe('select 1;');
        expect(marks.lines()).toEqual([1]);
        model.dispose();
    });

    it('drops the mark of a line a multi-range cut removes in two pieces', () => {
        const model = monaco.editor.createModel('x\nabc\ny', 'sql');
        const marks = createSqlBookmarks(model, monaco);
        marks.toggle(2);
        // One batch, as the editor's cut sends it for two selections.
        model.pushEditOperations(
            [],
            [
                {range: new monaco.Range(2, 1, 2, 4), text: ''},
                {range: new monaco.Range(2, 4, 3, 1), text: ''},
            ],
            () => null,
        );
        expect(model.getValue()).toBe('x\ny');
        expect(marks.lines()).toEqual([]);
        model.dispose();
    });

    it('keeps the mark on a line whose text is cleared or replaced', () => {
        const model = monaco.editor.createModel(SQL, 'sql');
        const marks = createSqlBookmarks(model, monaco);
        marks.toggle(5);
        edit(model, [5, 1, 5, 14], '');
        expect(marks.lines()).toEqual([5]);
        edit(model, [5, 1, 5, 1], 'FROM orders o');
        expect(marks.lines()).toEqual([5]);
        model.dispose();
    });

    it('keeps one mark when two marked lines are joined', () => {
        const model = monaco.editor.createModel(SQL, 'sql');
        const marks = createSqlBookmarks(model, monaco);
        marks.toggle(4);
        marks.toggle(5);
        // Removing only the line break keeps both texts on line 4.
        edit(model, [4, 12, 5, 1], ' ');
        expect(marks.lines()).toEqual([4]);
        model.dispose();
    });

    it('leaves the SQL and the undo history unchanged', () => {
        const model = monaco.editor.createModel(SQL, 'sql');
        const marks = createSqlBookmarks(model, monaco);
        const changed = vi.fn();
        model.onDidChangeContent(changed);
        const version = model.getAlternativeVersionId();
        marks.toggle(3);
        marks.toggle(6);
        marks.toggle(3);
        marks.clear();
        expect(model.getValue()).toBe(SQL);
        expect(model.getAlternativeVersionId()).toBe(version);
        expect(model.canUndo()).toBe(false);
        expect(changed).not.toHaveBeenCalled();
        expect(marks.lines()).toEqual([]);
        model.dispose();
    });

    it('keeps marks apart per model and removes them on dispose', () => {
        const first = monaco.editor.createModel(SQL, 'sql');
        const second = monaco.editor.createModel(SQL, 'sql');
        const firstMarks = createSqlBookmarks(first, monaco);
        const secondMarks = createSqlBookmarks(second, monaco);
        firstMarks.toggle(2);
        expect(secondMarks.lines()).toEqual([]);
        const decorated = () =>
            first
                .getAllDecorations()
                .filter((d) => d.options.linesDecorationsClassName === 'sql-bookmark-marker');
        expect(decorated()).toHaveLength(1);
        firstMarks.dispose();
        expect(decorated()).toHaveLength(0);
        first.dispose();
        second.dispose();
    });
});

describe('installSqlEditorBookmarks', () => {
    const setup = (cursorLine: number, tabId?: string, sql = SQL) => {
        const model = monaco.editor.createModel(sql, 'sql');
        const actions = new Map<string, () => void>();
        let position = {lineNumber: cursorLine, column: 3};
        const editor = {
            getModel: () => model,
            getPosition: () => position,
            setPosition: vi.fn((next: typeof position) => {
                position = next;
            }),
            revealLineInCenterIfOutsideViewport: vi.fn(),
            focus: vi.fn(),
            onDidChangeModel: () => ({dispose: vi.fn()}),
            addAction: (action: Monaco.editor.IActionDescriptor) => {
                actions.set(action.id, () => action.run(editor as never));
                return {dispose: vi.fn()};
            },
        };
        const installed = installSqlEditorBookmarks(
            editor as never,
            monaco,
            {toggle: 'Toggle', next: 'Next', previous: 'Previous', clear: 'Clear'},
            tabId,
        );
        const run = (id: keyof typeof SQL_BOOKMARK_ACTIONS) =>
            actions.get(SQL_BOOKMARK_ACTIONS[id])!();
        const moveCursor = (lineNumber: number) => {
            position = {lineNumber, column: 1};
        };
        return {model, editor, installed, run, moveCursor, cursor: () => position};
    };

    it('toggles at the cursor without moving it, then cycles through the marks', () => {
        const {model, editor, run, moveCursor, cursor, installed} = setup(6);
        run('toggle');
        expect(editor.setPosition).not.toHaveBeenCalled();
        moveCursor(2);
        run('toggle');
        moveCursor(4);

        run('next');
        expect(cursor()).toEqual({lineNumber: 6, column: 1});
        expect(editor.revealLineInCenterIfOutsideViewport).toHaveBeenLastCalledWith(6);
        run('next');
        expect(cursor()).toEqual({lineNumber: 2, column: 3});
        run('previous');
        expect(cursor().lineNumber).toBe(6);

        run('clear');
        editor.setPosition.mockClear();
        run('next');
        expect(editor.setPosition).not.toHaveBeenCalled();
        installed.dispose();
        model.dispose();
    });

    it("brings a tab's marks back when its editor is mounted again, until the tab closes", () => {
        const markedLines = (model: Monaco.editor.ITextModel) =>
            model
                .getAllDecorations()
                .filter((d) => d.options.linesDecorationsClassName === 'sql-bookmark-marker')
                .map((d) => d.range.startLineNumber)
                .sort((a, b) => a - b);
        const unmount = ({installed, model}: ReturnType<typeof setup>) => {
            installed.dispose();
            model.dispose();
        };

        const first = setup(2, 'tab-a');
        first.run('toggle');
        first.moveCursor(6);
        first.run('toggle');
        edit(first.model, [1, 1, 1, 1], '-- note\n');
        unmount(first);
        const other = setup(3, 'tab-b');
        expect(markedLines(other.model)).toEqual([]);
        unmount(other);

        const again = setup(1, 'tab-a', `-- note\n${SQL}`);
        expect(markedLines(again.model)).toEqual([3, 7]);
        unmount(again);

        forgetSqlBookmarks(['tab-a']);
        const closed = setup(1, 'tab-a', `-- note\n${SQL}`);
        expect(markedLines(closed.model)).toEqual([]);
        unmount(closed);
    });

    it('does not bring marks back onto a text other than the one they were set on', () => {
        const first = setup(2, 'tab-c');
        first.run('toggle');
        first.installed.dispose();
        first.model.dispose();
        // The tab's saved query can be older than the editor's last text.
        const older = setup(1, 'tab-c', SQL.split('\n').slice(1).join('\n'));
        expect(
            older.model.getAllDecorations().filter((d) => d.options.linesDecorationsClassName),
        ).toEqual([]);
        older.installed.dispose();
        older.model.dispose();
        const same = setup(1, 'tab-c');
        expect(
            same.model.getAllDecorations().filter((d) => d.options.linesDecorationsClassName),
        ).toEqual([]);
        same.installed.dispose();
        same.model.dispose();
    });

    it('removes the marks from the model when it is disposed', () => {
        const {model, run, installed} = setup(3);
        run('toggle');
        expect(
            model
                .getAllDecorations()
                .some((d) => d.options.linesDecorationsClassName === 'sql-bookmark-marker'),
        ).toBe(true);
        installed.dispose();
        expect(
            model
                .getAllDecorations()
                .some((d) => d.options.linesDecorationsClassName === 'sql-bookmark-marker'),
        ).toBe(false);
        model.dispose();
    });
});
