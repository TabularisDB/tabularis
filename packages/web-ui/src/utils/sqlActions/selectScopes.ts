import type {DriverCapabilities, PluginManifest} from '@/types/plugins';
import {NON_REFERENCE_WORDS, OPERAND_END_WORDS} from '@/utils/sqlDiagnostics';
import {
    foldIdentifier,
    formatIdentifierForSql,
    normalizeScanDialect,
    resolveIdentifierDriver,
    resolveSqlDialectKind,
    type SqlDialectKind,
    type SqlFormatContext,
} from '@/utils/sqlFormatStyles';
import type {Dialect, DialectInput, QuoteRule} from '@/utils/sqlSplitter';
import type {SqlSyntax} from '@/utils/sqlSyntax';
import {
    CLAUSE_END_WORDS,
    findFromIndex,
    isDistinctFromOperator,
    isJoinWord,
    isName,
    readFromClause,
    type FromClause,
    type NameRules,
} from './fromClause';
import {createLocalTableChecker, type LocalTableChecker} from './scriptTables';
import {
    findClosingParen,
    isSymbol,
    isWord,
    tokenizeScript,
    tokenName,
    type SqlToken,
    type TokenizedStatement,
} from './tokens';

/** One item of a select list. */
export interface SelectItem {
    /** The item without its alias. */
    body: SqlToken[];
    /** The alias: a name, or a string such as MySQL's `AS 'total'`. */
    alias: SqlToken | null;
    /** The alias is written with `AS`. */
    explicit: boolean;
}

/** One `SELECT` query block of a statement, with its `FROM` sources. */
export interface SelectScope extends FromClause {
    /** Token index of the `SELECT`. */
    select: number;
    /** Token index of its `FROM`, or -1. */
    from: number;
    /** Token index one past the block (a set operator, `;` or the enclosing `)`). */
    end: number;
    depth: number;
    /** The select list. */
    items: SelectItem[];
    /** Output aliases of the select list (`expr AS name`, `expr name`, `expr 'name'`). */
    outputAliases: SqlToken[];
}

/** Where a token sits in its query block. */
export type ScopeRegion =
    'list' | 'source' | 'condition' | 'where' | 'group' | 'having' | 'order' | 'qualify' | 'other';

export interface SqlScan {
    rules: QuoteRule[];
    /** `rules`, and table names folded as the database stores them (#2044). */
    names: NameRules;
    /** How the dialect folds and compares names (#2044). */
    dialectKind: SqlDialectKind;
    isLocalTable: LocalTableChecker;
    statements: TokenizedStatement[];
}

