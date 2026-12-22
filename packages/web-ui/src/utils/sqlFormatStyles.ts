import type {FormatOptionsWithLanguage} from 'sql-formatter';
import {identifierNeedsQuoting, quoteIdentifierWith} from './identifiers';
import {formatSql} from './sqlFormat';
import {
    findStatementAtOffset,
    scanNonCodeSpans,
    splitStatements,
    type DialectInput,
    type NonCodeSpan,
} from './sqlSplitter';
import type {SqlSyntax} from './sqlSyntax';

export type SqlFormatPresetId = 'tabularis-default' | 'compact' | 'verbose';

export type SqlFormatterOptions = {
    keywordCase: 'upper' | 'lower' | 'preserve';
    functionCase: 'upper' | 'lower' | 'preserve';
    indentStyle: 'standard' | 'tabularLeft' | 'tabularRight';
    tabWidth: number;
    useTabs: boolean;
    linesBetweenQueries: number;
    denseOperators: boolean;
};

export interface SqlFormatPostActions {
    insertSemicolons: boolean;
    qualifyIdentifiers: boolean;
    expandStar: boolean;
}

export interface SqlFormatContext {
    /**
     * Optional map of table name (case-insensitive match) to column names.
     * Used only when `expandStar` or `qualifyIdentifiers` is explicitly enabled.
     */
    tableColumns?: Record<string, string[]>;
    /**
     * CTE names declared by an enclosing statement outside the formatted slice
     * (for example, when formatting only the final `SELECT` of a `WITH` query).
     */
    excludedCtes?: readonly string[];
}

export const SQL_FORMAT_STYLE_SCHEMA_VERSION = 1 as const;

export interface SqlFormatStyleBundle {
    schemaVersion: typeof SQL_FORMAT_STYLE_SCHEMA_VERSION;
    preset: SqlFormatPresetId;
    options: SqlFormatterOptions;
    postActions: SqlFormatPostActions;
}

export interface SqlFormatStylePrefs {
    preset: SqlFormatPresetId;
    postActions: SqlFormatPostActions;
}

export const SQL_FORMAT_STYLE_STORAGE_KEY = 'tabularis.sqlFormatStylePrefs';

export const DEFAULT_SQL_FORMAT_PRESET: SqlFormatPresetId = 'tabularis-default';

export const DEFAULT_SQL_FORMAT_POST_ACTIONS: SqlFormatPostActions = {
    insertSemicolons: false,
    qualifyIdentifiers: false,
    expandStar: false,
};

export const SQL_FORMAT_PRESET_IDS: readonly SqlFormatPresetId[] = [
    'tabularis-default',
    'compact',
    'verbose',
] as const;

export const SQL_FORMAT_PRESETS: Record<SqlFormatPresetId, SqlFormatterOptions> = {
    'tabularis-default': {
        keywordCase: 'upper',
        functionCase: 'preserve',
        indentStyle: 'standard',
        tabWidth: 2,
        useTabs: false,
        linesBetweenQueries: 1,
        denseOperators: false,
    },
    compact: {
        keywordCase: 'lower',
        functionCase: 'lower',
        indentStyle: 'standard',
        tabWidth: 2,
        useTabs: false,
        linesBetweenQueries: 0,
        denseOperators: true,
    },
    verbose: {
        keywordCase: 'upper',
        functionCase: 'upper',
        indentStyle: 'tabularLeft',
        tabWidth: 4,
        useTabs: false,
        linesBetweenQueries: 2,
        denseOperators: false,
    },
};

export const SQL_FORMAT_PREVIEW_SAMPLE =
    'select u.id, u.email, count(o.id) as order_count from users u left join orders o on o.user_id = u.id where u.active = 1 and o.total >= 100 group by u.id, u.email\nselect id, name from products where price > 10';

const KEYWORD_CASES = new Set<SqlFormatterOptions['keywordCase']>(['upper', 'lower', 'preserve']);
const INDENT_STYLES = new Set<SqlFormatterOptions['indentStyle']>([
    'standard',
    'tabularLeft',
    'tabularRight',
]);
const PRESET_SET = new Set<string>(SQL_FORMAT_PRESET_IDS);

const KNOWN_SPLITTER_DIALECTS = new Set<string>([
    'postgres',
    'mysql',
    'mssql',
    'sqlite',
    'oracle',
    'generic',
]);

// Shared in-memory fallback used only when `localStorage` is unavailable or rejects writes.
let inMemoryStylePrefs: SqlFormatStylePrefs | null = null;

function cloneStylePrefs(prefs: SqlFormatStylePrefs): SqlFormatStylePrefs {
    return {
        preset: prefs.preset,
        postActions: {...prefs.postActions},
    };
}

function normalizeStylePrefs(prefs: SqlFormatStylePrefs): SqlFormatStylePrefs {
    return {
        preset: isSqlFormatPresetId(prefs.preset) ? prefs.preset : DEFAULT_SQL_FORMAT_PRESET,
        postActions: {
            insertSemicolons: prefs.postActions.insertSemicolons === true,
            qualifyIdentifiers: prefs.postActions.qualifyIdentifiers === true,
            expandStar: prefs.postActions.expandStar === true,
        },
    };
}

/**
 * Normalizes a dialect or resolved `SqlSyntax` so `scanNonCodeSpans` never
 * degrades to an empty span list for undeclared/unknown dialects.
 */
function normalizeScanDialect(dialect?: DialectInput | SqlSyntax): DialectInput {
    if (!dialect) return 'generic';
    if (typeof dialect === 'object') {
        if (!dialect.declared && dialect.dialect === undefined) {
            return 'generic';
        }
        return dialect;
    }
    return KNOWN_SPLITTER_DIALECTS.has(dialect) ? dialect : 'generic';
}

function isCommentSpan(spanText: string): boolean {
    return spanText.startsWith('--') || spanText.startsWith('/*') || spanText.startsWith('#');
}

function supportsBracketIdentifiers(dialect?: DialectInput | SqlSyntax): boolean {
    if (!dialect) return false;
    const id = typeof dialect === 'string' ? dialect : dialect.dialect;
    return id === 'mssql' || id === 'sqlite';
}

function hasControlChars(value: string): boolean {
    for (let idx = 0; idx < value.length; idx += 1) {
        const code = value.charCodeAt(idx);
        if (code <= 0x1f || code === 0x7f) return true;
    }
    return false;
}

