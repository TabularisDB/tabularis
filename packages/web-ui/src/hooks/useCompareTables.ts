import {useCallback, useEffect, useState} from 'react';
import {matchingTable, type CompareSideConfig} from '@/utils/dataCompare';
import {toErrorMessage} from '@/utils/errors';
import {useTabularisClient} from './useTabularisClient';

interface Lists {
    key: string;
    schemas: string[];
    /** The schema whose tables are listed. */
    schema: string;
    tables: string[];
    error: string | null;
}

function defaultSchema(schemas: string[]): string {
    return schemas.includes('public') ? 'public' : (schemas[0] ?? '');
}

/**
 * The schemas and tables to choose from on one side of a comparison, for a
 * connection that may not be open. `onDefaults` completes a side as soon as
 * they are known: the usual schema, and the table named like `sameAs`.
 * Nothing is asked for until the tab is `active` and the side has a database,
 * where it needs one.
 */
export function useCompareTables(
    side: CompareSideConfig,
    {active, needsDatabase}: {active: boolean; needsDatabase: boolean},
    sameAs: string,
    onDefaults: (change: Partial<CompareSideConfig>) => void,
) {
    const client = useTabularisClient();
    const [lists, setLists] = useState<Lists | null>(null);
    const {connectionId, database, schema, table} = side;
    const key = JSON.stringify([connectionId, database, schema]);
    const loadedKey = lists?.key;
    const wanted = active && connectionId !== '' && (database !== '' || !needsDatabase);

    useEffect(() => {
        if (!wanted || key === loadedKey) return;
        let stale = false;
        const scope = {connectionId, ...(database ? {database} : {})};
        const load = async () => {
            let schemas: string[] = [];
            let chosen = schema;
            let tables: string[] = [];
            let error: string | null = null;
            try {
                schemas = await client.call('get_schemas', scope);
                chosen = schema || defaultSchema(schemas);
                const found = await client.call('get_tables', {
                    ...scope,
                    ...(chosen ? {schema: chosen} : {}),
                });
                tables = found.map(({name}) => name);
            } catch (failure) {
                // The schemas stay: the tables of another one may be readable.
                error = toErrorMessage(failure);
            }
            if (stale) return;
            setLists({
                key: JSON.stringify([connectionId, database, chosen]),
                schemas,
                schema: chosen,
                tables,
                error,
            });
            const match = matchingTable(tables, sameAs);
            const change = {
                ...(schema === chosen ? {} : {schema: chosen}),
                ...(!table && sameAs && match ? {table: match} : {}),
            };
            if (Object.keys(change).length > 0) onDefaults(change);
        };
        void load();
        return () => {
            stale = true;
        };
    }, [client, connectionId, database, key, loadedKey, onDefaults, sameAs, schema, table, wanted]);

    const reload = useCallback(() => setLists(null), []);
    const current = lists?.key === key ? lists : null;
    return {
        schemas: current?.schemas ?? [],
        tables: current?.tables ?? [],
        error: current?.error ?? null,
        loading: wanted && current === null,
        reload,
    };
}
