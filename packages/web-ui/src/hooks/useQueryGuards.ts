import {useCallback} from 'react';
import {useDatabase} from './useDatabase';
import {useDangerousQueryGuard, type PendingDangerousQuery} from './useDangerousQueryGuard';
import {useProductionGuard} from './useProductionGuard';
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
    const {connections} = useDatabase();
    const {pending, isPending, guardQuery: guardDangerousQuery, resolve} = useDangerousQueryGuard();
    const guardProductionWrite = useProductionGuard();

    const guardQuery = useCallback(
        (
            sqlOrQueries: string | string[],
            signal?: AbortSignal,
            targetConnectionId?: string | null,
        ) => {
            const target = targetConnectionId ?? connectionId;
            const productionSql = Array.isArray(sqlOrQueries)
                ? sqlOrQueries.join(';\n')
                : sqlOrQueries;

            return passQueryGuards({
                guardProduction: () =>
                    signal
                        ? guardProductionWrite(target, productionSql, signal)
                        : guardProductionWrite(target, productionSql),
                // On production, the production prompt replaces this one.
                guardDangerousQuery: () =>
                    isProductionConnection(connections, target)
                        ? Promise.resolve(!signal?.aborted)
                        : guardDangerousQuery(sqlOrQueries, signal),
            });
        },
        [connectionId, connections, guardDangerousQuery, guardProductionWrite],
    );

    return {pending, isPending, guardQuery, resolve};
}
