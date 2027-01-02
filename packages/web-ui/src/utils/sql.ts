import {
    type Dialect,
    type DialectInput,
    type DialectOptions,
    type SqlSyntaxSource,
    type Statement,
    dialectOptions,
    splitStatements,
    stripLeadingComments,
    isExplainable,
} from './sqlSplitter';
import {leadingKeyword, type LeadingCommentOptions} from './sqlSplitter/classify';
import {maskNonCode} from './queryParameters';

export type SqlDialect = Dialect;
export type {Statement};

export {splitQueries, splitStatements, splitBatches, findStatementAtOffset} from './sqlSplitter';

export const stripLeadingSqlComments = stripLeadingComments;

export const isExplainableQuery = isExplainable;

const DATA_MODIFYING_KEYWORDS: ReadonlySet<string> = new Set([
    'INSERT',
    'UPDATE',
    'DELETE',
    'MERGE',
    'REPLACE',
    'UPSERT',
    'TRUNCATE',
    'CREATE',
    'DROP',
    'ALTER',
    'GRANT',
    'REVOKE',
    'CALL',
    'EXEC',
    'EXECUTE',
]);

// A `WITH` statement writes when its main statement or any CTE body does.
// `INTO` also covers `SELECT ... INTO new_table`, which creates the table.
const CTE_WRITE_RE = /\b(?:INSERT|UPDATE|DELETE|MERGE|INTO)\b/i;

const SELECT_INTO_RE = /\bINTO\b/i;

// Not a dialect: GoogleSQL-style lexing (backslash escapes in every quote,
// triple-quoted and prefixed strings, `#` comments), which no preset has. A
// declared `sql_syntax` can make an engine lex this way, so the dialect-blind
// check below reads the query this way too.
const GENERIC_OPTIONS: DialectOptions = dialectOptions('generic');
const TRIPLE_QUOTED_BACKSLASH: SqlSyntaxSource = {
    dialect: 'generic',
    declared: true,
    options: {
        ...GENERIC_OPTIONS,
        quotes: [
            {open: "'", close: "'", escape: '\\', doubleClose: false, kind: 'string'},
            {open: '"', close: '"', escape: '\\', doubleClose: false, kind: 'string'},
            {open: '`', close: '`', escape: '\\', doubleClose: false, kind: 'identifier'},
        ],
        hashComments: true,
        tripleQuotedStrings: true,
        stringPrefixes: ['r', 'b', 'rb', 'br'],
    },
};

const TRIPLE_QUOTED_NESTED_COMMENTS: SqlSyntaxSource = {
    ...TRIPLE_QUOTED_BACKSLASH,
    options: {
        ...TRIPLE_QUOTED_BACKSLASH.options,
        nestedBlockComments: true,
    },
};

const POSTGRES_HASH_COMMENTS: SqlSyntaxSource = {
    dialect: 'postgres',
    declared: true,
    options: {
        ...dialectOptions('postgres'),
        hashComments: true,
    },
};

const MASK_DIALECTS: readonly DialectInput[] = [
    'postgres',
    'mysql',
    'mssql',
    'sqlite',
    'oracle',
    TRIPLE_QUOTED_BACKSLASH,
    TRIPLE_QUOTED_NESTED_COMMENTS,
    POSTGRES_HASH_COMMENTS,
    'generic',
];

const LEADING_COMMENT_PROFILES: readonly LeadingCommentOptions[] = [
    {hashComments: false, nestedBlockComments: false},
    {hashComments: true, nestedBlockComments: false},
    {hashComments: false, nestedBlockComments: true},
    {hashComments: true, nestedBlockComments: true},
];

/**
 * Whether a statement changes data, so callers can warn before running it under
 * `EXPLAIN ANALYZE` — which really executes it.
 *
 * It reads the statement, not what it calls: a function with side effects
 * (`SELECT nextval('s')`, `SELECT purge_old_rows()`) is not detected.
 *
 * A question about a query, not about a plan: it belongs with the other SQL
 * helpers rather than in the plan analysis package.
 */
export function isDataModifyingQuery(query: string): boolean {
    // The dialect is unknown: a statement modifies data if it does under any
    // reading of leading `#` comments or nested block comments.
    return LEADING_COMMENT_PROFILES.some((options) => {
        const keyword = leadingKeyword(query, options);
        if (DATA_MODIFYING_KEYWORDS.has(keyword)) return true;
        if (keyword === 'SELECT') return matchesOutsideStrings(query, SELECT_INTO_RE);
        if (keyword === 'WITH') return matchesOutsideStrings(query, CTE_WRITE_RE);
        return false;
    });
}

