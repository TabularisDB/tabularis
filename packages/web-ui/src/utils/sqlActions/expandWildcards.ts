import type {DriverCapabilities, PluginManifest} from '@/types/plugins';
import type {RelationRequest} from '@/utils/sqlDiagnostics';
import {
    foldIdentifier,
    formatIdentifierForSql,
    resolveIdentifierDriver,
    resolveSqlDialectKind,
    type SqlFormatContext,
} from '@/utils/sqlFormatStyles';
import type {DialectInput, QuoteRule} from '@/utils/sqlSplitter';
import type {SqlSyntax} from '@/utils/sqlSyntax';
import {createLocalTableChecker, readCteList, type LocalTableChecker} from './scriptTables';
import {applyTextEdits, isWithinRange, type SqlTextEdit, type TextRange} from './textEdits';
import {
    findClosingParen,
    isSymbol,
    isWord,
    tokenizeScript,
    tokenName,
    type SqlToken,
    type TokenizedScript,
} from './tokens';

/** A table in a `FROM` clause, or a derived table / table function (`table` unset). */
interface WildcardSource {
    table?: RelationRequest;
    /** The alias, or the table name, as written; qualifies expanded columns. */
    qualifier: SqlToken | null;
    /** `qualifier` without quotes, compared case-insensitively. */
    name: string | null;
}

/** A `*` or `q.*` item of one select list. */
interface WildcardItem {
    start: number;
    end: number;
    qualifier: SqlToken | null;
}

interface WildcardSelect {
    items: WildcardItem[];
    sources: WildcardSource[];
    /** The `FROM` clause held a construct that was not understood, or `NATURAL`/`USING`. */
    partial: boolean;
    /** The select is an `EXISTS (...)` test, where `*` reads no column. */
    inExists: boolean;
}

/** How a dialect reads names: its quote rules, and the stored name of a table-name token. */
interface NameRules {
    rules: readonly QuoteRule[];
    fold: (token: SqlToken) => string;
}

interface ExpandOptions {
    /** Only rewrite items inside this range of `sql`. */
    range?: TextRange;
    /** `sql` already split into statements, when the caller cuts them differently. */
    script?: TokenizedScript;
}

// Words before the first select item that are not part of it.
const SELECT_MODIFIERS = new Set([
    'ALL',
    'DISTINCT',
    'DISTINCTROW',
    'HIGH_PRIORITY',
    'STRAIGHT_JOIN',
    'SQL_SMALL_RESULT',
    'SQL_BIG_RESULT',
    'SQL_BUFFER_RESULT',
    'SQL_NO_CACHE',
    'SQL_CALC_FOUND_ROWS',
]);

// Clauses that end a select list or a `FROM` clause at the same depth.
const CLAUSE_END_WORDS = new Set([
    'WHERE',
    'GROUP',
    'HAVING',
    'WINDOW',
    'ORDER',
    'LIMIT',
    'OFFSET',
    'FETCH',
    'UNION',
    'INTERSECT',
    'EXCEPT',
    'MINUS',
    'RETURNING',
    'INTO',
    'QUALIFY',
    'PREWHERE',
    'START',
    'CONNECT',
    'LOCK',
]);

// Words after `FOR` that start a locking or output clause, which ends the query.
const FOR_CLAUSE_WORDS = new Set(['UPDATE', 'SHARE', 'NO', 'KEY', 'READ', 'XML', 'JSON', 'BROWSE']);

const JOIN_WORDS = new Set([
    'JOIN',
    'INNER',
    'LEFT',
    'RIGHT',
    'FULL',
    'CROSS',
    'NATURAL',
    'OUTER',
    'STRAIGHT_JOIN',
    'APPLY',
]);