const ORACLE_SAFE_IDENTIFIER = /^[A-Z][A-Z0-9_$#]*$/;

function formatColumnIdentifier(column: string, dialect?: DialectInput | SqlSyntax): string | null {
    if (!column || hasControlChars(column)) {
        return null;
    }
    const id = typeof dialect === 'string' ? dialect : dialect?.dialect;
    const driverForCheck = id === undefined || id === 'generic' ? 'postgres' : id;
    const needsQuotes =
        driverForCheck === 'oracle'
            ? identifierNeedsQuoting(column, 'oracle') || !ORACLE_SAFE_IDENTIFIER.test(column)
            : identifierNeedsQuoting(column, driverForCheck);
    if (!needsQuotes) {
        return column;
    }
    if (id === 'mysql' || id === 'mariadb') {
        return quoteIdentifierWith(column, '`');
    }
    if (id === 'mssql') {
        return quoteIdentifierWith(column, '[');
    }
    return quoteIdentifierWith(column, '"');
}

/**
 * Collects spans of comments, string literals, and quoted identifiers so regex
 * and token rewrites never touch protected SQL regions.
 */
function buildProtectedSpans(sql: string, dialect?: DialectInput | SqlSyntax): NonCodeSpan[] {
    const normDialect = normalizeScanDialect(dialect);
    const nonCode = scanNonCodeSpans(sql, normDialect);
    const quoted: NonCodeSpan[] = [];
    const allowBrackets = supportsBracketIdentifiers(normDialect);

    let spanIdx = 0;
    let i = 0;
    while (i < sql.length) {
        if (spanIdx < nonCode.length && i >= nonCode[spanIdx].start) {
            i = nonCode[spanIdx].end;
            spanIdx += 1;
            continue;
        }
        const ch = sql[i];
        if (ch === '"' || ch === '`') {
            const start = i;
            i += 1;
            while (i < sql.length) {
                if (sql[i] === ch) {
                    if (sql[i + 1] === ch) {
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                i += 1;
            }
            quoted.push({start, end: i});
            continue;
        }
        if (allowBrackets && ch === '[') {
            const start = i;
            i += 1;
            while (i < sql.length) {
                if (sql[i] === ']') {
                    if (sql[i + 1] === ']') {
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                i += 1;
            }
            quoted.push({start, end: i});
            continue;
        }
        i += 1;
    }

    if (quoted.length === 0) return nonCode;
    return [...nonCode, ...quoted].sort((a, b) => a.start - b.start);
}

function isOffsetInSpans(offset: number, spans: readonly NonCodeSpan[]): boolean {
    let lo = 0;
    let hi = spans.length - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const span = spans[mid];
        if (offset < span.start) {
            hi = mid - 1;
        } else if (offset >= span.end) {
            lo = mid + 1;
        } else {
            return true;
        }
    }
    return false;
}

function skipWhitespaceAndComments(
    sql: string,
    startOffset: number,
    nonCodeSpans: readonly NonCodeSpan[],
): number {
    let i = startOffset;
    while (i < sql.length) {
        const ch = sql[i];
        if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
            i += 1;
            continue;
        }
        const span = nonCodeSpans.find((s) => s.start <= i && i < s.end);
        if (span && isCommentSpan(sql.slice(span.start, span.end))) {
            i = span.end;
            continue;
        }
        break;
    }
    return i;
}

const JOIN_START_KEYWORDS = new Set([
    'JOIN',
    'INNER',
    'LEFT',
    'RIGHT',
    'FULL',
    'CROSS',
    'NATURAL',
    'OUTER',
    'STRAIGHT_JOIN',
    'LATERAL',
]);

const POST_FROM_CLAUSE_KEYWORDS = new Set([
    'WHERE',
    'GROUP',
    'ORDER',
    'HAVING',
    'LIMIT',
    'OFFSET',
    'FETCH',
    'WINDOW',
    'QUALIFY',
    'UNION',
    'INTERSECT',
    'EXCEPT',
    'FOR',
    'INTO',
    'RETURNING',
    'ON',
]);

/**
 * Verifies that nothing after a matched `FROM <table> [AS <alias>]` clause
 * introduces additional source tables (comma-join or any `JOIN` form).
 */
function isSingleTableFromClause(
    sql: string,
    afterMatchOffset: number,
    nonCodeSpans: readonly NonCodeSpan[],
    aliasAlreadyCaptured: boolean,
): boolean {
    let pos = skipWhitespaceAndComments(sql, afterMatchOffset, nonCodeSpans);
    if (pos >= sql.length) return true;
    const ch = sql[pos];
    if (ch === ';' || ch === ')') return true;
    if (ch === ',') return false;

    const readWord = (at: number): {word: string; end: number} | null => {
        if (at >= sql.length || !/[A-Za-z_]/.test(sql[at])) return null;
        let end = at + 1;
        while (end < sql.length && /[\w$]/.test(sql[end])) end += 1;
        return {word: sql.slice(at, end).toUpperCase(), end};
    };

    const first = readWord(pos);
    if (!first) return false;
    if (JOIN_START_KEYWORDS.has(first.word)) return false;
    if (POST_FROM_CLAUSE_KEYWORDS.has(first.word)) return true;

    // If the regex did not already consume an optional alias (e.g. `FROM users u ...`),
    // inspect the token right after `AS <alias>` or `<alias>`.
    if (!aliasAlreadyCaptured) {
        pos = skipWhitespaceAndComments(sql, first.end, nonCodeSpans);
        if (first.word === 'AS') {
            const aliasWord = readWord(pos);
            if (!aliasWord) return false;
            pos = skipWhitespaceAndComments(sql, aliasWord.end, nonCodeSpans);
        }
        if (pos >= sql.length || sql[pos] === ';' || sql[pos] === ')') return true;
        if (sql[pos] === ',') return false;
        const next = readWord(pos);
        if (!next) return true;
        if (JOIN_START_KEYWORDS.has(next.word)) return false;
        return POST_FROM_CLAUSE_KEYWORDS.has(next.word);
    }

    return false;
}

export function isSqlFormatPresetId(value: unknown): value is SqlFormatPresetId {
    return typeof value === 'string' && PRESET_SET.has(value);
}

/**
 * Resolves a named preset into a fresh `sql-formatter` options object.
 * Unknown preset ids safely fall back to `tabularis-default`.
 */
export function resolveSqlFormatPreset(
    preset: SqlFormatPresetId = DEFAULT_SQL_FORMAT_PRESET,
): SqlFormatterOptions {
    const resolved = SQL_FORMAT_PRESETS[preset] ?? SQL_FORMAT_PRESETS[DEFAULT_SQL_FORMAT_PRESET];
    return {...resolved};
}

/**
 * Merges a preset with optional user overrides into `sql-formatter` options.
 */
export function resolveSqlFormatOptions(
    preset: SqlFormatPresetId = DEFAULT_SQL_FORMAT_PRESET,
    overrides?: Partial<SqlFormatterOptions>,
): Partial<FormatOptionsWithLanguage> {
    const base = resolveSqlFormatPreset(preset);
    if (!overrides) {
        return base;
    }
    return {
        keywordCase: overrides.keywordCase ?? base.keywordCase,
        functionCase: overrides.functionCase ?? base.functionCase,
        indentStyle: overrides.indentStyle ?? base.indentStyle,
        tabWidth: overrides.tabWidth ?? base.tabWidth,
        useTabs: overrides.useTabs ?? base.useTabs,
        linesBetweenQueries: overrides.linesBetweenQueries ?? base.linesBetweenQueries,
        denseOperators: overrides.denseOperators ?? base.denseOperators,
    };
}

/**
 * Loads saved preset & post-action preferences from `localStorage`.
 * If a previous save in this session could not be written to `localStorage`,
 * the shared in-memory preferences take precedence over any stale stored value
 * so Settings and the editor never disagree.
 * Always defaults post-actions to `false` when absent or malformed.
 */
export function loadSqlFormatStylePrefs(): SqlFormatStylePrefs {
    if (inMemoryStylePrefs) {
        return cloneStylePrefs(inMemoryStylePrefs);
    }
    const defaults: SqlFormatStylePrefs = {
        preset: DEFAULT_SQL_FORMAT_PRESET,
        postActions: {...DEFAULT_SQL_FORMAT_POST_ACTIONS},
    };
    if (typeof localStorage === 'undefined') {
        return defaults;
    }
    try {
        const raw = localStorage.getItem(SQL_FORMAT_STYLE_STORAGE_KEY);
        if (!raw) return defaults;
        const parsed = JSON.parse(raw) as Partial<SqlFormatStylePrefs> | null;
        if (!parsed || typeof parsed !== 'object') return defaults;
        const preset = isSqlFormatPresetId(parsed.preset)
            ? parsed.preset
            : DEFAULT_SQL_FORMAT_PRESET;
        const rawPost = parsed.postActions;
        const postActions: SqlFormatPostActions = {
            insertSemicolons: rawPost?.insertSemicolons === true,
            qualifyIdentifiers: rawPost?.qualifyIdentifiers === true,
            expandStar: rawPost?.expandStar === true,
        };
        return {preset, postActions};
    } catch {
        return defaults;
    }
}

/**
 * Persists preset & post-action preferences to `localStorage`.
 * Returns `true` when persisted to `localStorage`; returns `false` and retains
 * a shared in-memory copy when storage is unavailable or rejects the write so
 * the editor and settings stay in sync for the session.
 */
export function saveSqlFormatStylePrefs(prefs: SqlFormatStylePrefs): boolean {
    const normalized = normalizeStylePrefs(prefs);
    if (typeof localStorage === 'undefined') {
        inMemoryStylePrefs = cloneStylePrefs(normalized);
        return false;
    }
    try {
        localStorage.setItem(SQL_FORMAT_STYLE_STORAGE_KEY, JSON.stringify(normalized));
        inMemoryStylePrefs = null;
        return true;
    } catch {
        inMemoryStylePrefs = cloneStylePrefs(normalized);
        return false;
    }
}

/** Clears any in-memory fallback preferences (used by tests). */
export function resetInMemorySqlFormatStylePrefs(): void {
    inMemoryStylePrefs = null;
}

/**
 * Resolves CTE visibility per statement scope (via `splitStatements`) outside
 * protected spans so CTE exclusions in one statement never suppress base-table
 * metadata lookups, star expansion, or qualification in another statement —
 * including semicolon-separated statements within a single T-SQL `GO` batch.
 * Optional `excludedCtes` carries enclosing-statement CTE names when formatting
 * a partial selection from a larger SQL buffer.
 */
function createCteScopeChecker(
    sql: string,
    normDialect: DialectInput,
    protectedSpans: readonly NonCodeSpan[],
    excludedCtes?: readonly string[],
): (name: string, offset: number) => boolean {
    const inheritedCtes =
        excludedCtes && excludedCtes.length > 0
            ? new Set(excludedCtes.map((name) => name.toLowerCase()))
            : null;
    const statements = splitStatements(sql, normDialect);
    const scopes: Array<{start: number; end: number; ctes: Set<string>}> = [];
    const cteRegex =
        /\b(?:WITH(?:\s+RECURSIVE)?|,)\s+([A-Za-z_][\w$]*)(?:\s*\([^)]*\))?\s+AS\s*\(/gi;

    for (const stmt of statements) {
        const {start, end} = stmt.range;
        const slice = sql.slice(start, end);
        const ctes = new Set<string>();
        cteRegex.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = cteRegex.exec(slice)) !== null) {
            if (isOffsetInSpans(start + match.index, protectedSpans)) continue;
            ctes.add(match[1].toLowerCase());
        }
        if (ctes.size > 0) {
            scopes.push({start, end, ctes});
        }
    }

    if (scopes.length === 0 && !inheritedCtes) {
        return () => false;
    }

    return (name: string, offset: number): boolean => {
        const lower = name.toLowerCase();
        if (inheritedCtes?.has(lower)) {
            return true;
        }
        for (const scope of scopes) {
            if (offset >= scope.start && offset < scope.end) {
                return scope.ctes.has(lower);
            }
        }
        return false;
    };
}

/**
 * Returns CTE names declared in the statement containing `offset` in `sql`.
 * Used when formatting a partial selection so CTE declarations outside the
 * selected range still prevent base-table metadata rewrites on the selection.
 */
export function extractCteNamesAtOffset(
    sql: string,
    offset: number,
    dialect?: DialectInput | SqlSyntax,
): string[] {
    if (!sql.trim()) return [];
    const normDialect = normalizeScanDialect(dialect);
    const statements = splitStatements(sql, normDialect);
    const stmt = findStatementAtOffset(statements, offset);
    if (!stmt || offset < stmt.range.start || offset > stmt.range.end) return [];
    const protectedSpans = buildProtectedSpans(sql, normDialect);
    const cteRegex =
        /\b(?:WITH(?:\s+RECURSIVE)?|,)\s+([A-Za-z_][\w$]*)(?:\s*\([^)]*\))?\s+AS\s*\(/gi;
    const {start, end} = stmt.range;
    const slice = sql.slice(start, end);
    const seen = new Set<string>();
    const names: string[] = [];
    let match: RegExpExecArray | null;
    while ((match = cteRegex.exec(slice)) !== null) {
        if (isOffsetInSpans(start + match.index, protectedSpans)) continue;
        const name = match[1];
        const key = name.toLowerCase();
        if (!seen.has(key)) {
            seen.add(key);
            names.push(name);
        }
    }
    return names;
}

/**
 * Extracts unqualified table names referenced in simple `FROM <table>` clauses
 * outside string literals, comments, quoted identifiers, and containing CTE scopes.
 */
export function extractSimpleFromTableNames(
    sql: string,
    dialect?: DialectInput | SqlSyntax,
    excludedCtes?: readonly string[],
): string[] {
    if (!sql.trim()) return [];
    const normDialect = normalizeScanDialect(dialect);
    const protectedSpans = buildProtectedSpans(sql, normDialect);
    const isCteAtOffset = createCteScopeChecker(sql, normDialect, protectedSpans, excludedCtes);
    const seen = new Set<string>();
    const names: string[] = [];
    const regex = /\bFROM\s+(?:([A-Za-z_][\w$]*)\.)?([A-Za-z_][\w$]*)/gi;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(sql)) !== null) {
        if (isOffsetInSpans(match.index, protectedSpans)) continue;
        const schemaQualifier = match[1];
        const name = match[2];
        const key = name.toLowerCase();
        if (!schemaQualifier && isCteAtOffset(name, match.index)) continue;
        if (!seen.has(key)) {
            seen.add(key);
            names.push(name);
        }
    }
    return names;
}

