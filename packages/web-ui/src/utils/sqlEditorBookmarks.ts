import type * as Monaco from 'monaco-editor';

/**
 * Line bookmarks in the SQL editor (#1868). They are decorations on the tab's
 * own model, so they follow edits, belong to that tab only and go away with
 * it. Nothing is written to the text, the undo history or any file.
 */

/** Monaco action ids; the editor shortcuts and the command palette run these. */
export const SQL_BOOKMARK_ACTIONS = {
    toggle: 'tabularis.toggleBookmark',
    next: 'tabularis.nextBookmark',
    previous: 'tabularis.previousBookmark',
    clear: 'tabularis.clearBookmarks',
} as const;

export type SqlBookmarkCommand = keyof typeof SQL_BOOKMARK_ACTIONS;

/** Shortcut ids in `shortcuts.json`, by command. */
export const SQL_BOOKMARK_SHORTCUTS: Record<SqlBookmarkCommand, string> = {
    toggle: 'toggle_bookmark',
    next: 'next_bookmark',
    previous: 'previous_bookmark',
    clear: 'clear_bookmarks',
};

/**
 * Runs a bookmark action from outside the editor (the command palette) and
 * hands focus back to it. With the results maximized the editor is hidden: a
 * move to a mark shows it first, and moves once it has its size again so the
 * mark is scrolled into view.
 */
export function runSqlBookmarkCommand(
    editor: Pick<Monaco.editor.IStandaloneCodeEditor, 'focus' | 'trigger' | 'layout'> | undefined,
    command: SqlBookmarkCommand,
    {isEditorOpen, openEditor}: {isEditorOpen: boolean; openEditor: () => void},
): void {
    const run = () => {
        editor?.focus();
        editor?.trigger('commandPalette', SQL_BOOKMARK_ACTIONS[command], null);
    };
    if (isEditorOpen || command === 'toggle' || command === 'clear') {
        run();
        return;
    }
    openEditor();
    requestAnimationFrame(() => {
        editor?.layout();
        run();
    });
}

/** The bookmark after `line` (or before it), wrapping around at either end. */
export function getAdjacentBookmarkLine(
    lines: readonly number[],
    line: number,
    direction: 1 | -1,
): number | null {
    if (lines.length === 0) return null;
    const sorted = [...lines].sort((a, b) => a - b);
    if (direction === 1) return sorted.find((mark) => mark > line) ?? sorted[0];
    for (let index = sorted.length - 1; index >= 0; index--) {
        if (sorted[index] < line) return sorted[index];
    }
    return sorted[sorted.length - 1];
}

type Position = {lineNumber: number; column: number};

const isBefore = (a: Position, b: Position) =>
    a.lineNumber < b.lineNumber || (a.lineNumber === b.lineNumber && a.column <= b.column);

/**
 * Whether an edit removed line `line` (numbered as before the edit). Clearing a
 * line's text keeps the line; removing its line break with all of its text, or
 * the whole line, does not.
 */
export function isLineDeletedByEdit(
    change: {range: Monaco.IRange},
    line: number,
    lineMaxColumn: number,
): boolean {
    const {range} = change;
    const start = {lineNumber: range.startLineNumber, column: range.startColumn};
    const end = {lineNumber: range.endLineNumber, column: range.endColumn};
    if (!isBefore(start, {lineNumber: line, column: 1})) return false;
    if (end.lineNumber > line) return true;
    return end.lineNumber === line && start.lineNumber < line && end.column >= lineMaxColumn;
}

type EditSpan = {range: Monaco.IRange; offset: number; end: number};

/**
 * The ranges one batch of edits covers, in the text before the batch, with
 * overlapping or touching ranges joined: a multi-range cut that removes a line
 * in two pieces removes it as a whole.
 */
export function joinEditRanges(
    changes: readonly {range: Monaco.IRange; rangeOffset: number; rangeLength: number}[],
): EditSpan[] {
    const spans: EditSpan[] = [];
    for (const change of [...changes].sort((a, b) => a.rangeOffset - b.rangeOffset)) {
        const end = change.rangeOffset + change.rangeLength;
        const last = spans[spans.length - 1];
        if (last && change.rangeOffset <= last.end) {
            if (end > last.end) {
                last.range = {
                    ...last.range,
                    endLineNumber: change.range.endLineNumber,
                    endColumn: change.range.endColumn,
                };
                last.end = end;
            }
        } else {
            spans.push({range: {...change.range}, offset: change.rangeOffset, end});
        }
    }
    return spans;
}

export interface SqlBookmarks {
    /** Marked lines, in order. */
    lines: () => number[];
    toggle: (line: number) => void;
    clear: () => void;
    dispose: () => void;
}