// Words after a table that are never its alias.
const NON_ALIAS_WORDS = new Set([
    ...CLAUSE_END_WORDS,
    ...JOIN_WORDS,
    'FOR',
    'FINAL',
    'SAMPLE',
    'ON',
    'USING',
    'LATERAL',
    'USE',
    'FORCE',
    'IGNORE',
    'WITH',
    'TABLESAMPLE',
    'PARTITION',
    'PIVOT',
    'UNPIVOT',
    'SET',
    // SQLite `NOT INDEXED`.
    'NOT',
]);

function isName(token: SqlToken | undefined): token is SqlToken {
    return token?.kind === 'ident' || token?.kind === 'word';
}

/** A `JOIN` word, not the `LEFT(...)` / `RIGHT(...)` functions; `JOIN (subquery)` is one. */
function isJoinWord(tokens: readonly SqlToken[], idx: number): boolean {
    const token = tokens[idx];
    if (!isWord(token) || !JOIN_WORDS.has(token.upper)) return false;
    return !isWord(token, 'LEFT', 'RIGHT') || !isSymbol(tokens[idx + 1], '(');
}

/** `FOR UPDATE`, `FOR XML …` and the like; not a table hint such as `FOR SYSTEM_TIME`. */
function isForClause(tokens: readonly SqlToken[], idx: number): boolean {
    const next = tokens[idx + 1];
    return isWord(tokens[idx], 'FOR') && isWord(next) && FOR_CLAUSE_WORDS.has(next.upper);
}

function endsClause(tokens: readonly SqlToken[], idx: number, depth: number): boolean {
    const token = tokens[idx];
    if (token.depth < depth) return true;
    if (token.depth > depth) return false;
    if (isSymbol(token, ';') || isForClause(tokens, idx)) return true;
    return isWord(token) && CLAUSE_END_WORDS.has(token.upper);
}

/**
 * A clause word followed by `,` or a join is an alias (`users prewhere JOIN …`):
 * the tables after it are not read.
 */
function endsAtAlias(tokens: readonly SqlToken[], k: number, depth: number): boolean {
    const token = tokens[k];
    if (token?.depth !== depth || !isWord(token)) return false;
    return isSymbol(tokens[k + 1], ',') || isJoinWord(tokens, k + 1);
}

/** Index of the `FROM` that closes the select list starting after `selectIdx`, or -1. */
function findFromIndex(tokens: readonly SqlToken[], selectIdx: number): number {
    const depth = tokens[selectIdx].depth;
    for (let k = selectIdx + 1; k < tokens.length; k += 1) {
        const token = tokens[k];
        if (token.depth === depth && isWord(token, 'FROM')) return k;
        if (endsClause(tokens, k, depth)) return -1;
    }
    return -1;
}

/** Index after a T-SQL `TOP n` / `TOP (n)` `[PERCENT] [WITH TIES]` at `k`, or `k`. */
function skipTop(item: readonly SqlToken[], k: number): number {
    // `top.*` names a table or alias called `top`.
    if (!isWord(item[k], 'TOP') || isSymbol(item[k + 1], '.')) return k;
    let next = isSymbol(item[k + 1], '(') ? findClosingParen(item, k + 1) + 1 : k + 2;
    if (isWord(item[next], 'PERCENT')) next += 1;
    if (isWord(item[next], 'WITH') && isWord(item[next + 1], 'TIES')) next += 2;
    return next;
}

/**
 * Recognizes `*` and `q.*` items, skipping `DISTINCT`-like words and `TOP`
 * before the first item. A `q.*` with a comment inside is skipped, so the edit keeps it.
 */
function toWildcardItem(
    sql: string,
    item: readonly SqlToken[],
    first: boolean,
): WildcardItem | null {
    let from = 0;
    while (first && from < item.length) {
        const next = SELECT_MODIFIERS.has(item[from].upper) ? from + 1 : skipTop(item, from);
        if (next === from) break;
        from = next;
    }
    const rest = item.slice(from);
    const star = rest[rest.length - 1];
    if (!isSymbol(star, '*')) return null;
    if (rest.length === 1) return {start: star.start, end: star.end, qualifier: null};
    if (rest.length === 3 && isName(rest[0]) && isSymbol(rest[1], '.')) {
        if (!/^\s*\.\s*$/.test(sql.slice(rest[0].end, star.start))) return null;
        return {start: rest[0].start, end: star.end, qualifier: rest[0]};
    }
    return null;
}

