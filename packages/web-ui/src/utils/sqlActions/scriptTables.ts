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
            k = findClosingParen(tokens, body) + 1;
            if (!isSymbol(tokens[k], ',')) return;
            k += 1;
        }
    });
    return names;
}

/** The table a `CREATE [TEMPORARY] TABLE [IF NOT EXISTS] name` statement creates, or null. */
export function findCreatedTable(
    tokens: readonly SqlToken[],
    rules: readonly QuoteRule[],
): string | null {
    if (!isWord(tokens[0], 'CREATE')) return null;
    const tableIdx = tokens.findIndex((token) => isWord(token, 'TABLE'));
    // Only words (`OR REPLACE`, `GLOBAL TEMPORARY`) may sit between CREATE and TABLE.
    if (tableIdx === -1 || tokens.slice(1, tableIdx).some((token) => token.kind !== 'word')) {
        return null;
    }
    let k = tableIdx + 1;
    if (isWord(tokens[k], 'IF') && isWord(tokens[k + 1], 'NOT')) k += 3;
    while (isNameToken(tokens[k]) && isSymbol(tokens[k + 1], '.')) k += 2;
    return isNameToken(tokens[k]) ? tokenName(tokens[k], rules) : null;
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
        const name = findCreatedTable(tokens, rules);
        return name ? [{name: name.toLowerCase(), from: range.end}] : [];
    });
    return (table, offset) => {
        const name = table.name.toLowerCase();
        if (created.some((entry) => entry.name === name && offset >= entry.from)) return true;
        if (table.schema) return false;
        const scope = scopes.find(({range}) => offset >= range.start && offset < range.end);
        return inherited.has(name) || Boolean(scope?.ctes.has(name));
    };
}
