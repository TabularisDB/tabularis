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
