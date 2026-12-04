import {useCallback, useMemo} from 'react';
import type {Tab} from '@/types/editor';
import {useDatabase} from './useDatabase';
import {
    manualCommitSupport,
    resolveTransactionMode,
    runsInManualCommit,
    type TransactionMode,
} from '@/utils/transactionMode';

/** The commit mode of the active connection's editor tabs (#1745). */
export function useTabTransactionMode() {
    const {activeCapabilities, activeConnectionId, connections} = useDatabase();
    const connection = useMemo(
        () => connections.find((candidate) => candidate.id === activeConnectionId),
        [connections, activeConnectionId],
    );
    const support = manualCommitSupport(activeCapabilities);

    const modeOf = useCallback(
        (tab: Pick<Tab, 'transactionMode'>): TransactionMode =>
            resolveTransactionMode(
                tab.transactionMode,
                connection?.params.transaction_mode,
                connection?.environment,
            ),
        [connection],
    );

    const isManualCommit = useCallback(
        (tab: Pick<Tab, 'type' | 'transactionMode'>) =>
            runsInManualCommit(tab.type, modeOf(tab), support),
        [modeOf, support],
    );

    return {support, modeOf, isManualCommit};
}
