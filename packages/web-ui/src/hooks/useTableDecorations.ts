import {useEffect, useMemo, useState, useSyncExternalStore} from 'react';
import type {DecorationResult} from '@/types/pluginDecorations';
import {
    EMPTY_TABLE_DECORATIONS,
    getDecorationRegistryRevision,
    hasTableDecorationProviders,
    resolveTableDecorations,
    subscribeDecorationRegistry,
    type TableDecorationInput,
} from '@/utils/pluginDecorationLoader';

interface UseTableDecorationsParams {
    connectionId: string | null | undefined;
    driver: string | null | undefined;
    database?: string | null;
    schema?: string | null;
    tables: readonly TableDecorationInput[];
}

interface ScopedDecorations {
    requestKey: string;
    map: ReadonlyMap<string, DecorationResult>;
}

/**
 * Resolves `explorer.table.decoration` values for a list of tables in one batch.
 * Returns an empty map with no async work when no matching decoration plugin is installed.
 */
export function useTableDecorations({
    connectionId,
    driver,
    database,
    schema,
    tables,
}: UseTableDecorationsParams): ReadonlyMap<string, DecorationResult> {
    const registryRevision = useSyncExternalStore(
        subscribeDecorationRegistry,
        getDecorationRegistryRevision,
        getDecorationRegistryRevision,
    );
    const hasProviders = Boolean(
        connectionId && driver && tables.length > 0 && hasTableDecorationProviders(driver),
    );
    const requestKey = useMemo(
        () =>
            hasProviders
                ? JSON.stringify([
                      registryRevision,
                      connectionId,
                      driver,
                      database ?? null,
                      schema ?? null,
                      tables.map((table) => [table.name, table.comment ?? null]),
                  ])
                : '',
        [hasProviders, registryRevision, connectionId, driver, database, schema, tables],
    );
    const [scoped, setScoped] = useState<ScopedDecorations>({
        requestKey: '',
        map: EMPTY_TABLE_DECORATIONS,
    });

    useEffect(() => {
        if (!hasProviders || !connectionId || !driver) return;

        const controller = new AbortController();
        void resolveTableDecorations(
            {
                connectionId,
                driver,
                database: database ?? null,
                schema: schema ?? null,
            },
            tables,
            {signal: controller.signal},
        ).then((resolved) => {
            if (!controller.signal.aborted) {
                setScoped({requestKey, map: resolved});
            }
        });

        return () => {
            controller.abort();
        };
    }, [hasProviders, requestKey, connectionId, driver, database, schema, tables]);

    return hasProviders && scoped.requestKey === requestKey ? scoped.map : EMPTY_TABLE_DECORATIONS;
}
