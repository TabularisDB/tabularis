import type {Monaco} from '@monaco-editor/react';
import type {TableInfo} from '@/contexts/DatabaseContext';
import type {DriverCapabilities, PluginManifest} from '@/types/plugins';
import type {TypedCommandCaller} from '@/api/contract';
import type {ForeignKey} from '@/types/schema';
import {getQuoteChar, quoteIdentifier, quoteIdentifierIfNeeded} from './identifiers';
import {
    buildJoinConditions,
    connectionDialect,
    joinedQualifierAtEmptyOn,
    primaryKeyTargets,
    type JoinCondition,
    type JoinTable,
} from './joinConditions';
import {getCurrentStatement, parseTablesFromQuery, type ParsedTableRef} from './sqlAnalysis';
import {
    analyzeSqlContext,
    findStatementScopeEnd,
    getKeywordRelevance,
    getSuggestionKinds,
} from './sqlContext';
import {
    maskBeforeLastFromComma,
    maskNestedSqlBodies,
    maskOutsideLastQueryBlock,
    parseDerivedTables,
} from './derivedTables';
import {dialectOptions, type Dialect, type QuoteRule} from './sqlSplitter';
import {resolveSqlSyntax, syntaxKeywords} from './sqlSyntax';
import {
    loadSqlSnippets,
    normalizeDriverToDialect,
    isSnippetDialectCompatible,
    isOffsetInCommentOrString,
    type SqlSnippet,
} from './sqlSnippets';

export type AutocompleteKeywordCase = 'match' | 'upper' | 'lower';

// Decide whether a keyword completion should be upper or lower case.
export function resolveKeywordCase(
    mode: AutocompleteKeywordCase | undefined,
    typedPrefix: string,
): 'upper' | 'lower' {
    if (mode === 'upper') return 'upper';
    if (mode === 'lower') return 'lower';

    const letters = typedPrefix.replace(/[^A-Za-z]/g, '');
    if (letters.length === 0) return 'upper';
    return letters === letters.toLowerCase() ? 'lower' : 'upper';
}

// Apply the keyword-case setting
export function applyKeywordCase(
    keyword: string,
    mode: AutocompleteKeywordCase | undefined,
    typedPrefix: string,
): string {
    return resolveKeywordCase(mode, typedPrefix) === 'lower'
        ? keyword.toLowerCase()
        : keyword.toUpperCase();
}

/**
 * In "match" mode the case is decided by the first typed letters. When the
 * list is opened with none yet (a trigger character such as " ", or Ctrl+Space
 * on an empty word), Monaco would only re-filter the items it already has as
 * the user types, keeping the fallback case. Marking that result incomplete
 * makes Monaco ask the provider again once there is a letter to match.
 */
export function needsKeywordCaseRetrigger(
    mode: AutocompleteKeywordCase | undefined,
    typedPrefix: string,
): boolean {
    return (mode ?? 'match') === 'match' && !/[A-Za-z]/.test(typedPrefix);
}

// Lightweight column cache with TTL and size limits
interface CachedColumns {
    data: Array<{label: string; detail: string; isPk?: boolean; isInvisible?: boolean}>;
    timestamp: number;
    ttl: number;
}

interface CachedForeignKeys {
    data: ForeignKey[];
    timestamp: number;
    ttl: number;
}

const CACHE_TTL = 5 * 60 * 1000; // 5 minutes
const NEGATIVE_CACHE_TTL = 30 * 1000; // 30 s for empty results (structurally empty table/view)
const MAX_CACHE_ENTRIES = 50; // Limit total cached tables
// Limit parallel metadata fetches per completion to prevent memory spikes
const MAX_PARALLEL_FETCHES = 5;
/**
 * How long the completion list waits for what a join condition is built from:
 * a foreign-key lookup, counted from its start, and a primary key, counted
 * from the start of its request. Past that the list is returned without the
 * condition and the lookup is left to finish for the next request.
 */
export const FOREIGN_KEY_WAIT_MS = 150;
const columnsCache = new Map<string, CachedColumns>();
const foreignKeysCache = new Map<string, CachedForeignKeys>();

/** A table's columns still being read, and when the read began. */
interface ColumnLookup {
    rows: Promise<CachedColumns['data']>;
    startedAt: number;
}

// The column reads still running, keyed like the cache, so that a table is
// read once at a time however many requests ask for it.
const columnLookups = new Map<string, ColumnLookup>();

/** A table's foreign keys, cached or still being read, and when the read began. */
interface ForeignKeyLookup {
    rows: Promise<ForeignKey[]>;
    startedAt: number;
}

// The lookups still running, keyed like the cache, so that a table is read
// once at a time however many requests ask for it.
const foreignKeyLookups = new Map<string, ForeignKeyLookup>();

// Pre-built keyword suggestions (reused, not recreated each time)
const SQL_KEYWORDS = [
    'SELECT',
    'FROM',
    'WHERE',
    'GROUP BY',
    'ORDER BY',
    'LIMIT',
    'OFFSET',
    'INSERT',
    'INTO',
    'VALUES',
    'UPDATE',
    'SET',
    'DELETE',
    'JOIN',
    'LEFT JOIN',
    'RIGHT JOIN',
    'INNER JOIN',
    'OUTER JOIN',
    'ON',
    'AND',
    'OR',
    'NOT',
    'NULL',
    'IS',
    'IN',
    'BETWEEN',
    'LIKE',
    'AS',
    'DISTINCT',
    'COUNT',
    'SUM',
    'AVG',
    'MIN',
    'MAX',
    'HAVING',
    'CASE',
    'WHEN',
    'THEN',
    'ELSE',
    'END',
    'CREATE',
    'TABLE',
    'DROP',
    'ALTER',
    'INDEX',
    'PRIMARY KEY',
    'FOREIGN KEY',
    'REFERENCES',
] as const;

