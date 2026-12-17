import {optionsFor, skipTrivia, type DialectInput, type Statement} from './sqlSplitter';

/** Longest preview kept per statement; the list truncates further with CSS. */
export const STATEMENT_PREVIEW_LENGTH = 160;

export interface StatementOutlineEntry {
    /** Stable per script position, so two identical statements stay distinct. */
    readonly id: string;
    /** Offset of the statement's first code character: where the caret lands. */
    readonly offset: number;
    /** Offset where the statement's range opens, comments included. */
    readonly start: number;
    /** 1-based line of `offset`. */
    readonly line: number;
    /** The statement's code on one line. */
    readonly preview: string;
    /** The statement's code as written, to tell statements apart after an edit. */
    readonly text: string;
}

/**
 * One entry per statement that has code, in script order. `statements` comes
 * from the editor's own splitter (`splitBatches` for the active dialect), so
 * the boundaries match the run buttons. Statements made only of comments get no
 * entry. Reads the source once: line numbers are counted between neighbours.
 */
export function buildStatementOutline(
    source: string,
    statements: readonly Statement[],
    dialect: DialectInput,
): StatementOutlineEntry[] {
    const options = optionsFor(dialect);
    const entries: StatementOutlineEntry[] = [];
    let line = 1;
    let countedTo = 0;
    for (const {range} of statements) {
        // The splitter's own comment rules: nested block comments, and MySQL's
        // executable `/*! ... */`, which is code.
        const text = source.slice(range.start, range.end);
        const codeStart = skipTrivia(text, 0, options);
        const code = text.slice(codeStart);
        if (!code.trim()) continue;
        const offset = range.start + codeStart;
        // Counts \r\n, \r and \n alike, as the editor's line breaks do.
        line += source.slice(countedTo, offset).match(/\r\n|\r|\n/g)?.length ?? 0;
        countedTo = offset;
        const flat = code.replace(/\s+/g, ' ').trim();
        entries.push({
            id: `statement-${offset}`,
            offset,
            start: range.start,
            line,
            text: code,
            preview:
                flat.length > STATEMENT_PREVIEW_LENGTH
                    ? `${flat.slice(0, STATEMENT_PREVIEW_LENGTH)}…`
                    : flat,
        });
    }
    return entries;
}

/** Entries whose preview contains every word of `query`, ignoring case. */
export function filterStatementOutline(
    entries: readonly StatementOutlineEntry[],
    query: string,
): readonly StatementOutlineEntry[] {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) return entries;
    return entries.filter(({preview}) => {
        const text = preview.toLowerCase();
        return words.every((word) => text.includes(word));
    });
}

/**
 * Index of the entry the caret belongs to, resolved like `findStatementAtOffset`:
 * a caret between statements belongs to the one before, and a caret ahead of the
 * first belongs to the first. -1 when there are no entries.
 */
export function findCurrentOutlineIndex(
    entries: readonly StatementOutlineEntry[],
    caretOffset: number,
): number {
    if (entries.length === 0) return -1;
    let current = 0;
    while (current + 1 < entries.length && entries[current + 1].start <= caretOffset) current++;
    return current;
}
