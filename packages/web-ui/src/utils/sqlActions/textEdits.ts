/** A replacement of `sql[start, end)` by `text`, in string offsets. */
export interface SqlTextEdit {
    start: number;
    end: number;
    text: string;
}

export interface TextRange {
    start: number;
    end: number;
}

// Characters that continue a word or a name, so text glued to them would merge with it.
const WORD_CHAR = /[\p{L}\p{N}_$@#]/u;

/**
 * The edit that replaces `sql[start, end)` with `text`, with a space added on
 * each side where `text` would merge with the word next to it (`SELECT"x"`).
 */
export function spacedEdit(sql: string, start: number, end: number, text: string): SqlTextEdit {
    const joins = (a = '', b = '') => WORD_CHAR.test(a) && WORD_CHAR.test(b);
    const before = joins(sql[start - 1], text[0]) ? ' ' : '';
    const after = joins(text[text.length - 1], sql[end]) ? ' ' : '';
    return {start, end, text: `${before}${text}${after}`};
}

export function isWithinRange(span: TextRange, range: TextRange): boolean {
    return span.start >= range.start && span.end <= range.end;
}

/** Applies non-overlapping edits, in any order, to `sql`. */
export function applyTextEdits(sql: string, edits: readonly SqlTextEdit[]): string {
    return [...edits]
        .sort((a, b) => b.start - a.start)
        .reduce(
            (text, edit) => `${text.slice(0, edit.start)}${edit.text}${text.slice(edit.end)}`,
            sql,
        );
}
