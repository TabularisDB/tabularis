import {useCallback, useMemo, useState, type ReactNode} from 'react';
import {TransactionGuardContext} from './TransactionGuardContext';
import {
    CommitTransactionModal,
    type TransactionChoice,
} from '@/components/modals/CommitTransactionModal';
import {getTabTransactions} from '@/hooks/useTabTransactions';
import {useSettings} from '@/hooks/useSettings';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {toErrorMessage} from '@/utils/errors';
import {commitTabTransactions, tabsWithPendingChanges} from '@/utils/tabTransactions';

/** Tabs about to go away whose transactions hold changes. */
interface GuardRequest {
    id: number;
    tabIds: string[];
    proceed: () => void;
    cancel?: () => void;
}

/**
 * Asks before a Manual commit transaction with changes goes away, unless
 * the user chose "Don't ask again". Auto-commit tabs never hold a pending
 * count, so they close as they always did.
 */
export const TransactionGuardProvider = ({children}: {children: ReactNode}) => {
    const client = useTabularisClient();
    const {settings, updateSetting} = useSettings();
    const [request, setRequest] = useState<GuardRequest | null>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const ask = useCallback((next: Omit<GuardRequest, 'id'>, reason: string | null) => {
        setError(reason);
        setRequest((previous) => ({...next, id: (previous?.id ?? 0) + 1}));
    }, []);

    const commit = useCallback(
        (tabIds: readonly string[]) => commitTabTransactions(client, getTabTransactions(), tabIds),
        [client],
    );

    const guardTransactions = useCallback(
        (tabIds: readonly string[], proceed: () => void, cancel?: () => void) => {
            const pending = tabsWithPendingChanges(getTabTransactions(), tabIds);
            const remembered = settings.manualCommitCloseAction ?? 'ask';
            if (pending.length === 0 || remembered === 'rollback') {
                proceed();
                return;
            }
            const next = {tabIds: pending, proceed, cancel};
            if (remembered === 'ask') {
                ask(next, null);
                return;
            }
            // A remembered commit that fails falls back to asking.
            commit(pending).then(proceed, (reason) => ask(next, toErrorMessage(reason)));
        },
        [ask, commit, settings.manualCommitCloseAction],
    );

    const choose = useCallback(
        async (choice: TransactionChoice, remember: boolean) => {
            if (!request) return;
            if (remember) updateSetting('manualCommitCloseAction', choice);
            setBusy(true);
            try {
                if (choice === 'commit') await commit(request.tabIds);
                setRequest(null);
                request.proceed();
            } catch (reason) {
                setError(toErrorMessage(reason));
            } finally {
                setBusy(false);
            }
        },
        [commit, request, updateSetting],
    );

    const close = useCallback(() => {
        request?.cancel?.();
        setRequest(null);
    }, [request]);

    const value = useMemo(() => ({guardTransactions}), [guardTransactions]);

    return (
        <TransactionGuardContext.Provider value={value}>
            {children}
            {request && (
                <CommitTransactionModal
                    key={request.id}
                    isOpen
                    onClose={close}
                    tabCount={request.tabIds.length}
                    onChoose={choose}
                    busy={busy}
                    error={error}
                />
            )}
        </TransactionGuardContext.Provider>
    );
};
