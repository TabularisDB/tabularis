import type {TableColumn} from '@/types/editor';
import type {ColumnSource} from '@/types/plugins';
import {buildPkMap, serializePkKey} from './dataGrid';
import {optionsFor, type DialectInput} from './sqlSplitter';
import {maskSqlComments} from './sqlSplitter/comments';

/**
 * Per-column editability of a result that spans several tables (a JOIN) or
 * that a plain query returns without a single source table.
 *
 * The driver only reports where each result column comes from
 * (`QueryResult.column_sources`); this module decides what is editable. A
 * column is editable when it maps to a real column of exactly one table
 * instance whose full primary key is also in the result. Everything else
 * stays read-only and carries the reason, which the grid shows on the lock
 * icon of the column header.
 *
 * The functions are pure: the table structures come in as arguments, the
 * caller fetches them with the existing `get_columns` RPC.
 */

export type ColumnLockReason =
    /** An expression or computed column: the driver reports no origin. */
    | 'no-origin'
    /** UNION, INTERSECT or EXCEPT: a row can't be traced to one table. */
    | 'set-operation'
    /** A CTE or derived table (a subquery in FROM or JOIN). */
    | 'derived-table'
    /** GROUP BY, HAVING, DISTINCT or an aggregate: a row stands for several. */
    | 'grouped'
    | 'view'
    | 'other-schema'
    | 'metadata-unavailable'
    | 'unknown-column'
    /** The table appears more than once and the columns can't be told apart. */
    | 'ambiguous-table'
    | 'no-primary-key'
    | 'primary-key-not-selected'
    | 'primary-key'
    | 'generated'
    /** The same table column is selected twice; only the first one is editable. */
    | 'duplicate-column';

/** The translation key of the tooltip that explains each reason. */
export const COLUMN_LOCK_MESSAGE_KEYS: Record<ColumnLockReason, string> = {
    'no-origin': 'dataGrid.columnLocked.noOrigin',
    'set-operation': 'dataGrid.columnLocked.setOperation',
    'derived-table': 'dataGrid.columnLocked.derivedTable',
    grouped: 'dataGrid.columnLocked.grouped',
    view: 'dataGrid.columnLocked.view',
    'other-schema': 'dataGrid.columnLocked.otherSchema',
    'metadata-unavailable': 'dataGrid.columnLocked.metadataUnavailable',
    'unknown-column': 'dataGrid.columnLocked.unknownColumn',
    'ambiguous-table': 'dataGrid.columnLocked.ambiguousTable',
    'no-primary-key': 'dataGrid.columnLocked.noPrimaryKey',
    'primary-key-not-selected': 'dataGrid.columnLocked.primaryKeyNotSelected',
    'primary-key': 'dataGrid.columnLocked.primaryKey',
    generated: 'dataGrid.columnLocked.generated',
    'duplicate-column': 'dataGrid.columnLocked.duplicateColumn',
};

export interface ColumnEditState {
    editable: boolean;
    reason?: ColumnLockReason;
    /** The table involved in the reason, for the message. */
    table?: string;
    /** The primary key columns involved in the reason, for the message. */
    primaryKey?: string[];
    /** Set when `editable`: the table instance this column writes to. */
    targetId?: string;
    /** Set when `editable`: the column to write, as the table names it. */
    sourceColumn?: string;
}

/** One table instance of the query whose rows the user can edit. */
export interface JoinEditTarget {
    id: string;
    schema?: string;
    table: string;
    /** The table's primary key column names, as the table names them. */
    pkColumns: string[];
    /** Grid labels of the result columns that hold the primary key. */
    pkLabels: string[];
    /** Indices into the result columns, aligned with `pkColumns`. */
    pkIndices: number[];
}

export interface JoinEditModel {
    /** The result columns with unique labels (duplicate names get a suffix). */
    gridColumns: string[];
    columnStates: ColumnEditState[];
    targets: JoinEditTarget[];
    /** Grid labels of the primary key columns of every editable target. */
    pkLabels: string[];
    /** True when at least one column can be edited. */
    hasEditable: boolean;
    /** Synthetic structure of the result, for typed cell editors. */
    columnMetadata: TableColumn[];
}

