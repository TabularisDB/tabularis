import {scanToken, type TokenizerState} from './tokenizer';
import type {DialectOptions, QuoteRule} from './index';

const ADDITIONAL_IDENTIFIER_QUOTES: readonly QuoteRule[] = [
    {open: '`', close: '`', doubleClose: true, kind: 'identifier'},
    {open: '[', close: ']', doubleClose: true, kind: 'identifier'},
];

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
    const quotes = [...options.quotes];
    for (const quote of ADDITIONAL_IDENTIFIER_QUOTES) {
        if (!quotes.some((existing) => existing.open === quote.open)) quotes.push(quote);
    }
    const scannerOptions = quotes.length === options.quotes.length ? options : {...options, quotes};
    let trailingLineCommentAtEnd = false;
    let index = 0;

    while (index < source.length) {
        const token = scanToken(source, index, scannerOptions, state);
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
    if (!maskSqlComments(source.slice(0, lineBreakStart), options).trailingLineCommentAtEnd) {
        return null;
    }

    if (source.startsWith('\r\n', lineBreakStart)) return '\r\n';
    return source[lineBreakStart];
}

export function trimSqlPreservingTrailingLineComment(
    source: string,
    options: DialectOptions,
): string {
    const trimmed = source.trim();
    const lineCommentEnding = getTrailingLineCommentEnding(source, options);
    if (lineCommentEnding) return `${trimmed}${lineCommentEnding}`;
    return maskSqlComments(trimmed, options).trailingLineCommentAtEnd ? `${trimmed}\n` : trimmed;
}
