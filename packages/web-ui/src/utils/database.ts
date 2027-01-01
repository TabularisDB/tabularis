import type {DriverCapabilities, PluginManifest} from '@/types/plugins';
import {uriPassthroughEnabled} from './connectionStringParser';

export interface TableDataChangeScope {
    schema?: string;
    database?: string;
}

/**
 * Returns true when a driver supports cross-database access from a single connection
 * (e.g. MySQL). Postgres uses schemas; SQLite/DuckDB are file-based or folder-based.
 */
export function isMultiDatabaseCapable(
    capabilities: DriverCapabilities | null | undefined,
): boolean {
    if (!capabilities) return false;
    if (capabilities.no_connection_required) return false;
    // A flat single-database store (e.g. Meilisearch) has nothing to select.
    if (capabilities.single_database) return false;
    return (
        capabilities.file_based === false &&
        !capabilities.folder_based &&
        capabilities.schemas === false
    );
}

/**
 * Returns true when a schema-based driver (e.g. PostgreSQL) is eligible to
 * browse multiple databases on one connection, driving a nested
 * database -> schema -> table tree instead of MySQL-style flat
 * database -> table. Capability-only check — mirrors `isMultiDatabaseCapable`
 * but for `schemas === true` drivers. Use this to decide whether the
 * connection dialog's database picker should be offered at all.
 */
export function isSchemaBasedMultiDbCapable(
    capabilities: DriverCapabilities | null | undefined,
): boolean {
    if (!capabilities) return false;
    if (capabilities.no_connection_required) return false;
    if (capabilities.single_database) return false;
    return (
        capabilities.file_based === false &&
        !capabilities.folder_based &&
        capabilities.schemas === true
    );
}

/**
 * Returns true when a saved connection's persisted `database` value signals
 * an explicit opt-in to database-selection browsing.
 *
 * Flat multi-db drivers (MySQL) have no other mode, so a plain non-empty
 * string is already an explicit one-element selection — capability alone is
 * the gate, matching `usesMultiDatabaseLayout`.
 *
 * Schema-based multi-db drivers (PostgreSQL) are different: every existing
 * connection already has a required, non-empty `database` string from the
 * traditional single-database mode this feature adds onto, so that shape
 * can't be reused as the opt-in signal without misreading every existing
 * Postgres connection as "selected exactly this one database" and routing
 * it through the new nested database -> schema -> table layout instead of
 * the schema-only one it has always used. Only an array (any length,
 * including one) or an empty string ("all databases") signals an explicit
 * opt-in for these drivers; a plain non-empty string keeps meaning "the one
 * database this connection always pointed at."
 */
export function hasOptedIntoDatabaseSelection(
    capabilities: DriverCapabilities | null | undefined,
    dbParam: string | string[],
): boolean {
    if (isMultiDatabaseCapable(capabilities)) return true;
    if (isSchemaBasedMultiDbCapable(capabilities)) {
        return Array.isArray(dbParam) || dbParam === '';
    }
    return false;
}

/**
 * Returns true when the connection modal shows a flat multi-database driver's
 * database input on its Databases tab.
 *
 * Such a driver (`isMultiDatabaseCapable`) saves the databases picked on that
 * tab in `database` (`""` = all databases), so the General tab has no Database
 * input for it. A plugin opts in by declaring `connection_fields.database`
 * without `hidden`, for a value it needs besides the selection, such as the
 * `namespace/database` a SurrealDB user signs in to. The connection saves it as
 * `default_database`, which the host sends as `database` while no database is
 * selected. Built-in drivers declare no connection fields, so they never show it.
 */
export function hasDefaultDatabaseInput(
    driver: Pick<PluginManifest, 'capabilities' | 'connection_fields'> | null | undefined,
): boolean {
    if (!driver || !isMultiDatabaseCapable(driver.capabilities)) return false;
    // A passthrough URI carries the database, as on the General tab.
    if (uriPassthroughEnabled(driver.capabilities)) return false;
    const field = driver.connection_fields?.database;
    return Boolean(field) && field?.hidden !== true;
}

/**
 * Returns true when a schema-based driver (e.g. PostgreSQL) is being browsed
 * across multiple databases on one connection. Unlike `isMultiDatabaseCapable`
 * (flat database -> table drivers like MySQL), this drives a nested
 * database -> schema -> table tree.
 *
 * Mirrors `usesMultiDatabaseLayout`'s selection-driven gating: it only
 * activates once the connection has an explicit database selection, so a
 * plain single-database Postgres connection (no selection at all) keeps
 * using today's flat schema-only layout untouched.
 */
export function isSchemaBasedMultiDb(
    capabilities: DriverCapabilities | null | undefined,
    selectedDatabases: string[],
): boolean {
    return isSchemaBasedMultiDbCapable(capabilities) && selectedDatabases.length >= 1;
}

