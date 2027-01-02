// Join conditions built from foreign keys, for the SQL editor's autocomplete.

import type {DriverCapabilities, PluginManifest} from '@/types/plugins';
import type {ForeignKey} from '@/types/schema';
import {quoteIdentifierIfNeeded} from './identifiers';
import {isDialect, type Dialect} from './sqlSplitter';
import {resolveSqlSyntax} from './sqlSyntax';

type DriverRef = string | PluginManifest | DriverCapabilities | null | undefined;

/**
 * The SQL dialect of a connection: that of its resolved syntax, where a
 * declared `sql_syntax.extends` wins over `sql_dialect`, or a bare driver id
 * that names a dialect. `undefined` when it cannot be told: a manifest that
 * declares none is not taken for PostgreSQL here, since the rules that hang on
 * this answer would take the case-insensitive match away from its tables.
 */
export function connectionDialect(driver: DriverRef): Dialect | undefined {
    if (typeof driver === 'object' && driver !== null) return resolveSqlSyntax(driver).dialect;
    return isDialect(driver) ? driver : undefined;
}

/** A table of the query, with what a join condition is built from. */
export interface JoinTable {
    name: string;
    /** Schema (or database) that holds the table, when known. */
    schema?: string | null;
    /** How the query refers to the table: its alias or its name, as written. */
    qualifier: string;
    /** The rows `get_foreign_keys` returns for the table. */
    foreignKeys: readonly ForeignKey[];
    /** The table's primary-key columns. */
    primaryKey: readonly string[];
}

export interface JoinCondition {
    /** The condition as it is inserted after `ON`: `c.id = o.customer_id`. */
    condition: string;
    /** The foreign key behind it: `orders (customer_id) → customers (id)`. */
    detail: string;
}

// The identifier forms `parseTablesFromQuery` reads, so a qualifier matched
// here is spelled like the `qualifier` of the parsed table.
const IDENTIFIER = '"(?:[^"]|"")*"|`[^`]+`|[a-zA-Z_][a-zA-Z0-9_]*';
const EMPTY_JOIN_ON = new RegExp(
    `\\b(?:straight_)?join\\s+(?!(?:lateral|only)\\b)(?:(?:${IDENTIFIER})\\.)?(${IDENTIFIER})` +
        `(?:\\s+(?:as\\s+)?(${IDENTIFIER}))?\\s+on\\s+$`,
    'i',
);

/**
 * The qualifier (alias, or table name without one) of the table being joined
 * when `text` ends right after `JOIN <table> [[AS] alias] ON`, with nothing of
 * the condition written yet; otherwise `null`. Any other `ON` (`ON CONFLICT`,
 * a second `ON` behind a finished condition, ...) is not the start of a join
 * condition and does not match.
 */
export function joinedQualifierAtEmptyOn(text: string): string | null {
    const match = EMPTY_JOIN_ON.exec(text);
    return match ? (match[2] ?? match[1]) : null;
}

interface KeyColumn {
    name: string;
    refColumn: string;
}

interface Key {
    refTable: string;
    refSchema?: string | null;
    columns: KeyColumn[];
}

/** A table by the name and schema the connection lists it under. */
type TableName = Pick<JoinTable, 'name' | 'schema'>;

const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * Groups one table's foreign-key rows into its keys. A driver returns one row
 * per key column; the rows of a composite key share a `name` and a referenced
 * table, and are ordered by `seq_in_fk`, falling back to row order. A row
 * without a name is a key of its own: nothing says it belongs with another.
 * Rows that are not foreign-key shaped are ignored.
 */
function groupKeys(rows: readonly ForeignKey[]): Key[] {
    const grouped = new Map<string | number, Array<{row: ForeignKey; position: number}>>();
    rows.forEach((row, position) => {
        if (typeof row.column_name !== 'string' || row.column_name === '') return;
        if (typeof row.ref_table !== 'string' || row.ref_table === '') return;
        const id = row.name ? JSON.stringify([row.name, row.ref_table]) : position;
        const group = grouped.get(id);
        if (group) group.push({row, position});
        else grouped.set(id, [{row, position}]);
    });

    return [...grouped.values()].map((group) => {
        const ordered = [...group].sort((a, b) => {
            const aSeq = a.row.seq_in_fk ?? Number.MAX_SAFE_INTEGER;
            const bSeq = b.row.seq_in_fk ?? Number.MAX_SAFE_INTEGER;
            return aSeq !== bSeq ? aSeq - bSeq : a.position - b.position;
        });
        const [{row: first}] = ordered;
        return {
            refTable: first.ref_table,
            refSchema: first.ref_schema,
            columns: ordered.map(({row}) => ({
                name: row.column_name,
                refColumn: typeof row.ref_column === 'string' ? row.ref_column : '',
            })),
        };
    });
}