// Look for a keyword outside strings and comments. The connection's dialect is
// not known here, and a dialect that does not lex a literal (Postgres dollar
// quoting, E-strings, T-SQL bracket identifiers, MySQL backslash escapes) can
// read an apostrophe in it as an unterminated string that hides everything
// after it. The real dialect always lexes it, so a match under any one counts.
function matchesOutsideStrings(query: string, pattern: RegExp): boolean {
    return MASK_DIALECTS.some((dialect) => pattern.test(maskNonCode(query, dialect)));
}

function isIdentifierChar(char: string): boolean {
    return /[A-Za-z0-9_$]/.test(char);
}

function skipQuotedSegment(sql: string, start: number, quote: string): number {
    let index = start + 1;

    while (index < sql.length) {
        if (sql[index] === quote) {
            if (sql[index + 1] === quote) {
                index += 2;
                continue;
            }

            return index + 1;
        }

        index += 1;
    }

    return sql.length;
}

function skipBracketIdentifier(sql: string, start: number): number {
    let index = start + 1;

    while (index < sql.length) {
        if (sql[index] === ']') {
            if (sql[index + 1] === ']') {
                index += 2;
                continue;
            }

            return index + 1;
        }

        index += 1;
    }

    return sql.length;
}

function skipLineComment(sql: string, start: number): number {
    let index = start + 2;

    while (index < sql.length && sql[index] !== '\n' && sql[index] !== '\r') {
        index += 1;
    }

    return index;
}

function skipHashComment(sql: string, start: number): number {
    let index = start + 1;

    while (index < sql.length && sql[index] !== '\n' && sql[index] !== '\r') {
        index += 1;
    }

    return index;
}

function skipBlockComment(sql: string, start: number): number {
    let index = start + 2;

    while (index < sql.length - 1) {
        if (sql[index] === '*' && sql[index + 1] === '/') {
            return index + 2;
        }

        index += 1;
    }

    return sql.length;
}

function readTopLevelWord(sql: string, start: number): {word: string; end: number} | null {
    const firstChar = sql[start];
    if (!/[A-Za-z_]/.test(firstChar)) {
        return null;
    }

    let end = start + 1;
    while (end < sql.length && isIdentifierChar(sql[end])) {
        end += 1;
    }

    return {
        word: sql.slice(start, end),
        end,
    };
}

export function extractEditableViewDefinition(sql: string): string {
    const trimmed = sql.trim();
    if (!trimmed) {
        return trimmed;
    }

    let depth = 0;
    let sawCreate = false;
    let sawView = false;
    let firstWord: string | null = null;

    for (let index = 0; index < trimmed.length;) {
        const char = trimmed[index];
        const nextChar = trimmed[index + 1];

        if (char === "'" || char === '"' || char === '`') {
            index = skipQuotedSegment(trimmed, index, char);
            continue;
        }

        if (char === '[') {
            index = skipBracketIdentifier(trimmed, index);
            continue;
        }

        if (char === '-' && nextChar === '-') {
            index = skipLineComment(trimmed, index);
            continue;
        }

        if (char === '#') {
            index = skipHashComment(trimmed, index);
            continue;
        }

        if (char === '/' && nextChar === '*') {
            index = skipBlockComment(trimmed, index);
            continue;
        }

        if (char === '(') {
            depth += 1;
            index += 1;
            continue;
        }

        if (char === ')') {
            depth = Math.max(0, depth - 1);
            index += 1;
            continue;
        }

        const word = readTopLevelWord(trimmed, index);
        if (!word) {
            index += 1;
            continue;
        }

        const upperWord = word.word.toUpperCase();
        if (firstWord === null) {
            firstWord = upperWord;
            if (upperWord !== 'CREATE') {
                return trimmed;
            }

            sawCreate = true;
        }

        if (depth === 0 && sawCreate) {
            if (upperWord === 'VIEW') {
                sawView = true;
            } else if (upperWord === 'AS' && sawView) {
                return trimmed.slice(word.end).trim();
            }
        }

        index = word.end;
    }

    return trimmed;
}

/**
 * Splits a SQL text into individual queries and returns only those
 * that are explainable (DML: SELECT, INSERT, UPDATE, DELETE, REPLACE, WITH, TABLE).
 *
 * `index` is 1-based and counts *all* statements emitted by the splitter,
 * including non-explainable ones (DDL etc.). Example: for
 * `CREATE TABLE t (...); SELECT * FROM t;` the SELECT gets `index: 2`,
 * matching its position in the run-button dropdown.
 *
 * Comment-only fragments are folded into adjacent statements by the
 * splitter and do not consume an index slot.
 */
