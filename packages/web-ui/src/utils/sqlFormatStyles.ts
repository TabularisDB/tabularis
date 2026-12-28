import type {FormatOptionsWithLanguage} from 'sql-formatter';
import type {DriverCapabilities, PluginManifest} from '@/types/plugins';
import {isMysqlDialect, isPostgresDialect, quoteIdentifierIfNeeded} from './identifiers';
import {formatSql} from './sqlFormat';
import {
    findStatementAtOffset,
    optionsFor,
    scanNonCodeSpans,
    splitBatches,
    splitStatements,
    type DialectInput,
    type NonCodeSpan,
    type QuoteRule,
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
     * Active driver capabilities (or plugin manifest / driver id) used to quote
     * identifiers according to the connection's `identifier_quote` and `sql_dialect`.
     */
    capabilities?: DriverCapabilities | PluginManifest | string | null;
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
    'select u.id, u.email, count(o.id) as order_count from users u left join orders o on o.user_id = u.id where u.active = 1 and o.total >= 100 group by u.id, u.email;\nselect id, name from products where price > 10';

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

// Matches either an unquoted SQL identifier or a quoted identifier (`"..."`, `` `...` ``, `[...]`).
const IDENT_ATOM = '(?:"(?:""|[^"])*"|`(?:``|[^`])*`|\\[(?:\\]\\]|[^\\]])*\\]|[A-Za-z_][\\w$]*)';

/**
 * Normalizes a dialect or resolved `SqlSyntax` so `scanNonCodeSpans` never
 * degrades to an empty span list for undeclared/unknown dialects.
 */
export function normalizeScanDialect(dialect?: DialectInput | SqlSyntax): DialectInput {
    if (!dialect) return 'generic';
    if (typeof dialect === 'object') {
        if (!dialect.declared && dialect.dialect === undefined) {
            return 'generic';
        }
        return dialect;
    }
    return KNOWN_SPLITTER_DIALECTS.has(dialect) ? dialect : 'generic';
}

export function isCommentSpan(spanText: string): boolean {
    return spanText.startsWith('--') || spanText.startsWith('/*') || spanText.startsWith('#');
}

function extractCapabilities(
    capabilities?: DriverCapabilities | PluginManifest | string | null,
): DriverCapabilities | null {
    if (!capabilities || typeof capabilities !== 'object') return null;
    return 'capabilities' in capabilities ? capabilities.capabilities : capabilities;
}

export type SqlDialectKind = 'postgres' | 'mysql' | 'sqlite' | 'mssql' | 'oracle' | 'generic';

export function resolveSqlDialectKind(
    driver: string | PluginManifest | DriverCapabilities | null | undefined,
): SqlDialectKind {
    if (isPostgresDialect(driver)) return 'postgres';
    if (isMysqlDialect(driver)) return 'mysql';
    const caps = extractCapabilities(driver);
    const raw = caps?.sql_dialect ?? (typeof driver === 'string' ? driver : undefined);
    if (raw === 'mariadb') return 'mysql';
    if (raw === 'sqlite' || raw === 'mssql' || raw === 'oracle') return raw;
    return 'generic';
}

/**
 * The name a dialect stores for an identifier: PostgreSQL folds an unquoted
 * name to lower case and Oracle to upper case. Quoted names, and names in
 * other dialects, are kept as written.
 */
export function foldIdentifier(name: string, quoted: boolean, dialectKind: SqlDialectKind): string {
    if (quoted) return name;
    if (dialectKind === 'postgres') return name.toLowerCase();
    if (dialectKind === 'oracle') return name.toUpperCase();
    return name;
}

export function resolveIdentifierDriver(
    context?: SqlFormatContext,
    dialect?: DialectInput | SqlSyntax,
): string | PluginManifest | DriverCapabilities {
    if (context?.capabilities) {
        return context.capabilities;
    }
    const dialectId = typeof dialect === 'string' ? dialect : dialect?.dialect;
    if (dialectId === 'oracle') {
        return {
            schemas: true,
            views: true,
            routines: true,
            file_based: false,
            folder_based: false,
            identifier_quote: '"',
            alter_primary_key: false,
            sql_dialect: 'oracle',
        };
    }
    if (dialectId === 'mssql') {
        return {
            schemas: true,
            views: true,
            routines: true,
            file_based: false,
            folder_based: false,
            identifier_quote: '[',
            alter_primary_key: false,
            sql_dialect: 'mssql',
        };
    }
    if (dialectId === 'mysql' || dialectId === 'mariadb') {
        return 'mysql';
    }
    if (dialectId === 'sqlite') {
        return 'sqlite';
    }
    if (dialectId === 'postgres' || dialectId === 'postgresql') {
        return 'postgres';
    }
    return 'generic';
}

export function effectiveIdentifierQuoteRules(
    normDialect: DialectInput,
    capabilities?: DriverCapabilities | PluginManifest | string | null,
): QuoteRule[] {
    const rules = optionsFor(normDialect).quotes.filter((r) => r.kind === 'identifier');
    const caps = extractCapabilities(capabilities);
    const customQuote = caps?.identifier_quote;
    if (customQuote && !rules.some((r) => r.open === customQuote)) {
        rules.push({
            open: customQuote,
            close: customQuote === '[' ? ']' : customQuote,
            doubleClose: true,
            kind: 'identifier',
        });
    }
    return rules;
}

export function unquoteQuotedIdentifier(
    raw: string,
    identifierRules: readonly QuoteRule[],
): string | null {
    for (const rule of identifierRules) {
        if (
            raw.length >= rule.open.length + rule.close.length &&
            raw.startsWith(rule.open) &&
            raw.endsWith(rule.close)
        ) {
            const inner = raw.slice(rule.open.length, raw.length - rule.close.length);
            return rule.doubleClose
                ? inner.replaceAll(`${rule.close}${rule.close}`, rule.close)
                : inner;
        }
    }
    return null;
}

function parseIdentifierToken(
    raw: string,
    identifierRules: readonly QuoteRule[],
): {name: string; quoted: boolean} | null {
    const unquoted = unquoteQuotedIdentifier(raw, identifierRules);
    if (unquoted !== null) {
        return {name: unquoted, quoted: true};
    }
    if (/^[A-Za-z_][\w$]*$/.test(raw)) {
        return {name: raw, quoted: false};
    }
    return null;
}

function hasControlChars(value: string): boolean {
    for (let idx = 0; idx < value.length; idx += 1) {
        const code = value.charCodeAt(idx);
        if (code <= 0x1f || code === 0x7f) return true;
    }
    return false;
}

export function formatIdentifierForSql(
    identifier: string,
    idDriver: string | PluginManifest | DriverCapabilities,
): string | null {
    if (!identifier || hasControlChars(identifier)) {
        return null;
    }
    return quoteIdentifierIfNeeded(identifier, idDriver);
}

/**
 * Collects spans of comments, string literals, and quoted identifiers so regex
 * and token rewrites never touch protected SQL regions.
 */
export function buildProtectedSpans(
    sql: string,
    dialect?: DialectInput | SqlSyntax,
    identifierRules?: readonly QuoteRule[],
): NonCodeSpan[] {
    const normDialect = normalizeScanDialect(dialect);
    const nonCode = scanNonCodeSpans(sql, normDialect);
    const rules = identifierRules ?? effectiveIdentifierQuoteRules(normDialect);
    const extraQuoted: NonCodeSpan[] = [];

    let spanIdx = 0;
    let i = 0;
    while (i < sql.length) {
        if (spanIdx < nonCode.length && i >= nonCode[spanIdx].start) {
            i = nonCode[spanIdx].end;
            spanIdx += 1;
            continue;
        }
        let matched = false;
        for (const rule of rules) {
            if (sql.startsWith(rule.open, i)) {
                const start = i;
                i += rule.open.length;
                while (i < sql.length) {
                    if (sql.startsWith(rule.close, i)) {
                        if (rule.doubleClose && sql.startsWith(rule.close, i + rule.close.length)) {
                            i += rule.close.length * 2;
                            continue;
                        }
                        i += rule.close.length;
                        break;
                    }
                    i += 1;
                }
                extraQuoted.push({start, end: i});
                matched = true;
                break;
            }
        }
        if (!matched) {
            i += 1;
        }
    }

    if (extraQuoted.length === 0) return nonCode;
    return [...nonCode, ...extraQuoted].sort((a, b) => a.start - b.start);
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

function findSpanContaining(offset: number, spans: readonly NonCodeSpan[]): NonCodeSpan | null {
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
            return span;
        }
    }
    return null;
}