// Words before the first select item that are not part of it.
export const SELECT_MODIFIERS = new Set([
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

// Set operators, and a `SELECT` that starts the next statement of a script without `;`.
const SCOPE_END_WORDS = new Set(['UNION', 'INTERSECT', 'EXCEPT', 'MINUS', 'SELECT']);

const CLAUSE_REGIONS: Record<string, ScopeRegion> = {
    FROM: 'source',
    WHERE: 'where',
    GROUP: 'group',
    HAVING: 'having',
    ORDER: 'order',
    QUALIFY: 'qualify',
};

/** The dialect preset in force: the driver's `sql_dialect`, the syntax preset, or `generic`. */
export function dialectName(
    dialect: DialectInput | SqlSyntax | undefined,
    capabilities?: SqlFormatContext['capabilities'],
): Dialect {
    if (capabilities && typeof capabilities === 'object') {
        const caps = 'capabilities' in capabilities ? capabilities.capabilities : capabilities;
        if (caps.sql_dialect) return caps.sql_dialect;
    }
    const norm = normalizeScanDialect(dialect);
    if (typeof norm === 'string') return norm as Dialect;
    return norm?.dialect ?? 'generic';
}

/**
 * Tokenizes every statement of `sql` with the dialect's (or plugin's) quote
 * rules, unless `script` already holds them.
 */
export function scanSqlStatements(
    sql: string,
    dialect: DialectInput | SqlSyntax | undefined,
    context: Pick<SqlFormatContext, 'capabilities' | 'excludedCtes'> | undefined,
    script = tokenizeScript(sql, dialect, context?.capabilities),
): SqlScan {
    const {rules, statements} = script;
    // In PostgreSQL `Users` is the table users and `"Users"` stays as written.
    const dialectKind = resolveSqlDialectKind(resolveIdentifierDriver(context, dialect));
    const names: NameRules = {
        rules,
        fold: (token) =>
            foldIdentifier(tokenName(token, rules), token.kind === 'ident', dialectKind),
    };
    const isLocalTable = createLocalTableChecker(statements, rules, context?.excludedCtes);
    return {rules, names, dialectKind, isLocalTable, statements};
}

/** A T-SQL `TOP` clause at `k`: `TOP` then a number, `(` or `@var`; not a column named `top`. */
function isTopClause(tokens: readonly SqlToken[], k: number): boolean {
    const next = tokens[k + 1];
    if (!isWord(tokens[k], 'TOP') || !next) return false;
    return (
        isSymbol(next, '(') ||
        isSymbol(next, '@') ||
        (next.kind === 'literal' && /^\d/.test(next.text))
    );
}

/** Index after a T-SQL `TOP n` / `TOP (n)` / `TOP @n` `[PERCENT] [WITH TIES]` at `k`, or `k`. */
export function skipTop(tokens: readonly SqlToken[], k: number): number {
    if (!isTopClause(tokens, k)) return k;
    const after = tokens[k + 1];
    let next = isSymbol(after, '(')
        ? findClosingParen(tokens, k + 1) + 1
        : k + (isSymbol(after, '@') ? 3 : 2);
    if (isWord(tokens[next], 'PERCENT')) next += 1;
    if (isWord(tokens[next], 'WITH') && isWord(tokens[next + 1], 'TIES')) next += 2;
    return next;
}

/** Index after the modifier at `k` (`DISTINCT`, `DISTINCT ON (...)`, T-SQL `TOP n`), or `k`. */
function skipSelectModifier(tokens: readonly SqlToken[], k: number, tsql: boolean): number {
    if (!isWord(tokens[k]) || !SELECT_MODIFIERS.has(tokens[k].upper)) {
        return tsql ? skipTop(tokens, k) : k;
    }
    const distinctOn = isWord(tokens[k], 'DISTINCT') && isWord(tokens[k + 1], 'ON');
    return distinctOn && isSymbol(tokens[k + 2], '(') ? findClosingParen(tokens, k + 2) + 1 : k + 1;
}

/**
 * Splits the select list `(selectIdx, endIdx)` into items at the `SELECT`'s
 * depth. Modifiers such as `DISTINCT`, `DISTINCT ON (...)` or, in T-SQL
 * (`tsql`), `TOP n` are left out; elsewhere `top` is a column.
 */
export function splitSelectItems(
    tokens: readonly SqlToken[],
    selectIdx: number,
    endIdx: number,
    tsql = false,
): SqlToken[][] {
    const depth = tokens[selectIdx].depth;
    let k = selectIdx + 1;
    while (k < endIdx) {
        const next = skipSelectModifier(tokens, k, tsql);
        if (next === k) break;
        k = next;
    }
    const items: SqlToken[][] = [[]];
    for (; k < endIdx; k += 1) {
        if (tokens[k].depth === depth && isSymbol(tokens[k], ',')) items.push([]);
        else items[items.length - 1].push(tokens[k]);
    }
    return items;
}

/** A word or value that ends an operand, so a name right after it is an alias. */
function endsOperand(token: SqlToken): boolean {
    if (token.kind === 'ident' || token.kind === 'literal') return true;
    if (token.kind === 'symbol') return token.text === ')';
    const word = token.text.toLowerCase();
    return !NON_REFERENCE_WORDS.has(word) || OPERAND_END_WORDS.has(word);
}

/** A string literal such as `'total'` or MySQL's `"total"`. */
function isQuotedString(token: SqlToken | undefined): token is SqlToken {
    return token?.kind === 'literal' && /^['"]/.test(token.text);
}

/** Splits a select item into its body and its alias, when it has one. */
function readSelectItem(item: SqlToken[], depth: number): SelectItem {
    const last = item[item.length - 1];
    const prev = item[item.length - 2];
    const noAlias = {body: item, alias: null, explicit: false};
    if (!prev || last.depth !== depth || !(isName(last) || isQuotedString(last))) return noAlias;
    if (isWord(prev, 'AS')) return {body: item.slice(0, -2), alias: last, explicit: true};
    // `'a' 'b'` is one string in MySQL, not a string with an alias.
    if (isQuotedString(last) && isQuotedString(prev)) return noAlias;
    return endsOperand(prev) ? {body: item.slice(0, -1), alias: last, explicit: false} : noAlias;
}

/** An alias as a name: a string alias without its quotes. */
export function aliasName(token: SqlToken, rules: readonly QuoteRule[]): string {
    if (!isQuotedString(token)) return tokenName(token, rules);
    const quote = token.text[0];
    return token.text.slice(1, -1).replaceAll(`${quote}${quote}`, quote);
}

/** Index one past the query block that starts at `selectIdx`. */
function findScopeEnd(tokens: readonly SqlToken[], selectIdx: number): number {
    const depth = tokens[selectIdx].depth;
    for (let k = selectIdx + 1; k < tokens.length; k += 1) {
        const token = tokens[k];
        if (token.depth < depth) return k;
        if (token.depth > depth) continue;
        if (isSymbol(token, ';') || (isWord(token) && SCOPE_END_WORDS.has(token.upper))) return k;
        // `INSERT ... SELECT ... ON DUPLICATE KEY UPDATE` / `ON CONFLICT` belong to the INSERT.
        if (isWord(token, 'ON') && isWord(tokens[k + 1], 'DUPLICATE', 'CONFLICT')) return k;
    }
    return tokens.length;
}

function firstClauseIndex(tokens: readonly SqlToken[], selectIdx: number, end: number): number {
    const depth = tokens[selectIdx].depth;
    for (let k = selectIdx + 1; k < end; k += 1) {
        const token = tokens[k];
        if (token.depth === depth && isWord(token) && CLAUSE_END_WORDS.has(token.upper)) return k;
    }
    return end;
}

/** Every `SELECT` block of one statement's tokens, outermost first. */
export function findSelectScopes(
    tokens: readonly SqlToken[],
    {names, dialectKind}: Pick<SqlScan, 'names' | 'dialectKind'>,
): SelectScope[] {
    const scopes: SelectScope[] = [];
    tokens.forEach((token, select) => {
        if (!isWord(token, 'SELECT')) return;
        const end = findScopeEnd(tokens, select);
        const from = findFromIndex(tokens, select);
        const fromClause: FromClause =
            from === -1 || from >= end
                ? {sources: [], partial: false}
                : readFromClause(tokens, from, names, true);
        const listEnd = from === -1 || from >= end ? firstClauseIndex(tokens, select, end) : from;
        const items = splitSelectItems(tokens, select, listEnd, dialectKind === 'mssql')
            .filter((item) => item.length > 0)
            .map((item) => readSelectItem(item, token.depth));
        scopes.push({
            select,
            from: from >= end ? -1 : from,
            end,
            depth: token.depth,
            ...fromClause,
            items,
            outputAliases: items.flatMap((item) => item.alias ?? []),
        });
    });
    return scopes;
}

/** The scopes that contain token `idx`, innermost first. */
export function scopesAt(scopes: readonly SelectScope[], idx: number): SelectScope[] {
    return scopes.filter((scope) => scope.select < idx && idx < scope.end).reverse();
}

/** The innermost scope of each token, or undefined outside every `SELECT`. */
export function findTokenOwners(
    scopes: readonly SelectScope[],
    tokenCount: number,
): Array<SelectScope | undefined> {
    const owners: Array<SelectScope | undefined> = new Array(tokenCount).fill(undefined);
    // Scopes are outermost first, so inner ones overwrite the tokens they hold.
    for (const scope of scopes) {
        for (let k = scope.select; k < scope.end; k += 1) owners[k] = scope;
    }
    return owners;
}

/**
 * Labels the tokens a scope owns by clause. In `FROM`, join conditions
 * (`ON ...`) are `condition` and everything else is `source`.
 */
export function labelScopeRegions(
    tokens: readonly SqlToken[],
    scope: SelectScope,
    owners: ReadonlyArray<SelectScope | undefined>,
): Map<number, ScopeRegion> {
    const regions = new Map<number, ScopeRegion>();
    let region: ScopeRegion = 'list';
    for (let k = scope.select + 1; k < scope.end; k += 1) {
        const token = tokens[k];
        if (owners[k] !== scope) continue;
        if (token.depth === scope.depth && isWord(token)) {
            const startsFrom = token.upper === 'FROM' && !isDistinctFromOperator(tokens, k);
            if (CLAUSE_END_WORDS.has(token.upper) || startsFrom) {
                region = CLAUSE_REGIONS[token.upper] ?? 'other';
            } else if (region === 'condition' && isJoinWord(tokens, k)) {
                // A join word after a condition starts the next source.
                region = 'source';
            } else if (region === 'source' && token.upper === 'ON') {
                region = 'condition';
            }
        } else if (token.depth === scope.depth && region === 'condition' && isSymbol(token, ',')) {
            region = 'source';
        }
        regions.set(k, region);
    }
    return regions;
}

/** A qualifier as it should be written: a quoted name is re-quoted only if it needs it. */
export function formatQualifier(
    token: SqlToken,
    rules: readonly QuoteRule[],
    idDriver: string | PluginManifest | DriverCapabilities,
): string | null {
    if (token.kind !== 'ident') return token.text;
    return formatIdentifierForSql(tokenName(token, rules), idDriver);
}