function findTableColumns(
    tableName: string,
    tableColumns?: Record<string, string[]>,
): string[] | undefined {
    if (!tableColumns) return undefined;
    const direct = tableColumns[tableName];
    if (direct && direct.length > 0) return direct;
    const lower = tableName.toLowerCase();
    for (const [key, cols] of Object.entries(tableColumns)) {
        if (key.toLowerCase() === lower && cols.length > 0) {
            return cols;
        }
    }
    return undefined;
}

/**
 * Expands `SELECT *` (or `SELECT alias.*`) on simple single-table statements
 * when column metadata is provided. Skips string literals, comments, quoted
 * identifiers, and multi-table `FROM` clauses (joins/comma-joins).
 */
export function expandSelectStar(
    sql: string,
    context?: SqlFormatContext,
    dialect?: DialectInput | SqlSyntax,
): string {
    if (!context?.tableColumns) return sql;
    const normDialect = normalizeScanDialect(dialect);
    const nonCodeSpans = scanNonCodeSpans(sql, normDialect);
    const protectedSpans = buildProtectedSpans(sql, normDialect);
    const isCteAtOffset = createCteScopeChecker(
        sql,
        normDialect,
        protectedSpans,
        context.excludedCtes,
    );

    return sql.replace(
        /\b(SELECT\s+)(?:([A-Za-z_][\w$]*)\.\*)(\s+FROM\s+([A-Za-z_][\w$]*)(?:\s+(?:AS\s+)?([A-Za-z_][\w$]*))?)|\b(SELECT\s+)\*(\s+FROM\s+([A-Za-z_][\w$]*))/gi,
        (
            match,
            selectPrefixAliased: string | undefined,
            starAlias: string | undefined,
            fromClauseAliased: string | undefined,
            tableAliased: string | undefined,
            tableAlias: string | undefined,
            selectPrefixBare: string | undefined,
            fromClauseBare: string | undefined,
            tableBare: string | undefined,
            offset: number,
        ) => {
            if (isOffsetInSpans(offset, protectedSpans)) {
                return match;
            }
            const afterMatch = offset + match.length;

            if (selectPrefixBare && fromClauseBare && tableBare) {
                if (isCteAtOffset(tableBare, offset)) return match;
                if (!isSingleTableFromClause(sql, afterMatch, nonCodeSpans, false)) {
                    return match;
                }
                const cols = findTableColumns(tableBare, context.tableColumns);
                if (!cols) return match;
                const formattedCols = cols.map((c) => formatColumnIdentifier(c, normDialect));
                if (formattedCols.some((c) => c === null)) return match;
                return `${selectPrefixBare}${formattedCols.join(', ')}${fromClauseBare}`;
            }

            if (selectPrefixAliased && starAlias && fromClauseAliased && tableAliased) {
                if (isCteAtOffset(tableAliased, offset)) return match;
                const candidateAlias =
                    tableAlias &&
                    !JOIN_START_KEYWORDS.has(tableAlias.toUpperCase()) &&
                    !POST_FROM_CLAUSE_KEYWORDS.has(tableAlias.toUpperCase())
                        ? tableAlias
                        : undefined;
                const effectiveAlias = candidateAlias ?? tableAliased;
                if (effectiveAlias.toLowerCase() !== starAlias.toLowerCase()) {
                    return match;
                }
                const cols = findTableColumns(tableAliased, context.tableColumns);
                if (!cols) return match;
                const formattedCols = cols.map((c) => formatColumnIdentifier(c, normDialect));
                if (formattedCols.some((c) => c === null)) return match;
                return `${selectPrefixAliased}${formattedCols.map((c) => `${starAlias}.${c}`).join(', ')}${fromClauseAliased}`;
            }

            return match;
        },
    );
}