function findWildcardItems(
    sql: string,
    tokens: readonly SqlToken[],
    selectIdx: number,
    fromIdx: number,
) {
    const depth = tokens[selectIdx].depth;
    const groups: SqlToken[][] = [[]];
    for (let k = selectIdx + 1; k < fromIdx; k += 1) {
        if (tokens[k].depth === depth && isSymbol(tokens[k], ',')) groups.push([]);
        else groups[groups.length - 1].push(tokens[k]);
    }
    return groups.flatMap((group, idx) => toWildcardItem(sql, group, idx === 0) ?? []);
}

/** A word after a table that is a keyword there, such as SQLite `INDEXED BY`. */
function isSourceKeyword(tokens: readonly SqlToken[], k: number): boolean {
    const token = tokens[k];
    if (token.kind !== 'word') return false;
    return (
        NON_ALIAS_WORDS.has(token.upper) ||
        (isWord(token, 'INDEXED') && isWord(tokens[k + 1], 'BY'))
    );
}

/** Reads an optional `[AS] alias` at `k`; returns the alias token and the next index. */
function readAlias(tokens: readonly SqlToken[], k: number): [SqlToken | null, number] {
    const hasAs = isWord(tokens[k], 'AS');
    const candidate = tokens[hasAs ? k + 1 : k];
    if (!isName(candidate)) return [null, k];
    if (!hasAs && isSourceKeyword(tokens, k)) return [null, k];
    return [candidate, hasAs ? k + 2 : k + 1];
}

/** Parses one `FROM` item at `k`; returns it with the index after it, or null when unknown. */
function readSource(
    tokens: readonly SqlToken[],
    k: number,
    {rules, fold}: NameRules,
): [WildcardSource, number] | null {
    let idx = k;
    while (isWord(tokens[idx], 'LATERAL', 'ONLY')) idx += 1;
    let table: RelationRequest | undefined;
    let tableToken: SqlToken | null = null;
    if (isSymbol(tokens[idx], '(')) {
        idx = findClosingParen(tokens, idx) + 1;
    } else if (isName(tokens[idx])) {
        const parts = [tokens[idx]];
        idx += 1;
        while (isSymbol(tokens[idx], '.') && isName(tokens[idx + 1])) {
            parts.push(tokens[idx + 1]);
            idx += 2;
        }
        tableToken = parts[parts.length - 1];
        const schema = parts.length === 2 ? fold(parts[0]) : undefined;
        // `db.schema.table` names another database, whose columns are not loaded.
        table =
            parts.length > 2 ? undefined : {name: fold(tableToken), ...(schema ? {schema} : {})};
        // A table function such as `generate_series(1, 3)` has no known columns.
        if (isSymbol(tokens[idx], '(')) {
            table = undefined;
            idx = findClosingParen(tokens, idx) + 1;
        }
    } else {
        return null;
    }
    const [alias, next] = readAlias(tokens, idx);
    // A column alias list renames the columns: treat the source as unknown.
    if (isSymbol(tokens[next], '(') && alias) {
        table = undefined;
    }
    const qualifier = alias ?? tableToken;
    return [
        {table, qualifier, name: qualifier ? tokenName(qualifier, rules) : null},
        isSymbol(tokens[next], '(') && alias ? findClosingParen(tokens, next) + 1 : next,
    ];
}

