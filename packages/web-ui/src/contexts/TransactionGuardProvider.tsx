import {useCallback, useMemo, useRef, useState, type ReactNode} from 'react';
import {useTranslation} from 'react-i18next';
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
    type TabRef,
} from '@/utils/tabTransactions';

/** Tabs about to go away whose transactions hold changes. */
interface GuardRequest {
    id: number;
    tabs: TabRef[];
    proceed: () => void;
    cancel?: () => void;
    /**
     * False when `tabs` may miss some: a disconnect whose check failed
     * knows only the tabs the editor saw. Committing those alone would
     * leave the others to the rollback, so only Rollback is offered.
     */
    canCommit?: boolean;
}

type PendingRequest = Omit<GuardRequest, 'id'>;

/**
 * Where focus goes once the answered question closed the tab whose button
 * opened it: the editor tab now active, or New Console when none is left.
 */
const focusAfterClose = () =>
    document.querySelector<HTMLElement>('[data-tab-id][aria-current="true"]') ??
    document.querySelector<HTMLElement>('[data-new-console]');

/**
 * Asks before a Manual commit transaction with changes goes away, unless
 * the user chose "Don't ask again". The decision rests on the backend's
 * state, read just before deciding, so a missed event (a reconnect, a page
 * reload) never lets a tab close without asking; when it cannot be read,
 * the question is asked with the reason. Auto-commit tabs never hold a
 * pending count, so they close as they always did.
 */
export const TransactionGuardProvider = ({children}: {children: ReactNode}) => {
    const {t} = useTranslation();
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

    const commitFailed = useCallback(
        (reason: unknown) => t('editor.transaction.commitFailed', {error: toErrorMessage(reason)}),
        [t],
    );

    const checkFailed = useCallback(
        (reason: unknown) => t('editor.transaction.checkFailed', {error: toErrorMessage(reason)}),
        [t],
    );

    /** Asks about `next`, or proceeds when nothing needs asking. */
    const decide = useCallback(
        (next: PendingRequest, uncheckedReason: string | null) => {
            const remembered = settings.manualCommitCloseAction ?? 'ask';
            const nothingPending = next.tabs.length === 0 && !uncheckedReason;
            if (nothingPending || remembered === 'rollback') {
                next.proceed();
            } else if (remembered === 'ask' || next.canCommit === false) {
                ask(next, uncheckedReason);
            } else {
                // A remembered commit that fails falls back to asking.
                commitTabTransactions(client, next.tabs).then(next.proceed, (reason) =>
                    ask(next, commitFailed(reason)),
                );
            }
        },
        [ask, client, commitFailed, settings.manualCommitCloseAction],
    );

    const guardTabs = useCallback(
        (tabs: readonly GuardedTab[], proceed: () => void, cancel?: () => void) => {
            const candidates = tabs
                .filter(isManualCommit)
                .map((tab) => ({tabId: tab.id, connectionId: tab.connectionId}));
            if (candidates.length === 0) {
                proceed();
                return;
            }
            const connectionIds = new Set(candidates.map((tab) => tab.connectionId));
            const refreshed = [...connectionIds].map((id) =>
                refreshConnectionTransactions(client, id),
            );
            Promise.all(refreshed).then(
                () =>
                    decide(
                        {
                            tabs: tabsWithPendingChanges(getTabTransactions(), candidates),
                            proceed,
                            cancel,
                        },
                        null,
                    ),
                // Unknown state: every Manual commit tab may hold changes.
                (reason) => decide({tabs: candidates, proceed, cancel}, checkFailed(reason)),
            );
        },
        [checkFailed, client, decide, isManualCommit],
    );

    const guardConnection = useCallback(
        (connectionId: string, proceed: () => void, cancel?: () => void) => {
            const pending = () =>
                connectionTabsWithPendingChanges(getTabTransactions(), connectionId);
            refreshConnectionTransactions(client, connectionId).then(
                () => decide({tabs: pending(), proceed, cancel}, null),
                (reason) =>
                    decide(
                        {tabs: pending(), proceed, cancel, canCommit: false},
                        checkFailed(reason),
                    ),
            );
        },
        [checkFailed, client, decide],
    );

    const choose = useCallback(
        async (choice: TransactionChoice, remember: boolean) => {
            const answered = requestRef.current;
            if (!answered) return;
            // A newer question may replace this one while the commit runs:
            // that cancelled this one, which must then not proceed.
            const stillAsked = () => requestRef.current?.id === answered.id;
            if (remember) updateSetting('manualCommitCloseAction', choice);
            setBusy(true);
            try {
                if (choice === 'commit') await commitTabTransactions(client, answered.tabs);
                if (!stillAsked()) return;
                show(null);
                answered.proceed();
            } catch (reason) {
                if (stillAsked()) setError(commitFailed(reason));
            } finally {
                setBusy(false);
            }
        },
        [client, commitFailed, show, updateSetting],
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
                    tabCount={Math.max(request.tabs.length, 1)}
                    onChoose={choose}
                    busy={busy}
                    error={error}
                    canCommit={request.canCommit !== false}
                    fallbackFocus={focusAfterClose}
                />
            )}
        </TransactionGuardContext.Provider>
    );
};