const PRE_EXPRESSION_KEYWORDS = new Set([
    'AS',
    'DISTINCT',
    'ALL',
    'CASE',
    'WHEN',
    'THEN',
    'ELSE',
    'AND',
    'OR',
    'NOT',
    'IS',
    'IN',
    'LIKE',
    'ILIKE',
    'BETWEEN',
    'OVER',
    'FILTER',
    'COLLATE',
    'ESCAPE',
    'CAST',
    'NULLS',
    'ASC',
    'DESC',
]);

interface SelectToken {
    kind: 'word' | 'protected' | 'openParen' | 'closeParen' | 'operator' | 'other';
    start: number;
    end: number;
    text: string;
    parenDepth: number;
}

function qualifySingleProjectionItem(
    item: string,
    itemBaseOffset: number,
    protectedSpans: readonly NonCodeSpan[],
    colSet: ReadonlySet<string>,
    qualifier: string,
): string {
    const tokens: SelectToken[] = [];
    let i = 0;
    let parenDepth = 0;

    while (i < item.length) {
        const abs = itemBaseOffset + i;
        const pSpan = protectedSpans.find((s) => s.start <= abs && abs < s.end);
        if (pSpan) {
            const relEnd = Math.min(item.length, pSpan.end - itemBaseOffset);
            const spanText = item.slice(i, relEnd);
            if (!isCommentSpan(spanText)) {
                tokens.push({
                    kind: 'protected',
                    start: i,
                    end: relEnd,
                    text: spanText,
                    parenDepth,
                });
            }
            i = relEnd;
            continue;
        }

        const ch = item[i];
        if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
            i += 1;
            continue;
        }
        if (ch === '(') {
            tokens.push({kind: 'openParen', start: i, end: i + 1, text: '(', parenDepth});
            parenDepth += 1;
            i += 1;
            continue;
        }
        if (ch === ')') {
            if (parenDepth > 0) parenDepth -= 1;
            tokens.push({kind: 'closeParen', start: i, end: i + 1, text: ')', parenDepth});
            i += 1;
            continue;
        }
        if (ch === ':' && item[i + 1] === ':') {
            tokens.push({kind: 'operator', start: i, end: i + 2, text: '::', parenDepth});
            i += 2;
            continue;
        }
        if (/[A-Za-z_]/.test(ch)) {
            const start = i;
            i += 1;
            while (i < item.length && /[\w$]/.test(item[i])) i += 1;
            tokens.push({
                kind: 'word',
                start,
                end: i,
                text: item.slice(start, i),
                parenDepth,
            });
            continue;
        }
        if (/[+\-*/%=<>!~&|^.,]/.test(ch)) {
            tokens.push({kind: 'operator', start: i, end: i + 1, text: ch, parenDepth});
            i += 1;
            continue;
        }
        const start = i;
        i += 1;
        while (
            i < item.length &&
            !/[\s()+\-*/%=<>!~&|^.,:A-Za-z_'"`]/.test(item[i]) &&
            !isOffsetInSpans(itemBaseOffset + i, protectedSpans)
        ) {
            i += 1;
        }
        tokens.push({
            kind: 'other',
            start,
            end: i,
            text: item.slice(start, i),
            parenDepth,
        });
    }

    if (tokens.length === 0) return item;

    const skipTokenIndices = new Set<number>();
    let castTypeDepth: number | null = null;
    for (let idx = 0; idx < tokens.length; idx += 1) {
        const tok = tokens[idx];
        if (castTypeDepth !== null) {
            if (tok.kind === 'closeParen' && tok.parenDepth < castTypeDepth) {
                castTypeDepth = null;
            } else {
                skipTokenIndices.add(idx);
                continue;
            }
        }
        if (tok.kind !== 'word') continue;
        const prev = idx > 0 ? tokens[idx - 1] : undefined;
        // Explicit `AS <alias>` at depth 0, or `CAST(expr AS <type...>)` target type inside parens
        if (prev && prev.kind === 'word' && prev.text.toUpperCase() === 'AS') {
            skipTokenIndices.add(idx);
            if (tok.parenDepth > 0) {
                castTypeDepth = tok.parenDepth;
            }
            continue;
        }
        // Implicit trailing alias (`SELECT id alias`, `SELECT u.id alias`, `SELECT count(*) alias`, `SELECT 'x' alias`)
        if (tok.parenDepth === 0 && idx === tokens.length - 1 && prev) {
            const prevIsOperator = prev.kind === 'operator' || prev.kind === 'openParen';
            const prevIsPreExprKeyword =
                prev.kind === 'word' && PRE_EXPRESSION_KEYWORDS.has(prev.text.toUpperCase());
            if (!prevIsOperator && !prevIsPreExprKeyword) {
                skipTokenIndices.add(idx);
            }
        }
    }

    const replacements: Array<{start: number; end: number; value: string}> = [];
    for (let idx = 0; idx < tokens.length; idx += 1) {
        const tok = tokens[idx];
        if (tok.kind !== 'word') continue;
        if (skipTokenIndices.has(idx)) continue;
        if (!colSet.has(tok.text.toLowerCase())) continue;

        const prev = idx > 0 ? tokens[idx - 1] : undefined;
        const next = idx + 1 < tokens.length ? tokens[idx + 1] : undefined;
        // Skip already-qualified (`u.id` or `id.email`), type casts (`id::text`), function calls (`id(...)`), and bind params (`:id`, `@id`, `$id`)
        if (prev && (prev.text === '.' || prev.text === '::')) continue;
        if (next && (next.text === '.' || next.kind === 'openParen')) continue;
        const before = tok.start > 0 ? item[tok.start - 1] : '';
        if (before === ':' || before === '@' || before === '$') continue;

        replacements.push({
            start: tok.start,
            end: tok.end,
            value: `${qualifier}.${tok.text}`,
        });
    }

    if (replacements.length === 0) return item;
    let out = item;
    for (let r = replacements.length - 1; r >= 0; r -= 1) {
        const rep = replacements[r];
        out = `${out.slice(0, rep.start)}${rep.value}${out.slice(rep.end)}`;
    }
    return out;
}