/** Parses the `FROM` clause after `fromIdx`: its sources and whether it was fully understood. */
function readFromClause(
    tokens: readonly SqlToken[],
    fromIdx: number,
    names: NameRules,
): Pick<WildcardSelect, 'sources' | 'partial'> {
    const depth = tokens[fromIdx].depth;
    const sources: WildcardSource[] = [];
    let partial = false;
    let sawFinal = false;
    let k = fromIdx + 1;
    while (k < tokens.length && !endsClause(tokens, k, depth)) {
        const read = readSource(tokens, k, names);
        if (!read) return {sources, partial: true};
        sources.push(read[0]);
        k = read[1];
        // Skip join conditions and hints up to the next `,` or `JOIN`.
        while (k < tokens.length && !endsClause(tokens, k, depth)) {
            const token = tokens[k];
            // `USE INDEX FOR JOIN (…)`, `FOR SYSTEM_TIME`, `SAMPLE` hints can hide a later join.
            if (token.depth === depth && isWord(token, 'FOR', 'SAMPLE')) partial = true;
            // `FINAL` is a ClickHouse modifier, or an alias elsewhere.
            if (token.depth === depth && isWord(token, 'FINAL')) sawFinal = true;
            if (token.depth === depth && isSymbol(token, ',')) {
                k += 1;
                break;
            }
            if (token.depth === depth && isJoinWord(tokens, k)) {
                while (isJoinWord(tokens, k)) {
                    const word = tokens[k].upper;
                    if (word === 'NATURAL') partial = true;
                    k += 1;
                    if (word === 'JOIN' || word === 'STRAIGHT_JOIN' || word === 'APPLY') break;
                }
                break;
            }
            // `USING (...)` merges columns, so a bare `*` no longer lists each table's columns.
            if (token.depth === depth && isWord(token, 'USING')) partial = true;
            // `PIVOT` / `UNPIVOT` replace the source's columns with their own.
            if (token.depth === depth && isWord(token, 'PIVOT', 'UNPIVOT')) partial = true;
            k += 1;
        }
    }
    // Either reading of `FINAL` is safe while no qualifier is written.
    const unsure = (sawFinal && sources.length > 1) || endsAtAlias(tokens, k, depth);
    return {sources, partial: partial || unsure};
}

/** Indexes of the main `SELECT` of each `EXISTS (...)`, after a leading `WITH` list. */
function findExistsSelects(tokens: readonly SqlToken[]): Set<number> {
    const found = new Set<number>();
    tokens.forEach((token, idx) => {
        if (!isWord(token, 'EXISTS') || !isSymbol(tokens[idx + 1], '(')) return;
        const first = idx + 2;
        found.add(isWord(tokens[first], 'WITH') ? readCteList(tokens, first).end : first);
    });
    return found;
}

/** Every `SELECT` of one statement that has `*` items, with its `FROM` sources. */
function findWildcardSelects(
    sql: string,
    tokens: readonly SqlToken[],
    names: NameRules,
): WildcardSelect[] {
    const existsSelects = findExistsSelects(tokens);
    const selects: WildcardSelect[] = [];
    tokens.forEach((token, idx) => {
        if (!isWord(token, 'SELECT')) return;
        const fromIdx = findFromIndex(tokens, idx);
        if (fromIdx === -1) return;
        const items = findWildcardItems(sql, tokens, idx, fromIdx);
        if (items.length === 0) return;
        const inExists = existsSelects.has(idx);
        selects.push({items, inExists, ...readFromClause(tokens, fromIdx, names)});
    });
    return selects;
}

interface ScanResult {
    selects: WildcardSelect[];
    rules: QuoteRule[];
    isLocalTable: LocalTableChecker;
}

/** What expanding one item needs besides the item itself. */
interface ExpandEnv {
    scan: ScanResult;
    tableColumns: Record<string, string[]>;
    idDriver: string | PluginManifest | DriverCapabilities;
}

/** Statements whose selects are read; the others still define CTEs and tables. */
type StatementFilter = (tokens: readonly SqlToken[]) => boolean;

