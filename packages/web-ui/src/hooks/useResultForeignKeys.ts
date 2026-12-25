import {useEffect, useMemo, useState} from 'react';
import type {TabularisClient} from '@/api/client';
import type {ColumnSource} from '@/types/plugins';
import type {ForeignKey} from '@/types/schema';
import {
    collectSourceTables,
    getSourceTableKey,
    type SourceTableRef,
} from '@/utils/columnEditability';

interface UseResultForeignKeysOptions {
    client: TabularisClient;
    connectionId: string | null | undefined;
    /** False keeps the hook idle: results of a single table use the tab's keys. */
    enabled: boolean;
    sources: readonly (ColumnSource | null)[] | undefined;
    /** Names the query's own schema or database can have. */
    contextSchemas: readonly string[];
    schema?: string | null;
    database?: string | null;
}

interface LoadedTable {
    /** Null for a table that couldn't be read. */
    keys: ForeignKey[] | null;
    /** For a failed read, the sources it failed for: a new result retries it. */
    failedFor?: unknown;
}

interface LoadedTables {
    scopeKey: string;
    tables: ReadonlyMap<string, LoadedTable>;
}

const NO_VIEWS: ReadonlySet<string> = new Set();
const NO_KEYS: ReadonlyMap<string, ForeignKey[]> = new Map();

/**
 * The foreign keys of each table a result's `column_sources` name, by
 * `getSourceTableKey`, read once per scope and again after a schema change.
 */
export function useResultForeignKeys({
    client,
    connectionId,
    enabled,
    sources,
    contextSchemas,
    schema,
    database,
}: UseResultForeignKeysOptions): ReadonlyMap<string, ForeignKey[]> {
    const [loaded, setLoaded] = useState<LoadedTables | null>(null);
    const [schemaVersion, setSchemaVersion] = useState(0);
    const epoch = useDisabledEpoch(enabled);
    const scopeKey = [
        connectionId ?? '',
        contextSchemas.join('\u0000'),
        schema ?? '',
        database ?? '',
        String(schemaVersion),
        String(epoch),
    ].join('\u0001');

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

    const activeSources = enabled ? sources : undefined;
    const tablesToLoad = useMemo(
        () =>
            activeSources
                ? collectSourceTables(activeSources, {viewNames: NO_VIEWS, contextSchemas})
                : [],
        [activeSources, contextSchemas],
    );

    useEffect(() => {
        if (!connectionId) return;
        const known = loaded?.scopeKey === scopeKey ? loaded.tables : undefined;
        const missing = tablesToLoad.filter((ref) =>
            needsRead(known?.get(getSourceTableKey(ref)), activeSources),
        );
        if (missing.length === 0) return;
        let cancelled = false;
        const read = (ref: SourceTableRef) =>
            readTableKeys(client, {connectionId, ref, schema, database}, activeSources);
        void Promise.all(missing.map(read)).then((entries) => {
            if (cancelled) return;
            setLoaded((previous) => ({
                scopeKey,
                tables: new Map([
                    ...(previous?.scopeKey === scopeKey ? previous.tables : []),
                    ...entries,
                ]),
            }));
        });
        return () => {
            cancelled = true;
        };
    }, [client, connectionId, tablesToLoad, activeSources, loaded, scopeKey, schema, database]);

    return useMemo(() => {
        if (loaded?.scopeKey !== scopeKey) return NO_KEYS;
        const keysByTable = new Map<string, ForeignKey[]>();
        for (const [key, entry] of loaded.tables) if (entry.keys) keysByTable.set(key, entry.keys);
        return keysByTable;
    }, [loaded, scopeKey]);
}

/**
 * Bumped each time `enabled` turns false: schema changes go unheard while
 * idle, so what was read before is dropped.
 */
function useDisabledEpoch(enabled: boolean): number {
    const [epoch, setEpoch] = useState(0);
    const [wasEnabled, setWasEnabled] = useState(enabled);
    if (wasEnabled !== enabled) {
        setWasEnabled(enabled);
        if (!enabled) setEpoch((e) => e + 1);
    }
    return epoch;
}

/** True for a table not read yet, or one that failed for an earlier result. */
function needsRead(entry: LoadedTable | undefined, sources: unknown): boolean {
    return !entry || (entry.keys === null && entry.failedFor !== sources);
}

/** One table's foreign keys, read in the origin's schema when it names one. */
async function readTableKeys(
    client: TabularisClient,
    target: {
        connectionId: string;
        ref: SourceTableRef;
        schema?: string | null;
        database?: string | null;
    },
    sources: unknown,
): Promise<readonly [string, LoadedTable]> {
    const {connectionId, ref, database} = target;
    const tableSchema = ref.schema ?? target.schema;
    try {
        const keys = await client.call('get_foreign_keys', {
            connectionId,
            tableName: ref.table,
            ...(tableSchema ? {schema: tableSchema} : {}),
            ...(database ? {database} : {}),
        });
        return [getSourceTableKey(ref), {keys}];
    } catch (error) {
        console.warn(`Failed to read the foreign keys of ${ref.table}:`, error);
        return [getSourceTableKey(ref), {keys: null, failedFor: sources}];
    }
}