// Cache cleanup to prevent unbounded growth
const cleanupCache = <T extends {timestamp: number}>(cache: Map<string, T>) => {
    if (cache.size <= MAX_CACHE_ENTRIES) return;

    const now = Date.now();
    const entries = Array.from(cache.entries());

    // Remove expired entries first
    for (const [key, value] of entries) {
        if (now - value.timestamp > CACHE_TTL) {
            cache.delete(key);
        }
    }

    // If still over limit, remove oldest entries
    if (cache.size > MAX_CACHE_ENTRIES) {
        const sorted = entries.sort((a, b) => a[1].timestamp - b[1].timestamp);
        const toRemove = sorted.slice(0, cache.size - MAX_CACHE_ENTRIES);
        toRemove.forEach(([key]) => cache.delete(key));
    }
};

const tableCacheKey = (
    connectionId: string,
    tableName: string,
    schema?: string | null,
    database?: string | null,
): string => {
    const scope = database ? `${connectionId}:${database}` : connectionId;
    return schema ? `${scope}:${schema}:${tableName}` : `${scope}:${tableName}`;
};

/**
 * One `get_columns` call: the columns, or `null` when the call failed or did
 * not answer with a list. Such an answer is not kept: the table is read again
 * on the next request.
 */
const fetchColumns = async (
    client: TypedCommandCaller,
    connectionId: string,
    tableName: string,
    schema?: string | null,
    database?: string | null,
): Promise<CachedColumns['data'] | null> => {
    try {
        const cols = await client.call('get_columns', {
            connectionId,
            tableName,
            ...(schema ? {schema} : {}),
            ...(database ? {database} : {}),
        });

        if (!Array.isArray(cols)) {
            console.warn(`get_columns returned non-array for table ${tableName}`, cols);
            return null;
        }

        // Store only essential data (no kind, insertText duplicates)
        return cols.map((c) => ({
            label: c.name,
            detail: c.data_type,
            ...(c.is_pk ? {isPk: true} : {}),
            ...(c.is_invisible ? {isInvisible: true} : {}),
        }));
    } catch (e) {
        console.error(`Failed to fetch columns for autocomplete: ${tableName}`, e);
        return null;
    }
};

export const getTableColumns = async (
    client: TypedCommandCaller,
    connectionId: string,
    tableName: string,
    schema?: string | null,
    database?: string | null,
    /** Ignore cached entries older than this; callers that must not act on stale columns set it. */
    maxAgeMs?: number,
) => {
    if (!connectionId || !tableName) return [];

    const cacheKey = tableCacheKey(connectionId, tableName, schema, database);
    const cached = columnsCache.get(cacheKey);

    // Return cached data if valid
    if (cached && Date.now() - cached.timestamp < Math.min(cached.ttl, maxAgeMs ?? Infinity)) {
        return cached.data;
    }

    // A read that is already out for the table is shared, unless it began
    // before what the caller accepts as fresh.
    const running = columnLookups.get(cacheKey);
    if (running && Date.now() - running.startedAt < (maxAgeMs ?? Infinity)) {
        return running.rows;
    }

    const lookup: ColumnLookup = {
        startedAt: Date.now(),
        rows: fetchColumns(client, connectionId, tableName, schema, database).then((columns) => {
            // A cache clear, or a newer read, has forgotten this one while the
            // driver was answering: what came back may describe the schema
            // before it, and is given to those who waited for it only.
            if (columnLookups.get(cacheKey) !== lookup) return columns ?? [];
            columnLookups.delete(cacheKey);
            if (!columns) return [];

            // Cache with a short TTL for empty results (structurally empty table/view) so we
            // don't re-issue get_columns on every trigger. Errors are not cached — they remain
            // transient and will retry on the next trigger.
            columnsCache.set(cacheKey, {
                data: columns,
                timestamp: Date.now(),
                ttl: columns.length > 0 ? CACHE_TTL : NEGATIVE_CACHE_TTL,
            });
            cleanupCache(columnsCache);
            return columns;
        }),
    };
    columnLookups.set(cacheKey, lookup);
    return lookup.rows;
};

/**
 * One `get_foreign_keys` call: the rows, to keep for the full TTL ("no foreign
 * keys" is the usual answer), or none with the short TTL when the call failed.
 * A plugin may answer the method with an error: it is asked again, but not on
 * every keystroke.
 */
const fetchForeignKeys = async (
    client: TypedCommandCaller,
    connectionId: string,
    tableName: string,
    schema?: string | null,
): Promise<{data: ForeignKey[]; ttl: number}> => {
    try {
        const rows = await client.call('get_foreign_keys', {
            connectionId,
            tableName,
            ...(schema ? {schema} : {}),
        });
        return {data: Array.isArray(rows) ? rows : [], ttl: CACHE_TTL};
    } catch (e) {
        console.warn(`Failed to fetch foreign keys for autocomplete: ${tableName}`, e);
        return {data: [], ttl: NEGATIVE_CACHE_TTL};
    }
};

/**
 * The foreign keys a table declares, for join-condition suggestions: from the
 * cache, from the lookup already running for the table, or from a new one.
 */
const lookUpForeignKeys = (
    client: TypedCommandCaller,
    connectionId: string,
    tableName: string,
    schema?: string | null,
): ForeignKeyLookup => {
    const cacheKey = tableCacheKey(connectionId, tableName, schema);
    const cached = foreignKeysCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < cached.ttl) {
        return {rows: Promise.resolve(cached.data), startedAt: cached.timestamp};
    }
    const running = foreignKeyLookups.get(cacheKey);
    if (running) return running;

    const lookup: ForeignKeyLookup = {
        startedAt: Date.now(),
        rows: fetchForeignKeys(client, connectionId, tableName, schema).then(({data, ttl}) => {
            // A cache clear while the driver was answering has forgotten this
            // lookup: what came back may describe the schema before the clear.
            if (foreignKeyLookups.get(cacheKey) === lookup) {
                foreignKeyLookups.delete(cacheKey);
                foreignKeysCache.set(cacheKey, {data, timestamp: Date.now(), ttl});
                cleanupCache(foreignKeysCache);
            }
            return data;
        }),
    };
    foreignKeyLookups.set(cacheKey, lookup);
    return lookup;
};

/**
 * What `pending` resolves to when it does so within `FOREIGN_KEY_WAIT_MS` of
 * `startedAt`, otherwise `null`. Nothing is cancelled: the caller only stops
 * waiting.
 */
