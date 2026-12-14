import {createContext, useCallback, useContext} from 'react';
import {useDatabase} from './useDatabase';
import {useDriverManifests} from './useDriverManifests';
import {resolveConnectionCapabilities} from '@/utils/driverCapabilities';
import {isReadOnlyQuery} from '@/utils/sqlAnalysis';
import {isTemporaryWriteUnlocked} from '@/utils/writeUnlock';
import {useTranslation} from 'react-i18next';
import {useAlert} from './useAlert';

/**
 * Connection write gate: read-only policy first, then production confirmation.
 *
 * `useProductionGuard()` returns `guardWrite(connectionId, sql?)`: it
 * refuses writes on a read-only connection regardless of snooze or provider,
 * unless this window holds a temporary write grant. That grant skips only the
 * read-only block. Production confirmation still runs, and a snooze cannot
 * skip it while the saved connection is read-only.
 * Otherwise it resolves `true` immediately unless the connection is classified as
 * production AND the operation is (or may be) a write, in which case a
 * confirmation dialog is shown by `ProductionGuardProvider`. Ticking
 * "don't ask again" silences the prompt for that connection until the
 * app restarts.
 */

export type GuardRequest = (
    connectionId: string,
    connectionName: string,
    sql?: string,
    signal?: AbortSignal,
    options?: {allowSnooze?: boolean},
) => Promise<boolean>;

export const ProductionGuardContext = createContext<GuardRequest | null>(null);

/** Session-scoped snooze; survives provider remounts, dies with the window. */
export const snoozedConnectionIds = new Set<string>();

export function useProductionGuard() {
    const {connections, connectionDataMap, activeConnectionId, activeCapabilities} = useDatabase();
    const drivers = useDriverManifests();
    const request = useContext(ProductionGuardContext);
    const {t} = useTranslation();
    const {showAlert} = useAlert();

    return useCallback(
        async (
            connectionId: string | null | undefined,
            sql?: string | string[],
            signal?: AbortSignal,
        ): Promise<boolean> => {
            if (signal?.aborted) return false;
            if (!connectionId) return true;
            const conn = connections.find((c) => c.id === connectionId);
            const capabilities = resolveConnectionCapabilities({
                connectionId,
                connections,
                connectionDataMap,
                activeConnectionId,
                activeCapabilities,
                drivers,
            });
            const allReadOnly =
                sql !== undefined &&
                (Array.isArray(sql)
                    ? sql.every((stmt) => isReadOnlyQuery(stmt, capabilities))
                    : isReadOnlyQuery(sql, capabilities));
            const displaySql = Array.isArray(sql) ? sql.join('\n;\n') : sql;
            if (conn?.params.read_only && !isTemporaryWriteUnlocked(connectionId) && !allReadOnly) {
                showAlert(t('readOnly.writeBlocked'), {kind: 'warning'});
                return false;
            }
            if (!conn || conn.environment !== 'production') return true;
            if (allReadOnly) return true;
            const grantedReadOnly = conn.params.read_only && isTemporaryWriteUnlocked(connectionId);
            if (!grantedReadOnly && snoozedConnectionIds.has(connectionId)) return true;
            // No provider in this window: don't silently block the operation.
            if (!request) return true;
            if (grantedReadOnly) {
                return request(connectionId, conn.name, displaySql, signal, {allowSnooze: false});
            }
            return signal
                ? request(connectionId, conn.name, displaySql, signal)
                : request(connectionId, conn.name, displaySql);
        },
        [
            activeCapabilities,
            activeConnectionId,
            connectionDataMap,
            connections,
            drivers,
            request,
            showAlert,
            t,
        ],
    );
}
