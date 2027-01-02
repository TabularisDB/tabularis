// SQL Analysis Utilities - Pure logic functions for parsing and analyzing SQL

import {leadingKeyword} from './sqlSplitter/classify';
import {resolveSqlSyntax, type SqlSyntax} from './sqlSyntax';
import type {DriverCapabilities} from '@/types/plugins';

export interface ParsedTableRef {
    name: string;
    schema?: string;
    /**
     * How the query refers to the table in a column reference: its alias, or
     * the table name when it has none, exactly as written. `name` and the map
     * key are normalized (unquoted, lowercased when unquoted, see
     * `keepUnquotedCase` for `name`); this keeps the case and the quotes, which
     * is what a generated `qualifier.column` needs.
     */
    qualifier?: string;
}

// Removes wrapping SQL identifier quotes/backticks.
// Unquoted identifiers are normalized to lowercase.
function stripIdentifierQuotes(token: string): string {
    const q = token[0];
    if (q === '"' || q === '`') return token.slice(1, -1).replaceAll(q + q, q);
    return token.toLowerCase();
}

// A table or schema name: without its quotes, and lowercased when it has none
// unless the caller reads unquoted names as written.
function readName(token: string, keepUnquotedCase: boolean): string {
    const quoted = token[0] === '"' || token[0] === '`';
    return keepUnquotedCase && !quoted ? token : stripIdentifierQuotes(token);
}

// Isolate the FROM/JOIN section of a SQL statement so clause keywords
// (WHERE, HAVING, etc.) are never present when the alias-capture regex runs.
const extractFromSection = (sql: string): string => {
    const fromIdx = sql.toLowerCase().search(/\bfrom\b/);
    if (fromIdx === -1) return '';

    const fromText = sql.slice(fromIdx);
    // Stop at the first clause that cannot appear inside a FROM/JOIN list
    const boundary =
        /\b(?:where|group\s+by|order\s+by|having|limit|offset|union|intersect|except)\b/i.exec(
            fromText,
        );
    const section = boundary ? fromText.slice(0, boundary.index) : fromText;

    // Strip ON <cond> and USING(...) within JOIN clauses so those keywords
    // are not captured as table aliases.
    return section
        .replace(/\bon\b.+?(?=\b(?:join|left|right|inner|outer|cross|natural)\b|$)/gis, ' ')
        .replace(/\busing\s*\([^)]*\)/gi, ' ');
};

// Captures the target table of statements that have no FROM section:
// INSERT [IGNORE] [INTO] t, REPLACE [INTO] t, UPDATE t [alias]. Without this,
// column suggestions inside `INSERT INTO t (...)` or `UPDATE t SET ...` would
// have no table to resolve against. `FOR UPDATE` locking clauses and
// `ON DUPLICATE KEY UPDATE` assignment lists are excluded.
const targetTablePattern =
    /(?<!\b(?:for|key)\s+)\b(?:insert(?:\s+ignore)?(?:\s+into)?|replace(?:\s+into)?|update)\s+("(?:[^"]|"")*"|`[^`]+`|[a-zA-Z_][a-zA-Z0-9_]*)(?:\.("(?:[^"]|"")*"|`[^`]+`|[a-zA-Z_][a-zA-Z0-9_]*))?(?:\s+(?:as\s+)?("(?:[^"]|"")*"|`[^`]+`|(?!(?:set|where|values?|select|partition|left|right|inner|outer|cross|natural|full|join|using|order|group|limit|returning)\b)[a-zA-Z_][a-zA-Z0-9_]*))?/gi;

const collectTargetTables = (
    sql: string,
    tableMap: Map<string, ParsedTableRef>,
    keepUnquotedCase: boolean,
): void => {
    let match;
    let matchCount = 0;
    const MAX_MATCHES = 5;
    targetTablePattern.lastIndex = 0;

    while ((match = targetTablePattern.exec(sql)) !== null && matchCount++ < MAX_MATCHES) {
        const schemaToken = match[2] ? match[1] : undefined;
        const tableToken = match[2] ?? match[1];
        if (!tableToken) continue;

        const tableName = readName(tableToken, keepUnquotedCase);
        const schema = schemaToken ? readName(schemaToken, keepUnquotedCase) : undefined;
        const alias = stripIdentifierQuotes(match[3] ?? tableToken);
        tableMap.set(alias, {name: tableName, schema, qualifier: match[3] ?? tableToken});
    }
};