export function getExplainableQueries(
    sql: string,
    dialect?: DialectInput,
): {query: string; index: number}[] {
    return splitStatements(sql, dialect).flatMap((s, i) =>
        s.isExplainable ? [{query: s.text, index: i + 1}] : [],
    );
}

/**
 * Returns the user-facing label for a SQL statement in dropdowns and
 * pickers. Strips leading comments so the first keyword surfaces, and
 * falls back to the raw text when the statement is entirely comments
 * (so the label is never blank).
 */
export function statementLabel(query: string, options: LeadingCommentOptions = {}): string {
    return stripLeadingComments(query, options) || query;
}

/**
 * Extracts the table name from a SELECT query.
 * Handles quotes: `table`, "table", 'table', [table], and unquoted table names.
 * Schema-qualified names are accepted only when the qualifier matches
 * `expectedSchema`, preventing edits from targeting the active schema by mistake.
 * Returns null if no table is found or if it's not a SELECT query.
 * Returns null for aggregate queries (COUNT, SUM, etc.) since they don't return table rows.
 */
export function extractTableName(sql: string, expectedSchema?: string | null): string | null {
    const lookup = maskSqlForTableLookup(sql);
    if (!lookup) return null;
    const {blanked, masked, depths} = lookup;
    const cleaned = masked.replace(/\s+/g, ' ').trim();

    // Check if it's a SELECT query
    if (!/^\s*SELECT\s+/i.test(cleaned)) {
        return null;
    }

    // DISTINCT removes duplicates - editing a row could affect deduplication
    if (/\bSELECT\s+DISTINCT\b/i.test(cleaned)) {
        return null;
    }

    // Check if it's an aggregate query (COUNT, SUM, AVG, MIN, MAX, GROUP BY, HAVING)
    // These don't return table rows, so we shouldn't fetch PK
    if (
        /\b(COUNT|SUM|AVG|MIN|MAX)\s*\(/i.test(cleaned) ||
        /\bGROUP\s+BY\b/i.test(cleaned) ||
        /\bHAVING\b/i.test(cleaned)
    ) {
        return null;
    }

    // JOINs produce rows from multiple tables - not safely editable against a single table
    if (/\bJOIN\b/i.test(cleaned)) {
        return null;
    }

    // Set operations combine results from multiple queries
    if (/\b(UNION|INTERSECT|EXCEPT)\b/i.test(cleaned)) {
        return null;
    }

    // Only a FROM at the top level of the statement names the table; a FROM
    // inside a function call such as EXTRACT(YEAR FROM x) does not.
    const ident = '[\\p{L}\\p{M}\\p{N}_$]';
    const fromRe = new RegExp(`(?<!${ident})FROM(?!${ident})`, 'giu');
    let fromEnd = -1;
    for (const m of masked.matchAll(fromRe)) {
        // Preserve conservative rejection of derived sources, including those
        // in scalar projections that can replace the displayed primary key.
        if (/^\s*\(/.test(masked.slice(m.index + m[0].length))) return null;
        if (fromEnd < 0 && depths[m.index] === 0) {
            fromEnd = m.index + m[0].length;
        }
    }
    if (fromEnd < 0) return null;

    // Match an optionally schema-qualified identifier. Each identifier can be
    // quoted independently, for example `Ops`.`Addresses` or Ops.Addresses.
    // A doubled quote inside a quoted name is an escaped quote. Unquoted names
    // may contain any Unicode letter, combining mark or digit.
    const name =
        '(?:`(?:[^`]|``)+`|"(?:[^"]|"")+"|\'(?:[^\']|\'\')+\'|\\[(?:[^\\]]|\\]\\])+\\]|' +
        ident +
        '+)';
    // Require a complete identifier. Unsupported dialect-specific characters
    // must never turn a valid table name into a different, shorter name.
    const boundary = '(?=\\s|[,;()]|$)';
    const nameRe = new RegExp(`\\s+(?:(${name})\\s*\\.\\s*)?(${name})${boundary}`, 'uy');
    nameRe.lastIndex = fromEnd;
    const fromMatch = nameRe.exec(blanked);
    if (!fromMatch) return null;

    // Consume the table and its alias before recognizing clauses: WINDOW and
    // FETCH can be SQLite source names or aliases. Only known hint groups may
    // contain parentheses or commas before the next real clause.
    const group = '\\([^()]*\\)';
    const hint = `(?:${[
        `WITH\\s*${group}`,
        `(?:USE|FORCE|IGNORE)\\s+(?:INDEX|KEY)(?:\\s+FOR\\s+(?:JOIN|ORDER\\s+BY|GROUP\\s+BY))?\\s*${group}`,
        `TABLESAMPLE\\s+${ident}+\\s*${group}(?:\\s+REPEATABLE\\s*${group})?`,
    ].join('|')})`;
    const clause = `(?:${[
        'WHERE(?=\\s|\\()',
        'GROUP\\s+BY\\s',
        'ORDER\\s+BY\\s',
        'HAVING(?=\\s|\\()',
        'LIMIT\\s',
        'OFFSET\\s',
        'FETCH\\s+(?:FIRST|NEXT)\\s',
        `WINDOW\\s+${name}\\s+AS\\s*\\(`,
        'FOR\\s+(?:UPDATE|SHARE|NO\\s+KEY\\s+UPDATE|KEY\\s+SHARE)\\b',
    ].join('|')})`;
    const alias = `(?:AS\\s+${name}${boundary}|(?!(?:${clause}|${hint}))${name}${boundary})`;
    const tailRe = new RegExp(
        `^\\s*(?:PARTITION\\s*${group}\\s*)?(?:${alias}\\s*)?(?:${hint}\\s*)*(?:${clause}|;?\\s*$)`,
        'iu',
    );
    if (!tailRe.test(masked.slice(nameRe.lastIndex))) return null;
    if (masked.replace(/;\s*$/, '').includes(';')) return null;

    const unquote = (value: string | undefined): string | undefined => {
        if (!value || !['`', '"', "'", '['].includes(value[0])) return value;
        const quote = value[0] === '[' ? ']' : value[0];
        return value
            .slice(1, -1)
            .split(quote + quote)
            .join(quote);
    };
    const schema = unquote(fromMatch[1]);
    const table = unquote(fromMatch[2]);
    if (!table) return null;

    if (schema && schema !== expectedSchema) return null;

    return table;
}

/**
 * Scans `sql` once and returns three strings of the same length:
 * - `blanked`: comments replaced by spaces;
 * - `masked`: additionally, the contents of string literals and quoted
 *   identifiers replaced by `x`, so keywords inside them are never matched;
 * - `depths`: the parenthesis depth at each character of `masked`.
 * Returns null for malformed SQL or quoting that needs dialect settings.
 */
function maskSqlForTableLookup(
    sql: string,
): {blanked: string; masked: string; depths: number[]} | null {
    const blanked: string[] = [];
    const masked: string[] = [];
    const depths: number[] = [];
    let depth = 0;
    let i = 0;
    const n = sql.length;

    const push = (b: string, m: string) => {
        blanked.push(b);
        masked.push(m);
        depths.push(depth);
    };

    while (i < n) {
        const ch = sql[i];
        const next = sql[i + 1];

        if (ch === '-' && next === '-') {
            while (i < n && sql[i] !== '\n') {
                push(' ', ' ');
                i += 1;
            }
            continue;
        }

        if (ch === '/' && next === '*') {
            const end = sql.indexOf('*/', i + 2);
            const nested = sql.indexOf('/*', i + 2);
            // Nesting rules differ by dialect. With no dialect input, an
            // ambiguous comment cannot safely establish an edit target.
            if (end === -1 || (nested !== -1 && nested < end)) return null;
            const stop = end + 2;
            for (; i < stop; i += 1) push(' ', ' ');
            continue;
        }

        // Dollar strings and backslash escapes need dialect/session settings.
        // Reject them before an ambiguous delimiter can hide a real keyword.
        if (
            ch === '$' &&
            !/[\p{L}\p{M}\p{N}_$]/u.test(sql[i - 1] ?? '') &&
            /^\$(?:[\p{L}_][\p{L}\p{N}_]*)?\$/u.test(sql.slice(i))
        )
            return null;

        const bracketName = ch === '[' && !/[\p{L}\p{M}\p{N}_$\])]/u.test(sql[i - 1] ?? '');
        if (ch === "'" || ch === '"' || ch === '`' || bracketName) {
            const close = bracketName ? ']' : ch;
            push(ch, ch);
            i += 1;
            while (i < n) {
                if (sql[i] === '\\' && !bracketName) return null;
                if (sql[i] === close) {
                    // A doubled quote is an escaped quote inside the literal.
                    if (sql[i + 1] === close) {
                        push(close, 'x');
                        push(close, 'x');
                        i += 2;
                        continue;
                    }
                    break;
                }
                push(sql[i], 'x');
                i += 1;
            }
            if (i === n) return null;
            push(close, close);
            i += 1;
            continue;
        }

        if (ch === '(') {
            push(ch, ch);
            depth += 1;
            i += 1;
            continue;
        }

        if (ch === ')') {
            if (depth === 0) return null;
            depth -= 1;
            push(ch, ch);
            i += 1;
            continue;
        }

        push(ch, ch);
        i += 1;
    }

    return depth === 0 ? {blanked: blanked.join(''), masked: masked.join(''), depths} : null;
}
