// Single-statement classifiers. Mirror of
// src-tauri/src/drivers/common/query.rs:7-84.
//
// Deliberate divergence from the Rust side: Rust uses `starts_with` after
// stripping leading comments, which means inputs like `SELECTIVE ...`
// would match `SELECT`. The TS side instead extracts the leading
// identifier and compares whole-word against a keyword set, so
// `SELECTIVE` does not classify as a SELECT. The split-button dropdown
// is user-facing, where the stricter rule avoids surprising false
// positives; the Rust side is internal and the looser rule is fine
// there. Keep these two implementations in sync semantically (same
// keyword sets) but accept the matching strategy difference.

export const RESULT_SET_KEYWORDS: ReadonlySet<string> = new Set([
    'SELECT',
    'WITH',
    'SHOW',
    'EXPLAIN',
    'DESCRIBE',
    'DESC',
    'VALUES',
    'TABLE',
    'PRAGMA',
    'CALL',
    // MySQL table maintenance and HELP. PostgreSQL's cursor FETCH is left out:
    // the editor's row limit would cut it after the cursor moved past every row.
    'ANALYZE',
    'CHECK',
    'CHECKSUM',
    'OPTIMIZE',
    'REPAIR',
    'HELP',
]);

export const EXPLAINABLE_KEYWORDS: ReadonlySet<string> = new Set([
    'SELECT',
    'INSERT',
    'UPDATE',
    'DELETE',
    'REPLACE',
    'WITH',
    'TABLE',
    // PostgreSQL 15+ and Oracle both support EXPLAIN MERGE.
    'MERGE',
]);

export interface LeadingCommentOptions {
    /**
     * Treat `#` as a line comment, as MySQL/MariaDB (and other dialects whose
     * splitter options enable `hashComments`) do. Off by default: elsewhere
     * `#` is an operator (PostgreSQL) or an identifier character (Oracle).
     */
    readonly hashComments?: boolean;
    /**
     * Allow block comments to nest, as PostgreSQL and T-SQL do. Off by
     * default: dialects without nesting end a block comment at the first
     * closing marker.
     */
    readonly nestedBlockComments?: boolean;
}

function skipLeadingBlockComment(s: string, nested: boolean): string {
    let depth = 1;
    let index = 2;
    while (index + 1 < s.length) {
        if (nested && s[index] === '/' && s[index + 1] === '*') {
            depth += 1;
            index += 2;
            continue;
        }
        if (s[index] === '*' && s[index + 1] === '/') {
            depth -= 1;
            index += 2;
            if (depth === 0) return s.slice(index);
            continue;
        }
        index += 1;
    }
    return '';
}

export function stripLeadingComments(query: string, options: LeadingCommentOptions = {}): string {
    let s = query;
    for (;;) {
        s = s.replace(/^\s+/, '');
        if (s.startsWith('--') || (options.hashComments && s.startsWith('#'))) {
            const nl = s.indexOf('\n');
            s = nl === -1 ? '' : s.slice(nl + 1);
        } else if (s.startsWith('/*')) {
            s = skipLeadingBlockComment(s, Boolean(options.nestedBlockComments));
        } else {
            break;
        }
    }
    return s;
}

const LEADING_KEYWORD_RE = /^([A-Za-z_][A-Za-z0-9_]*)/;
const LEADING_PARENS_RE = /^[(\s]+/;

export function leadingKeyword(query: string, options: LeadingCommentOptions = {}): string {
    // Comments may sit inside the parens (`(\n-- header\nSELECT 1)`),
    // and parens may sit between leading comments (`/* x */ ( SELECT 1 )`),
    // so we strip both in a fixed-point loop instead of one pass each.
    let body = query;
    for (;;) {
        const next = stripLeadingComments(body, options).replace(LEADING_PARENS_RE, '');
        if (next === body) break;
        body = next;
    }
    const match = LEADING_KEYWORD_RE.exec(body);
    return match ? match[1].toUpperCase() : '';
}

export function isSelect(query: string, options: LeadingCommentOptions = {}): boolean {
    return leadingKeyword(query, options) === 'SELECT';
}

export function returnsResultSet(query: string, options: LeadingCommentOptions = {}): boolean {
    return RESULT_SET_KEYWORDS.has(leadingKeyword(query, options));
}

export function isExplainable(query: string, options: LeadingCommentOptions = {}): boolean {
    return EXPLAINABLE_KEYWORDS.has(leadingKeyword(query, options));
}