/**
 * Resolves the database value to store on a query-history entry, so replay
 * reopens the tab scoped to the same database the query originally ran against.
 *
 * The schema is a different qualifier and must NEVER leak in here: replay passes
 * this value as a real connection database override, so a schema name like
 * `"public"` would make replay try to connect to a database literally named
 * `"public"`. For a plain single-database connection the
 * tab has no per-tab database, so this returns `undefined` and replay uses the
 * connection's own database — the behavior it always had before multi-database
 * support.
 *
 * `isMultiDb` is `usesMultiDatabaseLayout` (flat multi-db only — it is always
 * `false` for schema-based drivers, whose nested tabs carry an explicit
 * `database` instead). For a flat multi-db tab the database lives in the tab's
 * `schema` field (reused), so that is preferred over the connection-level active
 * database so a query run on a non-primary database replays against that
 * database, not the primary. A flat multi-db tab with neither field runs on
 * `querySchema` (`resolveTabQuerySchema`, the database the toolbar selector
 * shows), which can differ from the connection's active database once the
 * database list is refreshed, so that is recorded before the active database
 * (#1674).
 */
export function resolveHistoryDatabase(
    tab: {database?: string | null; schema?: string | null},
    isMultiDb: boolean,
    activeDatabaseName: string | null | undefined,
    querySchema?: string | null,
): string | undefined {
    if (tab.database) return tab.database;
    if (isMultiDb) {
        return tab.schema || querySchema || activeDatabaseName || undefined;
    }
    return undefined;
}

/**
 * The database override to pass when replaying, duplicating, or editing a saved
 * query.
 *
 * Earlier versions stored the active schema (such as `"public"`) in
 * `SavedQuery.database` for schema-based drivers like PostgreSQL, which made
 * replay try to connect to a database literally named after the schema
 * (tabularis-postgresql-plugin#242). When the connection uses schemas in a
 * non-flat layout and `savedDatabase` matches a known schema rather than a
 * known database, omit it so the query runs on the connection's own database.
 */
export function resolveSavedQueryDatabase(
    savedDatabase: string | null | undefined,
    options: {
        isMultiDb: boolean;
        supportsSchemas: boolean;
        schemas: string[];
        databases: string[];
        availableDatabases?: string[];
        activeDatabaseName?: string | null;
        activeSchema?: string | null;
    },
): string | undefined {
    if (!savedDatabase) return undefined;
    if (options.isMultiDb || !options.supportsSchemas) return savedDatabase;
    if (
        options.databases.includes(savedDatabase) ||
        options.availableDatabases?.includes(savedDatabase) ||
        savedDatabase === options.activeDatabaseName
    ) {
        return savedDatabase;
    }
    // When only a subset of databases is selected and the complete server
    // catalog is unavailable, keep the stored name rather than stripping a
    // real unselected database that happens to share a schema name.
    if (options.databases.length > 0 && !options.availableDatabases) {
        return savedDatabase;
    }
    if (options.schemas.includes(savedDatabase) || savedDatabase === options.activeSchema) {
        return undefined;
    }
    return savedDatabase;
}

interface TabDatabaseTarget {
    schema?: string | null;
    database?: string | null;
}

/**
 * The database a tab runs on in the flat multi-database layout
 * (`usesMultiDatabaseLayout`), for the tab title and the toolbar selector.
 *
 * That layout keeps the tab's database in `schema`, but a tab opened from a
 * saved query or a history entry before #1114 (and restored from storage)
 * may carry it in `database` only, which the backend still runs the query on.
 * Reading both keeps what the tab shows on the database it runs on; only a
 * tab with neither falls back to the first selected database.
 */
export function resolveFlatMultiDbTabDatabase(
    tab: TabDatabaseTarget | null | undefined,
    selectedDatabases: string[],
): string | undefined {
    return tab?.schema || tab?.database || selectedDatabases[0] || undefined;
}

/**
 * The schema a tab's query runs on (the `schema` sent with `execute_query` and
 * the other calls that run the tab's SQL).
 *
 * In the flat multi-database layout this is the database the toolbar selector
 * shows (`resolveFlatMultiDbTabDatabase`), so a tab that carries no database
 * of its own (a console opened from the keyboard shortcut or the empty editor)
 * runs on the database it displays instead of on none, which made MySQL answer
 * "No database selected" until the same database was picked again (#1674).
 * Other layouts keep the tab's schema, falling back to the connection's
 * active schema.
 */
export function resolveTabQuerySchema(
    tab: TabDatabaseTarget | null | undefined,
    isMultiDb: boolean,
    selectedDatabases: string[],
    activeSchema: string | null | undefined,
): string | null | undefined {
    if (isMultiDb) {
        return resolveFlatMultiDbTabDatabase(tab, selectedDatabases) ?? activeSchema;
    }
    return tab?.schema ?? activeSchema;
}

/**
 * The tab fields to set when the toolbar selector picks `database` in the flat
 * multi-database layout. `database` is cleared so a leftover per-tab database
 * override (from a saved query) cannot keep the next run on the old database.
 */
export function selectFlatMultiDbTabDatabase(database: string): {
    schema: string;
    database: undefined;
} {
    return {schema: database, database: undefined};
}

