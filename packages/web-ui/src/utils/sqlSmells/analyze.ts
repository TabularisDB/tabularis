import type {DriverCapabilities} from '@/types/plugins';
import {findTableWildcards} from '@/utils/sqlActions/expandWildcards';
import {readCteList} from '@/utils/sqlActions/scriptTables';
import {
    findClosingParen,
    isSymbol,
    isWord,
    tokenizeScript,
    type SqlToken,
    type TokenizedScript,
    type TokenizedStatement,
} from '@/utils/sqlActions/tokens';
import type {TextRange} from '@/utils/sqlActions/textEdits';
import {findMissingSemicolons, normalizeScanDialect} from '@/utils/sqlFormatStyles';
import {optionsFor, type DialectInput} from '@/utils/sqlSplitter';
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

// A string literal (maybe an `E'...'` escape string or a `$tag$` dollar string) that starts with `%`.
// Dollar tags follow the splitter's rule (`DOLLAR_TAG_RE`), Unicode letters included.
const LEADING_WILDCARD = /^(?:E?['"]|\$(?:[\p{L}_][\p{L}\p{N}_]*)?\$)%/iu;

// Clauses that come after `WHERE` in a DELETE or UPDATE; T-SQL `OPTION` only before `(`.
const AFTER_WHERE = ['RETURNING', 'ORDER', 'LIMIT'];

// Statements that run to the end of a T-SQL batch: a block ends at an `END` that a
// `CASE` can also close, and in `GRANT UPDATE` the word starts nothing.
const WHOLE_BATCH_STARTS = ['GRANT', 'REVOKE', 'DENY', 'IF', 'WHILE', 'BEGIN'];

// Objects that T-SQL keeps alone in their batch: their `CREATE` or `ALTER` runs to its end.
const BATCH_OBJECTS = ['PROCEDURE', 'PROC', 'FUNCTION', 'TRIGGER', 'VIEW'];

// What follows `ON DELETE` or `ON UPDATE` in a foreign key.
const REFERENTIAL_ACTIONS = ['CASCADE', 'SET', 'NO', 'RESTRICT'];

// Top-level words that start the next statement when T-SQL batches omit `;`.
const STATEMENT_STARTS = [
    'SELECT',
    'INSERT',
    'UPDATE',
    'DELETE',
    'MERGE',
    'SET',
    'DECLARE',
    'EXEC',
    'EXECUTE',
    'PRINT',
    'TRUNCATE',
    'DROP',
    'COMMIT',
    'ROLLBACK',
    'CREATE',
    'ALTER',
    ...WHOLE_BATCH_STARTS,
];

// Words after which a query or write stays in its statement: `MERGE ... THEN`, set operators, `FOR UPDATE`.
const STATEMENT_OWNERS = ['THEN', 'FOR', 'UNION', 'ALL', 'EXCEPT', 'INTERSECT'];

// Words that give an `INSERT` its rows, so a later `SELECT` starts a new statement.
const INSERT_ROWS = ['VALUES', 'EXEC', 'EXECUTE'];

/** Index of the main keyword of the statement at `from`, after `(`s and a leading `WITH` list. */
function mainKeywordIndex(tokens: readonly SqlToken[], from = 0): number {
    let k = from;
    while (isSymbol(tokens[k], '(')) k += 1;
    if (isWord(tokens[k], 'WITH')) k = readCteList(tokens, k).end;
    while (isSymbol(tokens[k], '(')) k += 1;
    return k;
}

/** A query: its main keyword is `SELECT`. `INSERT ... SELECT *` copies columns on purpose. */
function isQuery(tokens: readonly SqlToken[]): boolean {
    return isWord(tokens[mainKeywordIndex(tokens)], 'SELECT');
}

/** The statement with its main keyword at `main` runs to the batch end: a block, permissions or a routine. */
function runsToBatchEnd(tokens: readonly SqlToken[], main: number): boolean {
    if (isWord(tokens[main], ...WHOLE_BATCH_STARTS)) return true;
    const object = isWord(tokens[main + 1], 'OR') ? main + 3 : main + 1;
    return isWord(tokens[main], 'CREATE', 'ALTER') && isWord(tokens[object], ...BATCH_OBJECTS);
}

/** The `DELETE` or `UPDATE` at `k` is a foreign-key action: `ON DELETE SET NULL`, `ON UPDATE CASCADE`. */
function isReferentialAction(tokens: readonly SqlToken[], k: number): boolean {
    return (
        isWord(tokens[k - 1], 'ON') &&
        isWord(tokens[k], 'DELETE', 'UPDATE') &&
        isWord(tokens[k + 1], ...REFERENTIAL_ACTIONS)
    );
}

/**
 * Index after the statement at `start` in a T-SQL batch that omits `;`: the next
 * top-level statement word that the statement does not own. An `UPDATE` owns its
 * first `SET`, an `INSERT` its first `SELECT`, a word after `THEN`, `FOR` or a
 * set operator stays in its statement, and so does a foreign-key action.
 */
function batchStatementEnd(tokens: readonly SqlToken[], start: number): number {
    const main = mainKeywordIndex(tokens, start);
    if (runsToBatchEnd(tokens, main)) return tokens.length;
    let awaitsSet = isWord(tokens[main], 'UPDATE');
    let awaitsRows = isWord(tokens[main], 'INSERT');
    for (let k = main + 1; k < tokens.length; k += 1) {
        const token = tokens[k];
        if (token.depth !== 0 || token.kind !== 'word') continue;
        if (isReferentialAction(tokens, k)) {
            k += 1; // the action's `SET` too
            continue;
        }
        if (isWord(token, ...INSERT_ROWS)) awaitsRows = false;
        if (!isWord(token, ...STATEMENT_STARTS)) continue;
        if (awaitsSet && isWord(token, 'SET')) awaitsSet = false;
        else if (awaitsRows && isWord(token, 'SELECT')) awaitsRows = false;
        else if (!isWord(tokens[k - 1], ...STATEMENT_OWNERS)) return k;
        else {
            awaitsSet ||= isWord(token, 'UPDATE');
            awaitsRows ||= isWord(token, 'INSERT');
        }
    }
    return tokens.length;
}

/** The statements of one range of a T-SQL batch, in one pass. */
function splitBatch({tokens}: TokenizedStatement): TokenizedStatement[] {
    const parts: TokenizedStatement[] = [];
    for (let start = 0; start < tokens.length;) {
        const end = batchStatementEnd(tokens, start);
        const part = tokens.slice(start, end);
        parts.push({range: {start: part[0].start, end: part[part.length - 1].end}, tokens: part});
        start = end;
    }
    return parts;
}

/**
 * The script's statements, as the smell rules read them. T-SQL (a dialect with
 * `GO` batches) can omit `;`, so its ranges are cut at statement starts; other
 * dialects use the splitter's ranges as they are, where `merge` or `select` can
 * be a column name.
 */
export function readSmellStatements(
    sql: string,
    dialect: DialectInput | SqlSyntax | undefined,
    capabilities?: DriverCapabilities | null,
): TokenizedScript {
    const script = tokenizeScript(sql, dialect, capabilities);
    if (!optionsFor(normalizeScanDialect(dialect)).goDelimiter) return script;
    return {...script, statements: script.statements.flatMap(splitBatch)};
}

/** Index of the first top-level word in `words` after `from`, or -1. */
function findTopWord(tokens: readonly SqlToken[], from: number, ...words: string[]): number {
    return tokens.findIndex((token, k) => k > from && token.depth === 0 && isWord(token, ...words));
}

/** A top-level table name or alias, without quotes and case, or null. */
function nameKey(token: SqlToken): string | null {
    if (token.depth !== 0) return null;
    if (token.kind === 'ident') return token.text.slice(1, -1).toUpperCase();
    return token.kind === 'word' && token.upper !== 'AS' ? token.upper : null;
}

/**
 * Table names and aliases of a table list in `tokens[from, to)`, each as its
 * dotted parts (`public.t` is `PUBLIC`, `T`), skipping `ON` join conditions.
 */
function relationNames(tokens: readonly SqlToken[], from: number, to: number): string[][] {
    const names: string[][] = [];
    let inCondition = false;
    for (let k = from; k < to; k += 1) {
        const token = tokens[k];
        if (token.depth !== 0) continue;
        if (isWord(token, 'ON')) inCondition = true;
        else if (isWord(token, 'JOIN') || isSymbol(token, ',')) inCondition = false;
        const key = nameKey(token);
        if (!key || inCondition) continue;
        const last = names.at(-1);
        if (last && isSymbol(tokens[k - 1], '.')) last.push(key);
        else names.push([key]);
    }
    return names;
}

/** Two names can be one table: one ends with the other (`t`, `dbo.t`, `shop.dbo.t`), unlike `public.t` and `archive.t`. */
function sameRelation(a: readonly string[], b: readonly string[]): boolean {
    const [short, long] = a.length <= b.length ? [a, b] : [b, a];
    const offset = long.length - short.length;
    return short.every((part, i) => part === long[offset + i]);
}

/**
 * The write's target takes part in the join at `join`, so a join condition
 * limits its rows: the join is in the `UPDATE` table list (MySQL), or a table
 * or alias before the `FROM` / `USING` list is one of its tables (`DELETE a FROM a JOIN b`).
 * In `UPDATE t ... FROM u JOIN v ON ...` (PostgreSQL) every row of `t` changes.
 */
function targetJoined(tokens: readonly SqlToken[], main: number, join: number): boolean {
    const set = isWord(tokens[main], 'UPDATE') ? findTopWord(tokens, main, 'SET') : -1;
    if (join < set) return true;
    let sources = -1;
    for (let k = Math.max(main, set) + 1; k < join; k += 1) {
        if (tokens[k].depth === 0 && isWord(tokens[k], 'FROM', 'USING')) sources = k;
    }
    if (sources === -1) return true;
    const targets = relationNames(tokens, main + 1, set === -1 ? sources : set);
    const joined = relationNames(tokens, sources + 1, tokens.length);
    return targets.some((target) => joined.some((name) => sameRelation(target, name)));
}

/** Index of the first top-level inner `JOIN` after `from`, or -1. An outer join keeps every row of one side. */
function findInnerJoin(tokens: readonly SqlToken[], from: number): number {
    return tokens.findIndex(
        (token, k) =>
            k > from &&
            token.depth === 0 &&
            isWord(token, 'JOIN') &&
            !isWord(tokens[k - 1], 'LEFT', 'RIGHT', 'FULL', 'OUTER'),
    );
}

/** A top-level `ON`, or `USING (...)`, after the `JOIN` at `join`. */
function hasJoinCondition(tokens: readonly SqlToken[], join: number): boolean {
    return tokens.some(
        (token, k) =>
            k > join &&
            token.depth === 0 &&
            (isWord(token, 'ON') || (isWord(token, 'USING') && isSymbol(tokens[k + 1], '('))),
    );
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
 * The keyword of a `DELETE` or `UPDATE ... SET` with no `WHERE`, and no join
 * condition on an inner join that holds the target (`ON`, or `USING (...)` after the
 * `JOIN`). `LIMIT` and `TOP` bound how many rows change, not which ones.
 */
function findUnfilteredWrite(tokens: readonly SqlToken[]): SmellRange | null {
    const main = mainKeywordIndex(tokens);
    const verb = tokens[main];
    // `UPDATE STATISTICS` (T-SQL) changes no rows.
    const isUpdate =
        isWord(verb, 'UPDATE') &&
        !isWord(tokens[main + 1], 'STATISTICS') &&
        findTopWord(tokens, main, 'SET') !== -1;
    if (!isWord(verb, 'DELETE') && !isUpdate) return null;
    if (findTopWord(tokens, main, 'WHERE') !== -1) return null;
    const join = findInnerJoin(tokens, main);
    if (join !== -1 && targetJoined(tokens, main, join) && hasJoinCondition(tokens, join)) {
        return null;
    }
    return {
        start: verb.start,
        end: verb.end,
        insertAt: findWhereInsertAt(tokens, main),
    };
}

/** The tokens inside the parentheses opened at `open`, as a statement of their own (depth 0). */
function innerTokens(tokens: readonly SqlToken[], open: number): SqlToken[] {
    return tokens
        .slice(open + 1, findClosingParen(tokens, open))
        .map((token) => ({...token, depth: token.depth - tokens[open].depth - 1}));
}

/** Unfiltered writes of a statement, and of the CTE bodies that write (`WITH d AS (DELETE ...)`). */
function findUnfilteredWrites(tokens: readonly SqlToken[]): SmellRange[] {
    let k = 0;
    while (isSymbol(tokens[k], '(')) k += 1;
    const bodies = isWord(tokens[k], 'WITH') ? readCteList(tokens, k).bodies : [];
    return [tokens, ...bodies.map((open) => innerTokens(tokens, open))].flatMap(
        (statement) => findUnfilteredWrite(statement) ?? [],
    );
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
    if (!isWord(tokens[mainKeywordIndex(tokens)], 'SELECT', 'INSERT', 'UPDATE', 'DELETE'))
        return [];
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
    const script = readSmellStatements(sql, dialect, options.capabilities);
    const statements = script.statements.map(({tokens}) => tokens);
    const found: Record<SqlSmellRule, () => SmellRange[]> = {
        selectStar: () => findTableWildcards(sql, dialect, script, isQuery),
        missingSemicolon: () => findMissingSemicolonSmells(sql, dialect, script),
        deleteUpdateWithoutWhere: () => statements.flatMap(findUnfilteredWrites),
        leadingWildcard: () => statements.flatMap(findLeadingWildcards),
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
