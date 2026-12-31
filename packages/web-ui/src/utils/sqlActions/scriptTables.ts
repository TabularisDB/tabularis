import type {RelationRequest} from '@/utils/sqlDiagnostics';
import type {QuoteRule} from '@/utils/sqlSplitter';
import type {TextRange} from './textEdits';
import {
    findClosingParen,
    isSymbol,
    isWord,
    tokenName,
    type SqlToken,
    type TokenizedStatement,
} from './tokens';

/** Whether `table`, written at `offset`, names a table the script defines itself. */
export type LocalTableChecker = (table: RelationRequest, offset: number) => boolean;

function isNameToken(token: SqlToken | undefined): token is SqlToken {
    return token?.kind === 'word' || token?.kind === 'ident';
}

/** Index of the `(` that opens a CTE body after its name at `k - 1`, or -1. */
function findCteBody(tokens: readonly SqlToken[], k: number): number {
    let idx = isSymbol(tokens[k], '(') ? findClosingParen(tokens, k) + 1 : k;
    if (!isWord(tokens[idx], 'AS')) return -1;
    idx += 1;
    if (isWord(tokens[idx], 'NOT')) idx += 1;
    if (isWord(tokens[idx], 'MATERIALIZED')) idx += 1;
    return isSymbol(tokens[idx], '(') ? idx : -1;
}

/** Index after PostgreSQL `SEARCH … SET col` and `CYCLE … USING col` at `k`. */
function skipSearchCycle(tokens: readonly SqlToken[], k: number): number {
    let idx = k;
    while (isWord(tokens[idx], 'SEARCH', 'CYCLE')) {
        const last = isWord(tokens[idx], 'CYCLE') ? 'USING' : 'SET';
        const at = tokens.findIndex((token, i) => i > idx && isWord(token, last));
        if (at === -1) return tokens.length;
        idx = at + 2;
    }
    return idx;
}

/**
 * The CTE list of the `WITH` at `withIdx`: its name tokens, the index of the
 * `(` that opens each body, and the index after the list.
 */
export function readCteList(
    tokens: readonly SqlToken[],
    withIdx: number,
): {names: SqlToken[]; bodies: number[]; end: number} {
    const names: SqlToken[] = [];
    const bodies: number[] = [];
    let k = isWord(tokens[withIdx + 1], 'RECURSIVE') ? withIdx + 2 : withIdx + 1;
    for (;;) {
        const body = findCteBody(tokens, k + 1);
        if (!isNameToken(tokens[k]) || body === -1) return {names, bodies, end: k};
        names.push(tokens[k]);
        bodies.push(body);
        k = skipSearchCycle(tokens, findClosingParen(tokens, body) + 1);
        if (!isSymbol(tokens[k], ',')) return {names, bodies, end: k};
        k += 1;
    }
}

/** CTE names: `WITH [RECURSIVE] name [(cols)] AS [[NOT] MATERIALIZED] (...), ...`. */
export function findCteNames(tokens: readonly SqlToken[], rules: readonly QuoteRule[]): string[] {
    return tokens.flatMap((token, idx) =>
        isWord(token, 'WITH')
            ? readCteList(tokens, idx).names.map((name) => tokenName(name, rules))
            : [],
    );
}

/** The table a `CREATE [TEMPORARY] TABLE [IF NOT EXISTS] [schema.]name` statement creates. */
export function findCreatedTable(
    tokens: readonly SqlToken[],
    rules: readonly QuoteRule[],
): RelationRequest | null {
    if (!isWord(tokens[0], 'CREATE')) return null;
    const tableIdx = tokens.findIndex((token) => isWord(token, 'TABLE'));
    // Only words (`OR REPLACE`, `GLOBAL TEMPORARY`) may sit between CREATE and TABLE.
    if (tableIdx === -1 || tokens.slice(1, tableIdx).some((token) => token.kind !== 'word')) {
        return null;
    }
    let k = tableIdx + 1;
    if (isWord(tokens[k], 'IF') && isWord(tokens[k + 1], 'NOT')) k += 3;
    const start = k;
    while (isNameToken(tokens[k]) && isSymbol(tokens[k + 1], '.')) k += 2;
    if (!isNameToken(tokens[k])) return null;
    const name = tokenName(tokens[k], rules);
    // The schema is the part before the name; a database before it is ignored.
    return k > start ? {name, schema: tokenName(tokens[k - 2], rules)} : {name};
}

/** Two schemas match when they are equal, or when either is not written. */
function sameSchema(a?: string, b?: string): boolean {
    return !a || !b || a.toLowerCase() === b.toLowerCase();
}

const lowerSet = (names: readonly string[]) => new Set(names.map((name) => name.toLowerCase()));

/**
 * A table the script defines, whose columns the metadata does not list: a CTE
 * of the statement at the offset (or one of `inheritedCtes`), or a table that
 * an earlier statement creates.
 */
export function createLocalTableChecker(
    statements: readonly TokenizedStatement[],
    rules: readonly QuoteRule[],
    inheritedCtes: readonly string[] = [],
): LocalTableChecker {
    const inherited = lowerSet(inheritedCtes);
    const scopes = statements.map(({range, tokens}) => ({
        range,
        ctes: lowerSet(findCteNames(tokens, rules)),
    }));
    // Each created table, by name, with the offsets where it starts to exist.
    const created = new Map<string, Array<{schema?: string; from: number}>>();
    for (const {range, tokens} of statements) {
        const table = findCreatedTable(tokens, rules);
        if (!table) continue;
        const name = table.name.toLowerCase();
        created.set(name, [...(created.get(name) ?? []), {schema: table.schema, from: range.end}]);
    }
    return (table, offset) => {
        const name = table.name.toLowerCase();
        const entries = created.get(name) ?? [];
        if (
            entries.some((entry) => offset >= entry.from && sameSchema(entry.schema, table.schema))
        ) {
            return true;
        }
        if (table.schema) return false;
        return inherited.has(name) || Boolean(findScope(scopes, offset)?.ctes.has(name));
    };
}

/** The scope whose range holds `offset`, by binary search: scopes are in text order. */
function findScope<T extends {range: TextRange}>(scopes: readonly T[], offset: number) {
    let low = 0;
    let high = scopes.length - 1;
    while (low <= high) {
        const mid = (low + high) >> 1;
        const {range} = scopes[mid];
        if (offset < range.start) high = mid - 1;
        else if (offset >= range.end) low = mid + 1;
        else return scopes[mid];
    }
    return undefined;
}
