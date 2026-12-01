// Rewrites SQL onto one line for pasting into logs, application strings,
// shell commands and chat (#1696). Reuses the splitter's tokenizer so the
// quote, dollar-quote and comment rules stay defined in exactly one place.

import {isDialect, optionsFor, type DialectInput, type DialectOptions} from './sqlSplitter';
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
 * after them, so a script that holds them is not changed in meaning.
 *
 * `dialect` is a dialect name or a resolved syntax (`resolveSqlSyntax`).
 */
export function compactSql(sql: string, dialect?: DialectInput): string {
    const options = lexingOptions(dialect);
    const state: TokenizerState = {delimiter: ';', lineLeading: true};
    let out = '';
    // The separator owed before the next emitted text. A line break wins
    // over a space; nothing is owed at the start or kept at the end.
    let gap: '' | ' ' | '\n' = '';
    const owe = (separator: ' ' | '\n'): void => {
        if (gap !== '\n') gap = separator;
    };
    const emit = (text: string): void => {
        if (out.length > 0) out += gap;
        out += text;
        gap = '';
    };

    let position = 0;
    while (position < sql.length) {
        const token = scanToken(sql, position, options, state);
        if (token === null) break;
        const text = sql.slice(position, position + token.length);

        switch (token.kind) {
            case 'whitespace':
            case 'eoln':
                owe(' ');
                break;
            case 'lineComment': {
                const block = lineCommentAsBlock(text);
                owe(' ');
                if (block !== '') {
                    emit(block);
                    owe(' ');
                }
                break;
            }
            case 'blockComment':
                emit(
                    isExecutableComment(sql, position, options) ? text : text.replace(/\s+/g, ' '),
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
            case 'delimiter':
            case 'data':
                emit(text);
                break;
        }

        if (token.kind === 'eoln') {
            state.lineLeading = true;
        } else if (token.kind !== 'whitespace') {
            if (token.kind === 'setDelimiter' && token.value !== undefined) {
                state.delimiter = token.value;
            }
            state.lineLeading = false;
        }

        position += token.length;
    }

    return out;
}
