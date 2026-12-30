import {useCallback, useEffect, useState} from 'react';
import {browsedDatabases} from '@/utils/dataCompare';
import {findDriverManifest} from '@/utils/driverCapabilities';
import {toErrorMessage} from '@/utils/errors';
import {useDatabase} from './useDatabase';
import {useDriverManifests} from './useDriverManifests';
import {useTabularisClient} from './useTabularisClient';

export interface CompareDatabases {
    /** Empty when there is nothing to choose. */
    databases: string[];
    /** Whether a side on this connection has to name one of them. */
    required: boolean;
    loading: boolean;
    error: string | null;
}

/**
 * The databases one side of a comparison can choose from. A connection saved
 * with "all databases" has no list of its own, so the server is asked.
 */
export function useCompareDatabases(
    connectionId: string,
    active: boolean,
): CompareDatabases & {reload: () => void} {
    const client = useTabularisClient();
    const {connections} = useDatabase();
    const drivers = useDriverManifests();
    const [listed, setListed] = useState<{
        connectionId: string;
        databases: string[];
        error: string | null;
    } | null>(null);
    const connection = connections.find(({id}) => id === connectionId);
    const saved = browsedDatabases(
        connection,
        connection && findDriverManifest(connection.params.driver, drivers)?.capabilities,
    );
    const browsesAll = saved?.length === 0;
    const listedId = listed?.connectionId;

    useEffect(() => {
        if (!active || !browsesAll || listedId === connectionId) return;
        let stale = false;
        client.call('get_available_databases', {connectionId}).then(
            (databases) => {
                if (!stale) setListed({connectionId, databases, error: null});
            },
            (failure: unknown) => {
                if (stale) return;
                setListed({connectionId, databases: [], error: toErrorMessage(failure)});
            },
        );
        return () => {
            stale = true;
        };
    }, [active, browsesAll, client, connectionId, listedId]);

    const reload = useCallback(() => setListed(null), []);
    if (!browsesAll) {
        return {
            databases: saved ?? [],
            required: saved !== null,
            loading: false,
            error: null,
            reload,
        };
    }
    const current = listedId === connectionId ? listed : null;
    return {
        databases: current?.databases ?? [],
        // A server that lists none has nothing to name.
        required: !current || current.error !== null || current.databases.length > 0,
        loading: active && current === null,
        error: current?.error ?? null,
        reload,
    };
}