/**
 * True when `key` points at `table`. A key whose driver reports no
 * `ref_schema` (MySQL, SQLite, plugins that omit it) is matched by table name
 * alone: MySQL reports none even for a key into another database, so assuming
 * the declaring table's schema would hide such a key.
 *
 * With `exactNames` (PostgreSQL) a key points at the table and the schema it
 * spells and at no other: `customers` is not `"Customers"`, and `sales` is not
 * `"Sales"`, whether or not the connection lists the table.
 *
 * Elsewhere names that differ only by case can still be two tables (MySQL's
 * `Clients` and `clients` on a case-sensitive file system). When one of
 * `knownTables` carries exactly the name the key gives, the key points at that
 * table and not at the other. Without one the match ignores case: SQLite
 * reports the name as the key's declaration spells it, and a table missing
 * from the loaded list carries the name as the query was read.
 */
function references(
    key: Key,
    table: TableName,
    knownTables: readonly TableName[],
    exactNames: boolean,
): boolean {
    if (exactNames) {
        return (
            key.refTable === table.name &&
            (!key.refSchema || !table.schema || key.refSchema === table.schema)
        );
    }

    const inKeySchema = (candidate: TableName): boolean =>
        !key.refSchema || !candidate.schema || sameName(key.refSchema, candidate.schema);

    if (!sameName(key.refTable, table.name) || !inKeySchema(table)) return false;
    return (
        key.refTable === table.name ||
        !knownTables.some((known) => known.name === key.refTable && inKeySchema(known))
    );
}

/**
 * The referenced columns of `key`, in key order. SQLite reports an empty
 * `ref_column` for a key declared without a column list (`REFERENCES t`),
 * which points at the primary key of `t`. That is resolved for a
 * single-column key onto a single-column primary key; for a composite key the
 * column order is not known, so it yields no condition.
 */
function referencedColumns(key: Key, table: JoinTable): string[] | null {
    if (key.columns.every((column) => column.refColumn !== '')) {
        return key.columns.map((column) => column.refColumn);
    }
    if (key.columns.length === 1 && table.primaryKey.length === 1) {
        return [table.primaryKey[0]];
    }
    return null;
}

/**
 * The tables among `joined` and `earlier` whose primary key a condition
 * needs: the ones a single-column key between them references without naming
 * a column (see `referencedColumns`). Every other key carries its own
 * referenced columns, so its tables need nothing read. `knownTables` and
 * `driver` are what `buildJoinConditions` gets, so the two agree on which
 * table a key points at.
 */
export function primaryKeyTargets(
    joined: JoinTable,
    earlier: readonly JoinTable[],
    knownTables: readonly TableName[] = [],
    driver?: DriverRef,
): JoinTable[] {
    const exactNames = connectionDialect(driver) === 'postgres';
    const targets = new Set<JoinTable>();
    const collect = (source: JoinTable, target: JoinTable): void => {
        for (const key of groupKeys(source.foreignKeys)) {
            if (key.columns.length === 1 && key.columns[0].refColumn === '') {
                if (references(key, target, knownTables, exactNames)) targets.add(target);
            }
        }
    };
    for (const table of earlier) {
        collect(joined, table);
        collect(table, joined);
    }
    return [...targets];
}

/**
 * One condition per foreign key between `joined` and each of the `earlier`
 * tables of the query, in both directions: a key `joined` declares and a key
 * that references it. The column of `joined` is always the left operand and a
 * composite key becomes one `a = b AND c = d` condition.
 *
 * Tables are qualified the way the query writes them; column names come from
 * metadata and are quoted for the driver's dialect only when they need it.
 * `knownTables` are the tables the connection lists: they tell a key's
 * referenced table from one whose name differs only by case. On PostgreSQL
 * the names themselves do (see `references`).
 */
export function buildJoinConditions(
    joined: JoinTable,
    earlier: readonly JoinTable[],
    driver: DriverRef,
    knownTables: readonly TableName[] = [],
): JoinCondition[] {
    const quote = (name: string): string => quoteIdentifierIfNeeded(name, driver);
    const exactNames = connectionDialect(driver) === 'postgres';
    const conditions: JoinCondition[] = [];
    const seen = new Set<string>();

    const addKeys = (source: JoinTable, target: JoinTable): void => {
        for (const key of groupKeys(source.foreignKeys)) {
            if (!references(key, target, knownTables, exactNames)) continue;
            const refColumns = referencedColumns(key, target);
            if (!refColumns) continue;

            const condition = key.columns
                .map((column, index) => {
                    const declared = `${source.qualifier}.${quote(column.name)}`;
                    const referenced = `${target.qualifier}.${quote(refColumns[index])}`;
                    return source === joined
                        ? `${declared} = ${referenced}`
                        : `${referenced} = ${declared}`;
                })
                .join(' AND ');
            if (seen.has(condition)) continue;
            seen.add(condition);

            const columns = key.columns.map((column) => column.name).join(', ');
            conditions.push({
                condition,
                detail: `${source.name} (${columns}) → ${target.name} (${refColumns.join(', ')})`,
            });
        }
    };

    for (const table of earlier) {
        addKeys(joined, table);
        addKeys(table, joined);
    }
    return conditions;
}
