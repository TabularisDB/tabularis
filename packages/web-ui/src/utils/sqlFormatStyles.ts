import type {FormatOptionsWithLanguage} from 'sql-formatter';
import {formatSql} from './sqlFormat';
import {scanNonCodeSpans, type DialectInput} from './sqlSplitter';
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
 * Always defaults post-actions to `false` when absent or malformed.
 */
export function loadSqlFormatStylePrefs(): SqlFormatStylePrefs {
    const fallback: SqlFormatStylePrefs = {
        preset: DEFAULT_SQL_FORMAT_PRESET,
        postActions: {...DEFAULT_SQL_FORMAT_POST_ACTIONS},
    };
    if (typeof localStorage === 'undefined') {
        return fallback;
    }
    try {
        const raw = localStorage.getItem(SQL_FORMAT_STYLE_STORAGE_KEY);
        if (!raw) return fallback;
        const parsed = JSON.parse(raw) as Partial<SqlFormatStylePrefs> | null;
        if (!parsed || typeof parsed !== 'object') return fallback;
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
        return fallback;
    }
}

/**
 * Persists preset & post-action preferences to `localStorage`.
 */
export function saveSqlFormatStylePrefs(prefs: SqlFormatStylePrefs): void {
    if (typeof localStorage === 'undefined') {
        return;
    }
    try {
        localStorage.setItem(
            SQL_FORMAT_STYLE_STORAGE_KEY,
            JSON.stringify({
                preset: isSqlFormatPresetId(prefs.preset)
                    ? prefs.preset
                    : DEFAULT_SQL_FORMAT_PRESET,
                postActions: {
                    insertSemicolons: prefs.postActions.insertSemicolons === true,
                    qualifyIdentifiers: prefs.postActions.qualifyIdentifiers === true,
                    expandStar: prefs.postActions.expandStar === true,
                },
            }),
        );
    } catch {
        // Ignore storage quota or private-mode errors.
    }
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
 * when column metadata is provided. Leaves SQL unchanged when metadata is absent.
 */
export function expandSelectStar(sql: string, context?: SqlFormatContext): string {
    if (!context?.tableColumns) return sql;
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
        ) => {
            if (selectPrefixBare && fromClauseBare && tableBare) {
                const cols = findTableColumns(tableBare, context.tableColumns);
                if (!cols) return match;
                return `${selectPrefixBare}${cols.join(', ')}${fromClauseBare}`;
            }
            if (selectPrefixAliased && starAlias && fromClauseAliased && tableAliased) {
                const effectiveAlias = tableAlias ?? tableAliased;
                if (effectiveAlias.toLowerCase() !== starAlias.toLowerCase()) {
                    return match;
                }
                const cols = findTableColumns(tableAliased, context.tableColumns);
                if (!cols) return match;
                return `${selectPrefixAliased}${cols.map((c) => `${starAlias}.${c}`).join(', ')}${fromClauseAliased}`;
            }
            return match;
        },
    );
}

/**
 * Qualifies bare column names in simple single-table `SELECT ... FROM table`
 * statements when column metadata is provided. Already-qualified columns and
 * unknown metadata are left untouched.
 */
export function qualifySelectIdentifiers(sql: string, context?: SqlFormatContext): string {
    if (!context?.tableColumns) return sql;
    return sql.replace(
        /\b(SELECT\s+)([\s\S]+?)(\s+FROM\s+([A-Za-z_][\w$]*)(?:\s+(?:AS\s+)?([A-Za-z_][\w$]*))?)/gi,
        (
            match,
            selectPrefix: string,
            selectList: string,
            fromClause: string,
            tableName: string,
            tableAlias: string | undefined,
        ) => {
            const cols = findTableColumns(tableName, context.tableColumns);
            if (!cols) return match;
            const qualifier =
                tableAlias &&
                !/^(where|group|order|having|limit|join|left|right|inner|outer|cross|on|union)$/i.test(
                    tableAlias,
                )
                    ? tableAlias
                    : tableName;
            const colSet = new Set(cols.map((c) => c.toLowerCase()));
            const qualifiedList = selectList.replace(
                /(?<![.\w$])([A-Za-z_][\w$]*)(?!\s*\()/g,
                (ident, name: string) => {
                    if (colSet.has(name.toLowerCase())) {
                        return `${qualifier}.${name}`;
                    }
                    return ident;
                },
            );
            return `${selectPrefix}${qualifiedList}${fromClause}`;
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
 * Appends a semicolon to each SQL statement that does not already end with one.
 * Uses `scanNonCodeSpans` to ignore string literals and comments, tracks
 * parenthesis depth, and avoids splitting compound statements such as
 * `WITH ... SELECT`, `INSERT ... SELECT`, `CREATE VIEW ... AS SELECT`,
 * `SELECT ... UNION SELECT`, and `EXPLAIN SELECT`.
 */
export function insertMissingSemicolons(sql: string, dialect?: DialectInput): string {
    if (!sql.trim()) {
        return sql;
    }

    const spans = scanNonCodeSpans(sql, dialect ?? 'generic');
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
            if (spanText.includes('\n') || spanText.includes('\r')) {
                sawNewline = true;
                newlineCount += (spanText.match(/\r?\n|\r/g) ?? []).length;
                if (newlineCount >= 2) sawBlankLine = true;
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
    dialect?: DialectInput,
): string {
    if (!sql.trim() || !postActions) {
        return sql;
    }

    let result = sql;
    if (postActions.expandStar === true) {
        result = expandSelectStar(result, context);
    }
    if (postActions.qualifyIdentifiers === true) {
        result = qualifySelectIdentifiers(result, context);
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
        config?.postActions?.expandStar === true ? expandSelectStar(sql, config.context) : sql;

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
            error: `Unsupported schemaVersion: ${String(record.schemaVersion)}`,
        };
    }

    if (!isSqlFormatPresetId(record.preset)) {
        return {ok: false, error: `Unknown preset: ${String(record.preset)}`};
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