/** Bookmarks on one text model. `onChange` gets the marked lines after every change. */
export function createSqlBookmarks(
    model: Monaco.editor.ITextModel,
    monaco: Pick<typeof Monaco, 'Range' | 'editor'>,
    {
        initialLines = [],
        onChange,
    }: {initialLines?: readonly number[]; onChange?: (lines: number[]) => void} = {},
): SqlBookmarks {
    const options: Monaco.editor.IModelDecorationOptions = {
        isWholeLine: true,
        linesDecorationsClassName: 'sql-bookmark-marker',
        // Typing at either end stays outside, so a line break typed at the start
        // of the line moves the mark down with the text.
        stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
    };
    let ids: string[] = [];
    // Each mark's line and its width before the next edit, to tell a deleted line.
    let before: {line: number; maxColumn: number}[] = [];
    // The text length before the next edit, to tell a whole-text replace.
    let lengthBefore = 0;

    const currentLines = () =>
        ids.flatMap((id) => {
            const range = model.getDecorationRange(id);
            return range ? [range.startLineNumber] : [];
        });
    const set = (lines: readonly number[]) => {
        const unique = [...new Set(lines)].sort((a, b) => a - b);
        ids = model.deltaDecorations(
            ids,
            unique.map((line) => ({
                range: new monaco.Range(line, 1, line, model.getLineMaxColumn(line)),
                options,
            })),
        );
        before = unique.map((line) => ({line, maxColumn: model.getLineMaxColumn(line)}));
        lengthBefore = model.getValueLength();
        onChange?.(unique);
    };
    const lineCount = model.getLineCount();
    if (initialLines.length > 0) set(initialLines.filter((line) => line >= 1 && line <= lineCount));

    const listener = model.onDidChangeContent((event) => {
        if (ids.length === 0) return;
        const spans = joinEditRanges(event.changes);
        // Replacing the whole text (Format SQL, a new value) is a new text, even
        // on a single line. Typing into an empty text is not.
        if (
            lengthBefore > 0 &&
            spans.some((span) => span.offset === 0 && span.end === lengthBefore)
        ) {
            set([]);
            return;
        }
        // A deleted line's mark would land on a neighbour: drop it instead, and
        // keep one mark per line. A line split in two keeps the mark on its first part.
        const kept = ids.flatMap((id, index) => {
            const range = model.getDecorationRange(id);
            const mark = before[index];
            const deleted =
                !range ||
                (mark !== undefined &&
                    spans.some((span) => isLineDeletedByEdit(span, mark.line, mark.maxColumn)));
            return deleted ? [] : [range.startLineNumber];
        });
        set(kept);
    });

    return {
        lines: () => [...new Set(currentLines())].sort((a, b) => a - b),
        toggle: (line) => {
            const lines = currentLines();
            set(lines.includes(line) ? lines.filter((mark) => mark !== line) : [...lines, line]);
        },
        clear: () => set([]),
        dispose: () => {
            listener.dispose();
            if (!model.isDisposed()) model.deltaDecorations(ids, []);
            ids = [];
            before = [];
        },
    };
}

// Marks of open tabs, in memory only, so they come back when a tab's editor is
// mounted again (after leaving the editor page or switching connection). Each
// keeps the text its lines belong to: the tab's saved query can lag behind the
// editor, and lines of another text would point at the wrong statements.
const savedBookmarks = new Map<string, {lines: number[]; text: string}>();

/** Forgets the marks of closed tabs. */
export function forgetSqlBookmarks(tabIds: readonly string[]): void {
    for (const tabId of tabIds) savedBookmarks.delete(tabId);
}

interface BookmarkLabels {
    toggle: string;
    next: string;
    previous: string;
    clear: string;
}

/**
 * Adds the bookmark actions to an editor. Moving to a mark puts the cursor at
 * the start of its text; toggling and clearing never move the cursor. With a
 * `tabId`, the marks are kept for that tab until `forgetSqlBookmarks` drops it.
 */
export function installSqlEditorBookmarks(
    editor: Monaco.editor.IStandaloneCodeEditor,
    monaco: Pick<typeof Monaco, 'Range' | 'editor'>,
    labels: BookmarkLabels,
    tabId?: string,
): Monaco.IDisposable {
    let bookmarks: SqlBookmarks | null = null;
    const save = (model: Monaco.editor.ITextModel, lines: number[]) => {
        if (tabId === undefined) return;
        if (lines.length > 0) savedBookmarks.set(tabId, {lines, text: model.getValue()});
        else savedBookmarks.delete(tabId);
    };
    const attach = (restore: boolean) => {
        bookmarks?.dispose();
        const model = editor.getModel();
        if (!model) {
            bookmarks = null;
            return;
        }
        const saved = restore && tabId !== undefined ? savedBookmarks.get(tabId) : undefined;
        const matches = saved !== undefined && saved.text === model.getValue();
        if (tabId !== undefined && saved && !matches) savedBookmarks.delete(tabId);
        bookmarks = createSqlBookmarks(model, monaco, {
            initialLines: matches ? saved.lines : [],
            onChange: (lines) => save(model, lines),
        });
    };
    attach(true);

    const move = (direction: 1 | -1) => {
        const model = editor.getModel();
        const position = editor.getPosition();
        if (!bookmarks || !model || !position) return;
        const line = getAdjacentBookmarkLine(bookmarks.lines(), position.lineNumber, direction);
        if (line === null) return;
        const column = model.getLineFirstNonWhitespaceColumn(line) || 1;
        editor.setPosition({lineNumber: line, column});
        editor.revealLineInCenterIfOutsideViewport(line);
        editor.focus();
    };

    const disposables: Monaco.IDisposable[] = [
        editor.onDidChangeModel(() => attach(false)),
        editor.addAction({
            id: SQL_BOOKMARK_ACTIONS.toggle,
            label: labels.toggle,
            contextMenuGroupId: 'navigation',
            contextMenuOrder: 10,
            run: (ed) => {
                const line = ed.getPosition()?.lineNumber;
                if (line) bookmarks?.toggle(line);
            },
        }),
        editor.addAction({id: SQL_BOOKMARK_ACTIONS.next, label: labels.next, run: () => move(1)}),
        editor.addAction({
            id: SQL_BOOKMARK_ACTIONS.previous,
            label: labels.previous,
            run: () => move(-1),
        }),
        editor.addAction({
            id: SQL_BOOKMARK_ACTIONS.clear,
            label: labels.clear,
            run: () => bookmarks?.clear(),
        }),
    ];

    return {
        dispose: () => {
            for (const disposable of disposables) disposable.dispose();
            bookmarks?.dispose();
            bookmarks = null;
        },
    };
}
