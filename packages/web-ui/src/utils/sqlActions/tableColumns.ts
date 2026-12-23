import type {RelationRequest, RelationResolver} from '@/utils/sqlDiagnostics';
import type {FromSource} from './fromClause';
import type {LocalTableChecker} from './scriptTables';
import type {SqlToken} from './tokens';

/** The metadata key of a table: `name`, or `schema.name` when it is qualified. */
export function tableColumnsKey(table: RelationRequest): string {
    return table.schema ? `${table.schema}.${table.name}` : table.name;
}

/** A source that names a table the database stores. */
export type DatabaseSource = FromSource & {table: RelationRequest; qualifier: SqlToken};

/** A table the database stores: not a CTE, derived table, table function or script table. */
export function isDatabaseTable(
    source: FromSource,
    isLocalTable: LocalTableChecker,
): source is DatabaseSource {
    const {table, qualifier} = source;
    return Boolean(table && qualifier && !isLocalTable(table, qualifier.start));
}

/**
 * The loaded columns of `table`, by exact own key. The key holds the folded
 * name, so in PostgreSQL `"Users"` is not `users`.
 */
export function findLoadedColumns(
    table: RelationRequest,
    tableColumns: Record<string, string[]>,
): string[] | undefined {
    const key = tableColumnsKey(table);
    const columns = Object.hasOwn(tableColumns, key) ? tableColumns[key] : undefined;
    return columns?.length ? columns : undefined;
}

/** The loaded columns of a source's database table, or undefined. */
export function findSourceColumns(
    source: FromSource,
    tableColumns: Record<string, string[]>,
    isLocalTable: LocalTableChecker,
): string[] | undefined {
    if (!isDatabaseTable(source, isLocalTable)) return undefined;
    return findLoadedColumns(source.table, tableColumns);
}

/** The distinct tables of `sources`, without derived tables, CTEs and created tables. */
export function findSourceTables(
    sources: readonly FromSource[],
    isLocalTable: LocalTableChecker,
): RelationRequest[] {
    const tables = new Map<string, RelationRequest>();
    for (const source of sources) {
        if (isDatabaseTable(source, isLocalTable)) {
            tables.set(tableColumnsKey(source.table), source.table);
        }
    }
    return [...tables.values()];
}

/** The loaded columns: all of them, or only those `SELECT *` returns. */
interface LoadOptions {
    starColumns?: boolean;
}

/**
 * Looks up the columns of `tables`, keyed by `name` or `schema.name`. Tables
 * the resolver does not know, or that fail to load, are left out.
 */
export async function loadTableColumns(
    resolveRelation: RelationResolver,
    tables: readonly RelationRequest[],
    {starColumns = false}: LoadOptions = {},
): Promise<Record<string, string[]>> {
    const results = await Promise.allSettled(
        tables.map(async (table) => ({table, lookup: await resolveRelation(table)})),
    );
    const entries: Array<[string, string[]]> = [];
    for (const result of results) {
        if (result.status !== 'fulfilled') continue;
        const {table, lookup} = result.value;
        if (lookup.status !== 'found') continue;
        const hidden = new Set(starColumns ? lookup.invisible : []);
        const columns = lookup.columns.filter((column) => !hidden.has(column));
        if (columns.length > 0) entries.push([tableColumnsKey(table), columns]);
    }
    // `fromEntries` keeps a table named `__proto__` as an own key.
    return Object.fromEntries(entries);
}
