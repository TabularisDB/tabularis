import {useEffect, useMemo, useState} from 'react';
import type {QueryResult} from '@/types/editor';
import type {TabularisClient} from '@/api/client';
import {
    buildJoinEditModel,
    collectSourceTables,
    getSourceTableKey,
    type JoinEditModel,
    type SourceTableMetadata,
    type SourceTableRef,
} from '@/utils/columnEditability';

interface UseJoinEditModelOptions {
    client: TabularisClient;
    connectionId: string | null | undefined;
    /** False keeps the hook idle: single-table results and read-only tabs. */
    enabled: boolean;
    result: QueryResult | null | undefined;
    /** The statement that produced `result`. */
    sql: string | null | undefined;
    /** Lowercased names of the connection's views and materialized views. */
    viewNames: ReadonlySet<string>;
    /** Names the query's own schema or database can have. */
    contextSchemas: readonly string[];
    /**
     * Scope the table structures are read in, as for the single-table path.
     * A table whose origin names its schema is read in that schema instead.
     */
    schema?: string | null;
    database?: string | null;
}

interface LoadedTables {
    /** The scope they were read in: another scope's tables are not used. */
    scopeKey: string;
    /** Structures by `getSourceTableKey`; null for a table that couldn't be read. */
    tables: ReadonlyMap<string, SourceTableMetadata | null>;
}

/**
 * Per-column editability of a result that has no single source table: loads
 * the structure of every table in the result's `column_sources` through the
 * existing `get_columns` RPC and resolves what can be edited. Returns null
 * while loading, and when the driver reports no origins (a plugin that
 * doesn't send `column_sources`), which leaves the grid read-only as before.
 *
 * Structures are kept by table and scope, so a page change, a re-run or an
 * auto-refresh of the same query doesn't read them again and the lock icons
 * stay put. They are read again when the scope or the connection changes.
 */
export function useJoinEditModel({
    client,
    connectionId,
    enabled,
    result,
    sql,
    viewNames,
    contextSchemas,
    schema,
    database,
}: UseJoinEditModelOptions): JoinEditModel | null {
    const [loaded, setLoaded] = useState<LoadedTables | null>(null);

    const sources = enabled ? result?.column_sources : undefined;
    const scopeKey = [
        connectionId ?? '',
        contextSchemas.join('\u0000'),
        schema ?? '',
        database ?? '',
    ].join('\u0001');

    const tablesToLoad = useMemo(
        () => (sources ? collectSourceTables(sources, {viewNames, contextSchemas}) : []),
        [sources, viewNames, contextSchemas],
    );

    useEffect(() => {
        if (!enabled || !connectionId) return;
        const known = loaded?.scopeKey === scopeKey ? loaded.tables : undefined;
        const missing = tablesToLoad.filter((ref) => !known?.has(getSourceTableKey(ref)));
        if (missing.length === 0) return;
        let cancelled = false;
        void (async () => {
            const entries = await Promise.all(
                missing.map(async (ref: SourceTableRef) => {
                    // The structure is stored under the origin's schema, so it
                    // is read there too, not in a table of the same name in
                    // the tab's schema.
                    const tableSchema = ref.schema ?? schema;
                    try {
                        const columns = await client.call('get_columns', {
                            connectionId,
                            tableName: ref.table,
                            ...(tableSchema ? {schema: tableSchema} : {}),
                            ...(database ? {database} : {}),
                        });
                        return [getSourceTableKey(ref), {columns}] as const;
                    } catch (error) {
                        // The table stays read-only; the query itself succeeded.
                        console.warn(`Failed to read the structure of ${ref.table}:`, error);
                        return [getSourceTableKey(ref), null] as const;
                    }
                }),
            );
            if (cancelled) return;
            setLoaded((previous) => ({
                scopeKey,
                tables: new Map([
                    ...(previous?.scopeKey === scopeKey ? previous.tables : []),
                    ...entries,
                ]),
            }));
        })();
        return () => {
            cancelled = true;
        };
    }, [client, connectionId, enabled, tablesToLoad, loaded, scopeKey, schema, database]);

    return useMemo(() => {
        if (!enabled || !result) return null;
        const known = loaded?.scopeKey === scopeKey ? loaded.tables : undefined;
        // Wait until every table has been read (or has failed).
        if (tablesToLoad.some((ref) => !known?.has(getSourceTableKey(ref)))) return null;
        const tables = new Map<string, SourceTableMetadata>();
        for (const [key, meta] of known ?? []) if (meta) tables.set(key, meta);
        return buildJoinEditModel({
            columns: result.columns,
            sources: result.column_sources,
            sql,
            tables,
            viewNames,
            contextSchemas,
        });
    }, [enabled, result, loaded, scopeKey, tablesToLoad, sql, viewNames, contextSchemas]);
}
