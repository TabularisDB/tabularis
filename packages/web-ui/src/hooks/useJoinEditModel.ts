import {useEffect, useMemo, useState} from 'react';
import type {QueryResult} from '@/types/editor';
import type {TabularisClient} from '@/api/client';
import {
    buildJoinEditModel,
    collectSourceTables,
    getSourceTableKey,
    type JoinEditModel,
    type SourceTableMetadata,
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
    /** The origins the tables were loaded for; a re-run result carries a new array. */
    sources: NonNullable<QueryResult['column_sources']>;
    /** The scope they were read in: another scope's tables are not used. */
    scopeKey: string;
    tables: ReadonlyMap<string, SourceTableMetadata>;
}

/**
 * Per-column editability of a result that has no single source table: loads
 * the structure of every table in the result's `column_sources` through the
 * existing `get_columns` RPC and resolves what can be edited. Returns null
 * while loading, and when the driver reports no origins (a plugin that
 * doesn't send `column_sources`), which leaves the grid read-only as before.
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
    const contextKey = contextSchemas.join('\u0000');
    const scopeKey = [contextKey, schema ?? '', database ?? ''].join('\u0001');

    useEffect(() => {
        if (!enabled || !sources || !connectionId) return;
        const tablesToLoad = collectSourceTables(sources, {viewNames, contextSchemas});
        let cancelled = false;
        void (async () => {
            const entries = await Promise.all(
                tablesToLoad.map(async (ref) => {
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
                        return null;
                    }
                }),
            );
            if (cancelled) return;
            setLoaded({
                sources,
                scopeKey,
                tables: new Map(entries.filter((entry) => entry !== null)),
            });
        })();
        return () => {
            cancelled = true;
        };
        // `contextSchemas` is tracked through `contextKey`, so a new array with
        // the same names doesn't reload the tables.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [client, connectionId, enabled, sources, viewNames, contextKey, schema, database]);

    return useMemo(() => {
        if (
            !enabled ||
            !result ||
            !loaded ||
            loaded.sources !== result.column_sources ||
            loaded.scopeKey !== scopeKey
        ) {
            return null;
        }
        return buildJoinEditModel({
            columns: result.columns,
            sources: result.column_sources,
            sql,
            tables: loaded.tables,
            viewNames,
            contextSchemas,
        });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [enabled, result, loaded, sql, viewNames, contextKey, scopeKey]);
}