const withinWait = <T>(pending: Promise<T>, startedAt: number): Promise<T | null> => {
    const left = startedAt + FOREIGN_KEY_WAIT_MS - Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<null>((resolve) => {
        if (left <= 0) resolve(null);
        else timer = setTimeout(() => resolve(null), left);
    });
    // `pending` comes first: a value that is already there wins over a limit
    // that has already passed.
    return Promise.race([pending, limit]).finally(() => clearTimeout(timer));
};

// Clear cache for a specific connection (call on disconnect, and when its
// schema changed). Reads and lookups still running are forgotten with it, so
// that their answer is not cached afterwards.
export const clearAutocompleteCache = (connectionId?: string) => {
    for (const cache of [columnsCache, columnLookups, foreignKeysCache, foreignKeyLookups]) {
        if (connectionId) {
            const keysToDelete = Array.from(cache.keys()).filter((key) =>
                key.startsWith(`${connectionId}:`),
            );
            keysToDelete.forEach((key) => cache.delete(key));
        } else {
            cache.clear();
        }
    }
};

type DriverRef = string | PluginManifest | DriverCapabilities | null | undefined;

/**
 * The string-literal quote rules of the driver's dialect: the resolved
 * `sql_syntax` of a manifest or capabilities object, the MySQL preset for the
 * bare `mysql` / `mariadb` ids, otherwise standard single-quoted strings. On
 * MySQL that adds double-quoted strings and backslash escapes. A rule that
 * opens with the identifier quote itself is dropped, so a MySQL-dialect plugin
 * that quotes identifiers with `"` (ANSI_QUOTES) still reads `"` as one.
 */
function stringLiteralRules(driver: DriverRef, quoteChar: string): readonly QuoteRule[] {
    const options =
        typeof driver === 'object' && driver !== null
            ? resolveSqlSyntax(driver).options
            : dialectOptions(driver === 'mysql' || driver === 'mariadb' ? 'mysql' : 'generic');
    return options.quotes.filter((rule) => rule.kind === 'string' && rule.open !== quoteChar);
}

/**
 * Returns the 0-based index of the identifier quote the line text ends inside
 * of (the user typed an opening quote and has not closed it yet), or -1.
 * Quotes inside string literals are ignored, following the driver's dialect
 * (see `stringLiteralRules`), and `[` pairs with `]` for drivers that quote
 * with brackets.
 */
export function findOpenIdentifierQuote(
    text: string,
    quoteChar: string,
    driver?: DriverRef,
): number {
    const closingQuote = quoteChar === '[' ? ']' : quoteChar;
    const literalRules = stringLiteralRules(driver, quoteChar);
    let open = -1;
    let literal: QuoteRule | null = null;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (literal) {
            if (literal.escape && ch === literal.escape) {
                // `'it\'s'` on MySQL: the escaped character never closes the string.
                i++;
            } else if (text.startsWith(literal.close, i)) {
                const after = i + literal.close.length;
                // A doubled closing quote is an escaped quote inside the string.
                if (literal.doubleClose && text.startsWith(literal.close, after)) {
                    i = after + literal.close.length - 1;
                } else {
                    i = after - 1;
                    literal = null;
                }
            }
        } else if (open >= 0) {
            if (ch !== closingQuote) continue;
            // A doubled closing quote is an escaped quote inside the name.
            if (closingQuote === quoteChar && text[i + 1] === closingQuote) i++;
            else open = -1;
        } else {
            const rule = literalRules.find((r) => text.startsWith(r.open, i));
            if (rule) {
                literal = rule;
                i += rule.open.length - 1;
            } else if (ch === quoteChar) {
                open = i;
            }
        }
    }
    return open;
}

/**
 * How a table or schema name of the query is matched against the names the
 * connection lists:
 *
 * - `exact` (PostgreSQL): only the name as PostgreSQL reads it, lowercased
 *   when unquoted and as written when quoted. `"Users"` is not `users`, and a
 *   name with no such table is one the connection does not list.
 * - `exact-first` (MySQL): an unquoted name is read as written, and where the
 *   file system tells `Clients` from `clients` they are two tables, so the one
 *   spelled as written is meant. One that differs only by case is still
 *   found: completion cannot tell which kind of server it talks to.
 * - `any-case` (every other dialect, and one that cannot be told): the
 *   lowercase reading and the match that ignores case, as they were.
 */
type NameMatch = 'exact' | 'exact-first' | 'any-case';

const nameMatchFor = (dialect: Dialect | undefined): NameMatch =>
    dialect === 'postgres' ? 'exact' : dialect === 'mysql' ? 'exact-first' : 'any-case';

const namesMatch = (a: string, b: string, match: NameMatch): boolean =>
    match === 'exact' ? a === b : a.toLowerCase() === b.toLowerCase();

/**
 * The tables among `tables` that `name` can mean, within `schema` when the
 * query gives one, both as the dialect reads them (see `NameMatch`).
 */
const tablesNamed = (
    tables: TableInfo[],
    name: string,
    schema: string | null | undefined,
    match: NameMatch,
    schemaMatch: NameMatch = match,
): TableInfo[] => {
    let found = tables.filter(
        (t) =>
            namesMatch(t.name, name, match) &&
            (!schema || (t.schema != null && namesMatch(t.schema, schema, schemaMatch))),
    );
    if (match === 'exact-first') {
        const exact = found.filter((t) => t.name === name);
        if (exact.length > 0) found = exact;
    }
    if (schema && schemaMatch === 'exact-first') {
        const exact = found.filter((t) => t.schema === schema);
        if (exact.length > 0) found = exact;
    }
    return found;
};

/** The tables of `namespace` (a schema or database), read the same way. */
const tablesInNamespace = (
    tables: TableInfo[],
    namespace: string,
    match: NameMatch,
): TableInfo[] => {
    const found = tables.filter((t) => t.schema != null && namesMatch(t.schema, namespace, match));
    if (match !== 'exact-first') return found;
    const exact = found.filter((t) => t.schema === namespace);
    return exact.length > 0 ? exact : found;
};

