import {useCallback} from 'react';
import {useTransactionGuard} from './useTransactionGuard';

/**
 * Asks about a connection's Manual commit transactions that hold changes
 * before it disconnects. Resolves `false` when the user keeps them open.
 */
export function useConfirmDisconnect() {
    const {guardConnection} = useTransactionGuard();
    return useCallback(
        (connectionId: string) =>
            new Promise<boolean>((resolve) => {
                guardConnection(
                    connectionId,
                    () => resolve(true),
                    () => resolve(false),
                );
            }),
        [guardConnection],
    );
}
