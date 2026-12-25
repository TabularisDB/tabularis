import type {DriverCapabilities} from '@/types/plugins';
import {findTableWildcards} from '@/utils/sqlActions/expandWildcards';
import {readCteList} from '@/utils/sqlActions/scriptTables';
import {
    isSymbol,
    isWord,
    tokenizeScript,
    type SqlToken,
    type TokenizedScript,
} from '@/utils/sqlActions/tokens';
import type {TextRange} from '@/utils/sqlActions/textEdits';
import {findMissingSemicolons} from '@/utils/sqlFormatStyles';
import type {DialectInput} from '@/utils/sqlSplitter';
import type {SqlSyntax} from '@/utils/sqlSyntax';

/** The smell rules (#1778), in the order the settings list them. */
export const SQL_SMELL_RULES = [
    'selectStar',
    'missingSemicolon',
    'deleteUpdateWithoutWhere',
    'leadingWildcard',
] as const;

export type SqlSmellRule = (typeof SQL_SMELL_RULES)[number];

/** Rules off until turned on: a missing `;` would mark almost every query. */
export const DEFAULT_DISABLED_SMELL_RULES: readonly SqlSmellRule[] = ['missingSemicolon'];

/** The rules a user turned off; a missing or null setting means the default. */
export function disabledSmellRules(
    setting: readonly SqlSmellRule[] | null | undefined,
): readonly SqlSmellRule[] {
    return setting ?? DEFAULT_DISABLED_SMELL_RULES;
}

export interface SqlSmell extends TextRange {
    rule: SqlSmellRule;
    /** Where the `deleteUpdateWithoutWhere` quick-fix inserts its `WHERE` clause. */
    insertAt?: number;
}

/** What a rule finds: a smell before its rule is attached. */
type SmellRange = Omit<SqlSmell, 'rule'>;

export interface SqlSmellOptions {
    capabilities?: DriverCapabilities | null;
    disabledRules?: readonly SqlSmellRule[];
}

// A string literal, maybe an `E'...'` escape string, that starts with `%`.
const LEADING_WILDCARD = /^E?['"]%/i;

// Clauses that come after `WHERE` in a DELETE or UPDATE; T-SQL `OPTION` only before `(`.
const AFTER_WHERE = ['RETURNING', 'ORDER', 'LIMIT'];

// Top-level words that start the next statement when T-SQL batches omit `;`.
const STATEMENT_STARTS = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'MERGE'];

// Words that make a following write part of their statement: upserts, `MERGE`, `FOR UPDATE`.
const WRITE_OWNERS = ['THEN', 'DO', 'KEY', 'FOR'];

/** Index of the statement's main keyword, after `(`s and a leading `WITH` list. */
function mainKeywordIndex(tokens: readonly SqlToken[]): number {
    let k = 0;
    while (isSymbol(tokens[k], '(')) k += 1;
    if (isWord(tokens[k], 'WITH')) k = readCteList(tokens, k).end;
    while (isSymbol(tokens[k], '(')) k += 1;
    return k;
}

function mainKeyword(tokens: readonly SqlToken[]): SqlToken | undefined {
    return tokens[mainKeywordIndex(tokens)];
}

/** A query: its main keyword is `SELECT`. `INSERT ... SELECT *` copies columns on purpose. */
function isQuery(tokens: readonly SqlToken[]): boolean {
    return isWord(mainKeyword(afterLeadingSets(tokens)), 'SELECT');
}

/**
 * A top-level `WHERE` or join condition at `k`: it filters the rows. `USING (...)`
 * is a condition only after a `JOIN`; `DELETE ... USING (subquery)` is a source.
 */
function filtersRows(tokens: readonly SqlToken[], k: number, joined: boolean): boolean {
    const token = tokens[k];
    if (token.depth !== 0) return false;
    if (isWord(token, 'WHERE', 'ON')) return true;
    return joined && isWord(token, 'USING') && isSymbol(tokens[k + 1], '(');
}

/**
 * A top-level word at `k` that starts the next statement of a T-SQL batch without
 * `;`: a write or query not owned by the one before, or a `SET` that is not the
 * first `SET` of an `UPDATE` / `INSERT` (`SET NOCOUNT ON`).
 */
function startsStatement(tokens: readonly SqlToken[], main: number, k: number): boolean {
    const token = tokens[k];
    if (token.depth !== 0) return false;
    if (isWord(token, ...STATEMENT_STARTS)) return !isWord(tokens[k - 1], ...WRITE_OWNERS);
    if (!isWord(token, 'SET')) return false;
    const ownSet =
        isWord(tokens[main], 'UPDATE', 'INSERT') &&
        !tokens.some((other, j) => j > main && j < k && other.depth === 0 && isWord(other, 'SET'));
    return !ownSet;
}

/**
 * The statements of one range: a T-SQL batch can omit `;`. Only DML and `SET`
 * are split, so `ON DELETE SET NULL` in DDL stays one statement.
 */
function splitBatch(tokens: readonly SqlToken[]): (readonly SqlToken[])[] {
    const main = mainKeywordIndex(tokens);
    if (!isWord(tokens[main], ...STATEMENT_STARTS, 'SET')) return [tokens];
    const next = tokens.findIndex((_, k) => k > main && startsStatement(tokens, main, k));
    if (next === -1) return [tokens];
    return [tokens.slice(0, next), ...splitBatch(tokens.slice(next))];
}