// Returns alias → ParsedTableRef. Handles quoted identifiers, schema.table,
// comma-separated FROM, and the target tables of INSERT/REPLACE/UPDATE.
// `fromListOnly` leaves the targets out: a target is a table of the statement,
// but not one a join in its FROM list can reference.
// `keepUnquotedCase` gives an unquoted table or schema name as written, for a
// dialect that does not fold it (MySQL); by default it is lowercased, as
// PostgreSQL reads it. The map is keyed in lower case either way.
export const parseTablesFromQuery = (
    sql: string,
    {
        fromListOnly = false,
        keepUnquotedCase = false,
    }: {fromListOnly?: boolean; keepUnquotedCase?: boolean} = {},
): Map<string, ParsedTableRef> | null => {
    if (!sql || sql.length === 0) return null;

    const tableMap = new Map<string, ParsedTableRef>();
    if (!fromListOnly) collectTargetTables(sql, tableMap, keepUnquotedCase);

    const fromSection = extractFromSection(sql);
    if (!fromSection) return tableMap.size > 0 ? tableMap : null;
    const fromPattern =
        /(?:from|join|,)\s+("(?:[^"]|"")*"|`[^`]+`|[a-zA-Z_][a-zA-Z0-9_]*)(?:\.("(?:[^"]|"")*"|`[^`]+`|[a-zA-Z_][a-zA-Z0-9_]*))?(?:\s+(?:as\s+)?("(?:[^"]|"")*"|`[^`]+`|(?!(?:join|left|right|inner|outer|cross|natural|full|on|using|where|group|order|having|limit|offset|union|intersect|except|for|fetch|window|lateral|tablesample|qualify|straight_join)\b)[a-zA-Z_][a-zA-Z0-9_]*))?/gi;

    let match;
    let matchCount = 0;
    const MAX_MATCHES = 10;

    while ((match = fromPattern.exec(fromSection)) !== null && matchCount++ < MAX_MATCHES) {
        const schemaToken = match[2] ? match[1] : undefined;
        const tableToken = match[2] ?? match[1];
        if (!tableToken) continue;

        const tableName = readName(tableToken, keepUnquotedCase);
        const schema = schemaToken ? readName(schemaToken, keepUnquotedCase) : undefined;
        const aliasToken = match[3];
        const alias = stripIdentifierQuotes(aliasToken ?? tableToken);
        tableMap.set(alias, {name: tableName, schema, qualifier: aliasToken ?? tableToken});
    }

    return tableMap.size > 0 ? tableMap : null;
};

interface DialectLexOptions {
    backslashEscapes: boolean;
    nestedBlockComments: boolean;
    bracketIdentifiers: boolean;
    hashComments: boolean;
    lineCommentRequiresSpace: boolean;
    eStrings?: boolean;
    dollarQuotes?: boolean;
    unterminatedNestedAsComment?: boolean;
}

export type SqlAnalysisDialect =
    SqlSyntax | Pick<DriverCapabilities, 'sql_dialect' | 'sql_syntax'> | string | null | undefined;

const MYSQL_LEX_OPTIONS: DialectLexOptions = {
    backslashEscapes: true,
    hashComments: true,
    lineCommentRequiresSpace: true,
    nestedBlockComments: false,
    bracketIdentifiers: false,
};

const MYSQL_STANDARD_LEX_OPTIONS: DialectLexOptions = {
    backslashEscapes: false,
    hashComments: true,
    lineCommentRequiresSpace: true,
    nestedBlockComments: false,
    bracketIdentifiers: false,
};

const POSTGRES_LEX_OPTIONS: DialectLexOptions = {
    backslashEscapes: false,
    hashComments: false,
    lineCommentRequiresSpace: false,
    nestedBlockComments: true,
    bracketIdentifiers: false,
    eStrings: true,
};

