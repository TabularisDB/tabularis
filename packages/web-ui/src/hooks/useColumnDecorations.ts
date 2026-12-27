import {useEffect, useMemo, useState, useSyncExternalStore} from 'react';
import type {ColumnDecorationSlotName, DecorationResult} from '@/types/pluginDecorations';
import {
    EMPTY_DECORATIONS,
    getDecorationRegistryRevision,
    hasColumnDecorationProviders,
    resolveColumnDecorations,
    subscribeDecorationRegistry,
    type ColumnDecorationInput,
} from '@/utils/pluginDecorationLoader';

interface UseColumnDecorationsParams {
    slot: ColumnDecorationSlotName;
    connectionId: string | null | undefined;
    driver: string | null | undefined;
    database?: string | null;
    schema?: string | null;
    tableName: string | null | undefined;
    columns: readonly ColumnDecorationInput[];
}

interface ScopedDecorations {
    requestKey: string;
    map: ReadonlyMap<string, DecorationResult>;
}

/**
 * Resolves `explorer.column.decoration` or `data-grid.column-header.decoration`
 * for a list of columns in one batch. Returns an empty map with no async work
 * when no matching decoration plugin is installed.
 */
export function useColumnDecorations({
    slot,
    connectionId,
    driver,
    database,
    schema,
    tableName,
    columns,
}: UseColumnDecorationsParams): ReadonlyMap<string, DecorationResult> {
    const registryRevision = useSyncExternalStore(
        subscribeDecorationRegistry,
        getDecorationRegistryRevision,
        getDecorationRegistryRevision,
    );
    const hasProviders = Boolean(
        connectionId &&
        driver &&
        tableName &&
        columns.length > 0 &&
        hasColumnDecorationProviders(slot, driver),
    );
    const requestKey = useMemo(
        () =>
            hasProviders
                ? JSON.stringify([
                      registryRevision,
                      slot,
                      connectionId,
                      driver,
                      database ?? null,
                      schema ?? null,
                      tableName ?? null,
                      columns.map((column) => [
                          column.name,
                          column.data_type,
                          column.is_pk,
                          column.is_nullable,
                          column.comment ?? null,
                      ]),
                  ])
                : '',
        [
            hasProviders,
            registryRevision,
            slot,
            connectionId,
            driver,
            database,
            schema,
            tableName,
            columns,
        ],
    );
    const [scoped, setScoped] = useState<ScopedDecorations>({
        requestKey: '',
        map: EMPTY_DECORATIONS,
    });

    useEffect(() => {
        if (!hasProviders || !connectionId || !driver || !tableName) return;

        const controller = new AbortController();
        void resolveColumnDecorations(
            slot,
            {
                connectionId,
                driver,
                database: database ?? null,
                schema: schema ?? null,
                tableName,
            },
            columns,
            {signal: controller.signal},
        ).then((resolved) => {
            if (!controller.signal.aborted) {
                setScoped({requestKey, map: resolved});
            }
        });

        return () => {
            controller.abort();
        };
    }, [
        hasProviders,
        requestKey,
        slot,
        connectionId,
        driver,
        database,
        schema,
        tableName,
        columns,
    ]);

    return hasProviders && scoped.requestKey === requestKey ? scoped.map : EMPTY_DECORATIONS;
}