/** The tokens after the leading `SET` statements of a T-SQL batch without `;` (`SET NOCOUNT ON`). */
function afterLeadingSets(tokens: readonly SqlToken[]): readonly SqlToken[] {
    const [first, ...rest] = splitBatch(tokens);
    if (rest.length === 0 || !isWord(mainKeyword(first), 'SET')) return tokens;
    return afterLeadingSets(tokens.slice(first.length));
}

/** A clause that follows `WHERE`; T-SQL `OPTION (...)` needs its `(`, so a table named `option` is not one. */
function isAfterWhereClause(tokens: readonly SqlToken[], k: number): boolean {
    const token = tokens[k];
    if (token.depth !== 0) return false;
    return (
        isWord(token, ...AFTER_WHERE) || (isWord(token, 'OPTION') && isSymbol(tokens[k + 1], '('))
    );
}

/** Offset after the last token before a clause that follows `WHERE`, or after the statement. */
function findWhereInsertAt(tokens: readonly SqlToken[], from: number): number {
    const clause = tokens.findIndex((_, k) => k > from && isAfterWhereClause(tokens, k));
    return tokens[clause === -1 ? tokens.length - 1 : clause - 1].end;
}

/**
 * The keyword of a `DELETE` or `UPDATE ... SET` with no `WHERE` and no join
 * condition. `LIMIT` and `TOP` bound how many rows change, not which ones.
 */
function findUnfilteredWrite(tokens: readonly SqlToken[]): SmellRange | null {
    const main = mainKeywordIndex(tokens);
    const verb = tokens[main];
    const after = (test: (token: SqlToken, k: number) => boolean) =>
        tokens.some((token, k) => k > main && test(token, k));
    // `UPDATE STATISTICS` (T-SQL) changes no rows.
    const isUpdate =
        isWord(verb, 'UPDATE') &&
        !isWord(tokens[main + 1], 'STATISTICS') &&
        after((token) => token.depth === 0 && isWord(token, 'SET'));
    if (!isWord(verb, 'DELETE') && !isUpdate) return null;
    const joined = after((token) => token.depth === 0 && isWord(token, 'JOIN'));
    if (after((_, k) => filtersRows(tokens, k, joined))) return null;
    return {
        start: verb.start,
        end: verb.end,
        insertAt: findWhereInsertAt(tokens, main),
    };
}

/** The string after the `LIKE` at `k`, from its `N` prefix (T-SQL) when it has one. */
function readLikePattern(tokens: readonly SqlToken[], k: number): TextRange | null {
    const next = tokens[k + 1];
    const literal = isWord(next, 'N') && tokens[k + 2]?.start === next.end ? tokens[k + 2] : next;
    if (literal?.kind !== 'literal' || !LEADING_WILDCARD.test(literal.text)) return null;
    return {start: next.start, end: literal.end};
}

/** String patterns of `LIKE` / `ILIKE` that start with `%`, in DML statements only. */
function findLeadingWildcards(tokens: readonly SqlToken[]): TextRange[] {
    // `SHOW TABLES LIKE '%x'` and the like filter names, not indexed columns.
    if (!isWord(mainKeyword(tokens), 'SELECT', 'INSERT', 'UPDATE', 'DELETE')) return [];
    return tokens.flatMap((token, k) =>
        isWord(token, 'LIKE', 'ILIKE') ? (readLikePattern(tokens, k) ?? []) : [],
    );
}

/**
 * Statements that do not end with `;`, marked on their last token. Uses the
 * Insert semicolons action's rule, so its fix never splits a statement.
 */
function findMissingSemicolonSmells(
    sql: string,
    dialect: DialectInput | SqlSyntax | undefined,
    script: TokenizedScript,
): TextRange[] {
    const lastTokens = new Map(
        script.statements.flatMap(({tokens}) => tokens.map((token) => [token.end, token] as const)),
    );
    return findMissingSemicolons(sql, dialect).map((at) => {
        const last = lastTokens.get(at);
        return {start: last ? last.start : Math.max(0, at - 1), end: at};
    });
}

/**
 * Advisory smells of `sql`, sorted by position. Words inside strings, comments
 * and quoted identifiers never match; rules in `disabledRules` are skipped.
 */
export function analyzeSqlSmells(
    sql: string,
    dialect?: DialectInput | SqlSyntax,
    options: SqlSmellOptions = {},
): SqlSmell[] {
    if (!sql.trim()) return [];
    const script = tokenizeScript(sql, dialect, options.capabilities);
    const statements = script.statements
        .map(({tokens}) => tokens)
        .filter((tokens) => tokens.length > 0);
    const found: Record<SqlSmellRule, () => SmellRange[]> = {
        selectStar: () => findTableWildcards(sql, dialect, script, isQuery),
        missingSemicolon: () => findMissingSemicolonSmells(sql, dialect, script),
        deleteUpdateWithoutWhere: () =>
            statements.flatMap(splitBatch).flatMap((tokens) => findUnfilteredWrite(tokens) ?? []),
        leadingWildcard: () => statements.map(afterLeadingSets).flatMap(findLeadingWildcards),
    };
    const disabled = new Set(options.disabledRules ?? []);
    return SQL_SMELL_RULES.filter((rule) => !disabled.has(rule))
        .flatMap((rule) => found[rule]().map((range) => ({...range, rule})))
        .sort((a, b) => a.start - b.start);
}

/** The disabled-rule list after turning `rule` on or off, in settings order. */
export function toggleSmellRule(
    disabled: readonly SqlSmellRule[],
    rule: SqlSmellRule,
    enabled: boolean,
): SqlSmellRule[] {
    return SQL_SMELL_RULES.filter((r) => (r === rule ? !enabled : disabled.includes(r)));
}
