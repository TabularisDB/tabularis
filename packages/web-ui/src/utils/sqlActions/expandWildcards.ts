import type {DriverCapabilities, PluginManifest} from '@/types/plugins';
import type {RelationRequest} from '@/utils/sqlDiagnostics';
import {
    formatIdentifierForSql,
    resolveIdentifierDriver,
    type SqlFormatContext,
} from '@/utils/sqlFormatStyles';
import type {DialectInput, QuoteRule} from '@/utils/sqlSplitter';
import type {SqlSyntax} from '@/utils/sqlSyntax';
import {
    findFromIndex,
    isName,
    readFromClause,
    type FromClause,
    type FromSource,
    type NameRules,
} from './fromClause';
import {readCteList, type LocalTableChecker} from './scriptTables';
import {formatQualifier, scanSqlStatements, SELECT_MODIFIERS, skipTop} from './selectScopes';
import {
    findLoadedColumns,
    findSourceTables,
    isDatabaseTable,
    type DatabaseSource,
} from './tableColumns';
import {applyTextEdits, isWithinRange, type SqlTextEdit, type TextRange} from './textEdits';
import {isSymbol, isWord, tokenName, type SqlToken, type TokenizedScript} from './tokens';

/** A `*` or `q.*` item of one select list. */
interface WildcardItem {
    start: number;
    end: number;
    qualifier: SqlToken | null;
}

interface WildcardSelect extends FromClause {
    items: WildcardItem[];
    /** The select is an `EXISTS (...)` test, where `*` reads no column. */
    inExists: boolean;
}

interface ExpandOptions {
    /** Only rewrite items inside this range of `sql`. */
    range?: TextRange;
    /** `sql` already split into statements, when the caller cuts them differently. */
    script?: TokenizedScript;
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
    // `TOP n` is skipped in every dialect: `top 5 *` is no valid item outside T-SQL.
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
    script?: TokenizedScript,
    readStatement: StatementFilter = () => true,
): ScanResult {
    const scan = scanSqlStatements(sql, dialect, context, script);
    const selects = scan.statements.flatMap(({tokens}) =>
        readStatement(tokens) ? findWildcardSelects(sql, tokens, scan.names) : [],
    );
    return {selects, rules: scan.rules, isLocalTable: scan.isLocalTable};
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
    return formatQualifier(token, env.scan.rules, env.idDriver);
}

/** Two sources with one qualifier (`a.users JOIN b.users`) would make `users.id` ambiguous. */
function hasSharedQualifier(sources: readonly FromSource[]): boolean {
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
    const tables = sources.filter((source) => isDatabaseTable(source, scan.isLocalTable));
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
    const sources = scan.selects.flatMap((select) =>
        select.items
            .filter((item) => !range || isWithinRange(item, range))
            .flatMap((item) => expandableSources(item, select, scan) ?? []),
    );
    return findSourceTables(sources, scan.isLocalTable);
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
