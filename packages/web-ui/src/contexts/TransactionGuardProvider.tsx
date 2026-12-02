import {useCallback, useMemo, useRef, useState, type ReactNode} from 'react';
import {TransactionGuardContext, type GuardedTab} from './TransactionGuardContext';
import {
    CommitTransactionModal,
    type TransactionChoice,
} from '@/components/modals/CommitTransactionModal';
import {getTabTransactions, refreshConnectionTransactions} from '@/hooks/useTabTransactions';
import {useSettings} from '@/hooks/useSettings';
import {useTabTransactionMode} from '@/hooks/useTabTransactionMode';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {toErrorMessage} from '@/utils/errors';
import {
    commitTabTransactions,
    connectionTabsWithPendingChanges,
    tabsWithPendingChanges,
} from '@/utils/tabTransactions';

/** Tabs about to go away whose transactions hold changes. */
interface GuardRequest {
    id: number;
    tabIds: string[];
    proceed: () => void;
    cancel?: () => void;
}

type PendingRequest = Omit<GuardRequest, 'id'>;

/** The editor tab that is active once the answered question closed tabs. */
const activeEditorTab = () =>
    document.querySelector<HTMLElement>('[data-tab-id][aria-current="true"]');

/**
 * Asks before a Manual commit transaction with changes goes away, unless
 * the user chose "Don't ask again". The decision rests on the backend's
 * state, read just before deciding, so a missed event (a reconnect, a page
 * reload) never lets a tab close without asking. Auto-commit tabs never
 * hold a pending count, so they close as they always did.
 */
export const TransactionGuardProvider = ({children}: {children: ReactNode}) => {
    const client = useTabularisClient();
    const {settings, updateSetting} = useSettings();
    const {isManualCommit} = useTabTransactionMode();
    const [request, setRequest] = useState<GuardRequest | null>(null);
    const requestRef = useRef<GuardRequest | null>(null);
    const lastRequestId = useRef(0);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const show = useCallback((next: GuardRequest | null) => {
        requestRef.current = next;
        setRequest(next);
    }, []);

    // A newer question replaces an open one, which counts as cancelled.
    const ask = useCallback(
        (next: PendingRequest, reason: string | null) => {
            requestRef.current?.cancel?.();
            setError(reason);
            lastRequestId.current += 1;
            show({...next, id: lastRequestId.current});
        },
        [show],
    );

    const commit = useCallback(
        (tabIds: readonly string[]) => commitTabTransactions(client, getTabTransactions(), tabIds),
        [client],
    );

    const decide = useCallback(
        (next: PendingRequest) => {
            const remembered = settings.manualCommitCloseAction ?? 'ask';
            if (next.tabIds.length === 0 || remembered === 'rollback') {
                next.proceed();
            } else if (remembered === 'ask') {
                ask(next, null);
            } else {
                // A remembered commit that fails falls back to asking.
                commit(next.tabIds).then(next.proceed, (reason) =>
                    ask(next, toErrorMessage(reason)),
                );
            }
        },
        [ask, commit, settings.manualCommitCloseAction],
    );

    const guardTabs = useCallback(
        (tabs: readonly GuardedTab[], proceed: () => void, cancel?: () => void) => {
            const manualTabs = tabs.filter(isManualCommit);
            if (manualTabs.length === 0) {
                proceed();
                return;
            }
            const tabIds = manualTabs.map((tab) => tab.id);
            void refreshConnectionTransactions(client, manualTabs[0].connectionId).then(() =>
                decide({
                    tabIds: tabsWithPendingChanges(getTabTransactions(), tabIds),
                    proceed,
                    cancel,
                }),
            );
        },
        [client, decide, isManualCommit],
    );

    const guardConnection = useCallback(
        (connectionId: string, proceed: () => void, cancel?: () => void) => {
            void refreshConnectionTransactions(client, connectionId).then(() =>
                decide({
                    tabIds: connectionTabsWithPendingChanges(getTabTransactions(), connectionId),
                    proceed,
                    cancel,
                }),
            );
        },
        [client, decide],
    );

    const choose = useCallback(
        async (choice: TransactionChoice, remember: boolean) => {
            const answered = requestRef.current;
            if (!answered) return;
            if (remember) updateSetting('manualCommitCloseAction', choice);
            setBusy(true);
            try {
                if (choice === 'commit') await commit(answered.tabIds);
                // A newer question may have replaced this one meanwhile.
                if (requestRef.current?.id === answered.id) show(null);
                answered.proceed();
            } catch (reason) {
                setError(toErrorMessage(reason));
            } finally {
                setBusy(false);
            }
        },
        [commit, show, updateSetting],
    );

    const close = useCallback(() => {
        requestRef.current?.cancel?.();
        show(null);
    }, [show]);

    const value = useMemo(() => ({guardTabs, guardConnection}), [guardTabs, guardConnection]);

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
                    fallbackFocus={activeEditorTab}
                />
            )}
        </TransactionGuardContext.Provider>
    );
};