/**
 * Qualifies bare column names in simple single-table `SELECT ... FROM table`
 * statements when column metadata is provided. Leaves literals, comments,
 * quoted identifiers, output aliases, already-qualified columns, multi-table
 * joins, and unknown metadata untouched.
 */
export function qualifySelectIdentifiers(
    sql: string,
    context?: SqlFormatContext,
    dialect?: DialectInput | SqlSyntax,
): string {
    if (!context?.tableColumns) return sql;
    const normDialect = normalizeScanDialect(dialect);
    const nonCodeSpans = scanNonCodeSpans(sql, normDialect);
    const protectedSpans = buildProtectedSpans(sql, normDialect);
    const isCteAtOffset = createCteScopeChecker(
        sql,
        normDialect,
        protectedSpans,
        context.excludedCtes,
    );

    return sql.replace(
        /\b(SELECT\s+)([\s\S]+?)(\s+FROM\s+([A-Za-z_][\w$]*)(?:\s+(?:AS\s+)?([A-Za-z_][\w$]*))?)/gi,
        (
            match,
            selectPrefix: string,
            selectList: string,
            fromClause: string,
            tableName: string,
            tableAlias: string | undefined,
            offset: number,
        ) => {
            if (isOffsetInSpans(offset, protectedSpans)) {
                return match;
            }
            if (isCteAtOffset(tableName, offset)) {
                return match;
            }
            const listBaseOffset = offset + selectPrefix.length;
            // Ensure `SELECT` and `FROM` are at the same nesting depth and skip nested subqueries.
            let checkDepth = 0;
            for (let pos = 0; pos < selectList.length; pos += 1) {
                if (isOffsetInSpans(listBaseOffset + pos, protectedSpans)) continue;
                const ch = selectList[pos];
                if (ch === '(') {
                    checkDepth += 1;
                } else if (ch === ')') {
                    checkDepth -= 1;
                    if (checkDepth < 0) return match;
                }
            }
            if (checkDepth !== 0) {
                return match;
            }
            const aliasUpper = tableAlias?.toUpperCase();
            const isClauseOrJoin =
                aliasUpper !== undefined &&
                (JOIN_START_KEYWORDS.has(aliasUpper) || POST_FROM_CLAUSE_KEYWORDS.has(aliasUpper));
            if (aliasUpper !== undefined && JOIN_START_KEYWORDS.has(aliasUpper)) {
                return match;
            }
            const effectiveAlias = tableAlias && !isClauseOrJoin ? tableAlias : undefined;
            const afterMatch = offset + match.length;
            if (
                !isSingleTableFromClause(
                    sql,
                    afterMatch,
                    nonCodeSpans,
                    effectiveAlias !== undefined,
                )
            ) {
                // If `tableAlias` captured a post-FROM clause keyword like `WHERE`, that's still single-table.
                if (!(aliasUpper !== undefined && POST_FROM_CLAUSE_KEYWORDS.has(aliasUpper))) {
                    return match;
                }
            }

            const cols = findTableColumns(tableName, context.tableColumns);
            if (!cols) return match;

            const qualifier = effectiveAlias ?? tableName;
            const colSet = new Set(cols.map((c) => c.toLowerCase()));

            // Split selectList at top-level commas outside parens and protected spans.
            const parts: string[] = [];
            let partStart = 0;
            let depth = 0;
            for (let pos = 0; pos < selectList.length; pos += 1) {
                const abs = listBaseOffset + pos;
                if (isOffsetInSpans(abs, protectedSpans)) continue;
                const ch = selectList[pos];
                if (ch === '(') {
                    depth += 1;
                } else if (ch === ')' && depth > 0) {
                    depth -= 1;
                } else if (ch === ',' && depth === 0) {
                    parts.push(
                        qualifySingleProjectionItem(
                            selectList.slice(partStart, pos),
                            listBaseOffset + partStart,
                            protectedSpans,
                            colSet,
                            qualifier,
                        ),
                    );
                    partStart = pos + 1;
                }
            }
            parts.push(
                qualifySingleProjectionItem(
                    selectList.slice(partStart),
                    listBaseOffset + partStart,
                    protectedSpans,
                    colSet,
                    qualifier,
                ),
            );

            return `${selectPrefix}${parts.join(',')}${fromClause}`;
        },
    );
}