// PostgreSQL read with its dollar-quoted strings (`$$...$$`, `$tag$...$tag$`).
// A dollar-aware profile is always checked beside the profile it comes from,
// never in its place. A dangerous statement is one that any profile flags and
// a read is one that every profile accepts, so the extra reading can only add
// a confirmation. That holds even where it disagrees with the engine, with a
// plugin's declared syntax or with the statement splitter, whose statements
// the production guard receives joined back together.
const POSTGRES_DOLLAR_LEX_OPTIONS: DialectLexOptions = {
    ...POSTGRES_LEX_OPTIONS,
    dollarQuotes: true,
};

function withDollarQuotes(profiles: readonly DialectLexOptions[]): readonly DialectLexOptions[] {
    return [...profiles, ...profiles.map((profile) => ({...profile, dollarQuotes: true}))];
}

const SQLITE_LEX_OPTIONS: DialectLexOptions = {
    backslashEscapes: false,
    hashComments: false,
    lineCommentRequiresSpace: false,
    nestedBlockComments: false,
    bracketIdentifiers: true,
};

const MSSQL_LEX_OPTIONS: DialectLexOptions = {
    backslashEscapes: false,
    hashComments: false,
    lineCommentRequiresSpace: false,
    nestedBlockComments: true,
    bracketIdentifiers: true,
};

// Conservative cross-dialect profiles evaluated when the driver is unknown so
// a comment, quote, or identifier rule specific to one dialect cannot hide a
// missing WHERE clause. Inline `#` comments stay disabled here because `#` is
// an operator in PostgreSQL; leading `#` comment lines are handled separately
// in `executedStatement` and `classifyCleanedQuery`.
const DANGEROUS_DIALECT_LEX_OPTIONS: readonly DialectLexOptions[] = [
    {...MYSQL_LEX_OPTIONS, hashComments: false},
    POSTGRES_LEX_OPTIONS,
    SQLITE_LEX_OPTIONS,
    MSSQL_LEX_OPTIONS,
    {
        backslashEscapes: true,
        hashComments: false,
        lineCommentRequiresSpace: false,
        nestedBlockComments: true,
        bracketIdentifiers: true,
        eStrings: true,
    },
    POSTGRES_DOLLAR_LEX_OPTIONS,
];

// Read-only checks keep both inline-`#` and operator-`#` profiles when the
// driver is unknown, and treat unterminated nested comments as running to EOF.
const READ_ONLY_DIALECT_LEX_OPTIONS: readonly DialectLexOptions[] = [
    {...MYSQL_LEX_OPTIONS, unterminatedNestedAsComment: true},
    {...MYSQL_STANDARD_LEX_OPTIONS, unterminatedNestedAsComment: true},
    {...POSTGRES_LEX_OPTIONS, unterminatedNestedAsComment: true},
    {...SQLITE_LEX_OPTIONS, unterminatedNestedAsComment: true},
    {
        backslashEscapes: false,
        hashComments: true,
        lineCommentRequiresSpace: false,
        nestedBlockComments: true,
        bracketIdentifiers: true,
        eStrings: true,
        unterminatedNestedAsComment: true,
    },
    {
        backslashEscapes: true,
        hashComments: true,
        lineCommentRequiresSpace: false,
        nestedBlockComments: true,
        bracketIdentifiers: true,
        eStrings: true,
        unterminatedNestedAsComment: true,
    },
    {...POSTGRES_DOLLAR_LEX_OPTIONS, unterminatedNestedAsComment: true},
];

function applyReadOnlyOption(
    profiles: readonly DialectLexOptions[],
    forReadOnly: boolean,
): readonly DialectLexOptions[] {
    return forReadOnly
        ? profiles.map((profile) =>
              profile.unterminatedNestedAsComment
                  ? profile
                  : {...profile, unterminatedNestedAsComment: true},
          )
        : profiles;
}

