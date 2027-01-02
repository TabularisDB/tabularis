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

// Non-table keywords that can appear inside a table-reference list at depth 0.
const NON_TABLE_WORDS = new Set([
    'AS',
    'ONLY',
    'LATERAL',
    'FINAL',
    'WITH',
    'JOIN',
    'STRAIGHT_JOIN',
    'INNER',
    'LEFT',
    'RIGHT',
    'FULL',
    'OUTER',
    'CROSS',
    'NATURAL',
    'ON',
    'USING',
]);

// Leading DML modifiers that precede target table names in DELETE / UPDATE.
const TARGET_MODIFIERS = new Set([
    'FROM',
    'ONLY',
    'LOW_PRIORITY',
    'QUICK',
    'IGNORE',
    'TOP',
    'PERCENT',
]);

const JOIN_MODIFIER_WORDS = new Set([
    'INNER',
    'LEFT',
    'RIGHT',
    'FULL',
    'OUTER',
    'CROSS',
    'NATURAL',
]);

/** A top-level table name or alias, without quotes and case, or null. */
function nameKey(token: SqlToken): string | null {
    if (token.depth !== 0) return null;
    if (token.kind === 'ident') return token.text.slice(1, -1).toUpperCase();
    return token.kind === 'word' && !NON_TABLE_WORDS.has(token.upper) ? token.upper : null;
}

/**
 * Table names and aliases in `tokens[from, to)`, each as its dotted parts
 * (`public.t` is `['PUBLIC', 'T']`).
 */
