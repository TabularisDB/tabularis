import {useCallback} from 'react';
import {useDatabase} from './useDatabase';
import {useDriverManifests} from './useDriverManifests';
import {useDangerousQueryGuard, type PendingDangerousQuery} from './useDangerousQueryGuard';
import {useProductionGuard} from './useProductionGuard';
import {resolveConnectionCapabilities} from '@/utils/driverCapabilities';
import {isProductionConnection} from '@/utils/environment';
import {passQueryGuards} from '@/utils/queryGuard';

interface QueryGuards {
    pending: PendingDangerousQuery | null;
    isPending: boolean;
    /**
     * `targetConnectionId` checks a connection other than the hook's own, such
     * as a notebook cell that runs on its own connection.
     */
    guardQuery: (
        sqlOrQueries: string | string[],
        signal?: AbortSignal,
        targetConnectionId?: string | null,
    ) => Promise<boolean>;
    resolve: (confirmed: boolean) => void;
}

/**
 * Composes production and dangerous-query confirmations into one ordered gate.
 * On production connections, the production prompt replaces the standard
 * dangerous-query prompt so a write never displays two confirmations.
 */
export function useQueryGuards(connectionId: string | null | undefined): QueryGuards {
    const {connections, connectionDataMap, activeConnectionId, activeCapabilities} = useDatabase();
    const drivers = useDriverManifests();
    const capabilitiesOf = useCallback(
        (id: string | null | undefined) =>
            resolveConnectionCapabilities({
                connectionId: id,
                connections,
                connectionDataMap,
                activeConnectionId,
                activeCapabilities,
                drivers,
            }),
        [activeCapabilities, activeConnectionId, connectionDataMap, connections, drivers],
    );
    // Always enabled: each call checks if its own target is a production connection.
    const {
        pending,
        isPending,
        guardQuery: guardDangerousQuery,
        resolve,
    } = useDangerousQueryGuard(true, capabilitiesOf(connectionId));
    const guardProductionWrite = useProductionGuard();

    const guardQuery = useCallback(
        (
            sqlOrQueries: string | string[],
            signal?: AbortSignal,
            targetConnectionId?: string | null,
        ) => {
            const target = targetConnectionId ?? connectionId;
            const productionSql = Array.isArray(sqlOrQueries)
                ? sqlOrQueries.join('\n;\n')
                : sqlOrQueries;

            return passQueryGuards({
                guardProduction: () =>
                    signal
                        ? guardProductionWrite(target, productionSql, signal)
                        : guardProductionWrite(target, productionSql),
                // On production, the production prompt replaces this one.
                guardDangerousQuery: () => {
                    if (isProductionConnection(connections, target))
                        return Promise.resolve(!signal?.aborted);
                    return target === connectionId
                        ? guardDangerousQuery(sqlOrQueries, signal)
                        : guardDangerousQuery(sqlOrQueries, signal, capabilitiesOf(target));
                },
            });
        },
        [capabilitiesOf, connectionId, connections, guardDangerousQuery, guardProductionWrite],
    );

    return {pending, isPending, guardQuery, resolve};
}
