import type {DriverCapabilities, PluginManifest} from '@/types/plugins';
import {isDialect} from './sqlSplitter';

export function isLocalDriver(capabilities?: DriverCapabilities | null): boolean {
    return capabilities?.file_based === true || capabilities?.folder_based === true;
}

/** Path a file-based driver declaring `in_memory` opens as a temporary database. */
export const IN_MEMORY_DATABASE = ':memory:';

export function supportsInMemoryDatabase(capabilities?: DriverCapabilities | null): boolean {
    return (
        capabilities?.file_based === true &&
        (capabilities.in_memory === true || capabilities.inMemory === true)
    );
}

export function supportsAlterColumn(capabilities?: DriverCapabilities | null): boolean {
    return capabilities?.alter_column === true;
}

/** The driver's DDL builders accept a column description (ColumnDefinition.comment). */
export function supportsColumnComments(capabilities?: DriverCapabilities | null): boolean {
    return capabilities?.column_comments === true;
}

/** The plugin builds its own drop statement through the optional get_drop_table_sql RPC. */
export function supportsPluginDropTableSql(capabilities?: DriverCapabilities | null): boolean {
    return capabilities?.drop_table_sql === true;
}

export function supportsCreateForeignKeys(capabilities?: DriverCapabilities | null): boolean {
    return capabilities?.create_foreign_keys === true;
}

export function supportsExplain(capabilities?: DriverCapabilities | null): boolean {
    return capabilities?.explain === true;
}

/**
 * Dialects the host's generic statistics / value picker SQL is written for:
 * `COUNT(DISTINCT col)`, `MIN` / `MAX`, `GROUP BY col ORDER BY 2 DESC, 1
 * LIMIT n`. `mssql` and `oracle` have no `LIMIT`, and `generic` promises no
 * particular syntax.
 */
const GENERIC_SQL_DIALECTS: ReadonlySet<string> = new Set(['postgres', 'mysql', 'sqlite']);

/**
 * True when the driver explicitly declares a dialect the host's generic SQL
 * runs on, through `sql_syntax.extends` (which takes precedence, as it does
 * for the syntax preset, unless it isn't a valid dialect) or `sql_dialect`.
 * Declaring neither does not count, even though the statement splitter treats
 * it as postgres (see issue #614): a plugin has to say it speaks SQL before
 * the host sends it SQL it didn't write.
 */
export function speaksGenericSql(capabilities?: DriverCapabilities | null): boolean {
    const extendsDialect = capabilities?.sql_syntax?.extends;
    const dialect = isDialect(extendsDialect) ? extendsDialect : capabilities?.sql_dialect;
    return typeof dialect === 'string' && GENERIC_SQL_DIALECTS.has(dialect);
}

/**
 * The driver reads the filter and sort of a table as query documents (`{ field: 'value' }`).
 * Not implied by the `document` paradigm: SurrealDB and Elasticsearch filter with SQL.
 */
export function usesQueryDocuments(
    driver?: string | PluginManifest | DriverCapabilities | null,
): boolean {
    if (!driver || typeof driver === 'string') return false;
    const capabilities = 'capabilities' in driver ? driver.capabilities : driver;
    return capabilities.query_documents === true;
}

/** The plugin computes column statistics itself (get_column_stats RPC). */
export function supportsColumnStatsRpc(capabilities?: DriverCapabilities | null): boolean {
    return capabilities?.column_stats === true;
}

/** The driver honours query_timeout_secs (stops the statement on the server). */
export function supportsQueryTimeout(capabilities?: DriverCapabilities | null): boolean {
    return capabilities?.query_timeout === true;
}

export function findDriverManifest(
    driverId: string,
    drivers: PluginManifest[],
): PluginManifest | null {
    return drivers.find((d) => d.id === driverId) ?? null;
}

export function isReadonly(capabilities?: DriverCapabilities | null): boolean {
    return capabilities?.readonly === true;
}

export function supportsManageTables(capabilities?: DriverCapabilities | null): boolean {
    if (capabilities?.readonly === true) return false;
    return capabilities?.manage_tables !== false;
}

/** "Export table to SQL" is offered unless the driver opts out. */
export function supportsTableExport(capabilities?: DriverCapabilities | null): boolean {
    return capabilities?.table_export !== false;
}

/** "Import table from SQL" needs a writable driver that doesn't opt out. */
export function supportsTableImport(capabilities?: DriverCapabilities | null): boolean {
    if (capabilities?.readonly === true) return false;
    return capabilities?.table_import !== false;
}

/** Driver guarantees atomic single-connection transactional batches with rollback. */
export function supportsTransactionalBatch(capabilities?: DriverCapabilities | null): boolean {
    return capabilities?.transactional_batch === true;
}

export function getCapabilitiesForDriver(
    driverId: string,
    drivers: PluginManifest[],
): DriverCapabilities | null {
    return findDriverManifest(driverId, drivers)?.capabilities ?? null;
}

/**
 * Resolves a connection's `DriverCapabilities` from live connection data
 * first, falling back to registered driver manifests by `params.driver`.
 */
export function resolveConnectionCapabilities(params: {
    connectionId: string | null | undefined;
    connections: ReadonlyArray<{id: string; params?: {driver?: string}}>;
    connectionDataMap?: Readonly<
        Record<
            string,
            {
                capabilities?: DriverCapabilities | null;
                metadata?: {capabilities?: DriverCapabilities | null};
            }
        >
    >;
    activeConnectionId?: string | null;
    activeCapabilities?: DriverCapabilities | null;
    drivers?: PluginManifest[];
}): DriverCapabilities | null {
    const {
        connectionId,
        connections,
        connectionDataMap,
        activeConnectionId,
        activeCapabilities,
        drivers,
    } = params;
    if (!connectionId) return null;
    const connData = connectionDataMap?.[connectionId];
    if (connData?.capabilities) return connData.capabilities;
    if (connData?.metadata?.capabilities) return connData.metadata.capabilities;
    if (activeConnectionId === connectionId && activeCapabilities) return activeCapabilities;
    const driverId = connections.find((c) => c.id === connectionId)?.params?.driver;
    return driverId && drivers ? getCapabilitiesForDriver(driverId, drivers) : null;
}
