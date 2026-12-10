// Rewrites SQL onto one line for pasting into logs, application strings,
// shell commands and chat (#1696). Reuses the splitter's tokenizer so the
// quote, dollar-quote and comment rules stay defined in exactly one place.

import {
    isDialect,
    optionsFor,
    type DialectInput,
    type DialectOptions,
    type TokenKind,
} from './sqlSplitter';
import {scanToken, type TokenizerState} from './sqlSplitter/tokenizer';

/** Monaco action id of the editor's Compact SQL action. */
export const COMPACT_SQL_ACTION_ID = 'tabularis.compactSql';

/**
 * The lexing rules for `input`. Editors without a dialect (notebook cells,
 * modals) use the conservative generic rules, as the invisible character
 * cleanup does, rather than the PostgreSQL default of the splitter.
 */
function lexingOptions(input: DialectInput): DialectOptions {
    const known =
        typeof input === 'object'
            ? input.declared || input.dialect !== undefined
            : isDialect(input);
    return optionsFor(known ? input : 'generic');
}

/**
 * Puts a space between every adjacent `*` and `/`, so comment text can
 * neither close the block comment it is moved into nor open a nested one
 * (PostgreSQL and SQL Server nest block comments).
 */
function breakCommentMarkers(text: string): string {
    return text.replace(/\*(?=\/)|\/(?=\*)/g, '$& ');
}

/**
 * A `-- text` or MySQL `# text` line comment rewritten as a block comment
 * holding `text`, or an empty string when the comment has no text. The
 * space after the opening marker keeps the result from reading as a MySQL
 * executable comment or an optimizer hint.
 */
function lineCommentAsBlock(comment: string): string {
    const body = comment.slice(comment.startsWith('#') ? 1 : 2).trim();
    return body === '' ? '' : `/* ${breakCommentMarkers(body)} */`;
}

/**
 * Whether the block comment at `position` is one MariaDB runs (it opens
 * with `/*M!`), so its text is SQL and must be kept as written. MySQL's
 * executable comments (opening with `/*!`) arrive as a `data` token
 * instead (see `scanToken`).
 */
function isExecutableComment(sql: string, position: number, options: DialectOptions): boolean {
    return options.executableComments && sql.startsWith('/*M!', position);
}

/** Batch separators that must stand on their own line. */
const LINE_DELIMITERS: ReadonlySet<TokenKind> = new Set<TokenKind>([
    'setDelimiter',
    'goDelimiter',
    'slashDelimiter',
]);

/** A part of a document, as offsets from its start (`end` excluded). */
export interface CompactSqlRange {
    start: number;
    end: number;
}

/**
 * Whether a `separator` dropped at the edge of a compacted range must be
 * kept because `neighbour`, the character just outside it, would otherwise
 * run into the compacted text. Nothing is needed at the document edges.
 */
function keepsSeparator(separator: '' | ' ' | '\n', neighbour: string | undefined): boolean {
    if (separator === '' || neighbour === undefined) return false;
    return separator === '\n' ? neighbour !== '\n' && neighbour !== '\r' : !/\s/.test(neighbour);
}

/**
 * Return `sql` on a single line:
 * - runs of whitespace and line breaks become one space, and leading and
 *   trailing whitespace is removed;
 * - string literals, quoted identifiers, dollar-quoted bodies and
 *   executable comments are kept exactly as written;
 * - `--` and `#` line comments become block comments, so they cannot
 *   comment out the code that follows them on the same line; whitespace
 *   inside block comments is collapsed too.
 *
 * Client-side batch separators that must stand on their own line (`GO`,
 * Oracle's `/`, `DELIMITER` and `SET TERM`) keep a line break before and
 * after them, so a script that holds them is not changed in meaning. So does
 * a line break between two string literals, which PostgreSQL and the SQL
 * standard read as one concatenated literal (`'foo'\n'bar'`).
 *
 * With `range`, only that part of `sql` is compacted and returned, but it is
 * read in the context of the whole document: a range that starts or ends
 * inside a string or a comment keeps that part as written, and whitespace at
 * its edges stays as one separator when the text outside would otherwise
 * join the compacted text (`SELECT\n  ` before `id` keeps a space).
 *
 * `dialect` is a dialect name or a resolved syntax (`resolveSqlSyntax`).
 */