function skipWhitespaceAndComments(
    sql: string,
    startOffset: number,
    nonCodeSpans: readonly NonCodeSpan[],
    endOffset = sql.length,
): number {
    let i = startOffset;
    while (i < endOffset) {
        const ch = sql[i];
        if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
            i += 1;
            continue;
        }
        const span = findSpanContaining(i, nonCodeSpans);
        if (span && isCommentSpan(sql.slice(span.start, span.end))) {
            i = Math.min(endOffset, span.end);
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
    endOffset = sql.length,
): boolean {
    let pos = skipWhitespaceAndComments(sql, afterMatchOffset, nonCodeSpans, endOffset);
    if (pos >= endOffset) return true;
    const ch = sql[pos];
    if (ch === ';' || ch === ')') return true;
    if (ch === ',') return false;

    const readWord = (at: number): {word: string; end: number} | null => {
        if (at >= endOffset || !/[A-Za-z_]/.test(sql[at])) return null;
        let end = at + 1;
        while (end < endOffset && /[\w$]/.test(sql[end])) end += 1;
        return {word: sql.slice(at, end).toUpperCase(), end};
    };

    const first = readWord(pos);
    if (!first) return false;
    if (JOIN_START_KEYWORDS.has(first.word)) return false;
    if (POST_FROM_CLAUSE_KEYWORDS.has(first.word) || first.word === 'SELECT') return true;

    // If the caller did not already consume an optional alias (e.g. `FROM users u ...`),
    // inspect the token right after `AS <alias>` or `<alias>`.
    if (!aliasAlreadyCaptured) {
        pos = skipWhitespaceAndComments(sql, first.end, nonCodeSpans, endOffset);
        if (first.word === 'AS') {
            const aliasWord = readWord(pos);
            if (!aliasWord) return false;
            pos = skipWhitespaceAndComments(sql, aliasWord.end, nonCodeSpans, endOffset);
        }
        if (pos >= endOffset || sql[pos] === ';' || sql[pos] === ')') return true;
        if (sql[pos] === ',') return false;
        const next = readWord(pos);
        if (!next) return true;
        if (JOIN_START_KEYWORDS.has(next.word)) return false;
        return POST_FROM_CLAUSE_KEYWORDS.has(next.word) || next.word === 'SELECT';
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
    identifierRules: readonly QuoteRule[],
    excludedCtes?: readonly string[],
): (name: string, offset: number) => boolean {
    const inheritedCtes =
        excludedCtes && excludedCtes.length > 0
            ? new Set(excludedCtes.map((name) => name.toLowerCase()))
            : null;
    const statements = splitStatements(sql, normDialect);
    const scopes: Array<{start: number; end: number; ctes: Set<string>}> = [];
    const cteRegex = new RegExp(
        `(?:\\bWITH(?:\\s+RECURSIVE)?|,)\\s+(${IDENT_ATOM})(?:\\s*\\([^)]*\\))?\\s+AS\\s*\\(`,
        'gi',
    );

    for (const stmt of statements) {
        const {start, end} = stmt.range;
        const slice = sql.slice(start, end);
        const ctes = new Set<string>();
        cteRegex.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = cteRegex.exec(slice)) !== null) {
            if (isOffsetInSpans(start + match.index, protectedSpans)) continue;
            const parsed = parseIdentifierToken(match[1], identifierRules);
            if (!parsed) continue;
            ctes.add(parsed.name.toLowerCase());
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
    capabilities?: DriverCapabilities | PluginManifest | string | null,
): string[] {
    if (!sql.trim()) return [];
    const normDialect = normalizeScanDialect(dialect);
    const statements = splitStatements(sql, normDialect);
    const stmt = findStatementAtOffset(statements, offset);
    if (!stmt || offset < stmt.range.start || offset > stmt.range.end) return [];
    const identifierRules = effectiveIdentifierQuoteRules(normDialect, capabilities);
    const protectedSpans = buildProtectedSpans(sql, normDialect, identifierRules);
    const cteRegex = new RegExp(
        `(?:\\bWITH(?:\\s+RECURSIVE)?|,)\\s+(${IDENT_ATOM})(?:\\s*\\([^)]*\\))?\\s+AS\\s*\\(`,
        'gi',
    );
    const {start, end} = stmt.range;
    const slice = sql.slice(start, end);
    const seen = new Set<string>();
    const names: string[] = [];
    let match: RegExpExecArray | null;
    while ((match = cteRegex.exec(slice)) !== null) {
        if (isOffsetInSpans(start + match.index, protectedSpans)) continue;
        const parsed = parseIdentifierToken(match[1], identifierRules);
        if (!parsed) continue;
        const key = parsed.name.toLowerCase();
        if (!seen.has(key)) {
            seen.add(key);
            names.push(parsed.name);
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
    capabilities?: DriverCapabilities | PluginManifest | string | null,
): string[] {
    if (!sql.trim()) return [];
    const normDialect = normalizeScanDialect(dialect);
    const identifierRules = effectiveIdentifierQuoteRules(normDialect, capabilities);
    const protectedSpans = buildProtectedSpans(sql, normDialect, identifierRules);
    const isCteAtOffset = createCteScopeChecker(
        sql,
        normDialect,
        protectedSpans,
        identifierRules,
        excludedCtes,
    );
    const seen = new Set<string>();
    const names: string[] = [];
    const regex = new RegExp(`\\bFROM\\s+(?:(${IDENT_ATOM})\\.)?(${IDENT_ATOM})`, 'gi');
    let match: RegExpExecArray | null;
    while ((match = regex.exec(sql)) !== null) {
        if (isOffsetInSpans(match.index, protectedSpans)) continue;
        const schemaQualifier = match[1];
        const parsedTable = parseIdentifierToken(match[2], identifierRules);
        if (!parsedTable) continue;
        const key = parsedTable.name.toLowerCase();
        if (!schemaQualifier && isCteAtOffset(parsedTable.name, match.index)) continue;
        if (!seen.has(key)) {
            seen.add(key);
            names.push(parsedTable.name);
        }
    }
    return names;
}

function findTableColumns(
    tableName: string,
    tableColumns?: Record<string, string[]>,
    quoted = false,
    dialectKind: SqlDialectKind = 'generic',
): string[] | undefined {
    if (!tableColumns) return undefined;
    const preferred = foldIdentifier(tableName, quoted, dialectKind);
    const preferredCols = Object.hasOwn(tableColumns, preferred)
        ? tableColumns[preferred]
        : undefined;
    if (Array.isArray(preferredCols) && preferredCols.length > 0) return preferredCols;
    const direct = Object.hasOwn(tableColumns, tableName) ? tableColumns[tableName] : undefined;
    if (Array.isArray(direct) && direct.length > 0) return direct;
    const lower = tableName.toLowerCase();
    for (const [key, cols] of Object.entries(tableColumns)) {
        if (key.toLowerCase() === lower && cols.length > 0) {
            return cols;
        }
    }
    return undefined;
}

/**
 * Resolves a projection token against a table's column list using dialect-aware
 * identifier folding:
 * - PostgreSQL folds unquoted identifiers to lowercase and matches quoted ones
 *   case-sensitively (exact match after folding so `userId` never silently
 *   switches from `userid` to `"userId"`).
 * - Oracle folds unquoted identifiers to uppercase and matches quoted ones
 *   case-sensitively.
 * - Other dialects prefer an exact match and fall back to case-insensitive match.
 */
export function findColumnName(
    rawName: string,
    quoted: boolean,
    cols: readonly string[],
    dialectKind: SqlDialectKind,
): string | undefined {
    if (dialectKind === 'postgres' || dialectKind === 'oracle') {
        const target = foldIdentifier(rawName, quoted, dialectKind);
        return cols.find((c) => c === target);
    }
    const exact = cols.find((c) => c === rawName);
    if (exact !== undefined) return exact;
    const lower = rawName.toLowerCase();
    return cols.find((c) => c.toLowerCase() === lower);
}

/**
 * Expands `SELECT *` (or `SELECT alias.*`) on simple single-table statements
 * when column metadata is provided. Quotes column names via
 * `quoteIdentifierIfNeeded` according to the active capabilities/dialect, and
 * skips string literals, comments, CTEs, and multi-table `FROM` clauses.
 */
export function expandSelectStar(
    sql: string,
    context?: SqlFormatContext,
    dialect?: DialectInput | SqlSyntax,
): string {
    if (!context?.tableColumns) return sql;
    const normDialect = normalizeScanDialect(dialect);
    const idDriver = resolveIdentifierDriver(context, dialect);
    const dialectKind = resolveSqlDialectKind(idDriver);
    const identifierRules = effectiveIdentifierQuoteRules(normDialect, context.capabilities);
    const nonCodeSpans = scanNonCodeSpans(sql, normDialect);
    const protectedSpans = buildProtectedSpans(sql, normDialect, identifierRules);
    const isCteAtOffset = createCteScopeChecker(
        sql,
        normDialect,
        protectedSpans,
        identifierRules,
        context.excludedCtes,
    );

    const regex = new RegExp(
        `\\b(SELECT\\s+)(?:(${IDENT_ATOM})\\.\\*)(\\s+FROM\\s+(${IDENT_ATOM})(?:\\s+(?:AS\\s+)?(${IDENT_ATOM}))?)|\\b(SELECT\\s+)\\*(\\s+FROM\\s+(${IDENT_ATOM}))`,
        'gi',
    );

    return sql.replace(
        regex,
        (
            match,
            selectPrefixAliased: string | undefined,
            starAliasRaw: string | undefined,
            fromClauseAliased: string | undefined,
            tableAliasedRaw: string | undefined,
            tableAliasRaw: string | undefined,
            selectPrefixBare: string | undefined,
            fromClauseBare: string | undefined,
            tableBareRaw: string | undefined,
            offset: number,
        ) => {
            if (isOffsetInSpans(offset, protectedSpans)) {
                return match;
            }
            const afterMatch = offset + match.length;

            if (selectPrefixBare && fromClauseBare && tableBareRaw) {
                const parsedTable = parseIdentifierToken(tableBareRaw, identifierRules);
                if (!parsedTable) return match;
                if (isCteAtOffset(parsedTable.name, offset)) return match;
                if (!isSingleTableFromClause(sql, afterMatch, nonCodeSpans, false)) {
                    return match;
                }
                const cols = findTableColumns(
                    parsedTable.name,
                    context.tableColumns,
                    parsedTable.quoted,
                    dialectKind,
                );
                if (!cols) return match;
                const formattedCols = cols.map((c) => formatIdentifierForSql(c, idDriver));
                if (formattedCols.some((c) => c === null)) return match;
                return `${selectPrefixBare}${formattedCols.join(', ')}${fromClauseBare}`;
            }

            if (selectPrefixAliased && starAliasRaw && fromClauseAliased && tableAliasedRaw) {
                const parsedStarAlias = parseIdentifierToken(starAliasRaw, identifierRules);
                const parsedTable = parseIdentifierToken(tableAliasedRaw, identifierRules);
                if (!parsedStarAlias || !parsedTable) return match;
                if (isCteAtOffset(parsedTable.name, offset)) return match;

                const parsedTableAlias = tableAliasRaw
                    ? parseIdentifierToken(tableAliasRaw, identifierRules)
                    : null;
                const candidateAlias =
                    parsedTableAlias &&
                    (parsedTableAlias.quoted ||
                        (!JOIN_START_KEYWORDS.has(parsedTableAlias.name.toUpperCase()) &&
                            !POST_FROM_CLAUSE_KEYWORDS.has(parsedTableAlias.name.toUpperCase())))
                        ? parsedTableAlias
                        : null;
                const effectiveAlias = candidateAlias ?? parsedTable;
                if (effectiveAlias.name.toLowerCase() !== parsedStarAlias.name.toLowerCase()) {
                    return match;
                }
                const cols = findTableColumns(
                    parsedTable.name,
                    context.tableColumns,
                    parsedTable.quoted,
                    dialectKind,
                );
                if (!cols) return match;
                const formattedQualifier = parsedStarAlias.quoted
                    ? formatIdentifierForSql(parsedStarAlias.name, idDriver)
                    : parsedStarAlias.name;
                if (!formattedQualifier) return match;
                const formattedCols = cols.map((c) => formatIdentifierForSql(c, idDriver));
                if (formattedCols.some((c) => c === null)) return match;
                return `${selectPrefixAliased}${formattedCols.map((c) => `${formattedQualifier}.${c}`).join(', ')}${fromClauseAliased}`;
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

const UNQUOTED_VALUE_KEYWORDS_BY_DIALECT: Record<SqlDialectKind, ReadonlySet<string>> = {
    postgres: new Set([
        'NULL',
        'TRUE',
        'FALSE',
        'CURRENT_DATE',
        'CURRENT_TIME',
        'CURRENT_TIMESTAMP',
        'LOCALTIME',
        'LOCALTIMESTAMP',
        'CURRENT_USER',
        'SESSION_USER',
        'SYSTEM_USER',
        'CURRENT_ROLE',
        'CURRENT_CATALOG',
        'CURRENT_SCHEMA',
        'USER',
    ]),
    mysql: new Set([
        'NULL',
        'TRUE',
        'FALSE',
        'CURRENT_DATE',
        'CURRENT_TIME',
        'CURRENT_TIMESTAMP',
        'LOCALTIME',
        'LOCALTIMESTAMP',
        'CURRENT_USER',
        'CURRENT_ROLE',
        'UTC_DATE',
        'UTC_TIME',
        'UTC_TIMESTAMP',
    ]),
    // In SQLite, TRUE/FALSE and CURRENT_USER resolve to real columns when present;
    // only NULL and CURRENT_DATE/TIME/TIMESTAMP are unconditional value keywords.
    sqlite: new Set(['NULL', 'CURRENT_DATE', 'CURRENT_TIME', 'CURRENT_TIMESTAMP']),
    mssql: new Set([
        'NULL',
        'CURRENT_TIMESTAMP',
        'CURRENT_USER',
        'SESSION_USER',
        'SYSTEM_USER',
        'USER',
    ]),
    oracle: new Set([
        'NULL',
        'CURRENT_DATE',
        'CURRENT_TIMESTAMP',
        'LOCALTIMESTAMP',
        'USER',
        'SYSDATE',
        'SYSTIMESTAMP',
        'ROWNUM',
        'ROWID',
        'UID',
    ]),
    generic: new Set([
        'NULL',
        'TRUE',
        'FALSE',
        'CURRENT_DATE',
        'CURRENT_TIME',
        'CURRENT_TIMESTAMP',
        'LOCALTIME',
        'LOCALTIMESTAMP',
        'CURRENT_USER',
        'SESSION_USER',
        'SYSTEM_USER',
        'CURRENT_ROLE',
        'CURRENT_CATALOG',
        'CURRENT_SCHEMA',
    ]),
};

function isUnquotedSqlValueKeyword(wordUpper: string, dialectKind: SqlDialectKind): boolean {
    return UNQUOTED_VALUE_KEYWORDS_BY_DIALECT[dialectKind].has(wordUpper);
}

interface SelectToken {
    kind: 'word' | 'quotedIdent' | 'string' | 'openParen' | 'closeParen' | 'operator' | 'other';
    start: number;
    end: number;
    text: string;
    unquoted?: string;
    parenDepth: number;
}

function qualifySingleProjectionItem(
    item: string,
    itemBaseOffset: number,
    protectedSpans: readonly NonCodeSpan[],
    identifierRules: readonly QuoteRule[],
    cols: readonly string[],
    formattedQualifier: string,
    idDriver: string | PluginManifest | DriverCapabilities,
    dialectKind: SqlDialectKind,
): string {
    const tokens: SelectToken[] = [];
    let i = 0;
    let parenDepth = 0;

    while (i < item.length) {
        const abs = itemBaseOffset + i;
        const pSpan = findSpanContaining(abs, protectedSpans);
        if (pSpan) {
            const relEnd = Math.min(item.length, pSpan.end - itemBaseOffset);
            const spanText = item.slice(i, relEnd);
            if (!isCommentSpan(spanText)) {
                const unquoted = unquoteQuotedIdentifier(spanText, identifierRules);
                if (unquoted !== null) {
                    tokens.push({
                        kind: 'quotedIdent',
                        start: i,
                        end: relEnd,
                        text: spanText,
                        unquoted,
                        parenDepth,
                    });
                } else {
                    tokens.push({
                        kind: 'string',
                        start: i,
                        end: relEnd,
                        text: spanText,
                        parenDepth,
                    });
                }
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
            !/[\s()+\-*/%=<>!~&|^.,:A-Za-z_'"`[\]]/.test(item[i]) &&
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
    const extractFieldDepths: number[] = [];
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
        if (extractFieldDepths.length > 0) {
            const targetDepth = extractFieldDepths[extractFieldDepths.length - 1];
            if (tok.kind === 'closeParen' && tok.parenDepth < targetDepth) {
                extractFieldDepths.pop();
            } else if (
                tok.parenDepth === targetDepth &&
                tok.kind === 'word' &&
                tok.text.toUpperCase() === 'FROM'
            ) {
                skipTokenIndices.add(idx);
                extractFieldDepths.pop();
                continue;
            } else {
                skipTokenIndices.add(idx);
                continue;
            }
        }
        if (tok.kind !== 'word' && tok.kind !== 'quotedIdent') continue;
        const prev = idx > 0 ? tokens[idx - 1] : undefined;
        const next = idx + 1 < tokens.length ? tokens[idx + 1] : undefined;
        // Protect `EXTRACT(<field> FROM <expr>)` field tokens while still qualifying `<expr>`.
        if (
            tok.kind === 'word' &&
            tok.text.toUpperCase() === 'EXTRACT' &&
            next?.kind === 'openParen'
        ) {
            extractFieldDepths.push(tok.parenDepth + 1);
            continue;
        }
        // Explicit `AS <alias>` at depth 0, or `CAST(expr AS <type...>)` target type inside parens
        if (prev && prev.kind === 'word' && prev.text.toUpperCase() === 'AS') {
            skipTokenIndices.add(idx);
            if (tok.parenDepth > 0) {
                castTypeDepth = tok.parenDepth;
            }
            continue;
        }
        // Implicit trailing alias (`SELECT id alias`, `SELECT u.id "alias"`, `SELECT count(*) alias`)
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
        if (tok.kind !== 'word' && tok.kind !== 'quotedIdent') continue;
        if (skipTokenIndices.has(idx)) continue;

        const isQuoted = tok.kind === 'quotedIdent';
        if (!isQuoted && isUnquotedSqlValueKeyword(tok.text.toUpperCase(), dialectKind)) continue;
        const lookupName = isQuoted ? (tok.unquoted ?? '') : tok.text;
        const matchedCol = findColumnName(lookupName, isQuoted, cols, dialectKind);
        if (!matchedCol) continue;

        const prev = idx > 0 ? tokens[idx - 1] : undefined;
        const next = idx + 1 < tokens.length ? tokens[idx + 1] : undefined;
        // Skip already-qualified (`u.id` or `id.email`), type casts (`id::text`), function calls (`id(...)`), and bind params (`:id`, `@id`, `$id`)
        if (prev && (prev.text === '.' || prev.text === '::')) continue;
        if (next && (next.text === '.' || next.kind === 'openParen')) continue;
        if (tok.kind === 'word') {
            const before = tok.start > 0 ? item[tok.start - 1] : '';
            if (before === ':' || before === '@' || before === '$') continue;
        }

        const formattedCol = formatIdentifierForSql(matchedCol, idDriver);
        if (!formattedCol) continue;

        replacements.push({
            start: tok.start,
            end: tok.end,
            value: `${formattedQualifier}.${formattedCol}`,
        });
    }

    if (replacements.length === 0) return item;
    const chunks: string[] = [];
    let cursor = 0;
    for (const rep of replacements) {
        chunks.push(item.slice(cursor, rep.start), rep.value);
        cursor = rep.end;
    }
    chunks.push(item.slice(cursor));
    return chunks.join('');
}

const SELECT_CLAUSE_ABORT_KEYWORDS = new Set(['SELECT', 'UNION', 'INTERSECT', 'EXCEPT']);

function readIdentifierTokenAt(
    sql: string,
    pos: number,
    endOffset: number,
    protectedSpans: readonly NonCodeSpan[],
    identifierRules: readonly QuoteRule[],
): {token: {name: string; quoted: boolean}; end: number} | null {
    if (pos >= endOffset) return null;
    const span = findSpanContaining(pos, protectedSpans);
    if (span) {
        if (span.start !== pos || span.end > endOffset) return null;
        const raw = sql.slice(span.start, span.end);
        if (isCommentSpan(raw)) return null;
        const unquoted = unquoteQuotedIdentifier(raw, identifierRules);
        if (unquoted === null) return null;
        return {token: {name: unquoted, quoted: true}, end: span.end};
    }
    if (!/[A-Za-z_]/.test(sql[pos])) return null;
    let end = pos + 1;
    while (end < endOffset && /[\w$]/.test(sql[end])) end += 1;
    return {token: {name: sql.slice(pos, end), quoted: false}, end};
}

/**
 * Qualifies bare column names in simple single-table `SELECT ... FROM table`
 * clauses (including CTE bodies, `WHERE` subqueries, derived tables, and
 * parenthesized set-op branches) when column metadata is provided. Quotes
 * qualifiers and column names via `quoteIdentifierIfNeeded` according to the
 * active capabilities/dialect, folds unquoted column names per dialect before
 * matching, scopes scanning per statement so `FROM`-less `SELECT` clauses cannot
 * span into subsequent statements, and leaves string literals, comments, output
 * aliases, already-qualified columns, multi-table joins, scalar subqueries inside
 * projection lists, CTE references, and unknown metadata untouched.
 */
export function qualifySelectIdentifiers(
    sql: string,
    context?: SqlFormatContext,
    dialect?: DialectInput | SqlSyntax,
): string {
    if (!context?.tableColumns) return sql;
    const normDialect = normalizeScanDialect(dialect);
    const idDriver = resolveIdentifierDriver(context, dialect);
    const dialectKind = resolveSqlDialectKind(idDriver);
    const identifierRules = effectiveIdentifierQuoteRules(normDialect, context.capabilities);
    const nonCodeSpans = scanNonCodeSpans(sql, normDialect);
    const protectedSpans = buildProtectedSpans(sql, normDialect, identifierRules);
    const isCteAtOffset = createCteScopeChecker(
        sql,
        normDialect,
        protectedSpans,
        identifierRules,
        context.excludedCtes,
    );

    const statements = splitStatements(sql, normDialect);
    const replacements: Array<{start: number; end: number; value: string}> = [];

    for (const stmt of statements) {
        const stmtStart = stmt.range.start;
        const stmtEnd = stmt.range.end;
        let pos = stmtStart;

        while (pos < stmtEnd) {
            const span = findSpanContaining(pos, protectedSpans);
            if (span) {
                pos = Math.min(stmtEnd, span.end);
                continue;
            }
            const ch = sql[pos];
            if (!/[A-Za-z_]/.test(ch)) {
                pos += 1;
                continue;
            }

            const wordStart = pos;
            let wordEnd = pos + 1;
            while (wordEnd < stmtEnd && /[\w$]/.test(sql[wordEnd])) wordEnd += 1;
            const prevCh = wordStart > stmtStart ? sql[wordStart - 1] : '';
            const wordUpper = sql.slice(wordStart, wordEnd).toUpperCase();
            pos = wordEnd;

            if (
                wordUpper !== 'SELECT' ||
                prevCh === '.' ||
                prevCh === ':' ||
                prevCh === '@' ||
                prevCh === '$'
            ) {
                continue;
            }

            const listStart = wordEnd;
            let scan = wordEnd;
            let relDepth = 0;
            let hasNestedSelect = false;
            let fromStart = -1;
            let fromEnd = -1;
            let resumeAt = -1;

            while (scan < stmtEnd) {
                const scanSpan = findSpanContaining(scan, protectedSpans);
                if (scanSpan) {
                    scan = Math.min(stmtEnd, scanSpan.end);
                    continue;
                }
                const sc = sql[scan];
                if (sc === '(') {
                    relDepth += 1;
                    scan += 1;
                    continue;
                }
                if (sc === ')') {
                    if (relDepth === 0) {
                        resumeAt = scan + 1;
                        break;
                    }
                    relDepth -= 1;
                    scan += 1;
                    continue;
                }
                if (sc === ';' && relDepth === 0) {
                    resumeAt = scan + 1;
                    break;
                }
                if (/[A-Za-z_]/.test(sc)) {
                    const wStart = scan;
                    let wEnd = scan + 1;
                    while (wEnd < stmtEnd && /[\w$]/.test(sql[wEnd])) wEnd += 1;
                    const wPrev = wStart > stmtStart ? sql[wStart - 1] : '';
                    if (wPrev === '.' || wPrev === ':' || wPrev === '@' || wPrev === '$') {
                        scan = wEnd;
                        continue;
                    }
                    const wUpper = sql.slice(wStart, wEnd).toUpperCase();
                    if (relDepth > 0) {
                        if (wUpper === 'SELECT') {
                            hasNestedSelect = true;
                        }
                        scan = wEnd;
                        continue;
                    }
                    if (wUpper === 'FROM') {
                        fromStart = wStart;
                        fromEnd = wEnd;
                        break;
                    }
                    if (SELECT_CLAUSE_ABORT_KEYWORDS.has(wUpper)) {
                        resumeAt = wUpper === 'SELECT' ? wStart : wEnd;
                        break;
                    }
                    scan = wEnd;
                    continue;
                }
                scan += 1;
            }

            if (fromStart === -1) {
                pos = resumeAt !== -1 ? resumeAt : stmtEnd;
                continue;
            }

            pos = fromEnd;
            if (hasNestedSelect) {
                continue;
            }

            const selectList = sql.slice(listStart, fromStart);
            if (!selectList.trim()) {
                continue;
            }

            const tablePos = skipWhitespaceAndComments(sql, fromEnd, nonCodeSpans, stmtEnd);
            const tableRead = readIdentifierTokenAt(
                sql,
                tablePos,
                stmtEnd,
                protectedSpans,
                identifierRules,
            );
            if (!tableRead) {
                continue;
            }
            const parsedTable = tableRead.token;
            if (isCteAtOffset(parsedTable.name, wordStart)) {
                continue;
            }

            const afterTablePos = skipWhitespaceAndComments(
                sql,
                tableRead.end,
                nonCodeSpans,
                stmtEnd,
            );
            if (afterTablePos < stmtEnd && sql[afterTablePos] === '.') {
                continue;
            }

            let effectiveAlias: {name: string; quoted: boolean} | null = null;
            let afterFromEnd = tableRead.end;
            let aliasCaptured = false;

            const nextTokenRead = readIdentifierTokenAt(
                sql,
                afterTablePos,
                stmtEnd,
                protectedSpans,
                identifierRules,
            );
            if (nextTokenRead) {
                const nextUpper = !nextTokenRead.token.quoted
                    ? nextTokenRead.token.name.toUpperCase()
                    : undefined;
                if (nextUpper !== undefined && JOIN_START_KEYWORDS.has(nextUpper)) {
                    continue;
                }
                if (nextUpper === 'AS') {
                    const aliasPos = skipWhitespaceAndComments(
                        sql,
                        nextTokenRead.end,
                        nonCodeSpans,
                        stmtEnd,
                    );
                    const aliasRead = readIdentifierTokenAt(
                        sql,
                        aliasPos,
                        stmtEnd,
                        protectedSpans,
                        identifierRules,
                    );
                    if (!aliasRead) {
                        continue;
                    }
                    const aliasUpper = !aliasRead.token.quoted
                        ? aliasRead.token.name.toUpperCase()
                        : undefined;
                    if (
                        aliasUpper !== undefined &&
                        (JOIN_START_KEYWORDS.has(aliasUpper) ||
                            POST_FROM_CLAUSE_KEYWORDS.has(aliasUpper) ||
                            aliasUpper === 'SELECT')
                    ) {
                        continue;
                    }
                    effectiveAlias = aliasRead.token;
                    afterFromEnd = aliasRead.end;
                    aliasCaptured = true;
                } else if (
                    nextUpper === undefined ||
                    (!POST_FROM_CLAUSE_KEYWORDS.has(nextUpper) && nextUpper !== 'SELECT')
                ) {
                    effectiveAlias = nextTokenRead.token;
                    afterFromEnd = nextTokenRead.end;
                    aliasCaptured = true;
                }
            }

            if (!isSingleTableFromClause(sql, afterFromEnd, nonCodeSpans, aliasCaptured, stmtEnd)) {
                continue;
            }

            const cols = findTableColumns(
                parsedTable.name,
                context.tableColumns,
                parsedTable.quoted,
                dialectKind,
            );
            if (!cols) {
                continue;
            }

            const qualifierToken = effectiveAlias ?? parsedTable;
            const formattedQualifier = qualifierToken.quoted
                ? formatIdentifierForSql(qualifierToken.name, idDriver)
                : qualifierToken.name;
            if (!formattedQualifier) {
                continue;
            }

            // Split selectList at top-level commas outside parens and protected spans.
            const parts: string[] = [];
            let partStart = 0;
            let listDepth = 0;
            for (let p = 0; p < selectList.length; p += 1) {
                const abs = listStart + p;
                if (isOffsetInSpans(abs, protectedSpans)) continue;
                const lc = selectList[p];
                if (lc === '(') {
                    listDepth += 1;
                } else if (lc === ')' && listDepth > 0) {
                    listDepth -= 1;
                } else if (lc === ',' && listDepth === 0) {
                    parts.push(
                        qualifySingleProjectionItem(
                            selectList.slice(partStart, p),
                            listStart + partStart,
                            protectedSpans,
                            identifierRules,
                            cols,
                            formattedQualifier,
                            idDriver,
                            dialectKind,
                        ),
                    );
                    partStart = p + 1;
                }
            }
            parts.push(
                qualifySingleProjectionItem(
                    selectList.slice(partStart),
                    listStart + partStart,
                    protectedSpans,
                    identifierRules,
                    cols,
                    formattedQualifier,
                    idDriver,
                    dialectKind,
                ),
            );

            const qualifiedList = parts.join(',');
            if (qualifiedList !== selectList) {
                replacements.push({start: listStart, end: fromStart, value: qualifiedList});
            }
            pos = afterFromEnd;
        }
    }

    if (replacements.length === 0) return sql;
    const chunks: string[] = [];
    let cursor = 0;
    for (const rep of replacements) {
        chunks.push(sql.slice(cursor, rep.start), rep.value);
        cursor = rep.end;
    }
    chunks.push(sql.slice(cursor));
    return chunks.join('');
}

/**
 * Returns the end offset (exclusive) of the last non-whitespace, non-comment
 * code character within `[start, end)`, treating string literals and quoted
 * identifiers as code content. Returns `-1` if the slice contains no code.
 */
function findLastCodeEnd(
    sql: string,
    start: number,
    end: number,
    nonCodeSpans: readonly NonCodeSpan[],
): number {
    let lastCodeEnd = -1;
    let i = start;
    while (i < end) {
        const ch = sql[i];
        if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
            i += 1;
            continue;
        }
        const span = findSpanContaining(i, nonCodeSpans);
        if (span) {
            const clampedEnd = Math.min(end, span.end);
            if (!isCommentSpan(sql.slice(span.start, span.end))) {
                lastCodeEnd = clampedEnd;
            }
            i = clampedEnd;
            continue;
        }
        lastCodeEnd = i + 1;
        i += 1;
    }
    return lastCodeEnd;
}

/**
 * Determines whether inserting missing semicolons is safe for a selected slice
 * of a larger SQL document, using `splitBatches` so statement boundaries never
 * disagree with the editor's statement splitter. Returns `false` when the
 * selected statement continues past `selectionEnd` (e.g. selecting `SELECT id`
 * from `SELECT id FROM users`) or when a semicolon already follows the selection.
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

    const lastCodeEnd = findLastCodeEnd(fullText, selectionStart, selectionEnd, nonCodeSpans);
    if (lastCodeEnd === -1) return false;

    const nextCodePos = skipWhitespaceAndComments(fullText, selectionEnd, nonCodeSpans);
    if (nextCodePos >= fullText.length) {
        return true;
    }
    if (fullText[nextCodePos] === ';') {
        return false;
    }

    const batches = splitBatches(fullText, normDialect);
    const batch = findStatementAtOffset(batches, lastCodeEnd - 1);
    if (!batch || batch.range.end <= selectionEnd) {
        return true;
    }

    return false;
}

/**
 * Appends a semicolon to each SQL statement/batch produced by `splitBatches`
 * that is not already terminated by a statement delimiter. Delegates statement
 * boundaries, compound routine/trigger/atomic bodies, and T-SQL `GO` batches
 * to `utils/sqlSplitter` so the formatter and runner never disagree.
 */
export function insertMissingSemicolons(sql: string, dialect?: DialectInput | SqlSyntax): string {
    const insertions = findMissingSemicolons(sql, dialect);
    if (insertions.length === 0) {
        return sql;
    }

    const chunks: string[] = [];
    let cursor = 0;
    for (const pos of insertions) {
        chunks.push(sql.slice(cursor, pos), ';');
        cursor = pos;
    }
    chunks.push(sql.slice(cursor));
    return chunks.join('');
}

/**
 * Offsets where `insertMissingSemicolons` adds a `;`, in ascending order: the
 * end of each `splitBatches` statement that has no delimiter yet.
 */
export function findMissingSemicolons(sql: string, dialect?: DialectInput | SqlSyntax): number[] {
    if (!sql.trim()) {
        return [];
    }

    const normDialect = normalizeScanDialect(dialect);
    const statements = splitBatches(sql, normDialect);
    if (statements.length === 0) {
        return [];
    }

    const nonCodeSpans = scanNonCodeSpans(sql, normDialect);
    const dialectOpts = optionsFor(normDialect);
    const insertions: number[] = [];

    for (const stmt of statements) {
        const lastCodeEnd = findLastCodeEnd(sql, stmt.range.start, stmt.range.end, nonCodeSpans);
        if (lastCodeEnd === -1) continue;
        if (sql[lastCodeEnd - 1] === ';') continue;

        let after = stmt.range.end;
        while (
            after < sql.length &&
            (sql[after] === ' ' ||
                sql[after] === '\t' ||
                sql[after] === '\r' ||
                sql[after] === '\n')
        ) {
            after += 1;
        }
        // Already terminated by `;` (non-batch dialects stop `range.end` just before `;`).
        if (after < sql.length && sql[after] === ';') {
            continue;
        }
        // Oracle `/` terminator already closes the statement or PL/SQL unit.
        if (dialectOpts.slashDelimiter && after < sql.length && sql[after] === '/') {
            continue;
        }
        // Custom MySQL `DELIMITER` or Firebird `SET TERM` terminator already closes this unit.
        if (
            after < sql.length &&
            (dialectOpts.customDelimiter || dialectOpts.psqlBlocks) &&
            !dialectOpts.goDelimiter
        ) {
            const afterSpan = findSpanContaining(after, nonCodeSpans);
            const afterIsComment =
                afterSpan !== null && isCommentSpan(sql.slice(afterSpan.start, afterSpan.end));
            if (!afterIsComment) {
                continue;
            }
        }

        insertions.push(lastCodeEnd);
    }

    return insertions;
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

export type SqlFormatStyleImportErrorCode =
    | 'invalidJson'
    | 'notAnObject'
    | 'unsupportedSchemaVersion'
    | 'unknownPreset'
    | 'invalidOptions'
    | 'invalidField'
    | 'invalidPostActions';

export interface SqlFormatStyleImportError {
    code: SqlFormatStyleImportErrorCode;
    field?: string;
    value?: string;
}

export type ImportSqlFormatStyleResult =
    {ok: true; style: SqlFormatStyleBundle} | {ok: false; error: SqlFormatStyleImportError};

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
        return {ok: false, error: {code: 'invalidJson'}};
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return {ok: false, error: {code: 'notAnObject'}};
    }

    const record = parsed as Record<string, unknown>;
    if (record.schemaVersion !== SQL_FORMAT_STYLE_SCHEMA_VERSION) {
        return {
            ok: false,
            error: {
                code: 'unsupportedSchemaVersion',
                value: describeUnknownValue(record.schemaVersion),
            },
        };
    }

    if (!isSqlFormatPresetId(record.preset)) {
        return {
            ok: false,
            error: {code: 'unknownPreset', value: describeUnknownValue(record.preset)},
        };
    }

    const rawOptions = record.options;
    if (!rawOptions || typeof rawOptions !== 'object' || Array.isArray(rawOptions)) {
        return {ok: false, error: {code: 'invalidOptions'}};
    }
    const opts = rawOptions as Record<string, unknown>;

    if (!KEYWORD_CASES.has(opts.keywordCase as SqlFormatterOptions['keywordCase'])) {
        return {ok: false, error: {code: 'invalidField', field: 'keywordCase'}};
    }
    if (!KEYWORD_CASES.has(opts.functionCase as SqlFormatterOptions['functionCase'])) {
        return {ok: false, error: {code: 'invalidField', field: 'functionCase'}};
    }
    if (!INDENT_STYLES.has(opts.indentStyle as SqlFormatterOptions['indentStyle'])) {
        return {ok: false, error: {code: 'invalidField', field: 'indentStyle'}};
    }
    if (
        typeof opts.tabWidth !== 'number' ||
        !Number.isInteger(opts.tabWidth) ||
        opts.tabWidth < 1 ||
        opts.tabWidth > 16
    ) {
        return {ok: false, error: {code: 'invalidField', field: 'tabWidth'}};
    }
    if (typeof opts.useTabs !== 'boolean') {
        return {ok: false, error: {code: 'invalidField', field: 'useTabs'}};
    }
    if (
        typeof opts.linesBetweenQueries !== 'number' ||
        !Number.isInteger(opts.linesBetweenQueries) ||
        opts.linesBetweenQueries < 0 ||
        opts.linesBetweenQueries > 10
    ) {
        return {ok: false, error: {code: 'invalidField', field: 'linesBetweenQueries'}};
    }
    if (typeof opts.denseOperators !== 'boolean') {
        return {ok: false, error: {code: 'invalidField', field: 'denseOperators'}};
    }

    const rawPost = record.postActions;
    if (
        rawPost !== undefined &&
        (!rawPost || typeof rawPost !== 'object' || Array.isArray(rawPost))
    ) {
        return {ok: false, error: {code: 'invalidPostActions'}};
    }
    const post = (rawPost ?? {}) as Record<string, unknown>;
    for (const key of ['insertSemicolons', 'qualifyIdentifiers', 'expandStar'] as const) {
        if (post[key] !== undefined && typeof post[key] !== 'boolean') {
            return {ok: false, error: {code: 'invalidField', field: `postActions.${key}`}};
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