function profilesFromSqlSyntax(syntax: SqlSyntax): readonly DialectLexOptions[] | null {
    // Unknown or undeclared `generic` `sql_dialect` with no custom `sql_syntax`
    // stays on the cross-dialect fallback so capabilities match string inputs.
    if ((!syntax.dialect || syntax.dialect === 'generic') && !syntax.declared) return null;

    const {options} = syntax;
    const singleBackslash = options.quotes.some(
        (rule) => rule.open === "'" && rule.escape === '\\',
    );
    const bracketIdentifiers = options.quotes.some((rule) => rule.open === '[');
    const base: DialectLexOptions = {
        backslashEscapes: singleBackslash,
        hashComments: options.hashComments,
        lineCommentRequiresSpace: options.lineCommentRequiresSpace,
        nestedBlockComments: options.nestedBlockComments,
        bracketIdentifiers,
        eStrings: options.eString,
    };

    // MySQL/MariaDB servers may run with NO_BACKSLASH_ESCAPES enabled; check
    // both escaping modes unless the syntax forces strictly backslash-only.
    const profiles =
        (syntax.dialect === 'mysql' || syntax.stringEscape === 'mysql') &&
        syntax.stringEscape !== 'backslash'
            ? [
                  {...base, backslashEscapes: true},
                  {...base, backslashEscapes: false},
              ]
            : [base];

    return options.dollarQuoting ? withDollarQuotes(profiles) : profiles;
}

function lexProfilesForDialect(
    dialectOrCapabilities?: SqlAnalysisDialect,
    forReadOnly = false,
): readonly DialectLexOptions[] {
    if (dialectOrCapabilities && typeof dialectOrCapabilities === 'object') {
        const syntax =
            'options' in dialectOrCapabilities
                ? dialectOrCapabilities
                : resolveSqlSyntax(dialectOrCapabilities);
        const profiles = profilesFromSqlSyntax(syntax);
        if (profiles) return applyReadOnlyOption(profiles, forReadOnly);
        return forReadOnly ? READ_ONLY_DIALECT_LEX_OPTIONS : DANGEROUS_DIALECT_LEX_OPTIONS;
    }

    const normalized = dialectOrCapabilities?.trim().toLowerCase();
    if (normalized === 'mysql' || normalized === 'mariadb') {
        return applyReadOnlyOption([MYSQL_LEX_OPTIONS, MYSQL_STANDARD_LEX_OPTIONS], forReadOnly);
    }
    if (normalized === 'postgres' || normalized === 'postgresql') {
        return applyReadOnlyOption(
            [POSTGRES_LEX_OPTIONS, POSTGRES_DOLLAR_LEX_OPTIONS],
            forReadOnly,
        );
    }
    if (normalized === 'sqlite' || normalized === 'sqlite3') {
        return applyReadOnlyOption([SQLITE_LEX_OPTIONS], forReadOnly);
    }
    if (normalized === 'mssql' || normalized === 'sqlserver') {
        return applyReadOnlyOption([MSSQL_LEX_OPTIONS], forReadOnly);
    }

    return forReadOnly ? READ_ONLY_DIALECT_LEX_OPTIONS : DANGEROUS_DIALECT_LEX_OPTIONS;
}

function scanNestedBlockCommentEnd(sql: string, start: number): number {
    let depth = 1;
    let i = start + 2;
    while (i < sql.length && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
            depth++;
            i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
            depth--;
            i += 2;
        } else {
            i++;
        }
    }
    return depth === 0 ? i : -1;
}

function scanBracketIdentifierEnd(sql: string, start: number): number {
    for (let i = start + 1; i < sql.length; i++) {
        const ch = sql[i];
        if (ch === ']') {
            if (sql[i + 1] === ']') {
                i++;
                continue;
            }
            return i + 1;
        }
    }
    return -1;
}

function hasEscapeStringPrefix(sql: string, quoteIndex: number): boolean {
    if (quoteIndex === 0) return false;
    const prefix = sql[quoteIndex - 1];
    if (prefix !== 'e' && prefix !== 'E') return false;
    return quoteIndex === 1 || !/[A-Za-z0-9_$]/.test(sql[quoteIndex - 2]);
}

function scanQuotedTokenEnd(
    sql: string,
    start: number,
    quote: string,
    backslashEscapes: boolean,
): number {
    for (let i = start + 1; i < sql.length; i++) {
        const ch = sql[i];
        if (backslashEscapes && ch === '\\') {
            i++;
            continue;
        }
        if (ch === quote) {
            if (sql[i + 1] === quote) {
                i++;
                continue;
            }
            return i + 1;
        }
    }
    return -1;
}

// A character of a PostgreSQL identifier. A `$` right after one belongs to the
// name (`a$$b`), so it cannot open a dollar-quoted string.
const IDENTIFIER_CHAR_RE = /[A-Za-z0-9_$\u0080-\uffff]/;

