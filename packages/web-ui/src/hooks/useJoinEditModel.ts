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

interface LoadedTable {
    /** The structure; null for a table that couldn't be read. */
    meta: SourceTableMetadata | null;
    /**
     * Set for a failed read: the `column_sources` of the response it failed
     * for. The next response reads the table again, the same one doesn't.
     */
    failedFor?: unknown;
}

interface LoadedTables {
    /** The scope they were read in: another scope's tables are not used. */
    scopeKey: string;
    /** Structures by `getSourceTableKey`. */
    tables: ReadonlyMap<string, LoadedTable>;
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
 * stay put. They are read again when the scope or the connection changes, and
 * when a `schema-changed` event says the connection's DDL may have changed a
 * key or a column: a cached primary key must never decide which row is written.
 * A table that failed to read is retried on the next response, not kept.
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
    // Bumped by a schema change of this connection; part of the scope key, so
    // the structures read before it are dropped and reads still in flight are
    // discarded.
    const [schemaVersion, setSchemaVersion] = useState(0);

    // While editing is disabled the schema subscription below is off, so a DDL
    // change in that interval would go unheard. Going disabled starts a new
    // epoch, part of the scope key: what was read before is not used and is
    // read again when editing resumes.
    const [epoch, setEpoch] = useState(0);
    const [wasEnabled, setWasEnabled] = useState(enabled);
    if (wasEnabled !== enabled) {
        setWasEnabled(enabled);
        if (!enabled) setEpoch((e) => e + 1);
    }

    useEffect(() => {
        if (!enabled || !connectionId) return;
        const unlisten = client
            .subscribe('schema-changed', (payload) => {
                if (payload.connectionId === connectionId) setSchemaVersion((v) => v + 1);
            })
            .catch(() => undefined);
        return () => {
            void unlisten.then((stop) => stop?.());
        };
    }, [client, connectionId, enabled]);

    const sources = enabled ? result?.column_sources : undefined;
    const scopeKey = [
        connectionId ?? '',
        contextSchemas.join('\u0000'),
        schema ?? '',
        database ?? '',
        String(schemaVersion),
        String(epoch),
    ].join('\u0001');

    const tablesToLoad = useMemo(
        () => (sources ? collectSourceTables(sources, {viewNames, contextSchemas}) : []),
        [sources, viewNames, contextSchemas],
    );

    useEffect(() => {
        if (!enabled || !connectionId) return;
        const known = loaded?.scopeKey === scopeKey ? loaded.tables : undefined;
        const missing = tablesToLoad.filter((ref) => {
            const entry = known?.get(getSourceTableKey(ref));
            return !entry || (entry.meta === null && entry.failedFor !== sources);
        });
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
                        return [getSourceTableKey(ref), {meta: {columns}}] as const;
                    } catch (error) {
                        // The table stays read-only; the query itself succeeded.
                        console.warn(`Failed to read the structure of ${ref.table}:`, error);
                        return [getSourceTableKey(ref), {meta: null, failedFor: sources}] as const;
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
    }, [client, connectionId, enabled, tablesToLoad, sources, loaded, scopeKey, schema, database]);

    return useMemo(() => {
        if (!enabled || !result) return null;
        const known = loaded?.scopeKey === scopeKey ? loaded.tables : undefined;
        // Wait until every table has been read (or has failed).
        if (tablesToLoad.some((ref) => !known?.has(getSourceTableKey(ref)))) return null;
        const tables = new Map<string, SourceTableMetadata>();
        for (const [key, entry] of known ?? []) if (entry.meta) tables.set(key, entry.meta);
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
