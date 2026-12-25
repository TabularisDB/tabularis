import type {RelationRequest} from '@/utils/sqlDiagnostics';
import type {QuoteRule} from '@/utils/sqlSplitter';
import type {TextRange} from './textEdits';
import {findClosingParen, isSymbol, isWord, tokenName, type SqlToken} from './tokens';

/** One statement of the script and its tokens. */
export interface TokenizedStatement {
    range: TextRange;
    tokens: SqlToken[];
}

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

/** CTE names: `WITH [RECURSIVE] name [(cols)] AS [[NOT] MATERIALIZED] (...), ...`. */
export function findCteNames(tokens: readonly SqlToken[], rules: readonly QuoteRule[]): string[] {
    const names: string[] = [];
    tokens.forEach((token, idx) => {
        if (!isWord(token, 'WITH')) return;
        let k = isWord(tokens[idx + 1], 'RECURSIVE') ? idx + 2 : idx + 1;
        for (;;) {
            const body = findCteBody(tokens, k + 1);
            if (!isNameToken(tokens[k]) || body === -1) return;
            names.push(tokenName(tokens[k], rules));
            k = skipSearchCycle(tokens, findClosingParen(tokens, body) + 1);
            if (!isSymbol(tokens[k], ',')) return;
            k += 1;
        }
    });
    return names;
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

/** Same name, and same schema when both name one. */
function sameTable(a: RelationRequest, b: RelationRequest): boolean {
    const same = (x?: string, y?: string) => x?.toLowerCase() === y?.toLowerCase();
    return same(a.name, b.name) && (!a.schema || !b.schema || same(a.schema, b.schema));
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
    const created = statements.flatMap(({range, tokens}) => {
        const table = findCreatedTable(tokens, rules);
        return table ? [{table, from: range.end}] : [];
    });
    return (table, offset) => {
        const name = table.name.toLowerCase();
        if (created.some((entry) => offset >= entry.from && sameTable(entry.table, table))) {
            return true;
        }
        if (table.schema) return false;
        const scope = scopes.find(({range}) => offset >= range.start && offset < range.end);
        return inherited.has(name) || Boolean(scope?.ctes.has(name));
    };
}