function scanWildcards(
    sql: string,
    dialect: DialectInput | SqlSyntax | undefined,
    context: SqlFormatContext | undefined,
    script = tokenizeScript(sql, dialect, context?.capabilities),
    readStatement: StatementFilter = () => true,
): ScanResult {
    const {rules, statements} = script;
    // Table names are folded as the database stores them (#2044), so `Users` in
    // PostgreSQL is looked up as `users` and `"Users"` as written.
    const dialectKind = resolveSqlDialectKind(resolveIdentifierDriver(context, dialect));
    const names: NameRules = {
        rules,
        fold: (token) =>
            foldIdentifier(tokenName(token, rules), token.kind === 'ident', dialectKind),
    };
    const isLocalTable = createLocalTableChecker(statements, rules, context?.excludedCtes);
    const selects = statements.flatMap(({tokens}) =>
        readStatement(tokens) ? findWildcardSelects(sql, tokens, names) : [],
    );
    return {selects, rules, isLocalTable};
}

/** The metadata key of a table: `name`, or `schema.name` when it is qualified. */
export function wildcardTableKey(table: RelationRequest): string {
    return table.schema ? `${table.schema}.${table.name}` : table.name;
}

/**
 * The loaded columns of `table`, by exact own key. The key holds the folded
 * name, so in PostgreSQL `"Users"` is not `users`.
 */
function findLoadedColumns(
    table: RelationRequest,
    tableColumns: Record<string, string[]>,
): string[] | undefined {
    const key = wildcardTableKey(table);
    const columns = Object.hasOwn(tableColumns, key) ? tableColumns[key] : undefined;
    return columns?.length ? columns : undefined;
}

/** A source that names a table the database stores. */
type DatabaseSource = WildcardSource & {table: RelationRequest; qualifier: SqlToken};

/** A table the database stores: not a CTE, derived table, table function or script table. */
function isDatabaseTable(source: WildcardSource, scan: ScanResult): source is DatabaseSource {
    const {table, qualifier} = source;
    return Boolean(table && qualifier && !scan.isLocalTable(table, qualifier.start));
}

/** The sources a `q.*` item can name, compared case-insensitively. */
function sourcesNamed(qualifier: SqlToken, select: WildcardSelect, rules: readonly QuoteRule[]) {
    const wanted = tokenName(qualifier, rules).toLowerCase();
    return select.sources.filter((source) => source.name?.toLowerCase() === wanted);
}

/** Quoted column names, each prefixed with `qualifier.` when one is given. */
function formatColumns(
    columns: readonly string[],
    env: ExpandEnv,
    qualifier: string | null,
): string[] | null {
    const formatted = columns.map((column) => formatIdentifierForSql(column, env.idDriver));
    if (formatted.some((column) => column === null)) return null;
    return formatted.map((column) => (qualifier ? `${qualifier}.${column}` : `${column}`));
}

/** Qualifier text for expanded columns: a quoted name is re-quoted only if it needs it. */
function qualifierText(token: SqlToken, env: ExpandEnv): string | null {
    if (token.kind !== 'ident') return token.text;
    return formatIdentifierForSql(tokenName(token, env.scan.rules), env.idDriver);
}

/** Two sources with one qualifier (`a.users JOIN b.users`) would make `users.id` ambiguous. */
function hasSharedQualifier(sources: readonly WildcardSource[]): boolean {
    const names = sources.map((source) => source.name?.toLowerCase());
    return new Set(names).size < names.length;
}

/**
 * The database tables `item` expands to, or null when Expand SELECT * leaves it
 * alone whatever columns load: a bare `*` needs every source to be a table, `q.*` one source.
 */
function expandableSources(
    item: WildcardItem,
    select: WildcardSelect,
    scan: ScanResult,
): DatabaseSource[] | null {
    const sources = item.qualifier
        ? sourcesNamed(item.qualifier, select, scan.rules)
        : select.sources;
    if (item.qualifier ? sources.length !== 1 : select.partial || hasSharedQualifier(sources))
        return null;
    const tables = sources.filter((source) => isDatabaseTable(source, scan));
    return tables.length > 0 && tables.length === sources.length ? tables : null;
}