export interface SourceTableMetadata {
    columns: TableColumn[];
}

export interface SourceTableRef {
    schema?: string;
    table: string;
}

export interface JoinEditInput {
    columns: string[];
    sources: (ColumnSource | null)[] | undefined;
    /** The statement that produced the result. Without it nothing is editable. */
    sql: string | null | undefined;
    /** Table structures by `getSourceTableKey`. */
    tables: ReadonlyMap<string, SourceTableMetadata>;
    /** Lowercased names of the views of the connection. */
    viewNames: ReadonlySet<string>;
    /**
     * Names the query's own schema or database can have. A source in another
     * schema stays read-only, because the write goes to the tab's scope. An
     * empty list means the driver has no such scope.
     */
    contextSchemas: readonly string[];
}

/**
 * What the data grid needs to edit a join result: a per-cell check. The lock
 * reasons go to the grid separately (`columnLocks`). Columns are addressed by
 * grid label, because the grid reorders and hides columns by name.
 */
export interface JoinEditGridBinding {
    /** True when the cell can't be edited. `rowIndex` indexes the result rows. */
    isCellLocked: (rowIndex: number, columnLabel: string) => boolean;
}

const KEY_SEPARATOR = '\u0000';

/**
 * The table name keeps its case: MySQL with `lower_case_table_names=0` treats
 * `Orders` and `orders` as two tables. The driver reports the name the table
 * has, so the same table always produces the same key.
 */
export function getSourceTableKey(source: SourceTableRef): string {
    return `${(source.schema ?? '').toLowerCase()}${KEY_SEPARATOR}${source.table}`;
}

function getTargetId(source: ColumnSource): string {
    return `${getSourceTableKey(source)}${KEY_SEPARATOR}${(source.table_alias ?? '').toLowerCase()}`;
}

/**
 * Unique grid labels for the result columns. A JOIN often returns `id` twice;
 * the grid addresses columns by name, so the repeats get a ` (2)` suffix.
 * Matching is case-insensitive because the grid compares names that way.
 */
export function uniqueColumnLabels(columns: readonly string[]): string[] {
    const used = new Set<string>();
    const labels: string[] = [];
    for (const column of columns) {
        let label = column;
        for (let n = 2; used.has(label.toLowerCase()); n++) label = `${column} (${n})`;
        used.add(label.toLowerCase());
        labels.push(label);
    }
    return labels;
}

// Comments, string literals and quoted names. MySQL reads a backslash in a
// string (also a double-quoted one) as an escape and standard SQL doesn't, so
// there is one pattern for each reading.
const SQL_NOISE_RE = {
    backslash:
        /\/\*[\s\S]*?\*\/|--[^\n]*|'(?:[^'\\]|\\.|'')*'|"(?:[^"\\]|\\.|"")*"|`(?:[^`]|``)*`/g,
    standard: /\/\*[\s\S]*?\*\/|--[^\n]*|'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`/g,
};

/**
 * Removes comments and the contents of string literals, so that keyword and
 * table name checks don't match text inside them. Quoted names are kept, as
 * the table name checks read them, unless `blankQuotedNames` is set.
 */
export function stripSqlNoise(
    sql: string,
    {blankQuotedNames = false, backslashEscapes = true, spacedDoubleQuotesAreStrings = false} = {},
): string {
    // One pass, so a quote inside a comment, or a dash pair inside a string
    // or a quoted name (`AS "a--"`), doesn't start the wrong token.
    const pattern = backslashEscapes ? SQL_NOISE_RE.backslash : SQL_NOISE_RE.standard;
    return sql.replace(pattern, (token) => {
        if (token.startsWith("'")) return "''";
        if (spacedDoubleQuotesAreStrings && isSpacedDoubleQuoted(token)) return "''";
        if (token.startsWith('"') || token.startsWith('`')) {
            return blankQuotedNames ? ' ' : token;
        }
        return ' ';
    });
}

