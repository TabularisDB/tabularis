import {
    splitStatements,
    type DialectInput,
    type NonCodeSpan,
    type QuoteRule,
} from '@/utils/sqlSplitter';
import {
    buildProtectedSpans,
    effectiveIdentifierQuoteRules,
    isCommentSpan,
    normalizeScanDialect,
    unquoteQuotedIdentifier,
    type SqlFormatContext,
} from '@/utils/sqlFormatStyles';
import type {SqlSyntax} from '@/utils/sqlSyntax';
import type {TextRange} from './textEdits';

export interface SqlToken {
    kind: 'word' | 'ident' | 'literal' | 'symbol';
    /** Source text; for `ident` tokens it still carries the quotes. */
    text: string;
    /** Upper-cased `text` for words, used for keyword checks. */
    upper: string;
    start: number;
    end: number;
    /** Parenthesis depth relative to the range start; `(` and its `)` share the outer depth. */
    depth: number;
}

const WORD_START = /[\p{L}_]/u;
const WORD_PART = /[\p{L}\p{N}_$]/u;
const DIGIT = /[0-9]/;

function scanWhile(sql: string, from: number, end: number, pattern: RegExp): number {
    let i = from;
    while (i < end && pattern.test(sql[i])) i += 1;
    return i;
}

/**
 * Splits `sql[start, end)` into code tokens. `spans` are the protected spans
 * (strings, comments, quoted identifiers) sorted by start: comments are dropped,
 * strings become opaque `literal` tokens and quoted identifiers `ident` tokens.
 */
export function tokenizeSql(
    sql: string,
    start: number,
    end: number,
    spans: readonly NonCodeSpan[],
    identifierRules: readonly QuoteRule[],
): SqlToken[] {
    const tokens: SqlToken[] = [];
    let spanIdx = spans.findIndex((span) => span.end > start);
    if (spanIdx === -1) spanIdx = spans.length;
    let depth = 0;
    let i = start;
    const push = (kind: SqlToken['kind'], tokenEnd: number, tokenDepth = depth) => {
        const text = sql.slice(i, tokenEnd);
        tokens.push({
            kind,
            text,
            upper: kind === 'word' ? text.toUpperCase() : text,
            start: i,
            end: tokenEnd,
            depth: tokenDepth,
        });
        i = tokenEnd;
    };

    while (i < end) {
        while (spanIdx < spans.length && spans[spanIdx].end <= i) spanIdx += 1;
        const span = spanIdx < spans.length ? spans[spanIdx] : null;
        if (span && span.start <= i) {
            const text = sql.slice(span.start, span.end);
            const spanEnd = Math.min(span.end, end);
            if (isCommentSpan(text)) i = spanEnd;
            else
                push(
                    identifierRules.some((rule) => text.startsWith(rule.open))
                        ? 'ident'
                        : 'literal',
                    spanEnd,
                );
            continue;
        }
        const ch = sql[i];
        if (/\s/.test(ch)) i += 1;
        else if (WORD_START.test(ch)) push('word', scanWhile(sql, i + 1, end, WORD_PART));
        else if (DIGIT.test(ch)) push('literal', scanWhile(sql, i + 1, end, /[0-9.eE]/));
        else if (ch === '(') {
            push('symbol', i + 1);
            depth += 1;
        } else if (ch === ')') {
            depth = Math.max(0, depth - 1);
            push('symbol', i + 1);
        } else push('symbol', i + 1);
    }
    return tokens;
}

/** One statement of a script and its tokens. */
export interface TokenizedStatement {
    range: TextRange;
    tokens: SqlToken[];
}

/** A script split into statements and tokenized once, with the quote rules used. */
export interface TokenizedScript {
    rules: QuoteRule[];
    statements: TokenizedStatement[];
}

/** Splits `sql` into statements and tokenizes each one. */
export function tokenizeScript(
    sql: string,
    dialect?: DialectInput | SqlSyntax,
    capabilities?: SqlFormatContext['capabilities'],
): TokenizedScript {
    const normDialect = normalizeScanDialect(dialect);
    const rules = effectiveIdentifierQuoteRules(normDialect, capabilities);
    const spans = buildProtectedSpans(sql, normDialect, rules);
    const statements = splitStatements(sql, normDialect).map(({range}) => ({
        range,
        tokens: tokenizeSql(sql, range.start, range.end, spans, rules),
    }));
    return {rules, statements};
}

/** The identifier a word or quoted-identifier token names, without its quotes. */
export function tokenName(token: SqlToken, identifierRules: readonly QuoteRule[]): string {
    if (token.kind !== 'ident') return token.text;
    return unquoteQuotedIdentifier(token.text, identifierRules) ?? token.text;
}

export function isWord(token: SqlToken | undefined, ...words: string[]): boolean {
    return token?.kind === 'word' && (words.length === 0 || words.includes(token.upper));
}

export function isSymbol(token: SqlToken | undefined, symbol: string): boolean {
    return token?.kind === 'symbol' && token.text === symbol;
}

/** Index of the `)` closing the `(` at `openIdx`, or `tokens.length` when it is unclosed. */
export function findClosingParen(tokens: readonly SqlToken[], openIdx: number): number {
    const depth = tokens[openIdx].depth;
    for (let k = openIdx + 1; k < tokens.length; k += 1) {
        if (isSymbol(tokens[k], ')') && tokens[k].depth === depth) return k;
    }
    return tokens.length;
}

/** A quoted name right after `U&` (PostgreSQL `U&"d\0061t"`): one identifier with its prefix. */
export function isUnicodeIdentifier(tokens: readonly SqlToken[], k: number): boolean {
    const [prefix, amp, token] = [tokens[k - 2], tokens[k - 1], tokens[k]];
    return (
        token?.kind === 'ident' &&
        isSymbol(amp, '&') &&
        isWord(prefix, 'U') &&
        prefix.end === amp.start &&
        amp.end === token.start
    );
}