function sourceNames(tokens: readonly SqlToken[], from: number, to: number): string[][] {
    const names: string[][] = [];
    for (let k = from; k < to; k += 1) {
        const token = tokens[k];
        if (token.depth !== 0) continue;
        // MySQL index hints (`USE/FORCE/IGNORE INDEX (...)`) and SQLite `INDEXED BY idx`.
        if (isWord(token, 'USE', 'FORCE', 'IGNORE') && isWord(tokens[k + 1], 'INDEX', 'KEY')) {
            break;
        }
        if (isWord(token, 'INDEXED') && isWord(tokens[k + 1], 'BY')) break;
        if (isWord(token, 'NOT') && isWord(tokens[k + 1], 'INDEXED')) break;
        const key = nameKey(token);
        if (!key) continue;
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

interface ParsedJoin {
    modStart: number;
    joinIdx: number;
    kind: 'inner' | 'cross' | 'outer';
    natural: boolean;
}

/** Top-level join operators inside a single comma-separated table reference `tokens[from, to)`. */
function findChainJoins(tokens: readonly SqlToken[], from: number, to: number): ParsedJoin[] {
    const joins: ParsedJoin[] = [];
    for (let k = from; k < to; k += 1) {
        if (tokens[k].depth !== 0 || !isWord(tokens[k], 'JOIN', 'STRAIGHT_JOIN')) continue;
        let modStart = k;
        while (
            modStart > from &&
            tokens[modStart - 1].depth === 0 &&
            isWord(tokens[modStart - 1]) &&
            JOIN_MODIFIER_WORDS.has(tokens[modStart - 1].upper)
        ) {
            modStart -= 1;
        }
        const mods = tokens.slice(modStart, k).map((t) => t.upper);
        const isCross = mods.includes('CROSS');
        const isOuter =
            mods.includes('LEFT') ||
            mods.includes('RIGHT') ||
            mods.includes('FULL') ||
            mods.includes('OUTER');
        joins.push({
            modStart,
            joinIdx: k,
            kind: isCross ? 'cross' : isOuter ? 'outer' : 'inner',
            natural: mods.includes('NATURAL'),
        });
    }
    return joins;
}

/**
 * Partitions all sources in `tokens[from, to)` into `filtered` (restricted by a
 * conditioned inner join in their own Cartesian factor) and `unfiltered`
 * (standalone comma items, `CROSS JOIN` factors, unconditioned joins, or outer-join sides).
 */
function partitionJoinedSources(
    tokens: readonly SqlToken[],
    from: number,
    to: number,
): {filtered: string[][]; unfiltered: string[][]} {
    const filtered: string[][] = [];
    const unfiltered: string[][] = [];

    let groupStart = from;
    for (let pos = from; pos <= to; pos += 1) {
        const atEnd = pos === to || (tokens[pos].depth === 0 && isSymbol(tokens[pos], ','));
        if (!atEnd) continue;

        const joins = findChainJoins(tokens, groupStart, pos);
        let chainFiltered: string[][] = [];
        let chainUnfiltered = sourceNames(
            tokens,
            groupStart,
            joins.length > 0 ? joins[0].modStart : pos,
        );

        for (let i = 0; i < joins.length; i += 1) {
            const join = joins[i];
            const segStart = join.joinIdx + 1;
            const segEnd = i + 1 < joins.length ? joins[i + 1].modStart : pos;
            let condIdx = -1;
            for (let k = segStart; k < segEnd; k += 1) {
                if (tokens[k].depth !== 0) continue;
                if (
                    isWord(tokens[k], 'ON') ||
                    (isWord(tokens[k], 'USING') && isSymbol(tokens[k + 1], '('))
                ) {
                    condIdx = k;
                    break;
                }
            }
            const rhs = sourceNames(tokens, segStart, condIdx === -1 ? segEnd : condIdx);
            const hasCondition = join.natural || condIdx !== -1;

            if (join.kind === 'inner' && hasCondition) {
                chainFiltered.push(...chainUnfiltered, ...rhs);
                chainUnfiltered = [];
            } else if (join.kind === 'cross' || (join.kind === 'inner' && !hasCondition)) {
                // `CROSS JOIN` or MySQL conditionless `JOIN` starts a new Cartesian factor.
                filtered.push(...chainFiltered);
                unfiltered.push(...chainUnfiltered);
                chainFiltered = [];
                chainUnfiltered = [...rhs];
            } else {
                // Outer join: previously inner-filtered left sources stay filtered; outer-joined sources do not.
                chainUnfiltered.push(...rhs);
            }
        }

        filtered.push(...chainFiltered);
        unfiltered.push(...chainUnfiltered);
        groupStart = pos + 1;
    }

    return {filtered, unfiltered};
}

/** Comma-separated target table items between `DELETE` / `UPDATE` and `to` (`SET` / `FROM` / `USING`). */
function readTargetItems(tokens: readonly SqlToken[], from: number, to: number): string[][][] {
    let k = from;
    while (k < to) {
        const token = tokens[k];
        if (token.depth !== 0) {
            k += 1;
            continue;
        }
        // SQLite `UPDATE OR REPLACE ...`
        if (isWord(token, 'OR') && k + 2 < to) {
            k += 2;
            continue;
        }
        if (
            isWord(token) &&
            TARGET_MODIFIERS.has(token.upper) &&
            tokens
                .slice(k + 1, to)
                .some((t) => t.depth === 0 && (t.kind === 'word' || t.kind === 'ident'))
        ) {
            k += 1;
            continue;
        }
        break;
    }

    const items: string[][][] = [];
    let itemStart = k;
    for (let pos = k; pos <= to; pos += 1) {
        if (pos === to || (tokens[pos].depth === 0 && isSymbol(tokens[pos], ','))) {
            const names = sourceNames(tokens, itemStart, pos);
            if (names.length > 0) items.push(names);
            itemStart = pos + 1;
        }
    }
    return items;
}

/** Target qualifiers on the LHS of `SET col = ..., t.col = ...` up to `to`; `null` if any LHS is unqualified. */
function readSetTargetQualifiers(
    tokens: readonly SqlToken[],
    setIdx: number,
    to: number,
): string[][] | null {
    const qualifiers: string[][] = [];
    let lhsStart = setIdx + 1;
    while (lhsStart < to) {
        let eqIdx = -1;
        let nextComma = to;
        for (let k = lhsStart; k < to; k += 1) {
            if (tokens[k].depth !== 0) continue;
            if (eqIdx === -1 && isSymbol(tokens[k], '=')) eqIdx = k;
            else if (isSymbol(tokens[k], ',')) {
                nextComma = k;
                break;
            }
        }
        if (eqIdx === -1) return null;
        const parts: string[] = [];
        for (let k = lhsStart; k < eqIdx; k += 1) {
            if (tokens[k].depth !== 0 || isSymbol(tokens[k], '.')) continue;
            const key = nameKey(tokens[k]);
            if (key) parts.push(key);
        }
        if (parts.length < 2) return null;
        qualifiers.push(parts.slice(0, -1));
        lhsStart = nextComma + 1;
    }
    return qualifiers.length > 0 ? qualifiers : null;
}

/** A clause that follows `WHERE`; T-SQL `OPTION (...)` needs its `(`, so a table named `option` is not one. */
function isAfterWhereClause(tokens: readonly SqlToken[], k: number): boolean {
    const token = tokens[k];
    if (token.depth !== 0) return false;
    return (
        isWord(token, ...AFTER_WHERE) || (isWord(token, 'OPTION') && isSymbol(tokens[k + 1], '('))
    );
}

/** Index of the first top-level clause after `WHERE`, or `tokens.length`. */
function findAfterWhereIndex(tokens: readonly SqlToken[], from: number): number {
    const clause = tokens.findIndex((_, k) => k > from && isAfterWhereClause(tokens, k));
    return clause === -1 ? tokens.length : clause;
}

/** Offset after the last token before a clause that follows `WHERE`, or after the statement. */
function findWhereInsertAt(tokens: readonly SqlToken[], from: number): number {
    const clause = findAfterWhereIndex(tokens, from);
    return tokens[(clause === tokens.length ? tokens.length : clause) - 1].end;
}

function isFilteredTarget(
    targetNames: readonly string[][],
    filtered: readonly string[][],
    unfiltered: readonly string[][],
): boolean {
    return (
        targetNames.some((target) => filtered.some((name) => sameRelation(target, name))) &&
        !targetNames.some((target) =>
            unfiltered.some((name) => name.length === target.length && sameRelation(target, name)),
        )
    );
}

/**
 * Whether every modified target table participates in a conditioned inner join
 * within its own Cartesian factor (rather than a separate comma-joined or
 * `CROSS JOIN`ed source, or an outer join that preserves all target rows).
 */
function isFilteredByInnerJoin(tokens: readonly SqlToken[], main: number, set: number): boolean {
    const clauseEnd = findAfterWhereIndex(tokens, main);
    let sources = -1;
    for (let k = Math.max(main, set) + 1; k < clauseEnd; k += 1) {
        if (tokens[k].depth !== 0) continue;
        if (
            isWord(tokens[k], 'FROM') ||
            (isWord(tokens[k], 'USING') && !isSymbol(tokens[k + 1], '('))
        ) {
            sources = k;
        }
    }

    if (sources !== -1) {
        const targets = readTargetItems(tokens, main + 1, set === -1 ? sources : set);
        if (targets.length === 0) return false;
        const {filtered, unfiltered} = partitionJoinedSources(tokens, sources + 1, clauseEnd);
        return targets.every((item) => isFilteredTarget(item, filtered, unfiltered));
    }

    if (set === -1) return false;

    // MySQL `UPDATE <table_references> SET ...`: the join list precedes `SET`.
    const {filtered, unfiltered} = partitionJoinedSources(tokens, main + 1, set);
    if (filtered.length === 0) return false;
    if (unfiltered.length === 0) return true;
    const setQualifiers = readSetTargetQualifiers(tokens, set, clauseEnd);
    if (!setQualifiers) return false;
    return setQualifiers.every((qualifier) => isFilteredTarget([qualifier], filtered, unfiltered));
}

/**
 * The keyword of a `DELETE` or `UPDATE ... SET` with no `WHERE`, and no join
 * condition on an inner join that holds the target (`ON`, or `USING (...)` after the
 * `JOIN`). `LIMIT` and `TOP` bound how many rows change, not which ones.
 */
function findUnfilteredWrite(tokens: readonly SqlToken[]): SmellRange | null {
    const main = mainKeywordIndex(tokens);
    const verb = tokens[main];
    const set = isWord(verb, 'UPDATE') ? findTopWord(tokens, main, 'SET') : -1;
    // `UPDATE STATISTICS` (T-SQL) changes no rows.
    const isUpdate =
        isWord(verb, 'UPDATE') && !isWord(tokens[main + 1], 'STATISTICS') && set !== -1;
    if (!isWord(verb, 'DELETE') && !isUpdate) return null;
    if (findTopWord(tokens, main, 'WHERE') !== -1) return null;
    if (isFilteredByInnerJoin(tokens, main, set)) {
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
