import type {RelationRequest} from '@/utils/sqlDiagnostics';
import type {QuoteRule} from '@/utils/sqlSplitter';
import {findClosingParen, isSymbol, isWord, tokenName, type SqlToken} from './tokens';

/** A table in a `FROM` clause, or a derived table / table function (`table` unset). */
export interface FromSource {
    table?: RelationRequest;
    /** The alias, or the table name, as written; it qualifies the source's columns. */
    qualifier: SqlToken | null;
    /** `qualifier` without quotes, compared case-insensitively. */
    name: string | null;
    /** The explicit alias, when there is one. */
    alias: SqlToken | null;
    /** The tokens of the table name (`schema`, `.`, `name`); empty for a derived table. */
    nameTokens: SqlToken[];
    /** Token index where the source starts. */
    index: number;
}

/** How a dialect reads names: its quote rules, and the stored name of a table-name token. */
export interface NameRules {
    rules: readonly QuoteRule[];
    fold: (token: SqlToken) => string;
}

export interface FromClause {
    sources: FromSource[];
    /** The clause held a construct that was not understood, or `NATURAL`/`USING`. */
    partial: boolean;
}

// Clauses that end a select list or a `FROM` clause at the same depth; a
// `SELECT` there starts the next statement of a script written without `;`.
export const CLAUSE_END_WORDS = new Set([
    'SELECT',
    'WHERE',
    'GROUP',
    'HAVING',
    'WINDOW',
    'ORDER',
    'LIMIT',
    'OFFSET',
    'FETCH',
    'FOR',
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

// ClickHouse words before a join (`t ASOF JOIN u`, `t ARRAY JOIN arr`); elsewhere they may be an alias.
const CLICKHOUSE_JOIN_WORDS = new Set([
    'ANY',
    'ALL',
    'ASOF',
    'SEMI',
    'ANTI',
    'GLOBAL',
    'ARRAY',
    'PASTE',
]);

// Words after a table that are never its alias.
const NON_ALIAS_WORDS = new Set([
    ...CLAUSE_END_WORDS,
    ...JOIN_WORDS,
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

export function isName(token: SqlToken | undefined): token is SqlToken {
    return token?.kind === 'ident' || token?.kind === 'word';
}

/** A `JOIN` word, not the `LEFT(...)` / `RIGHT(...)` functions; `JOIN (subquery)` is one. */
export function isJoinWord(tokens: readonly SqlToken[], idx: number): boolean {
    const token = tokens[idx];
    if (!isWord(token) || !JOIN_WORDS.has(token.upper)) return false;
    return !isWord(token, 'LEFT', 'RIGHT') || !isSymbol(tokens[idx + 1], '(');
}

/** `FOR UPDATE`, `FOR XML …` and the like; not a table hint such as `FOR SYSTEM_TIME`. */
function isForClause(tokens: readonly SqlToken[], idx: number): boolean {
    const next = tokens[idx + 1];
    return isWord(tokens[idx], 'FOR') && isWord(next) && FOR_CLAUSE_WORDS.has(next.upper);
}

export function endsClause(tokens: readonly SqlToken[], idx: number, depth: number): boolean {
    const token = tokens[idx];
    if (token.depth < depth) return true;
    if (token.depth > depth) return false;
    // `o.start`, `t.lock`: a name after a dot is never a clause word.
    if (isSymbol(tokens[idx - 1], '.')) return false;
    if (isWord(token, 'FOR')) return isForClause(tokens, idx);
    return isSymbol(token, ';') || (isWord(token) && CLAUSE_END_WORDS.has(token.upper));
}

/** The `FROM` of `a IS [NOT] DISTINCT FROM b`, a comparison and not a clause. */
export function isDistinctFromOperator(tokens: readonly SqlToken[], k: number): boolean {
    if (!isWord(tokens[k], 'FROM') || !isWord(tokens[k - 1], 'DISTINCT')) return false;
    return (
        isWord(tokens[k - 2], 'IS') || (isWord(tokens[k - 2], 'NOT') && isWord(tokens[k - 3], 'IS'))
    );
}

/** Index of the `FROM` that closes the select list starting after `selectIdx`, or -1. */
export function findFromIndex(tokens: readonly SqlToken[], selectIdx: number): number {
    const depth = tokens[selectIdx].depth;
    for (let k = selectIdx + 1; k < tokens.length; k += 1) {
        const token = tokens[k];
        if (token.depth === depth && isWord(token, 'FROM') && !isDistinctFromOperator(tokens, k)) {
            return k;
        }
        if (endsClause(tokens, k, depth)) return -1;
    }
    return -1;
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

/** ClickHouse join words at `k` followed by a join, which other dialects read as an alias. */
function isClickHouseJoin(tokens: readonly SqlToken[], k: number): boolean {
    let idx = k;
    while (isWord(tokens[idx]) && CLICKHOUSE_JOIN_WORDS.has(tokens[idx].upper)) idx += 1;
    return idx > k && isJoinWord(tokens, idx);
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
    strict: boolean,
): [FromSource, number] | null {
    let idx = k;
    while (isWord(tokens[idx], 'LATERAL', 'ONLY')) idx += 1;
    let table: RelationRequest | undefined;
    let tableToken: SqlToken | null = null;
    let nameTokens: SqlToken[] = [];
    if (isSymbol(tokens[idx], '(')) {
        idx = findClosingParen(tokens, idx) + 1;
    } else if (isName(tokens[idx])) {
        const parts = [tokens[idx]];
        nameTokens = [tokens[idx]];
        idx += 1;
        while (isSymbol(tokens[idx], '.') && isName(tokens[idx + 1])) {
            parts.push(tokens[idx + 1]);
            nameTokens.push(tokens[idx], tokens[idx + 1]);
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
    // MySQL `t PARTITION (p0, p1) [AS] alias`: the partition list comes before the alias.
    if (table && isWord(tokens[idx], 'PARTITION') && isSymbol(tokens[idx + 1], '(')) {
        idx = findClosingParen(tokens, idx + 1) + 1;
    }
    // Strict readers take no side: the words are left unread, which marks the clause partial.
    const [alias, next] =
        strict && isClickHouseJoin(tokens, idx) ? [null, idx] : readAlias(tokens, idx);
    // A column alias list renames the columns: treat the source as unknown.
    if (isSymbol(tokens[next], '(') && alias) {
        table = undefined;
    }
    const qualifier = alias ?? tableToken;
    return [
        {
            table,
            qualifier,
            name: qualifier ? tokenName(qualifier, rules) : null,
            alias,
            nameTokens,
            index: k,
        },
        isSymbol(tokens[next], '(') && alias ? findClosingParen(tokens, next) + 1 : next,
    ];
}

/**
 * Skips the hints that may follow a table and its alias: MySQL index hints
 * (`USE INDEX (...)`), SQL Server `WITH (NOLOCK)`, `TABLESAMPLE ... (...)` and
 * SQLite `INDEXED BY idx` / `NOT INDEXED`.
 */
function skipTableHints(tokens: readonly SqlToken[], k: number): number {
    let idx = k;
    for (;;) {
        if (isWord(tokens[idx], 'INDEXED') && isWord(tokens[idx + 1], 'BY')) {
            idx += 3;
            continue;
        }
        if (isWord(tokens[idx], 'NOT') && isWord(tokens[idx + 1], 'INDEXED')) {
            idx += 2;
            continue;
        }
        if (
            isWord(tokens[idx], 'USE', 'FORCE', 'IGNORE') &&
            isWord(tokens[idx + 1], 'INDEX', 'KEY')
        ) {
            idx += 2;
            if (isWord(tokens[idx], 'FOR')) {
                idx += isWord(tokens[idx + 1], 'JOIN') ? 2 : 3;
            }
        } else if (isWord(tokens[idx], 'WITH') && isSymbol(tokens[idx + 1], '(')) {
            idx += 1;
        } else if (isWord(tokens[idx], 'TABLESAMPLE', 'REPEATABLE')) {
            idx += 1;
            if (isName(tokens[idx]) && isSymbol(tokens[idx + 1], '(')) idx += 1;
        } else {
            return idx;
        }
        if (!isSymbol(tokens[idx], '(')) return idx;
        idx = findClosingParen(tokens, idx) + 1;
    }
}

/**
 * Parses the `FROM` clause after `fromIdx`: its sources and whether it was
 * fully understood. When `strict`, anything after a source other than a hint,
 * `ON ...`, a comma or a join (a `PIVOT`, `OPTION (...)`, a nested `ON`) marks
 * it partial, so no alias can hide in skipped text. Expand SELECT * only needs
 * the tables, so it reads the clause loosely and refuses only on `FOR` and `SAMPLE`.
 */
export function readFromClause(
    tokens: readonly SqlToken[],
    fromIdx: number,
    names: NameRules,
    strict = false,
): FromClause {
    const depth = tokens[fromIdx].depth;
    const sources: FromSource[] = [];
    let partial = false;
    let sawFinal = false;
    let k = fromIdx + 1;
    const atDepth = (idx: number) => tokens[idx].depth === depth;
    // `INSERT ... SELECT ... ON DUPLICATE KEY UPDATE` / `ON CONFLICT` belong to the INSERT.
    const stops = (idx: number) =>
        endsClause(tokens, idx, depth) ||
        (atDepth(idx) &&
            isWord(tokens[idx], 'ON') &&
            isWord(tokens[idx + 1], 'DUPLICATE', 'CONFLICT'));
    while (k < tokens.length && !stops(k)) {
        const read = readSource(tokens, k, names, strict);
        if (!read) return {sources, partial: true};
        sources.push(read[0]);
        k = strict ? skipTableHints(tokens, read[1]) : read[1];
        // ClickHouse `t FINAL`; elsewhere `final` may be the alias.
        if (strict && isWord(tokens[k], 'FINAL')) {
            sawFinal = true;
            k += 1;
        }
        let inCondition = false;
        // Skip the join condition up to the next `,` or `JOIN`.
        while (k < tokens.length && !stops(k)) {
            const token = tokens[k];
            if (atDepth(k) && isSymbol(token, ',')) {
                k += 1;
                break;
            }
            if (atDepth(k) && isJoinWord(tokens, k)) {
                while (isJoinWord(tokens, k)) {
                    const word = tokens[k].upper;
                    if (word === 'NATURAL') partial = true;
                    k += 1;
                    if (word === 'JOIN' || word === 'STRAIGHT_JOIN' || word === 'APPLY') break;
                }
                break;
            }
            if (!strict) {
                // `USE INDEX FOR JOIN (…)`, `FOR SYSTEM_TIME`, `SAMPLE` hints can hide a later join.
                if (atDepth(k) && isWord(token, 'FOR', 'SAMPLE')) partial = true;
                if (atDepth(k) && isWord(token, 'FINAL')) sawFinal = true;
            } else if (atDepth(k) && isWord(token, 'ON')) {
                // `a JOIN b JOIN c ON x ON y`: nested joins see fewer tables than the clause.
                if (inCondition) partial = true;
                inCondition = true;
            } else if (!inCondition && !(atDepth(k) && isWord(token, 'USING'))) {
                // Text after a source that is neither a hint nor a condition.
                partial = true;
            }
            // `USING (...)` merges columns, so a bare `*` no longer lists each table's columns.
            if (atDepth(k) && isWord(token, 'USING')) partial = true;
            // `PIVOT` / `UNPIVOT` replace the source's columns, also after a join condition.
            if (atDepth(k) && isWord(token, 'PIVOT', 'UNPIVOT')) partial = true;
            k += 1;
        }
    }
    // Either reading of `FINAL` is safe while no qualifier is written.
    const unsure = (sawFinal && sources.length > 1) || endsAtAlias(tokens, k, depth);
    return {sources, partial: partial || unsure};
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