/**
 * The column list that replaces `item`: `q.*` keeps its qualifier, and a bare
 * `*` over several tables is qualified per table.
 */
function expandItem(item: WildcardItem, select: WildcardSelect, env: ExpandEnv): string | null {
    const sources = expandableSources(item, select, env.scan);
    if (!sources) return null;
    const parts: string[] = [];
    for (const source of sources) {
        const columns = findLoadedColumns(source.table, env.tableColumns);
        const qualifier = item.qualifier ?? (sources.length > 1 ? source.qualifier : null);
        const prefix = qualifier ? qualifierText(qualifier, env) : null;
        if (!columns || (qualifier && !prefix)) return null;
        const formatted = formatColumns(columns, env, prefix);
        if (!formatted) return null;
        parts.push(...formatted);
    }
    return parts.join(', ');
}

/**
 * Edits that replace `SELECT *` and `SELECT t.*` with column lists from
 * `context.tableColumns`. A bare `*` over several tables is qualified per table.
 * Items whose tables have no metadata, CTEs, tables the script creates, derived
 * tables and text inside strings or comments are left unchanged.
 */
export function findWildcardEdits(
    sql: string,
    context: SqlFormatContext | undefined,
    dialect?: DialectInput | SqlSyntax,
    options: ExpandOptions = {},
): SqlTextEdit[] {
    if (!context?.tableColumns || !sql.trim()) return [];
    const env: ExpandEnv = {
        scan: scanWildcards(sql, dialect, context, options.script),
        tableColumns: context.tableColumns,
        idDriver: resolveIdentifierDriver(context, dialect),
    };
    return env.scan.selects.flatMap((select) =>
        select.items
            .filter((item) => !options.range || isWithinRange(item, options.range))
            .flatMap((item) => {
                const text = expandItem(item, select, env);
                return text === null ? [] : [{start: item.start, end: item.end, text}];
            }),
    );
}

/** `findWildcardEdits` applied to `sql`. */
export function expandWildcards(
    sql: string,
    context?: SqlFormatContext,
    dialect?: DialectInput | SqlSyntax,
    options?: ExpandOptions,
): string {
    return applyTextEdits(sql, findWildcardEdits(sql, context, dialect, options));
}

/**
 * Tables whose columns `findWildcardEdits` needs for the `*` items in `range`
 * (the whole text when omitted). CTEs and tables the script creates are left out.
 * `script` is `sql` already split into statements, as in `ExpandOptions`.
 */
export function findWildcardTables(
    sql: string,
    dialect?: DialectInput | SqlSyntax,
    capabilities?: SqlFormatContext['capabilities'],
    range?: TextRange,
    script?: TokenizedScript,
): RelationRequest[] {
    if (!sql.trim()) return [];
    const scan = scanWildcards(sql, dialect, {capabilities}, script);
    const tables = new Map<string, RelationRequest>();
    for (const select of scan.selects) {
        for (const item of select.items) {
            if (range && !isWithinRange(item, range)) continue;
            for (const {table} of expandableSources(item, select, scan) ?? []) {
                tables.set(wildcardTableKey(table), table);
            }
        }
    }
    return [...tables.values()];
}

/**
 * `*` and `q.*` items that Expand SELECT * can rewrite, in the statements
 * `readStatement` accepts. Items over CTEs, derived tables, tables the script
 * creates and `EXISTS (...)` tests are left out: their columns are listed
 * elsewhere or not read.
 */
export function findTableWildcards(
    sql: string,
    dialect: DialectInput | SqlSyntax | undefined,
    script: TokenizedScript,
    readStatement?: StatementFilter,
): TextRange[] {
    const scan = scanWildcards(sql, dialect, undefined, script, readStatement);
    return scan.selects
        .filter((select) => !select.inExists)
        .flatMap((select) =>
            select.items.filter((item) => expandableSources(item, select, scan) !== null),
        )
        .map(({start, end}) => ({start, end}));
}