const STATEMENT_START_KEYWORDS = new Set([
    'SELECT',
    'WITH',
    'INSERT',
    'UPDATE',
    'DELETE',
    'CREATE',
    'ALTER',
    'DROP',
    'TRUNCATE',
    'EXPLAIN',
    'GRANT',
    'REVOKE',
    'REPLACE',
]);

const CONTINUATION_PREV_KEYWORDS = new Set([
    'UNION',
    'INTERSECT',
    'EXCEPT',
    'ALL',
    'DISTINCT',
    'AS',
    'EXPLAIN',
    'ANALYZE',
    'VERBOSE',
    'RECURSIVE',
    'WITH',
    'INTO',
    'REPLACE',
    'NOT',
    'AND',
    'OR',
]);

/**
 * Determines whether inserting missing semicolons is safe for a selected slice
 * of a larger SQL document. Returns `false` when the selected statement
 * continues past `selectionEnd` (e.g. selecting `SELECT id` from
 * `SELECT id FROM users`) or when a semicolon already follows the selection.
 */
export function shouldInsertSemicolonsForSelection(
    fullText: string,
    selectionStart: number,
    selectionEnd: number,
    dialect?: DialectInput | SqlSyntax,
): boolean {
    if (selectionEnd <= selectionStart) return false;
    const normDialect = normalizeScanDialect(dialect);
    const nonCodeSpans = scanNonCodeSpans(fullText, normDialect);

    // Find the last non-whitespace, non-comment character inside the selection.
    let lastCodeOffset = -1;
    let i = selectionStart;
    while (i < selectionEnd) {
        const ch = fullText[i];
        if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
            i += 1;
            continue;
        }
        const span = nonCodeSpans.find((s) => s.start <= i && i < s.end);
        if (span) {
            if (!isCommentSpan(fullText.slice(span.start, span.end))) {
                lastCodeOffset = Math.min(selectionEnd, span.end) - 1;
            }
            i = Math.min(selectionEnd, span.end);
            continue;
        }
        lastCodeOffset = i;
        i += 1;
    }
    if (lastCodeOffset === -1) return false;

    const nextCodePos = skipWhitespaceAndComments(fullText, selectionEnd, nonCodeSpans);
    if (nextCodePos >= fullText.length) {
        return true;
    }
    // Already terminated immediately outside the selection.
    if (fullText[nextCodePos] === ';') {
        return false;
    }

    const statements = splitStatements(fullText, normDialect);
    const stmt = findStatementAtOffset(statements, lastCodeOffset);
    if (!stmt || stmt.range.end <= selectionEnd) {
        return true;
    }

    // Check if what follows `selectionEnd` inside the same splitter segment is a
    // brand-new top-level statement on a new line (e.g. `SELECT 1\nSELECT 2` with
    // `SELECT 1` selected) rather than a continuation of the selected fragment.
    const between = fullText.slice(selectionEnd, nextCodePos);
    const hasNewlineBetween = between.includes('\n') || between.includes('\r');
    if (hasNewlineBetween && /[A-Za-z_]/.test(fullText[nextCodePos])) {
        let wordEnd = nextCodePos + 1;
        while (wordEnd < fullText.length && /[\w$]/.test(fullText[wordEnd])) wordEnd += 1;
        const nextWord = fullText.slice(nextCodePos, wordEnd).toUpperCase();
        if (STATEMENT_START_KEYWORDS.has(nextWord)) {
            // Confirm it's not a compound continuation (`WITH ... SELECT`, `INSERT ... SELECT`, `UNION\nSELECT`, etc.)
            const combined = insertMissingSemicolons(
                fullText.slice(stmt.range.start, stmt.range.end),
                normDialect,
            );
            const relEnd = selectionEnd - stmt.range.start;
            const trimmedBefore = fullText.slice(stmt.range.start, selectionEnd).trimEnd();
            const probePrefix = `${trimmedBefore};`;
            if (combined.startsWith(probePrefix) && relEnd > 0) {
                return true;
            }
        }
    }

    return false;
}

/**
 * Appends a semicolon to each SQL statement that does not already end with one.
 * Uses `scanNonCodeSpans` (with undeclared-dialect fallback) to keep comments
 * outside terminators while counting string literals as statement content,
 * tracks parenthesis depth, and avoids splitting compound statements such as
 * `WITH ... SELECT`, `INSERT ... SELECT`, `CREATE VIEW ... AS SELECT`,
 * `SELECT ... UNION SELECT`, and `EXPLAIN SELECT`.
 */