/**
 * Moves a `database` target into `schema` for a tab opened in the flat
 * multi-database layout, where `schema` is the field the tab title, the
 * toolbar selector, autocomplete and query history read. Saved queries and
 * history entries hand the database over as `database` (the field replay
 * uses), so without this their tab showed the first selected database while
 * running on the saved one (#1114). Other layouts are returned unchanged, so
 * a schema-based multi-db tab keeps `database` and `schema` side by side.
 */
export function toFlatMultiDbTabTarget<T extends TabDatabaseTarget>(
    input: T,
    isMultiDb: boolean,
): T {
    if (!isMultiDb || !input.database || input.schema) return input;
    return {...input, schema: input.database, database: undefined};
}

export function getTableDataChangeScope(
    capabilities: DriverCapabilities | null | undefined,
    tabSchema: string | null | undefined,
    activeSchema: string | null | undefined,
    tabDatabase?: string | null,
): TableDataChangeScope {
    if (capabilities?.schemas === true && tabDatabase) {
        // Schema-based multi-db (nested): the database pool AND the Postgres
        // schema are both needed at once, unlike the flat/schema-only branches
        // below which only ever resolve one qualifier. A plain single-database
        // Postgres tab never has `tabDatabase` set, so it keeps falling through
        // to the schemas-only branch unchanged.
        const schema = tabSchema ?? activeSchema;
        return schema ? {database: tabDatabase, schema} : {database: tabDatabase};
    }

    if (isMultiDatabaseCapable(capabilities) && tabSchema) {
        return {database: tabSchema};
    }

    if (capabilities?.schemas === true) {
        const schema = tabSchema ?? activeSchema;
        return schema ? {schema} : {};
    }

    return {};
}

/**
 * Returns true when an open connection should use the multi-database
 * presentation (db-qualified queries, per-database sidebar tree).
 *
 * `selectedDatabases` is populated only by the multi-database connect path,
 * so any non-empty value means the connection was opened in that mode — this
 * includes "all databases" connections that currently expose a single
 * database, which still have no default schema and need qualified queries.
 */
export function usesMultiDatabaseLayout(
    capabilities: DriverCapabilities | null | undefined,
    selectedDatabases: string[],
): boolean {
    return isMultiDatabaseCapable(capabilities) && selectedDatabases.length >= 1;
}

/**
 * Returns true when the database param is an array (multi-database selection).
 */
export function isMultiDatabaseSelection(db: string | string[]): db is string[] {
    return Array.isArray(db);
}

/**
 * Normalizes a database param (string or string[]) into an array of database names.
 * An empty string or empty array returns an empty array.
 */
export function getDatabaseList(db: string | string[]): string[] {
    if (Array.isArray(db)) {
        return db;
    }
    return db ? [db] : [];
}

/**
 * Returns the primary (first) database name from a string or string[].
 * Falls back to '' when the array is empty or the string is empty.
 */
export function getEffectiveDatabase(db: string | string[]): string {
    if (Array.isArray(db)) {
        return db[0] ?? '';
    }
    return db;
}

/** What a missing database means for the open session, not the saved connection. */
export type MissingDatabaseDecision =
    {kind: 'ignore'} | {kind: 'prune'; remaining: string[]; persist: boolean} | {kind: 'tear-down'};

/**
 * Databases the open session is showing. A plain single-database connection
 * keeps the name in `databaseName` and leaves `selectedDatabases` empty.
 */
export function sessionDatabaseNames(
    selectedDatabases: readonly string[],
    databaseName: string,
): string[] {
    if (selectedDatabases.length > 0) return [...selectedDatabases];
    const name = databaseName.trim();
    return name ? [name] : [];
}

/**
 * One named database disappeared. Prune it when the session still has others.
 * Tear the session down when it was the only one — the saved connection is
 * not rewritten, so recreating the database connects again. All-databases
 * mode keeps its list in memory and must not persist a fixed subset.
 */
export function decideMissingDatabase(
    selected: readonly string[],
    missing: string,
    allDatabasesMode: boolean,
): MissingDatabaseDecision {
    const name = missing.trim();
    if (!name || !selected.includes(name)) return {kind: 'ignore'};
    const remaining = selected.filter((database) => database !== name);
    if (remaining.length === 0) return {kind: 'tear-down'};
    return {kind: 'prune', remaining, persist: !allDatabasesMode};
}

/**
 * Reconciles a saved database selection against the databases that actually
 * exist on the server. Preserves the saved order; entries that no longer
 * exist are reported in `removed` so callers can persist the pruned list.
 */
export function reconcileDatabaseSelection(
    saved: string[],
    available: string[],
): {selection: string[]; removed: string[]} {
    const availableSet = new Set(available);
    const selection: string[] = [];
    const removed: string[] = [];
    for (const db of saved) {
        if (availableSet.has(db)) {
            selection.push(db);
        } else {
            removed.push(db);
        }
    }
    return {selection, removed};
}