// `$$` or `$tag$`. A tag starts with a letter or `_`, so `$1` is a parameter.
const DOLLAR_QUOTE_RE = /\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/y;

// End of the dollar-quoted string that opens at `start`, or -1 when none opens
// there. Its body has no escapes and ends at the same delimiter; one that is
// never closed runs to the end of the text. Same rule as `strip_with_profile`
// in `src-tauri/src/ai_activity.rs`.
function scanDollarQuotedEnd(sql: string, start: number): number {
    if (start > 0 && IDENTIFIER_CHAR_RE.test(sql[start - 1])) return -1;
    DOLLAR_QUOTE_RE.lastIndex = start;
    const delimiter = DOLLAR_QUOTE_RE.exec(sql)?.[0];
    if (delimiter === undefined) return -1;
    const close = sql.indexOf(delimiter, start + delimiter.length);
    return close === -1 ? sql.length : close + delimiter.length;
}

// Tokenizes comments and quoted literals left-to-right in a single pass so `--`
// or `#` inside a string never strips the rest of the line, and `'..."` inside
// a comment or `[bracket]` identifier never breaks subsequent string scanning.
const stripCommentsAndLiterals = (sql: string, opts: DialectLexOptions): string => {
    let out = '';
    let chunkStart = 0;
    let i = 0;

    const emitReplacement = (end: number, replacement: string): void => {
        out += sql.slice(chunkStart, i) + replacement;
        i = end;
        chunkStart = end;
    };

    while (i < sql.length) {
        const ch = sql[i];
        if (ch === '-' && sql[i + 1] === '-') {
            if (opts.lineCommentRequiresSpace) {
                const after = sql[i + 2];
                if (after !== undefined && !/\s/.test(after)) {
                    i++;
                    continue;
                }
            }
            const nl = sql.indexOf('\n', i + 2);
            emitReplacement(nl === -1 ? sql.length : nl, ' ');
        } else if (opts.hashComments && ch === '#') {
            const nl = sql.indexOf('\n', i + 1);
            emitReplacement(nl === -1 ? sql.length : nl, ' ');
        } else if (ch === '/' && sql[i + 1] === '*') {
            const end = opts.nestedBlockComments
                ? scanNestedBlockCommentEnd(sql, i)
                : (() => {
                      const idx = sql.indexOf('*/', i + 2);
                      return idx === -1 ? -1 : idx + 2;
                  })();
            if (end !== -1) {
                emitReplacement(end, ' ');
            } else if (opts.nestedBlockComments && opts.unterminatedNestedAsComment) {
                emitReplacement(sql.length, ' ');
            } else {
                i += 2;
            }
        } else if (opts.bracketIdentifiers && ch === '[') {
            const end = scanBracketIdentifierEnd(sql, i);
            if (end !== -1) {
                // Replace matched bracket identifiers with a quoted-identifier
                // placeholder so internal `;`, `--`, or quotes cannot split or
                // corrupt statements, while non-bracket dialects keep `[into]` raw.
                emitReplacement(end, '""');
            } else {
                i++;
            }
        } else if (ch === "'" || ch === '"') {
            const useBackslash =
                opts.backslashEscapes ||
                (opts.eStrings === true && ch === "'" && hasEscapeStringPrefix(sql, i));
            const end = scanQuotedTokenEnd(sql, i, ch, useBackslash);
            if (end !== -1) {
                emitReplacement(end, ch + ch);
            } else {
                i++;
            }
        } else if (ch === '`') {
            const end = scanQuotedTokenEnd(sql, i, '`', false);
            if (end !== -1) {
                emitReplacement(end, '``');
            } else {
                i++;
            }
        } else if (opts.dollarQuotes && ch === '$') {
            const end = scanDollarQuotedEnd(sql, i);
            if (end !== -1) {
                emitReplacement(end, "''");
            } else {
                i++;
            }
        } else {
            i++;
        }
    }

    return chunkStart === 0 ? sql : out + sql.slice(chunkStart);
};