interface JoinOperand {
    table: TableInfo;
    /** How the query refers to the table: its alias or its name, as written. */
    qualifier: string;
}

/**
 * The tables of the join whose still-empty `ON` ends `textBeforeWord`: the
 * joined table first, then the physical tables that precede it in the FROM
 * list of the same query block. `null` when the text does not end there, or
 * when nothing precedes the joined table that could share a foreign key with
 * it.
 */
const findJoinOperands = (
    textBeforeWord: string,
    statementStart: number,
    isVirtualTable: (name: string) => boolean,
    tables: TableInfo[],
    defaultSchema: string | null | undefined,
    dialect: Dialect | undefined,
): JoinOperand[] | null => {
    // A condition can only name tables of the FROM list this join belongs to.
    // A comment, a string literal, an earlier UNION branch and the target of
    // an INSERT or UPDATE hold none of them. Only what is written before the
    // cursor counts: a table joined further down is not in scope either.
    const block = maskOutsideLastQueryBlock(textBeforeWord.slice(statementStart));
    const joinedQualifier = joinedQualifierAtEmptyOn(block);
    if (!joinedQualifier) return null;

    // PostgreSQL and MySQL bind JOIN tighter than a comma: in
    // `FROM a, b JOIN c ON` the condition cannot name `a`, and both reject one
    // that does. SQLite and GoogleSQL read the list left to right and accept
    // it, so every other dialect keeps the whole list.
    const fromList =
        dialect === 'postgres' || dialect === 'mysql' ? maskBeforeLastFromComma(block) : block;
    const refs = parseTablesFromQuery(maskNestedSqlBodies(fromList), {
        fromListOnly: true,
        keepUnquotedCase: dialect === 'mysql',
    });
    const physical = Array.from(refs?.entries() ?? []).filter(
        ([, ref]) => !isVirtualTable(ref.name),
    );
    const joined = physical.find(([, ref]) => ref.qualifier === joinedQualifier);
    const earlier = physical.filter((entry) => entry !== joined);
    if (!joined || earlier.length === 0) return null;

    const resolveTable = (ref: ParsedTableRef): TableInfo => {
        // Names that differ only by case can be two tables. For the table of
        // a join the one named exactly as the query was read has been the one
        // meant on every dialect, with the match that ignores case behind it;
        // PostgreSQL and MySQL read the schema that way too (see `NameMatch`).
        const match = nameMatchFor(dialect);
        const candidates = tablesNamed(
            tables,
            ref.name,
            ref.schema,
            match === 'any-case' ? 'exact-first' : match,
            match,
        );
        // An unqualified name can be loaded from several schemas or databases;
        // the query itself resolves it in the default one.
        return (
            candidates.find((t) => !t.schema || t.schema === defaultSchema) ??
            candidates[0] ?? {name: ref.name, schema: ref.schema}
        );
    };

    // When the fetch cap cuts the list, the tables nearest the join stay.
    return [joined, ...earlier.slice(1 - MAX_PARALLEL_FETCHES)].map(([alias, ref]) => ({
        table: resolveTable(ref),
        qualifier: ref.qualifier ?? alias,
    }));
};

let sqlCompletionProvider: {dispose: () => void} | null = null;

export const disposeSqlAutocomplete = (): void => {
    sqlCompletionProvider?.dispose();
    sqlCompletionProvider = null;
};