export function insertMissingSemicolons(sql: string, dialect?: DialectInput | SqlSyntax): string {
    if (!sql.trim()) {
        return sql;
    }

    const spans = buildProtectedSpans(sql, dialect);
    const insertions: number[] = [];

    let spanIdx = 0;
    let i = 0;
    let parenDepth = 0;
    let lastCodeChar = '';
    let lastCodeEnd = -1;
    let sawNewline = false;
    let sawBlankLine = false;
    let newlineCount = 0;
    let stmtStartKeyword: string | null = null;
    let prevWord = '';
    let withBodyStarted = false;
    let insertHasBody = false;
    let explainHasBody = false;

    const resetStatementState = (nextStart: string | null) => {
        stmtStartKeyword = nextStart;
        withBodyStarted = false;
        insertHasBody = false;
        explainHasBody = false;
    };

    while (i < sql.length) {
        if (spanIdx < spans.length && i >= spans[spanIdx].start) {
            const span = spans[spanIdx];
            const spanText = sql.slice(span.start, span.end);
            if (isCommentSpan(spanText)) {
                if (spanText.includes('\n') || spanText.includes('\r')) {
                    sawNewline = true;
                    newlineCount += (spanText.match(/\r?\n|\r/g) ?? []).length;
                    if (newlineCount >= 2) sawBlankLine = true;
                }
            } else {
                // String literal: counts as statement content so `SELECT 'x'` becomes `SELECT 'x';`.
                lastCodeChar = sql[span.end - 1];
                lastCodeEnd = span.end;
                sawNewline = false;
                sawBlankLine = false;
                newlineCount = 0;
                if (parenDepth === 0) {
                    prevWord = '';
                }
            }
            i = span.end;
            spanIdx += 1;
            continue;
        }

        const ch = sql[i];

        if (ch === '\r' || ch === '\n') {
            if (ch === '\r' && sql[i + 1] === '\n') {
                i += 2;
            } else {
                i += 1;
            }
            sawNewline = true;
            newlineCount += 1;
            if (newlineCount >= 2) sawBlankLine = true;
            continue;
        }

        if (ch === ' ' || ch === '\t') {
            i += 1;
            continue;
        }

        if (ch === ';') {
            resetStatementState(null);
            prevWord = '';
            lastCodeChar = ';';
            lastCodeEnd = i + 1;
            sawNewline = false;
            sawBlankLine = false;
            newlineCount = 0;
            i += 1;
            continue;
        }

        if (ch === '(') {
            parenDepth += 1;
            lastCodeChar = '(';
            lastCodeEnd = i + 1;
            sawNewline = false;
            sawBlankLine = false;
            newlineCount = 0;
            i += 1;
            continue;
        }

        if (ch === ')') {
            if (parenDepth > 0) parenDepth -= 1;
            lastCodeChar = ')';
            lastCodeEnd = i + 1;
            sawNewline = false;
            sawBlankLine = false;
            newlineCount = 0;
            i += 1;
            continue;
        }

        if (/[A-Za-z_]/.test(ch)) {
            const start = i;
            i += 1;
            while (i < sql.length && /[\w$]/.test(sql[i])) {
                i += 1;
            }
            const word = sql.slice(start, i).toUpperCase();

            if (parenDepth === 0) {
                const isStatementStart = STATEMENT_START_KEYWORDS.has(word);
                if (stmtStartKeyword === null) {
                    resetStatementState(word);
                } else if (
                    sawNewline &&
                    lastCodeChar !== '' &&
                    lastCodeChar !== ';' &&
                    isStatementStart
                ) {
                    const isContinuation =
                        CONTINUATION_PREV_KEYWORDS.has(prevWord) ||
                        (stmtStartKeyword === 'CREATE' &&
                            (prevWord === 'BEGIN' || prevWord === 'DO')) ||
                        prevWord === 'THEN' ||
                        prevWord === 'ELSE' ||
                        (stmtStartKeyword === 'WITH' && !withBodyStarted && word === 'SELECT') ||
                        ((stmtStartKeyword === 'INSERT' || stmtStartKeyword === 'REPLACE') &&
                            !insertHasBody &&
                            word === 'SELECT') ||
                        (stmtStartKeyword === 'CREATE' &&
                            word === 'SELECT' &&
                            (prevWord === 'AS' || lastCodeChar === ')')) ||
                        (stmtStartKeyword === 'EXPLAIN' && !explainHasBody && !sawBlankLine);

                    if (isContinuation) {
                        if (stmtStartKeyword === 'WITH' && word === 'SELECT') {
                            withBodyStarted = true;
                        } else if (
                            (stmtStartKeyword === 'INSERT' || stmtStartKeyword === 'REPLACE') &&
                            word === 'SELECT'
                        ) {
                            insertHasBody = true;
                        } else if (stmtStartKeyword === 'EXPLAIN') {
                            explainHasBody = true;
                        }
                    } else {
                        insertions.push(lastCodeEnd);
                        resetStatementState(word);
                    }
                }
                prevWord = word;
            }

            lastCodeChar = sql[i - 1];
            lastCodeEnd = i;
            sawNewline = false;
            sawBlankLine = false;
            newlineCount = 0;
            continue;
        }

        lastCodeChar = ch;
        lastCodeEnd = i + 1;
        sawNewline = false;
        sawBlankLine = false;
        newlineCount = 0;
        i += 1;
    }

    if (lastCodeEnd !== -1 && lastCodeChar !== ';') {
        insertions.push(lastCodeEnd);
    }

    if (insertions.length === 0) {
        return sql;
    }

    let result = sql;
    for (let idx = insertions.length - 1; idx >= 0; idx -= 1) {
        const pos = insertions[idx];
        result = `${result.slice(0, pos)};${result.slice(pos)}`;
    }
    return result;
}

/**
 * Applies optional post-format actions strictly when explicitly enabled.
 */
export function applyPostFormatActions(
    sql: string,
    postActions?: Partial<SqlFormatPostActions>,
    context?: SqlFormatContext,
    dialect?: DialectInput | SqlSyntax,
): string {
    if (!sql.trim() || !postActions) {
        return sql;
    }

    let result = sql;
    if (postActions.expandStar === true) {
        result = expandSelectStar(result, context, dialect);
    }
    if (postActions.qualifyIdentifiers === true) {
        result = qualifySelectIdentifiers(result, context, dialect);
    }
    if (postActions.insertSemicolons === true) {
        result = insertMissingSemicolons(result, dialect);
    }
    return result;
}

