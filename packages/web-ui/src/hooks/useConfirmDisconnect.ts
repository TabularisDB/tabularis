import {useCallback} from 'react';
import {getTabTransactions} from './useTabTransactions';
import {useTransactionGuard} from './useTransactionGuard';
import {connectionTabsWithPendingChanges} from '@/utils/tabTransactions';

/**
 * Asks about a connection's Manual commit transactions that hold changes
 * before it disconnects. Resolves `false` when the user keeps them open.
 */
export function useConfirmDisconnect() {
    const {guardTransactions} = useTransactionGuard();
    return useCallback(
        (connectionId: string) =>
            new Promise<boolean>((resolve) => {
                const tabIds = connectionTabsWithPendingChanges(getTabTransactions(), connectionId);
                guardTransactions(
                    tabIds,
                    () => resolve(true),
                    () => resolve(false),
                );
            }),
        [guardTransactions],
    );
}