export const registerSqlAutocomplete = (
    monaco: Monaco,
    connectionId: string | null,
    tables: TableInfo[],
    schema?: string | null,
    driver?: string | PluginManifest | DriverCapabilities | null,
    client?: TypedCommandCaller,
    keywordCase: AutocompleteKeywordCase = 'match',
    driverId?: string | null,
) => {
    // Declared `sql_syntax` keywords and functions join the shared list.
    const keywords = syntaxKeywords(
        SQL_KEYWORDS,
        resolveSqlSyntax(typeof driver === 'object' ? driver : null),
    );
    // How this connection's dialect reads and matches table names.
    const dialect = connectionDialect(driver);
    const nameMatch = nameMatchFor(dialect);
    const keepUnquotedCase = dialect === 'mysql';
    const readUnquoted = (name: string): string => (keepUnquotedCase ? name : name.toLowerCase());
    const parseTables = (sql: string) =>
        keepUnquotedCase
            ? parseTablesFromQuery(sql, {keepUnquotedCase})
            : parseTablesFromQuery(sql);
    const provider = monaco.languages.registerCompletionItemProvider('sql', {
        triggerCharacters: ['.', ' '],
        provideCompletionItems: async (
            model: {
                getWordUntilPosition: (position: {lineNumber: number; column: number}) => {
                    word?: string;
                    startColumn: number;
                    endColumn: number;
                };
                getValueInRange: (range: {
                    startLineNumber: number;
                    startColumn: number;
                    endLineNumber: number;
                    endColumn: number;
                }) => string;
                getValue: () => string;
                getOffsetAt: (position: {lineNumber: number; column: number}) => number;
            },
            position: {lineNumber: number; column: number},
        ) => {
            if (!connectionId || !client) return {suggestions: []};

            const wordUntil = model.getWordUntilPosition(position);
            const typedPrefix = wordUntil.word ?? '';

            const range = {
                startLineNumber: position.lineNumber,
                endLineNumber: position.lineNumber,
                startColumn: wordUntil.startColumn,
                endColumn: wordUntil.endColumn,
            };

            // Get text until cursor position
            const textUntilPosition = model.getValueInRange({
                startLineNumber: position.lineNumber,
                startColumn: 1,
                endLineNumber: position.lineNumber,
                endColumn: position.column,
            });

            // Identifiers are inserted quoted with the dialect's quote only when they
            // need it (`global-conf_modulos` -> `` `global-conf_modulos` `` on MySQL),
            // while label and filter text stay unquoted so `glo` still matches.
            //
            // When the user has already typed an opening quote, Monaco may auto-close
            // it so the cursor sits inside a pair (`"|"`); the user may also have
            // deleted the closing one (`"|`) or typed part of the name (`` `global-co| ``).
            // Inserting a freshly quoted identifier into the word range would then
            // double the opening quote (`""AccountEventLog"`) or leave it dangling. So
            // when the cursor is inside an opened quote, expand the range to swallow it
            // (and the closing quote if present) and emit a fully-quoted identifier —
            // yielding a canonical result for 0, 1 or 2 surrounding quotes alike.
            const quoteChar = getQuoteChar(driver);
            const openQuoteIndex = findOpenIdentifierQuote(textUntilPosition, quoteChar, driver);
            const openQuoteColumn = openQuoteIndex >= 0 ? openQuoteIndex + 1 : null;
            // The text before the identifier being typed, without its opening quote
            // and partial name, so clause analysis and the dot matchers see the same
            // input as for an unquoted name (`FROM ` rather than `FROM \`glo`).
            const textBeforeIdentifier =
                openQuoteIndex >= 0
                    ? textUntilPosition.slice(0, openQuoteIndex)
                    : textUntilPosition;
            const charAt = (column: number): string =>
                column < 1
                    ? ''
                    : model.getValueInRange({
                          startLineNumber: position.lineNumber,
                          startColumn: column,
                          endLineNumber: position.lineNumber,
                          endColumn: column + 1,
                      });
            const closingQuote = quoteChar === '[' ? ']' : quoteChar;
            const buildIdentifierInsert = (
                name: string,
                baseRange: {
                    startLineNumber: number;
                    endLineNumber: number;
                    startColumn: number;
                    endColumn: number;
                },
            ): {
                insertText: string;
                range: {
                    startLineNumber: number;
                    endLineNumber: number;
                    startColumn: number;
                    endColumn: number;
                };
                filterText?: string;
            } => {
                if (openQuoteColumn !== null && openQuoteColumn < baseRange.startColumn) {
                    const swallowsClosing = charAt(baseRange.endColumn) === closingQuote;
                    const insertText = quoteIdentifier(name, driver);
                    return {
                        insertText,
                        // The range now starts at the opening quote, so Monaco filters
                        // items against the leading quote; match it by giving filterText
                        // the same quoted form, otherwise every suggestion gets filtered out.
                        filterText: insertText,
                        range: {
                            ...baseRange,
                            startColumn: openQuoteColumn,
                            endColumn: swallowsClosing
                                ? baseRange.endColumn + 1
                                : baseRange.endColumn,
                        },
                    };
                }
                const insertText = quoteIdentifierIfNeeded(name, driver);
                if (insertText === name) return {insertText, range: baseRange};
                // Monaco's word stops at a hyphen, so after typing `global-co` only `co`
                // is in the word range. Swallow the typed lead-in when it starts the name,
                // otherwise the quoted name lands after it (`global-\`global-conf_modulos\``).
                const leadIn =
                    textUntilPosition.slice(0, baseRange.startColumn - 1).match(/[\w$-]+$/)?.[0] ??
                    '';
                const typed = textUntilPosition.slice(baseRange.startColumn - 1);
                const swallowsLeadIn =
                    leadIn !== '' && name.toLowerCase().startsWith((leadIn + typed).toLowerCase());
                return {
                    insertText,
                    // Filter on the bare name so typing `glo` still matches.
                    filterText: name,
                    range: swallowsLeadIn
                        ? {...baseRange, startColumn: baseRange.startColumn - leadIn.length}
                        : baseRange,
                };
            };

            // Clause-aware context: figure out where the cursor sits so only the
            // relevant suggestion kinds are offered (and nothing inside strings or
            // comments).
            const fullTextUntilPosition = model.getValueInRange({
                startLineNumber: 1,
                startColumn: 1,
                endLineNumber: position.lineNumber,
                endColumn: position.column,
            });
            const sqlContext = analyzeSqlContext(
                fullTextUntilPosition.slice(
                    0,
                    fullTextUntilPosition.length -
                        (textUntilPosition.length - textBeforeIdentifier.length),
                ),
            );
            if (sqlContext.inString || sqlContext.inComment) {
                return {suggestions: []};
            }
            const suggestionKinds = getSuggestionKinds(sqlContext.clause);

            // Get current statement context. When the cursor sits inside a
            // subquery/CTE body, context columns must come from that scope's own
            // FROM list, so the scoped refs are parsed separately. Outer refs stay
            // resolvable through the merged map so correlated references
            // (`WHERE o.user_id = u.id`) keep completing via the dot trigger.
            const currentStatement = getCurrentStatement(model, position);
            const sourceText = model.getValue();
            const cursorOffset = Math.min(sourceText.length, model.getOffsetAt(position));
            const derivedTables = parseDerivedTables(sourceText, cursorOffset);
            const derivedByName = new Map(derivedTables.map((t) => [t.name.toLowerCase(), t]));
            const outerAliases = parseTables(maskNestedSqlBodies(currentStatement));
            let scopedAliases = outerAliases;
            if (sqlContext.statementStart > 0) {
                const fullText = model.getValue();
                const scopeEnd = findStatementScopeEnd(fullText, fullTextUntilPosition.length);
                scopedAliases = parseTables(
                    maskNestedSqlBodies(fullText.slice(sqlContext.statementStart, scopeEnd)),
                );
            }
            const tableAliases =
                scopedAliases === outerAliases
                    ? outerAliases
                    : new Map([...(outerAliases ?? []), ...(scopedAliases ?? [])]);

            // ============================================
            // 1. DOT TRIGGER (table.column, alias.column, or db.table.column)
            // ============================================
            // Try qualified (db.table.) first, then simple (table.)
            const qualifiedDotMatch = textBeforeIdentifier.match(
                /`?([a-zA-Z0-9_]+)`?\.`?([a-zA-Z0-9_]+)`?\.([a-zA-Z0-9_]*)$/,
            );
            // Parse quoted aliases first: the unquoted pattern would otherwise
            // incorrectly extract only the final word of "My CTE".
            const quotedDotMatch = qualifiedDotMatch
                ? null
                : textBeforeIdentifier.match(
                      /(?:"((?:[^"]|"")*)"|`((?:[^`]|``)*)`|\[((?:[^\]]|\]\])*)\])\.([a-zA-Z0-9_]*)$/,
                  );
            const simpleDotMatch =
                qualifiedDotMatch || quotedDotMatch
                    ? null
                    : textBeforeIdentifier.match(
                          /(?:["'`])?([a-zA-Z0-9_]+)(?:["'`])?\.([a-zA-Z0-9_]*)$/,
                      );
            if (qualifiedDotMatch || simpleDotMatch || quotedDotMatch) {
                const quotedAlias = quotedDotMatch
                    ? (quotedDotMatch[1] ?? quotedDotMatch[2] ?? quotedDotMatch[3] ?? '')
                          .replace(/""/g, '"')
                          .replace(/``/g, '`')
                          .replace(/\]\]/g, ']')
                    : '';
                // In a table operand, `namespace.partial` refers to a table rather than
                // a column. Resolve this before the regular table/alias dot path so
                // `FROM Ops.Add` does not request columns for a table named `Ops`. The
                // namespace may itself be quoted (`` `my-db`.glo ``); only the table part
                // is inserted, quoted on its own.
                if ((simpleDotMatch || quotedDotMatch) && suggestionKinds.tables) {
                    const namespace = simpleDotMatch
                        ? readUnquoted(simpleDotMatch[1])
                        : quotedAlias;
                    const partialTable = simpleDotMatch?.[2] ?? quotedDotMatch?.[4] ?? '';
                    const namespaceTables = tablesInNamespace(tables, namespace, nameMatch);

                    if (namespaceTables.length > 0) {
                        const tableRange = {
                            startLineNumber: position.lineNumber,
                            endLineNumber: position.lineNumber,
                            startColumn: position.column - partialTable.length,
                            endColumn: position.column,
                        };
                        return {
                            suggestions: namespaceTables.map((table) => ({
                                label: table.name,
                                kind: monaco.languages.CompletionItemKind.Class,
                                detail: `Table · ${table.schema}`,
                                ...buildIdentifierInsert(table.name, tableRange),
                                sortText: `1_${table.name}`,
                            })),
                        };
                    }
                }

                let dotTables: TableInfo[] = [];
                let partialColumn: string;

                if (qualifiedDotMatch) {
                    const dbName = readUnquoted(qualifiedDotMatch[1]);
                    const tblName = readUnquoted(qualifiedDotMatch[2]);
                    partialColumn = qualifiedDotMatch[3];
                    const found = tablesNamed(tables, tblName, dbName, nameMatch)[0];
                    dotTables = found ? [found] : [{name: tblName, schema: dbName}];
                } else {
                    const typedName = (simpleDotMatch?.[1] ?? quotedAlias).toLowerCase();
                    partialColumn = simpleDotMatch?.[2] ?? quotedDotMatch?.[4] ?? '';
                    // Virtual relations belong to this SQL statement, not the server.
                    // Resolve them before asking get_columns for a physical table.
                    const aliasRef: ParsedTableRef | undefined = tableAliases?.get(typedName);
                    // A FROM alias wins over a same-named CTE (or one in an earlier statement).
                    const virtualTable = aliasRef
                        ? derivedByName.get(aliasRef.name.toLowerCase())
                        : derivedByName.get(typedName);
                    if (virtualTable) {
                        const columnRange = {
                            startLineNumber: position.lineNumber,
                            endLineNumber: position.lineNumber,
                            startColumn: position.column - partialColumn.length,
                            endColumn: position.column,
                        };
                        return {
                            suggestions: virtualTable.columns.map((c) => ({
                                label: c.name,
                                kind: monaco.languages.CompletionItemKind.Field,
                                detail: `${virtualTable.kind} ${virtualTable.name}`,
                                ...buildIdentifierInsert(c.name, columnRange),
                                sortText: `0_${c.name}`,
                            })),
                        };
                    }
                    if (aliasRef) {
                        const found = tablesNamed(
                            tables,
                            aliasRef.name,
                            aliasRef.schema,
                            nameMatch,
                        )[0];
                        dotTables = found
                            ? [found]
                            : [{name: aliasRef.name, schema: aliasRef.schema}];
                    } else {
                        // Unqualified: collect every loaded table with this name across all schemas.
                        // Where the dialect's reading counts, a quoted name is the one written.
                        const tableName =
                            nameMatch === 'any-case'
                                ? typedName
                                : simpleDotMatch
                                  ? readUnquoted(simpleDotMatch[1])
                                  : quotedAlias;
                        const matches = tablesNamed(tables, tableName, undefined, nameMatch);
                        dotTables = matches.length > 0 ? matches : [{name: tableName}];
                    }
                }

                const colArrays = await Promise.all(
                    dotTables.map((t) =>
                        getTableColumns(client, connectionId, t.name, t.schema ?? schema),
                    ),
                );
                const seen = new Set<string>();
                const columns = colArrays
                    .flat()
                    .filter((c) => (seen.has(c.label) ? false : (seen.add(c.label), true)));

                if (columns.length > 0) {
                    const columnRange = {
                        startLineNumber: position.lineNumber,
                        endLineNumber: position.lineNumber,
                        startColumn: position.column - partialColumn.length,
                        endColumn: position.column,
                    };
                    return {
                        suggestions: columns.map((c) => ({
                            label: c.label,
                            kind: monaco.languages.CompletionItemKind.Field,
                            detail: c.detail,
                            ...buildIdentifierInsert(c.label, columnRange),
                            sortText: `0_${c.label}`,
                        })),
                    };
                }

                return {suggestions: []};
            }

            // Right after `JOIN <table> [alias] ON`, before anything of the condition
            // is written, the foreign keys between the joined table and the tables
            // before it become ready conditions (section 6). Their lookups start
            // here so they run alongside the column fetch below; foreign keys are
            // read at no other cursor position. A table under two aliases, and a
            // table another request is already reading, share one lookup.
            const joinOperands =
                sqlContext.clause === 'on' && openQuoteColumn === null
                    ? findJoinOperands(
                          fullTextUntilPosition.slice(
                              0,
                              fullTextUntilPosition.length - typedPrefix.length,
                          ),
                          sqlContext.statementStart,
                          (name) => derivedByName.has(name.toLowerCase()),
                          tables,
                          schema,
                          dialect,
                      )
                    : null;
            const joinRequestedAt = Date.now();
            const joinLookups = (joinOperands ?? []).map(({table}) =>
                lookUpForeignKeys(client, connectionId, table.name, table.schema ?? schema),
            );

            // ============================================
            // 2. CONTEXT-AWARE COLUMN SUGGESTIONS
            // ============================================
            const contextColumnSuggestions: Array<{
                label: string;
                kind: number;
                detail: string;
                insertText: string;
                range: {
                    startLineNumber: number;
                    endLineNumber: number;
                    startColumn: number;
                    endColumn: number;
                };
                sortText: string;
                filterText?: string;
            }> = [];

            // CTEs in the FROM list and derived FROM subqueries are local
            // column sources. Derived FROM subqueries have no physical-table ref
            // after their bodies are masked, so collect them directly.
            if (suggestionKinds.columns) {
                const seenVirtual = new Set<string>();
                for (const virtual of derivedTables) {
                    const referenced =
                        virtual.kind === 'Derived table' ||
                        Array.from(scopedAliases?.values() ?? []).some(
                            (ref) => ref.name.toLowerCase() === virtual.name.toLowerCase(),
                        );
                    if (!referenced) continue;
                    for (const col of virtual.columns) {
                        if (seenVirtual.has(col.name.toLowerCase())) continue;
                        seenVirtual.add(col.name.toLowerCase());
                        contextColumnSuggestions.push({
                            label: col.name,
                            kind: monaco.languages.CompletionItemKind.Field,
                            detail: `${virtual.kind} ${virtual.name}`,
                            ...buildIdentifierInsert(col.name, range),
                            sortText: `0_${col.name}`,
                        });
                    }
                }
            }

            if (suggestionKinds.columns && scopedAliases && scopedAliases.size > 0) {
                // Deduplicate parsed refs by (schema, name) — multiple aliases can point to the same table
                const seenRefs = new Set<string>();
                const uniqueRefs = Array.from(scopedAliases.values()).filter((ref) => {
                    if (derivedByName.has(ref.name.toLowerCase())) return false;
                    const key = `${ref.schema ?? ''}:${ref.name}`;
                    return seenRefs.has(key) ? false : (seenRefs.add(key), true);
                });

                // For qualified refs (schema known) find the exact table; for unqualified refs
                // expand to ALL loaded tables with that name so every selected DB is covered.
                // Two names can resolve to one table (MySQL's `Orders` and `orders`
                // where the server ignores case): it is read once.
                const matchingTables: TableInfo[] = [
                    ...new Set(
                        uniqueRefs.flatMap((ref) => {
                            if (ref.schema) {
                                const found = tablesNamed(
                                    tables,
                                    ref.name,
                                    ref.schema,
                                    nameMatch,
                                )[0];
                                return found ? [found] : [ref as TableInfo];
                            }
                            const found = tablesNamed(tables, ref.name, undefined, nameMatch);
                            return found.length > 0 ? found : [ref as TableInfo];
                        }),
                    ),
                ];

                // The nearest table (the one being joined in ON, the primary FROM table
                // in WHERE, ...) goes first: it wins the label dedupe below for shared
                // column names such as `id`, and it is never dropped by the fetch cap.
                const nearestRef = sqlContext.lastTableRef?.toLowerCase();
                const isNearestTable = (table: TableInfo): boolean =>
                    Boolean(
                        nearestRef &&
                        (table.name.toLowerCase() === nearestRef ||
                            Array.from(scopedAliases.entries()).some(
                                ([alias, ref]) =>
                                    alias.toLowerCase() === nearestRef &&
                                    ref.name.toLowerCase() === table.name.toLowerCase() &&
                                    (!ref.schema ||
                                        !table.schema ||
                                        ref.schema.toLowerCase() === table.schema.toLowerCase()),
                            )),
                    );
                const nearestTables = new Set(matchingTables.filter(isNearestTable));
                matchingTables.sort(
                    (a, b) => Number(nearestTables.has(b)) - Number(nearestTables.has(a)),
                );

                // Limit parallel fetches to prevent memory spikes
                if (matchingTables.length > MAX_PARALLEL_FETCHES) {
                    matchingTables.splice(MAX_PARALLEL_FETCHES);
                }

                const results = await Promise.all(
                    matchingTables.map((t) =>
                        getTableColumns(client, connectionId, t.name, t.schema ?? schema),
                    ),
                );

                const seenColumns = new Set(contextColumnSuggestions.map((col) => col.label));

                matchingTables.forEach((table, idx) => {
                    const columns = results[idx];
                    const isNearest = nearestTables.has(table);
                    const sortPrefix =
                        matchingTables.length > 1 ? (isNearest ? '0_0_' : '0_1_') : '0_';

                    columns.forEach((col) => {
                        if (!seenColumns.has(col.label)) {
                            seenColumns.add(col.label);

                            // Find alias for this table (if any)
                            let aliasHint = '';
                            for (const [alias, ref] of scopedAliases.entries()) {
                                if (
                                    ref.name.toLowerCase() === table.name.toLowerCase() &&
                                    alias !== table.name.toLowerCase()
                                ) {
                                    aliasHint = ` (${alias})`;
                                    break;
                                }
                            }

                            contextColumnSuggestions.push({
                                label: col.label,
                                kind: monaco.languages.CompletionItemKind.Field,
                                detail: `${col.detail} — ${table.name}${aliasHint}`,
                                ...buildIdentifierInsert(col.label, range),
                                sortText: `${sortPrefix}${col.label}`,
                            });
                        }
                    });
                });
            }

            // ============================================
            // 3. KEYWORD SUGGESTIONS
            // ============================================
            // Keywords irrelevant in the current clause are dropped (WHEN outside
            // CASE, ...); likely continuations get a higher rank (`2_0_`) so a
            // short prefix + Enter picks the right one (e.g. "wh" after FROM →
            // WHERE, not WHEN). Inside an opened identifier quote only names fit.
            const colLabels = new Set(contextColumnSuggestions.map((s) => s.label.toUpperCase()));
            const offerKeywords = suggestionKinds.keywords && openQuoteColumn === null;
            const keywordSuggestions = offerKeywords
                ? keywords
                      .filter((kw) => !colLabels.has(kw))
                      .map((kw) => ({kw, relevance: getKeywordRelevance(sqlContext.clause, kw)}))
                      .filter(({relevance}) => relevance !== 'hidden')
                      .map(({kw, relevance}) => {
                          // Only the displayed/inserted text is re-cased; filtering,
                          // relevance and sortText keep using the canonical uppercase kw.
                          const text = applyKeywordCase(kw, keywordCase, typedPrefix);
                          return {
                              label: text,
                              kind: monaco.languages.CompletionItemKind.Keyword,
                              insertText: text,
                              range,
                              sortText: relevance === 'high' ? `2_0_${kw}` : `2_1_${kw}`,
                          };
                      })
                : [];

            // ============================================
            // 4. TABLE SUGGESTIONS
            // ============================================
            const tableSuggestions = suggestionKinds.tables
                ? tables.map((t) => ({
                      label: t.name,
                      kind: monaco.languages.CompletionItemKind.Class,
                      detail: 'Table',
                      ...buildIdentifierInsert(t.name, range),
                      sortText: `1_${t.name}`,
                  }))
                : [];

            // ============================================
            // 5. SNIPPET SUGGESTIONS
            // ============================================
            // Offer reusable SQL snippets when keywords are allowed, cursor is not
            // inside an opened quote or string/comment, and a prefix has been typed.
            const hasDotMatch = Boolean(qualifiedDotMatch || simpleDotMatch || quotedDotMatch);
            const currentDialect = normalizeDriverToDialect(driver);
            const offerSnippets =
                suggestionKinds.keywords &&
                openQuoteColumn === null &&
                !hasDotMatch &&
                !sqlContext.inString &&
                !sqlContext.inComment &&
                !isOffsetInCommentOrString(sourceText, cursorOffset, currentDialect) &&
                typedPrefix.length > 0;
            const snippets: SqlSnippet[] = offerSnippets ? loadSqlSnippets() : [];
            const snippetSuggestions = snippets
                .filter(
                    (s) =>
                        s.prefix.toLowerCase().startsWith(typedPrefix.toLowerCase()) &&
                        isSnippetDialectCompatible(s.dialect, currentDialect, driverId),
                )
                .map((s) => ({
                    label: s.prefix,
                    kind: monaco.languages.CompletionItemKind?.Snippet ?? 28,
                    detail: s.name ? `${s.name} (Snippet)` : 'SQL Snippet',
                    documentation: s.description || s.body,
                    insertText: s.body,
                    insertTextRules:
                        monaco.languages.CompletionItemInsertTextRule?.InsertAsSnippet ?? 4,
                    range,
                    sortText: `0_0_${s.prefix}`,
                }));

            // ============================================
            // 6. JOIN CONDITION SUGGESTIONS
            // ============================================
            // One item per foreign key, e.g. `c.id = o.customer_id`. The key behind
            // an item goes in its documentation, not its detail: a detail is drawn
            // beside the focused row and would cut the condition.
            //
            // The list does not wait for a slow driver. A lookup that has not
            // answered within `FOREIGN_KEY_WAIT_MS` gives no keys this time and
            // keeps running; the result is then marked incomplete, so Monaco asks
            // again on the next keystroke and finds what has arrived since.
            let joinConditions: JoinCondition[] = [];
            let joinMetadataIsLate = false;
            if (joinOperands) {
                const foreignKeys = await Promise.all(
                    joinLookups.map((lookup) => withinWait(lookup.rows, lookup.startedAt)),
                );
                const [joined, ...earlier] = joinOperands.map(
                    ({table, qualifier}, index): JoinTable => ({
                        name: table.name,
                        schema: table.schema ?? schema,
                        qualifier,
                        foreignKeys: foreignKeys[index] ?? [],
                        primaryKey: [],
                    }),
                );
                // A primary key is needed only by a key that names no referenced
                // column. It comes from the column cache when the fetch above read
                // the table, otherwise from one `get_columns` call. Those calls
                // sit outside `MAX_PARALLEL_FETCHES`: the column list reads the
                // first tables of the statement and the join uses the last ones,
                // so a strict cap would drop the condition of a `REFERENCES t` key
                // to the table just before the joined one. At most four more.
                const keyed = primaryKeyTargets(joined, earlier, tables, driver);
                const keyColumns = await Promise.all(
                    keyed.map((table) =>
                        withinWait(
                            getTableColumns(client, connectionId, table.name, table.schema),
                            joinRequestedAt,
                        ),
                    ),
                );
                keyed.forEach((table, index) => {
                    table.primaryKey = (keyColumns[index] ?? [])
                        .filter((c) => c.isPk)
                        .map((c) => c.label);
                });
                joinMetadataIsLate = foreignKeys.includes(null) || keyColumns.includes(null);
                joinConditions = buildJoinConditions(joined, earlier, driver, tables);
            }
            const joinConditionSuggestions = joinConditions.map(({condition, detail}, index) => ({
                label: condition,
                kind: monaco.languages.CompletionItemKind?.Reference ?? 21,
                documentation: detail,
                insertText: condition,
                range,
                // `00_` sorts ahead of every other item (`0_` columns, `1_` tables,
                // `2_` keywords); the index keeps the conditions in the order built.
                sortText: `00_${String(index).padStart(2, '0')}`,
            }));

            return {
                suggestions: [
                    ...joinConditionSuggestions,
                    ...snippetSuggestions,
                    ...contextColumnSuggestions,
                    ...tableSuggestions,
                    ...keywordSuggestions,
                ],
                // See needsKeywordCaseRetrigger: re-query on the first typed letter.
                // A join condition still being looked up is asked for again too.
                ...(joinMetadataIsLate ||
                (keywordSuggestions.length > 0 &&
                    needsKeywordCaseRetrigger(keywordCase, typedPrefix))
                    ? {incomplete: true}
                    : {}),
            };
        },
    });

    sqlCompletionProvider?.dispose();
    sqlCompletionProvider = provider;
    return provider;
};