export function compactSql(sql: string, dialect?: DialectInput, range?: CompactSqlRange): string {
    const options = lexingOptions(dialect);
    const state: TokenizerState = {delimiter: ';', lineLeading: true};
    const rangeStart = Math.max(0, range?.start ?? 0);
    const rangeEnd = Math.min(sql.length, range?.end ?? sql.length);
    let out = '';
    // The separator owed before the next emitted text. A line break wins
    // over a space; nothing is owed at the start or kept at the end.
    let gap: '' | ' ' | '\n' = '';
    // The separator owed before the first emitted text, kept when the text
    // just before the range needs it.
    let leading: '' | ' ' | '\n' = '';
    const owe = (separator: ' ' | '\n'): void => {
        if (gap !== '\n') gap = separator;
    };
    const emit = (text: string): void => {
        if (out.length > 0) out += gap;
        else leading = gap;
        out += text;
        gap = '';
    };
    // The last token that was not whitespace, and whether a line break
    // follows it: two string literals with one between them are one value.
    let lastKind: TokenKind | null = null;
    let lineBreakSince = false;
    // Whether the range ends inside a token, so nothing follows it.
    let endsInToken = false;

    let position = 0;
    while (position < rangeEnd) {
        const token = scanToken(sql, position, options, state);
        if (token === null) break;
        const tokenEnd = position + token.length;

        if (tokenEnd <= rangeStart) {
            // Before the range: a line comment, which stays as written, and a
            // batch separator make the range keep the line break after them.
            gap = token.kind === 'lineComment' || LINE_DELIMITERS.has(token.kind) ? '\n' : '';
        } else if (position < rangeStart || tokenEnd > rangeEnd) {
            // Cut by an edge of the range: keep the part inside as written.
            const delimiter = LINE_DELIMITERS.has(token.kind);
            // A range ending inside a batch separator must still start its line.
            if (delimiter && position >= rangeStart) owe('\n');
            emit(sql.slice(Math.max(position, rangeStart), Math.min(tokenEnd, rangeEnd)));
            // One starting inside it keeps what follows on a new line.
            if (token.kind === 'lineComment' || (delimiter && tokenEnd <= rangeEnd)) owe('\n');
            endsInToken = tokenEnd > rangeEnd;
        } else {
            const text = sql.slice(position, tokenEnd);
            switch (token.kind) {
                case 'whitespace':
                case 'eoln':
                    owe(' ');
                    break;
                case 'lineComment': {
                    const block = lineCommentAsBlock(text);
                    owe(' ');
                    if (block === '') break;
                    if (state.delimiter.length > 0 && block.startsWith(state.delimiter)) {
                        // The delimiter is read before comments, so a `/`
                        // delimiter would split the statement at `/*`: keep
                        // the comment as written, with its line break.
                        emit(text.trimEnd());
                        owe('\n');
                    } else {
                        emit(block);
                        owe(' ');
                    }
                    break;
                }
                case 'blockComment':
                    emit(
                        isExecutableComment(sql, position, options)
                            ? text
                            : text.replace(/\s+/g, ' '),
                    );
                    break;
                case 'setDelimiter':
                case 'goDelimiter':
                case 'slashDelimiter':
                    owe('\n');
                    emit(text.trim());
                    owe('\n');
                    break;
                case 'string':
                    if (lastKind === 'string' && lineBreakSince) owe('\n');
                    emit(text);
                    break;
                case 'delimiter':
                case 'data':
                    emit(text);
                    break;
            }
        }

        if (token.kind === 'eoln') {
            state.lineLeading = true;
            lineBreakSince = true;
        } else if (token.kind !== 'whitespace') {
            if (token.kind === 'setDelimiter' && token.value !== undefined) {
                state.delimiter = token.value;
            }
            state.lineLeading = false;
            lastKind = token.kind;
            lineBreakSince = false;
        }

        position = tokenEnd;
    }

    const before = sql[rangeStart - 1];
    const head = keepsSeparator(leading, before) ? leading : '';
    if (endsInToken) return head + out;
    if (rangeEnd < sql.length) {
        // Indentation before a separator or literal does not hide it.
        const lookahead = {...state};
        let at = rangeEnd;
        let next = scanToken(sql, at, options, lookahead);
        while (next?.kind === 'whitespace') {
            at += next.length;
            next = scanToken(sql, at, options, lookahead);
        }
        // A string literal right after the range continues one inside or
        // before it across the line break.
        if (lastKind === 'string' && lineBreakSince && next?.kind === 'string') owe('\n');
        // A batch separator right after the range must still start its line.
        if (next !== null && LINE_DELIMITERS.has(next.kind)) owe('\n');
    }
    const after = rangeEnd < sql.length ? sql[rangeEnd] : undefined;
    if (out === '') {
        return keepsSeparator(gap, before) && keepsSeparator(gap, after) ? gap : '';
    }
    const tail = keepsSeparator(gap, after) ? gap : '';
    return head + out + tail;
}
