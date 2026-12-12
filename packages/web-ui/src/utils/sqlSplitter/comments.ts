import {scanToken, type TokenizerState} from './tokenizer';
import type {DialectOptions} from './index';

export interface SqlCommentSpan {
    readonly start: number;
    readonly end: number;
}

export interface SqlCommentMask {
    readonly text: string;
    readonly trailingLineCommentAtEnd: boolean;
    readonly lineCommentSpans: readonly SqlCommentSpan[];
}

export function maskSqlComments(source: string, options: DialectOptions): SqlCommentMask {
    const masked = source.split('');
    const lineCommentSpans: SqlCommentSpan[] = [];
    const state: TokenizerState = {delimiter: '', lineLeading: false};
    let trailingLineCommentAtEnd = false;
    let index = 0;

    while (index < source.length) {
        const token = scanToken(source, index, options, state);
        if (!token) break;

        const end = index + token.length;
        if (token.kind === 'lineComment' || token.kind === 'blockComment') {
            if (token.kind === 'lineComment') {
                lineCommentSpans.push({start: index, end});
                trailingLineCommentAtEnd = end === source.length;
            } else {
                trailingLineCommentAtEnd = false;
            }

            for (let commentIndex = index; commentIndex < end; commentIndex += 1) {
                if (source[commentIndex] !== '\n' && source[commentIndex] !== '\r') {
                    masked[commentIndex] = ' ';
                }
            }
        } else if (token.kind !== 'whitespace' && token.kind !== 'eoln') {
            trailingLineCommentAtEnd = false;
        }

        index = end;
    }

    return {
        text: masked.join(''),
        trailingLineCommentAtEnd,
        lineCommentSpans,
    };
}

export function getTrailingLineCommentEnding(
    source: string,
    options: DialectOptions,
): string | null {
    const trailingWhitespaceStart = source.trimEnd().length;
    const trailingWhitespace = source.slice(trailingWhitespaceStart);
    const lineBreakOffset = trailingWhitespace.search(/[\r\n]/);
    if (lineBreakOffset === -1) return null;

    const lineBreakStart = trailingWhitespaceStart + lineBreakOffset;
    if (
        !maskSqlComments(source, options).lineCommentSpans.some(
            (span) => span.end === lineBreakStart,
        )
    ) {
        return null;
    }

    if (source.startsWith('\r\n', lineBreakStart)) return '\r\n';
    return source[lineBreakStart];
}

/**
 * Whether appending SQL directly after `source` would put it inside a line
 * comment. True for a genuine trailing line comment, and, where the dialect
 * requires whitespace after `--` (MySQL/MariaDB), for a bare `--` at EOF: on
 * its own it is subtraction, but the appended text supplies the space that
 * turns it into a comment (`name ASC --` + ` LIMIT 100` hides the LIMIT).
 * Callers that append generated SQL use this to break the line first.
 */
export function endsInsideLineComment(source: string, options: DialectOptions): boolean {
    if (maskSqlComments(source, options).trailingLineCommentAtEnd) return true;
    return options.lineComments && options.lineCommentRequiresSpace && source.endsWith('--');
}

export function trimSqlPreservingTrailingLineComment(
    source: string,
    options: DialectOptions,
): string {
    const trimmed = source.trim();
    const lineCommentEnding = getTrailingLineCommentEnding(source, options);
    if (lineCommentEnding) return `${trimmed}${lineCommentEnding}`;
    return endsInsideLineComment(trimmed, options) ? `${trimmed}\n` : trimmed;
}
