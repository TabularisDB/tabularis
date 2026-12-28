import {useEffect, useMemo, useState, useSyncExternalStore} from 'react';
import type {ColumnDecorationSlotName, DecorationResult} from '@/types/pluginDecorations';
import {
    EMPTY_DECORATIONS,
    getDecorationRegistryRevision,
    hasColumnDecorationProviders,
    hasTableDecorationProviders,
    resolveColumnDecorations,
    resolveTableDecorations,
    subscribeDecorationRegistry,
    type ColumnDecorationInput,
    type TableDecorationInput,
} from '@/utils/pluginDecorationLoader';

export type UsePluginDecorationsParams =
    | {
          slot: 'explorer.table.decoration';
          connectionId: string | null | undefined;
          driver: string | null | undefined;
          database?: string | null;
          schema?: string | null;
          tables: readonly TableDecorationInput[];
      }
    | {
          slot: ColumnDecorationSlotName;
          connectionId: string | null | undefined;
          driver: string | null | undefined;
          database?: string | null;
          schema?: string | null;
          tableName: string | null | undefined;
          columns: readonly ColumnDecorationInput[];
      };

interface ScopedDecorations {
    requestKey: string;
    map: ReadonlyMap<string, DecorationResult>;
}

/**
 * Resolves declarative plugin decorations (`explorer.table.decoration`,
 * `explorer.column.decoration`, or `data-grid.column-header.decoration`) in one batch.
 * Returns an empty map with no async work when no matching decoration plugin is installed.
 */
export function usePluginDecorations(
    params: UsePluginDecorationsParams,
): ReadonlyMap<string, DecorationResult> {
    const registryRevision = useSyncExternalStore(
        subscribeDecorationRegistry,
        getDecorationRegistryRevision,
        getDecorationRegistryRevision,
    );

    const {slot, connectionId, driver, database, schema} = params;
    const tables = params.slot === 'explorer.table.decoration' ? params.tables : undefined;
    const tableName = params.slot === 'explorer.table.decoration' ? undefined : params.tableName;
    const columns = params.slot === 'explorer.table.decoration' ? undefined : params.columns;

    const hasProviders = Boolean(
        connectionId &&
        driver &&
        (slot === 'explorer.table.decoration'
            ? tables && tables.length > 0 && hasTableDecorationProviders(driver)
            : tableName &&
              columns &&
              columns.length > 0 &&
              hasColumnDecorationProviders(slot, driver)),
    );

    const requestKey = useMemo(() => {
        if (!hasProviders) return '';
        if (slot === 'explorer.table.decoration') {
            return JSON.stringify([
                registryRevision,
                slot,
                connectionId,
                driver,
                database ?? null,
                schema ?? null,
                (tables ?? []).map((table) => [table.name, table.comment ?? null]),
            ]);
        }
        return JSON.stringify([
            registryRevision,
            slot,
            connectionId,
            driver,
            database ?? null,
            schema ?? null,
            tableName ?? null,
            (columns ?? []).map((column) => [
                column.name,
                column.data_type,
                column.is_pk,
                column.is_nullable,
                column.comment ?? null,
            ]),
        ]);
    }, [
        hasProviders,
        registryRevision,
        slot,
        connectionId,
        driver,
        database,
        schema,
        tables,
        tableName,
        columns,
    ]);

    const [scoped, setScoped] = useState<ScopedDecorations>({
        requestKey: '',
        map: EMPTY_DECORATIONS,
    });

    useEffect(() => {
        if (!hasProviders || !connectionId || !driver) return;

        const controller = new AbortController();
        const promise =
            slot === 'explorer.table.decoration'
                ? resolveTableDecorations(
                      {
                          connectionId,
                          driver,
                          database: database ?? null,
                          schema: schema ?? null,
                      },
                      tables ?? [],
                      {signal: controller.signal},
                  )
                : tableName
                  ? resolveColumnDecorations(
                        slot,
                        {
                            connectionId,
                            driver,
                            database: database ?? null,
                            schema: schema ?? null,
                            tableName,
                        },
                        columns ?? [],
                        {signal: controller.signal},
                    )
                  : null;

        if (!promise) return;

        void promise.then((resolved) => {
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
        tables,
        tableName,
        columns,
    ]);

    return hasProviders && scoped.requestKey === requestKey ? scoped.map : EMPTY_DECORATIONS;
}