/**
 * Formats SQL using a named preset (with optional overrides) and runs any
 * explicitly enabled post-format actions.
 */
export function formatSqlWithStyle(
    sql: string,
    dialect: DialectInput | SqlSyntax | undefined,
    config?: {
        preset?: SqlFormatPresetId;
        overrides?: Partial<SqlFormatterOptions>;
        postActions?: Partial<SqlFormatPostActions>;
        context?: SqlFormatContext;
    },
): string {
    if (!sql.trim()) {
        return sql;
    }

    const prepared =
        config?.postActions?.expandStar === true
            ? expandSelectStar(sql, config.context, dialect)
            : sql;

    const options = resolveSqlFormatOptions(config?.preset, config?.overrides);
    const formatted = formatSql(prepared, dialect, options);

    const remainingPostActions: Partial<SqlFormatPostActions> = {
        ...config?.postActions,
        expandStar: false,
    };
    return applyPostFormatActions(formatted, remainingPostActions, config?.context, dialect);
}

/**
 * Serializes a SQL format style configuration to a pretty-printed local JSON
 * bundle suitable for manual team sharing.
 */
export function exportSqlFormatStyleJson(config: {
    preset?: SqlFormatPresetId;
    options?: Partial<SqlFormatterOptions>;
    postActions?: Partial<SqlFormatPostActions>;
}): string {
    const preset = isSqlFormatPresetId(config.preset) ? config.preset : DEFAULT_SQL_FORMAT_PRESET;
    const resolved = resolveSqlFormatPreset(preset);
    const bundle: SqlFormatStyleBundle = {
        schemaVersion: SQL_FORMAT_STYLE_SCHEMA_VERSION,
        preset,
        options: {
            keywordCase: config.options?.keywordCase ?? resolved.keywordCase,
            functionCase: config.options?.functionCase ?? resolved.functionCase,
            indentStyle: config.options?.indentStyle ?? resolved.indentStyle,
            tabWidth: config.options?.tabWidth ?? resolved.tabWidth,
            useTabs: config.options?.useTabs ?? resolved.useTabs,
            linesBetweenQueries:
                config.options?.linesBetweenQueries ?? resolved.linesBetweenQueries,
            denseOperators: config.options?.denseOperators ?? resolved.denseOperators,
        },
        postActions: {
            insertSemicolons: config.postActions?.insertSemicolons === true,
            qualifyIdentifiers: config.postActions?.qualifyIdentifiers === true,
            expandStar: config.postActions?.expandStar === true,
        },
    };
    return JSON.stringify(bundle, null, 2);
}

export type ImportSqlFormatStyleResult =
    {ok: true; style: SqlFormatStyleBundle} | {ok: false; error: string};

function describeUnknownValue(value: unknown): string {
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        return String(value);
    }
    try {
        return JSON.stringify(value) ?? typeof value;
    } catch {
        return typeof value;
    }
}

/**
 * Parses and validates an exported SQL format style JSON string.
 */
export function importSqlFormatStyleJson(raw: string): ImportSqlFormatStyleResult {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return {ok: false, error: 'Invalid JSON'};
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return {ok: false, error: 'Style JSON must be an object'};
    }

    const record = parsed as Record<string, unknown>;
    if (record.schemaVersion !== SQL_FORMAT_STYLE_SCHEMA_VERSION) {
        return {
            ok: false,
            error: `Unsupported schemaVersion: ${describeUnknownValue(record.schemaVersion)}`,
        };
    }

    if (!isSqlFormatPresetId(record.preset)) {
        return {ok: false, error: `Unknown preset: ${describeUnknownValue(record.preset)}`};
    }

    const rawOptions = record.options;
    if (!rawOptions || typeof rawOptions !== 'object' || Array.isArray(rawOptions)) {
        return {ok: false, error: 'Missing or invalid options object'};
    }
    const opts = rawOptions as Record<string, unknown>;

    if (!KEYWORD_CASES.has(opts.keywordCase as SqlFormatterOptions['keywordCase'])) {
        return {ok: false, error: 'Invalid keywordCase'};
    }
    if (!KEYWORD_CASES.has(opts.functionCase as SqlFormatterOptions['functionCase'])) {
        return {ok: false, error: 'Invalid functionCase'};
    }
    if (!INDENT_STYLES.has(opts.indentStyle as SqlFormatterOptions['indentStyle'])) {
        return {ok: false, error: 'Invalid indentStyle'};
    }
    if (
        typeof opts.tabWidth !== 'number' ||
        !Number.isInteger(opts.tabWidth) ||
        opts.tabWidth < 1 ||
        opts.tabWidth > 16
    ) {
        return {ok: false, error: 'Invalid tabWidth'};
    }
    if (typeof opts.useTabs !== 'boolean') {
        return {ok: false, error: 'Invalid useTabs'};
    }
    if (
        typeof opts.linesBetweenQueries !== 'number' ||
        !Number.isInteger(opts.linesBetweenQueries) ||
        opts.linesBetweenQueries < 0 ||
        opts.linesBetweenQueries > 10
    ) {
        return {ok: false, error: 'Invalid linesBetweenQueries'};
    }
    if (typeof opts.denseOperators !== 'boolean') {
        return {ok: false, error: 'Invalid denseOperators'};
    }

    const rawPost = record.postActions;
    if (
        rawPost !== undefined &&
        (!rawPost || typeof rawPost !== 'object' || Array.isArray(rawPost))
    ) {
        return {ok: false, error: 'Invalid postActions object'};
    }
    const post = (rawPost ?? {}) as Record<string, unknown>;
    for (const key of ['insertSemicolons', 'qualifyIdentifiers', 'expandStar'] as const) {
        if (post[key] !== undefined && typeof post[key] !== 'boolean') {
            return {ok: false, error: `Invalid postActions.${key}`};
        }
    }

    return {
        ok: true,
        style: {
            schemaVersion: SQL_FORMAT_STYLE_SCHEMA_VERSION,
            preset: record.preset,
            options: {
                keywordCase: opts.keywordCase as SqlFormatterOptions['keywordCase'],
                functionCase: opts.functionCase as SqlFormatterOptions['functionCase'],
                indentStyle: opts.indentStyle as SqlFormatterOptions['indentStyle'],
                tabWidth: opts.tabWidth,
                useTabs: opts.useTabs,
                linesBetweenQueries: opts.linesBetweenQueries,
                denseOperators: opts.denseOperators,
            },
            postActions: {
                insertSemicolons: post.insertSemicolons === true,
                qualifyIdentifiers: post.qualifyIdentifiers === true,
                expandStar: post.expandStar === true,
            },
        },
    };
}