const CTE_STATEMENT_KEYWORDS = new Set(['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'MERGE']);

// A data-modifying CTE (`WITH x AS (...) DELETE FROM t ...`) carries its
// real statement type after the CTE definitions, not at the start. Scan for
// the first keyword that sits outside any parenthesized CTE body.
function finalCteStatementKeyword(cleaned: string): string | null {
    const tokenRe = /\(|\)|[A-Za-z_][A-Za-z0-9_]*/g;
    let depth = 0;
    let match: RegExpExecArray | null;
    while ((match = tokenRe.exec(cleaned)) !== null) {
        const token = match[0];
        if (token === '(') {
            depth++;
            continue;
        }
        if (token === ')') {
            depth = Math.max(0, depth - 1);
            continue;
        }
        if (depth === 0) {
            const word = token.toUpperCase();
            if (CTE_STATEMENT_KEYWORDS.has(word)) return word;
        }
    }
    return null;
}

// The text inside each `AS (...)` of a WITH statement, `[NOT] MATERIALIZED`
// included, and with or without whitespace before the parenthesis: PostgreSQL
// also accepts `AS(`. A CTE body can itself write (`WITH d AS (DELETE FROM t
// RETURNING *) SELECT ...`), and it runs even when the final statement is a
// SELECT. Such bodies are only allowed at the top level, so nested ones are
// not searched.
function cteBodies(cleaned: string): string[] {
    const bodies: string[] = [];
    const bodyStart = /\bAS\s*(?:NOT\s+)?(?:MATERIALIZED\s*)?\(/gi;
    while (bodyStart.exec(cleaned) !== null) {
        const start = bodyStart.lastIndex;
        let depth = 1;
        let end = start;
        for (; end < cleaned.length && depth > 0; end++) {
            if (cleaned[end] === '(') depth++;
            else if (cleaned[end] === ')') depth--;
        }
        bodies.push(cleaned.slice(start, depth === 0 ? end - 1 : end));
        bodyStart.lastIndex = end;
    }
    return bodies;
}

const CTE_WRITE_KEYWORDS = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE']);

// The statement keyword of the first CTE body that writes, if any.
function cteWriteKeyword(cleaned: string): string | null {
    for (const body of cteBodies(cleaned)) {
        const keyword = leadingKeyword(body);
        if (CTE_WRITE_KEYWORDS.has(keyword)) return keyword;
    }
    return null;
}

// True if `WHERE` appears outside of any parenthesized group — a WHERE
// nested in a subquery (e.g. an UPDATE...SET with a correlated subquery)
// doesn't count, since it doesn't limit which rows of the target table are
// affected.
function hasTopLevelWhere(cleaned: string): boolean {
    const tokenRe = /\(|\)|\bWHERE\b/gi;
    let depth = 0;
    let match: RegExpExecArray | null;
    while ((match = tokenRe.exec(cleaned)) !== null) {
        const token = match[0];
        if (token === '(') {
            depth++;
            continue;
        }
        if (token === ')') {
            depth = Math.max(0, depth - 1);
            continue;
        }
        if (depth === 0) return true;
    }
    return false;
}

// A DELETE or UPDATE that touches every row of its table.
function isUnfilteredWrite(statement: string): boolean {
    const keyword = leadingKeyword(statement);
    return (keyword === 'DELETE' || keyword === 'UPDATE') && !hasTopLevelWhere(statement);
}

// The distinct ways a statement can be flagged as dangerous. Each maps to its
// own confirmation copy so the dialog can explain the specific risk.
//   - 'no-where':  DELETE/UPDATE with no top-level WHERE (wipes a whole table)
//   - 'drop':      DROP removes an object (and its data) irreversibly
//   - 'truncate':  TRUNCATE empties a table irreversibly
export type DangerousQueryKind = 'no-where' | 'drop' | 'truncate';

// True when the option list of `EXPLAIN (...)` turns ANALYZE on. A bare
// `ANALYZE` or one with any value but false, off, 0 or no counts as on.
function explainOptionsAnalyze(options: string): boolean {
    return options.split(',').some((option) => {
        const [name, value] = option.trim().split(/\s+/);
        return /^analy[sz]e$/i.test(name ?? '') && !/^(?:false|off|0|no)$/i.test(value ?? '');
    });
}

// The statement a prefix runs: PostgreSQL's and MySQL's `EXPLAIN ANALYZE`
// and MariaDB's `ANALYZE` execute the statement behind them, so it is
// returned without the prefix. Plain EXPLAIN only plans and is kept whole.
function executedStatement(cleaned: string): string {
    const trimmed = cleaned.trim();
    // Leading `#` lines are MySQL comments here, as in classifyDangerousQuery:
    // no dialect can start a statement with `#`.
    const head = trimmed.replace(/^(?:#[^\n]*(?:\n|$)\s*)+/, '');
    const parenthesized = /^explain\s*\(([^)]*)\)\s*/i.exec(head);
    if (parenthesized) {
        return explainOptionsAnalyze(parenthesized[1])
            ? head.slice(parenthesized[0].length)
            : trimmed;
    }
    const analyze = /^(?:explain\s+)?analy[sz]e\s+(?:verbose\s+|format\s*=\s*\w+\s+)*/i.exec(head);
    return analyze ? head.slice(analyze[0].length) : trimmed;
}

function classifyCleanedQuery(cleaned: string): DangerousQueryKind | null {
    // The dialect is unknown here. No dialect can start a statement with `#`,
    // so when nothing else precedes the keyword, read a leading `#` line as the
    // MySQL comment it would be rather than letting it hide a DROP.
    let keyword = leadingKeyword(cleaned) || leadingKeyword(cleaned, {hashComments: true});
    if (keyword === 'WITH') {
        if (cteBodies(cleaned).some(isUnfilteredWrite)) return 'no-where';
        keyword = finalCteStatementKeyword(cleaned) ?? keyword;
    }

    if (keyword === 'DROP') return 'drop';
    if (keyword === 'TRUNCATE') return 'truncate';
    if ((keyword === 'DELETE' || keyword === 'UPDATE') && !hasTopLevelWhere(cleaned)) {
        return 'no-where';
    }
    return null;
}

// Classifies a single statement's danger, or null when it is safe to run
// without confirmation. Handles the same edge cases as the WHERE detection:
// comments, string literals, bracket identifiers, data-modifying CTEs, and
// statements run by EXPLAIN ANALYZE. Because the SQL dialect is unknown here,
// the query is lexed under each dialect profile and any reading that triggers
// a danger classification wins.
export const classifyDangerousQuery = (
    sql: string,
    dialectOrCapabilities?: SqlAnalysisDialect,
): DangerousQueryKind | null => {
    for (const opts of lexProfilesForDialect(dialectOrCapabilities)) {
        const danger = classifyCleanedQuery(executedStatement(stripCommentsAndLiterals(sql, opts)));
        if (danger !== null) return danger;
    }
    return null;
};

// True when a statement should be gated behind a confirmation dialog.
export const isDangerousQuery = (
    sql: string,
    dialectOrCapabilities?: SqlAnalysisDialect,
): boolean => classifyDangerousQuery(sql, dialectOrCapabilities) !== null;

// Flags DELETE/UPDATE statements with no top-level WHERE clause — the
// classic "forgot the WHERE" accident that wipes or overwrites a whole
// table.
export const isDestructiveWithoutWhere = (
    sql: string,
    dialectOrCapabilities?: SqlAnalysisDialect,
): boolean => classifyDangerousQuery(sql, dialectOrCapabilities) === 'no-where';

// Statement types that never modify data. Everything else — including
// anything unrecognized — is treated as a potential write, which is the safe
// direction for the production-connection confirmation.
const READ_ONLY_KEYWORDS = new Set([
    'SELECT',
    'SHOW',
    'DESCRIBE',
    'DESC',
    'PRAGMA',
    'TABLE',
    'VALUES',
]);

// Resolves the effective statement keyword: unwraps EXPLAIN prefixes (on
// Postgres, EXPLAIN ANALYZE actually EXECUTES the target statement, so an
// EXPLAIN ANALYZE UPDATE must classify as UPDATE) and data-modifying CTEs.
function effectiveStatementKeyword(cleaned: string): string | null {
    const unwrapped = cleaned
        .trim()
        .replace(
            /^explain\s+(\([^)]*\)\s+|analyze\s+|analyse\s+|verbose\s+|query\s+plan\s+)*/i,
            '',
        );
    if (!unwrapped.trim()) return 'SELECT'; // bare EXPLAIN — nothing to run
    let keyword = leadingKeyword(unwrapped);
    if (keyword === 'WITH') {
        keyword = cteWriteKeyword(unwrapped) ?? finalCteStatementKeyword(unwrapped) ?? keyword;
    }
    return keyword;
}

// SQLite pragmas that only report information, even when given an argument
// (`PRAGMA table_info(t)`). Any other pragma called with an argument sets a
// value. Keep both lists in step with `classify_pragma` in
// `src-tauri/src/ai_activity.rs`.
const INTROSPECTION_PRAGMAS = new Set([
    'TABLE_INFO',
    'TABLE_XINFO',
    'TABLE_LIST',
    'INDEX_LIST',
    'INDEX_INFO',
    'INDEX_XINFO',
    'FOREIGN_KEY_LIST',
    'FOREIGN_KEY_CHECK',
    'INTEGRITY_CHECK',
    'QUICK_CHECK',
]);

// SQLite pragmas that do work even without an argument.
const ACTION_PRAGMAS = new Set([
    'OPTIMIZE',
    'WAL_CHECKPOINT',
    'INCREMENTAL_VACUUM',
    'SHRINK_MEMORY',
]);

// Reading a pragma (`PRAGMA user_version`) or calling an introspection pragma
// is a read. Assigning one (`PRAGMA user_version = 42`), passing a value to any
// other pragma (`PRAGMA journal_mode(DELETE)`) or running an action pragma
// (`PRAGMA optimize`) is a write.
function isReadOnlyPragma(cleaned: string): boolean {
    const body = cleaned.replace(/^[\s\S]*?\bpragma\b/i, '').trim();
    if (body.includes('=')) return false;
    const name = (body.split('(')[0].split('.').pop() ?? '').trim().toUpperCase();
    if (!/^\w+$/.test(name) || ACTION_PRAGMAS.has(name)) return false;
    return !body.includes('(') || INTROSPECTION_PRAGMAS.has(name);
}

// A quick UI-side filter for statements with obvious write keywords. The host
// repeats classification in Rust and executes accepted plugin queries through
// a database-enforced read-only path.
const everyStatementReadOnly = (cleaned: string): boolean =>
    cleaned
        .split(';')
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
        .every((s) => {
            const keyword = effectiveStatementKeyword(s);
            if (keyword === null || !READ_ONLY_KEYWORDS.has(keyword)) return false;
            if (keyword === 'PRAGMA') return isReadOnlyPragma(s);
            // `SELECT ... INTO new_table` creates a table, and MySQL's
            // `INTO OUTFILE` writes a file on the server. The dialect is not
            // known here, so `$$...$$` strings, `[bracket]` identifiers and
            // `#` comments are left in: each is code in some other dialect
            // (`#` is an operator in PostgreSQL), and stripping it could hide
            // a real statement. An `INTO` inside one therefore asks too.
            return !/\bINTO\b/i.test(s);
        });

export const isReadOnlyQuery = (sql: string, dialectOrCapabilities?: SqlAnalysisDialect): boolean =>
    lexProfilesForDialect(dialectOrCapabilities, true).every((opts) =>
        everyStatementReadOnly(stripCommentsAndLiterals(sql, opts)),
    );

// Optimized statement extractor - avoid full text scan when possible
export const getCurrentStatement = (
    model: {
        getValue: () => string;
        getOffsetAt: (position: {lineNumber: number; column: number}) => number;
    },
    position: {lineNumber: number; column: number},
): string => {
    const fullText = model.getValue();

    // For small files, just return full text
    if (fullText.length < 500) {
        return fullText;
    }

    const offset = model.getOffsetAt(position);
    let start = 0;
    let end = fullText.length;

    // Search within reasonable bounds (±2000 chars from cursor)
    const searchStart = Math.max(0, offset - 2000);
    const searchEnd = Math.min(fullText.length, offset + 2000);

    // Find previous semicolon
    for (let i = offset - 1; i >= searchStart; i--) {
        if (fullText[i] === ';') {
            start = i + 1;
            break;
        }
    }

    // Find next semicolon
    for (let i = offset; i < searchEnd; i++) {
        if (fullText[i] === ';') {
            end = i;
            break;
        }
    }

    return fullText.substring(start, end).trim();
};