/** True for a statement that reads rows: SELECT or WITH ... SELECT. */
export function isSelectStatement(sql: string): boolean {
    return /^[\s(]*(?:SELECT|WITH)\b/i.test(stripSqlNoise(sql));
}

/**
 * The statement with and without backslash escapes in strings. A check that
 * locks columns tries both, so `'C:\'` read the MySQL way can't hide a
 * keyword from a driver that reads it the standard way, or the reverse.
 */
function noiseFreeReadings(
    sql: string,
    {blankQuotedNames = false, spacedDoubleQuotesAreStrings = false} = {},
): string[] {
    return [true, false].map((backslashEscapes) =>
        stripSqlNoise(sql, {blankQuotedNames, backslashEscapes, spacedDoubleQuotesAreStrings}),
    );
}

/**
 * A double-quoted token with a space, comma or dot: in MySQL a string, so text
 * like "FROM orders v" in it can't list a table.
 */
function isSpacedDoubleQuoted(token: string): boolean {
    return token.startsWith('"') && /[\s,.]/.test(token);
}

/** UNION, INTERSECT or EXCEPT anywhere in the statement. */
export function hasSetOperation(sql: string): boolean {
    // A quoted name such as AS `union` or AS "except" is not the operator.
    return noiseFreeReadings(sql, {blankQuotedNames: true}).some((code) =>
        /\b(?:UNION|INTERSECT|EXCEPT)\b/i.test(code),
    );
}

/**
 * A CTE (`WITH x AS (...)`) or a derived table (a subquery in FROM or JOIN).
 * MySQL reports such a column with the base table and the CTE's name as the
 * alias, so the origin alone can't tell it apart from a plain table. The
 * check is conservative: a false positive only keeps the result read-only.
 */
export function hasDerivedTable(sql: string): boolean {
    return noiseFreeReadings(sql).some(
        (stripped) =>
            /^[\s(]*WITH\b/i.test(stripped) ||
            /\b(?:FROM|JOIN)\s+(?:LATERAL\s*)?\(/i.test(stripped) ||
            /\bFROM\b[\s\S]*?,\s*(?:LATERAL\s*)?\(\s*(?:SELECT|WITH|VALUES)\b/i.test(stripped),
    );
}

/**
 * GROUP BY, HAVING, DISTINCT or an aggregate function. Each row of such a
 * result stands for several table rows, and MySQL without
 * `ONLY_FULL_GROUP_BY` returns plain columns from any one of them, so a
 * column can't be traced back to the row it would be written to. The check is
 * conservative: a false positive only keeps the result read-only.
 */
export function hasGrouping(sql: string): boolean {
    return noiseFreeReadings(sql, {blankQuotedNames: true}).some(
        (code) =>
            /\b(?:GROUP\s+BY|HAVING|DISTINCT|WITH\s+ROLLUP|GROUPING\s+SETS)\b/i.test(code) ||
            /\b(?:COUNT|SUM|AVG|MIN|MAX|TOTAL|GROUP_CONCAT|STRING_AGG|ARRAY_AGG|JSON_AGG|JSONB_AGG|JSON_ARRAYAGG|JSON_OBJECTAGG|BIT_AND|BIT_OR|BIT_XOR|BOOL_AND|BOOL_OR|EVERY|STD|STDDEV\w*|VAR_POP|VAR_SAMP|VARIANCE|ANY_VALUE|LISTAGG|XMLAGG)\s*\(/i.test(
                code,
            ),
    );
}

/** The number of table instances (table and alias) the result's columns come from. */
export function countTableInstances(sources: readonly (ColumnSource | null)[] | undefined): number {
    const ids = new Set<string>();
    for (const source of sources ?? []) if (source) ids.add(getTargetId(source));
    return ids.size;
}

function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** One identifier, bare or quoted with backticks, double quotes or brackets. */
const IDENTIFIER = '(?:`(?:[^`]|``)+`|"(?:[^"]|"")+"|\\[[^\\][]+\\]|[\\w$]+)';

/** `name` without its quotes, with doubled quote characters made single. */
function unquoteIdentifier(name: string): string {
    const quote = name[0];
    if (quote === '`' || quote === '"') return name.slice(1, -1).replaceAll(quote + quote, quote);
    return quote === '[' ? name.slice(1, -1) : name;
}

/**
 * `table` after FROM, JOIN or a comma, with up to two qualifiers and ONLY, as a
 * pattern. Its two groups are the qualifiers, outermost first.
 */
function tableReference(table: string): string {
    const part = `(${IDENTIFIER})\\s*\\.\\s*`;
    const qualifiers = `(?:${part})?(?:${part})?`;
    return `(?:\\bFROM|\\bJOIN|,)\\s*(?:ONLY\\s+)?${qualifiers}[\`"\\[]?${escapeRegExp(table)}[\`"\\]]?(?![\\w$.\`"(\\]])`;
}

/**
 * How many times the statement lists `table` after FROM, JOIN or a comma,
 * with or without a schema or database qualifier (up to two parts, as in
 * `db.dbo.orders`) and `ONLY` (PostgreSQL). Used when the driver doesn't
 * report table aliases (PostgreSQL, SQLite): a table listed twice is a
 * self-join whose columns can't be told apart.
 */
export function countTableReferences(sql: string, table: string): number {
    const pattern = new RegExp(tableReference(table), 'gi');
    return Math.max(
        ...noiseFreeReadings(sql).map((stripped) => listings(stripped, pattern).length),
    );
}

/** The matches of a `tableReference` pattern, less commas outside a FROM list. */
function listings(code: string, pattern: RegExp): RegExpExecArray[] {
    return [...code.matchAll(pattern)].filter(
        (match) => !match[0].startsWith(',') || isInFromList(code, match.index),
    );
}

/** Words that start a clause, so a FROM list ends before them. */
const CLAUSE_START =
    /^(?:SELECT|FROM|WHERE|GROUP|HAVING|ORDER|LIMIT|OFFSET|FETCH|WINDOW|QUALIFY|UNION|INTERSECT|EXCEPT|INTO|RETURNING|FOR|LOCK)$/i;

/**
 * True when the clause around `index`, not counting parenthesised parts, is
 * FROM: a comma there separates tables, not columns or arguments.
 */
function isInFromList(code: string, index: number): boolean {
    // Quoted names are single tokens; a backslash escapes a double quote, as in MySQL.
    const tokens = code
        .slice(0, index)
        .match(/`(?:[^`]|``)*`|"(?:[^"\\]|\\.|"")*"|\[[^\]]*\]|[()]|[\w$]+/g);
    let depth = 0;
    for (const token of (tokens ?? []).reverse()) {
        if (token === ')') depth++;
        else if (token === '(') {
            // The comma is inside a subquery or a function call that opens here.
            if (depth === 0) return false;
            depth--;
        } else if (depth === 0 && CLAUSE_START.test(token)) return /^FROM$/i.test(token);
    }
    return false;
}

/** Words that can follow a listed table without being its alias. */
const CLAUSE_WORD =
    /^(?:ON|USING|WHERE|JOIN|INNER|LEFT|RIGHT|FULL|OUTER|CROSS|NATURAL|STRAIGHT_JOIN|GROUP|ORDER|LIMIT|HAVING|WINDOW|FOR|LOCK|PARTITION|USE|IGNORE|FORCE|INTO|UNION|EXCEPT|INTERSECT)$/i;

/**
 * True when the statement lists `ref.table` under `ref.alias` (or under its own
 * name, when that is the alias) and in `ref.schema`. MySQL reports a view column
 * by its base table, under the view's alias, which this tells apart. Without
 * `ref.alias`, any alias counts. `dialect` gives the comment rules.
 */
export function listsTableAs(
    sql: string,
    ref: {table: string; alias?: string | null; schema?: string | null},
    defaultSchema?: string | null,
    dialect?: DialectInput,
): boolean {
    const pattern = new RegExp(
        `${tableReference(ref.table)}(?:\\s+(?:AS\\s+)?(${IDENTIFIER}))?`,
        'gi',
    );
    const options = optionsFor(dialect);
    const uncommented = maskSqlComments(sql, options).text;
    // The raw text is read too, except where `#` starts a comment: a quote in
    // one (`# it's`) would pair with a later quote and hide the FROM.
    const texts = options.hashComments ? [uncommented] : [sql, uncommented];
    const readings = texts.flatMap((text) =>
        noiseFreeReadings(text, {spacedDoubleQuotesAreStrings: true}),
    );
    // Every reading must list it, so no string or comment can fake a listing.
    return readings.every((stripped) =>
        listings(stripped, pattern).some(([, outer, inner, written]) => {
            const schema = inner ?? outer;
            return (
                (!ref.alias || sameName(declaredName(written, ref.table), ref.alias)) &&
                isSameSchema(schema ? unquoteIdentifier(schema) : defaultSchema, ref.schema)
            );
        }),
    );
}

/** The name a listed table goes by: its alias, or its own name without one. */
function declaredName(written: string | undefined, table: string): string {
    if (!written || CLAUSE_WORD.test(written)) return table;
    return unquoteIdentifier(written);
}

function sameName(a: string, b: string): boolean {
    return a.toLowerCase() === b.toLowerCase();
}

/** True unless both schemas are known and differ. */
function isSameSchema(listed: string | null | undefined, reported: string | null | undefined) {
    return !listed || !reported || sameName(listed, reported);
}

/** The distinct tables an editable column could come from, to fetch their structure. */
export function collectSourceTables(
    sources: readonly (ColumnSource | null)[] | undefined,
    options: {viewNames: ReadonlySet<string>; contextSchemas: readonly string[]},
): SourceTableRef[] {
    const tables = new Map<string, SourceTableRef>();
    for (const source of sources ?? []) {
        if (!source) continue;
        if (options.viewNames.has(source.table.toLowerCase())) continue;
        if (!isInContextSchema(source, options.contextSchemas)) continue;
        tables.set(getSourceTableKey(source), {schema: source.schema, table: source.table});
    }
    return [...tables.values()];
}

function isInContextSchema(source: ColumnSource, contextSchemas: readonly string[]): boolean {
    if (contextSchemas.length === 0) return true;
    // A source that names no schema can't be told apart from a table of
    // the same name in another one, so it is only trusted without a scope.
    if (!source.schema) return false;
    const schema = source.schema.toLowerCase();
    return contextSchemas.some((candidate) => candidate.toLowerCase() === schema);
}

function findTableColumn(meta: SourceTableMetadata, name: string): TableColumn | undefined {
    const lower = name.toLowerCase();
    return meta.columns.find((column) => column.name.toLowerCase() === lower);
}

/**
 * Decides which result columns can be edited. Returns null when the result has
 * no origin information to work with (the driver doesn't report
 * `column_sources`, or the result is not a SELECT), so the grid stays as it is.
 */
export function buildJoinEditModel(input: JoinEditInput): JoinEditModel | null {
    const {columns, sources, sql, tables, viewNames, contextSchemas} = input;
    if (!sources || sources.length !== columns.length) return null;
    if (!sources.some((source) => source !== null)) return null;
    if (!sql || !isSelectStatement(sql)) return null;

    const gridColumns = uniqueColumnLabels(columns);
    const states: ColumnEditState[] = columns.map(() => ({editable: false}));
    const lock = (index: number, state: Omit<ColumnEditState, 'editable'>) => {
        states[index] = {editable: false, ...state};
    };

    const statementReason: ColumnLockReason | null = hasSetOperation(sql)
        ? 'set-operation'
        : hasDerivedTable(sql)
          ? 'derived-table'
          : hasGrouping(sql)
            ? 'grouped'
            : null;

    // Table instances: one per table and alias.
    const aliasesByTable = new Map<string, Set<string>>();
    for (const source of sources) {
        if (!source) continue;
        const key = getSourceTableKey(source);
        const aliases = aliasesByTable.get(key) ?? new Set<string>();
        aliases.add((source.table_alias ?? '').toLowerCase());
        aliasesByTable.set(key, aliases);
    }
    const isAmbiguous = (source: ColumnSource): boolean => {
        const aliases = aliasesByTable.get(getSourceTableKey(source));
        if (aliases && aliases.size > 1 && aliases.has('')) return true;
        // Without a reported alias a self-join looks like a single table.
        if (!source.table_alias && countTableReferences(sql, source.table) > 1) return true;
        return false;
    };

    // Result column indices by table instance, to find primary keys.
    const indicesByTarget = new Map<string, number[]>();
    sources.forEach((source, index) => {
        if (!source) return;
        const id = getTargetId(source);
        indicesByTarget.set(id, [...(indicesByTarget.get(id) ?? []), index]);
    });

    const targets = new Map<string, JoinEditTarget>();
    const written = new Set<string>();

    sources.forEach((source, index) => {
        if (!source) {
            lock(index, {reason: 'no-origin'});
            return;
        }
        const table = source.table;
        if (statementReason) {
            lock(index, {reason: statementReason, table});
            return;
        }
        if (viewNames.has(table.toLowerCase())) {
            lock(index, {reason: 'view', table});
            return;
        }
        if (!isInContextSchema(source, contextSchemas)) {
            lock(index, {reason: 'other-schema', table});
            return;
        }
        if (isAmbiguous(source)) {
            lock(index, {reason: 'ambiguous-table', table});
            return;
        }
        const meta = tables.get(getSourceTableKey(source));
        if (!meta) {
            lock(index, {reason: 'metadata-unavailable', table});
            return;
        }
        const column = findTableColumn(meta, source.column);
        if (!column) {
            lock(index, {reason: 'unknown-column', table});
            return;
        }
        const pk = meta.columns.filter((c) => c.is_pk);
        if (pk.length === 0) {
            lock(index, {reason: 'no-primary-key', table});
            return;
        }
        const id = getTargetId(source);
        const siblings = indicesByTarget.get(id) ?? [];
        const pkIndices = pk.map((pkColumn) =>
            siblings.find((i) => sources[i]?.column.toLowerCase() === pkColumn.name.toLowerCase()),
        );
        if (pkIndices.some((i) => i === undefined)) {
            lock(index, {
                reason: 'primary-key-not-selected',
                table,
                primaryKey: pk.map((c) => c.name),
            });
            return;
        }
        if (column.is_pk) {
            lock(index, {reason: 'primary-key', table});
            return;
        }
        if (column.is_generated) {
            lock(index, {reason: 'generated', table});
            return;
        }
        const writeKey = `${id}${KEY_SEPARATOR}${column.name.toLowerCase()}`;
        if (written.has(writeKey)) {
            lock(index, {reason: 'duplicate-column', table});
            return;
        }
        written.add(writeKey);
        states[index] = {editable: true, targetId: id, sourceColumn: column.name, table};
        if (!targets.has(id)) {
            const resolved = pkIndices as number[];
            targets.set(id, {
                id,
                schema: source.schema,
                table,
                pkColumns: pk.map((c) => c.name),
                pkLabels: resolved.map((i) => gridColumns[i]),
                pkIndices: resolved,
            });
        }
    });

    const pkLabels = [...new Set([...targets.values()].flatMap((target) => target.pkLabels))];

    const columnMetadata: TableColumn[] = columns.map((_, index) => {
        const state = states[index];
        const source = sources[index];
        const meta = source ? tables.get(getSourceTableKey(source)) : undefined;
        const original = source && meta ? findTableColumn(meta, source.column) : undefined;
        return {
            name: gridColumns[index],
            data_type: original?.data_type ?? '',
            is_pk: pkLabels.includes(gridColumns[index]),
            is_nullable: original?.is_nullable ?? true,
            is_auto_increment: false,
            // The grid never writes a generated column, which is what a locked
            // column needs too.
            is_generated: !state.editable,
            character_maximum_length: original?.character_maximum_length,
            numeric_precision: original?.numeric_precision,
            numeric_scale: original?.numeric_scale,
            comment: original?.comment,
            full_type: original?.full_type,
        };
    });

    return {
        gridColumns,
        columnStates: states,
        targets: [...targets.values()],
        pkLabels,
        hasEditable: targets.size > 0,
        columnMetadata,
    };
}

/**
 * True when the cell can't be edited in this row: its column is locked, or
 * its table has no row here (a LEFT JOIN that found no match leaves the
 * primary key NULL).
 */
export function isJoinCellLocked(
    model: JoinEditModel,
    row: readonly unknown[],
    columnIndex: number,
): boolean {
    const state = model.columnStates[columnIndex];
    if (!state?.editable) return true;
    const target = model.targets.find((t) => t.id === state.targetId);
    if (!target) return true;
    return target.pkIndices.some((i) => row[i] === null || row[i] === undefined);
}

/**
 * The other result rows that show the same row of the table `columnLabel`
 * belongs to (a 1:N join repeats the parent row), as the grid's row identity.
 * An edit staged on one of them is staged on all of them, so every copy shows
 * the pending value and one UPDATE covers them.
 */
export function findSiblingRowIdentities(
    model: JoinEditModel,
    rows: readonly (readonly unknown[])[],
    rowIdentity: Record<string, unknown>,
    columnLabel: string,
): Record<string, unknown>[] {
    const columnIndex = model.gridColumns.indexOf(columnLabel);
    const state = model.columnStates[columnIndex];
    const target = model.targets.find((t) => t.id === state?.targetId);
    if (!target) return [];

    const targetKey = serializePkKey(
        Object.fromEntries(target.pkLabels.map((label) => [label, rowIdentity[label]])),
    );
    const identityIndices = model.pkLabels.map((label) => model.gridColumns.indexOf(label));
    const ownKey = serializePkKey(rowIdentity);

    const siblings = new Map<string, Record<string, unknown>>();
    for (const row of rows) {
        const rowTargetKey = serializePkKey(
            Object.fromEntries(
                target.pkLabels.map((label, i) => [label, row[target.pkIndices[i]]]),
            ),
        );
        if (rowTargetKey !== targetKey) continue;
        const identity = buildPkMap(model.pkLabels, row as unknown[], identityIndices);
        const key = serializePkKey(identity);
        if (key !== ownKey) siblings.set(key, identity);
    }
    return [...siblings.values()];
}

export interface JoinStagedChange {
    /** The row identity the grid staged the change under (grid labels). */
    pkVal: Record<string, unknown>;
    /** The grid label of the edited column. */
    colName: string;
    newVal: unknown;
}

export interface JoinUpdate {
    target: JoinEditTarget;
    pkMap: Record<string, unknown>;
    column: string;
    newVal: unknown;
}

function sameStagedValue(a: unknown, b: unknown): boolean {
    if (Object.is(a, b)) return true;
    try {
        return JSON.stringify(a) === JSON.stringify(b);
    } catch {
        // BigInt and the like: not serializable, so not provably the same.
        return false;
    }
}

/** The table row an UPDATE writes: the physical row, not the alias that shows it. */
export function getJoinRowKey({target, pkMap}: Pick<JoinUpdate, 'target' | 'pkMap'>): string {
    return `${(target.schema ?? '').toLowerCase()}${KEY_SEPARATOR}${target.table}${KEY_SEPARATOR}${serializePkKey(pkMap)}`;
}

/** One column of the table row `rowKey` identifies. */
export function getJoinCellKey(rowKey: string, column: string): string {
    return `${rowKey}${KEY_SEPARATOR}${column}`;
}

function joinWriteKey(update: JoinUpdate): string {
    return getJoinCellKey(getJoinRowKey(update), update.column);
}

/** Two staged values address the same cell of the same table row. */
export class JoinUpdateConflictError extends Error {
    readonly table: string;
    readonly column: string;

    constructor(table: string, column: string) {
        super(
            `"${table}"."${column}" is edited to different values in the same row (the table appears more than once in the result). Edit it in one place only.`,
        );
        this.name = 'JoinUpdateConflictError';
        this.table = table;
        this.column = column;
    }
}

/**
 * The UPDATE a staged change becomes, or null when the save would drop it: its
 * column is locked, or its table has no complete key in that row.
 */
export function resolveJoinChange(
    model: JoinEditModel,
    change: JoinStagedChange,
): JoinUpdate | null {
    const index = model.gridColumns.indexOf(change.colName);
    const state = model.columnStates[index];
    if (!state?.editable || !state.sourceColumn) return null;
    const target = model.targets.find((t) => t.id === state.targetId);
    if (!target) return null;

    // Entries, not an object literal: a column called `__proto__` is a key.
    const entries = target.pkColumns.map(
        (pkColumn, i) => [pkColumn, change.pkVal[target.pkLabels[i]]] as const,
    );
    if (entries.some(([, value]) => value === null || value === undefined)) return null;
    return {
        target,
        pkMap: Object.fromEntries(entries),
        column: state.sourceColumn,
        newVal: change.newVal,
    };
}

/**
 * Turns the staged cell changes into UPDATEs, one per table row and column.
 * Changes that address the same table row (the copies a 1:N join shows) are
 * written once. A table that appears twice (a self-join) can show the same row
 * under two aliases: the same value is written once, different values throw
 * `JoinUpdateConflictError` before anything is written.
 */
export function planJoinUpdates(
    model: JoinEditModel,
    changes: readonly JoinStagedChange[],
): JoinUpdate[] {
    const updates = new Map<string, JoinUpdate>();
    for (const change of changes) {
        const update = resolveJoinChange(model, change);
        if (!update) continue;
        const key = joinWriteKey(update);
        const previous = updates.get(key);
        if (previous && !sameStagedValue(previous.newVal, update.newVal)) {
            throw new JoinUpdateConflictError(update.target.table, update.column);
        }
        updates.set(key, update);
    }
    return [...updates.values()];
}

/**
 * The cells the staged changes write (physical cell to its values; a table
 * shown under two aliases can hold two different staged values); the ones the
 * save would drop are left out.
 */
export function joinWriteCells(
    model: JoinEditModel,
    changes: readonly JoinStagedChange[],
): Map<string, unknown[]> {
    const cells = new Map<string, unknown[]>();
    for (const change of changes) {
        const update = resolveJoinChange(model, change);
        if (!update) continue;
        const key = joinWriteKey(update);
        const values = cells.get(key);
        if (values) values.push(update.newVal);
        else cells.set(key, [update.newVal]);
    }
    return cells;
}

/**
 * `pending` without the staged changes that write one of `cells` with the same
 * value. A 1:N join stages one edit on every result row that shows the table
 * row, so clearing one of them (saved, or rolled back) has to clear all of
 * them. Other edits, also on those rows, stay.
 */
export function removeJoinCellCopies<
    T extends {pkOriginalValue: unknown; changes: Record<string, unknown>},
>(
    model: JoinEditModel,
    pending: Readonly<Record<string, T>>,
    cells: ReadonlyMap<string, readonly unknown[]>,
): Record<string, T> {
    const next: Record<string, T> = {};
    for (const [rowKey, entry] of Object.entries(pending)) {
        const changes = Object.fromEntries(
            Object.entries(entry.changes).filter(([colName, newVal]) => {
                const update = resolveJoinChange(model, {
                    pkVal: entry.pkOriginalValue as Record<string, unknown>,
                    colName,
                    newVal,
                });
                if (!update) return true;
                const key = joinWriteKey(update);
                return !cells.get(key)?.some((value) => sameStagedValue(value, newVal));
            }),
        );
        if (Object.keys(changes).length > 0) next[rowKey] = {...entry, changes};
    }
    return next;
}
