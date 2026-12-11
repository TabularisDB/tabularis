import {useCallback, useMemo, useRef, useState, type ReactNode} from 'react';
import {useTranslation} from 'react-i18next';
import {TransactionGuardContext, type GuardedTab} from './TransactionGuardContext';
import {
    CommitTransactionModal,
    type TransactionChoice,
} from '@/components/modals/CommitTransactionModal';
import {getTabTransactions, refreshConnectionTransactions} from '@/hooks/useTabTransactions';
import {useSettings} from '@/hooks/useSettings';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import type {TypedCommandCaller} from '@/api/contract';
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
    /**
     * Reads again which of the guarded tabs hold changes, before they go:
     * a run submitted before the question may register only after it.
     */
    recheck: () => Promise<TabRef[]>;
    /** Tabs an earlier answer to the same close already settled. */
    settled?: TabRef[];
    /**
     * Asked because the check after an answer failed: answering it goes
     * ahead even if the next check fails too.
     */
    unchecked?: boolean;
}

type PendingRequest = Omit<GuardRequest, 'id'>;

/** A question that follows an answer, and why it is asked. */
interface FollowUp {
    next: PendingRequest;
    reason: string | null;
}

/**
 * What follows an answer, read from the backend once it is applied: nothing,
 * so the tabs can go, or a question about tabs whose changes appeared while
 * the user was answering. A failed read is no proof that none did, so the
 * user is asked once more, with the reason.
 */
async function followUp(
    answered: PendingRequest,
    checkFailed: (reason: unknown) => string,
): Promise<FollowUp | null> {
    const settled = [...(answered.settled ?? []), ...answered.tabs];
    let pending: TabRef[];
    try {
        pending = await answered.recheck();
    } catch (reason) {
        if (answered.unchecked) return null;
        const next = {...answered, tabs: [], settled, canCommit: false, unchecked: true};
        return {next, reason: checkFailed(reason)};
    }
    const missed = pending.filter((tab) => !settled.some((known) => known.tabId === tab.tabId));
    if (missed.length === 0) return null;
    return {next: {...answered, tabs: missed, settled, unchecked: false}, reason: null};
}

/** Every console may run in Manual commit: the backend tells which hold changes. */
const toTabRef = (tab: GuardedTab): TabRef => ({tabId: tab.id, connectionId: tab.connectionId});

function refreshAll(client: TypedCommandCaller, tabs: readonly TabRef[]): Promise<void[]> {
    const connectionIds = new Set(tabs.map((tab) => tab.connectionId));
    return Promise.all([...connectionIds].map((id) => refreshConnectionTransactions(client, id)));
}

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
 * the question is asked with the reason. The backend knows each console's
 * mode, so the editor does not guess it (a split view shows tabs of several
 * connections). Auto-commit tabs never hold a pending count, so they close
 * as they always did.
 */
export const TransactionGuardProvider = ({children}: {children: ReactNode}) => {
    const {t} = useTranslation();
    const client = useTabularisClient();
    const {settings, updateSetting} = useSettings();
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

    // A question that comes back with tabs the answer did not cover: the
    // answered one is settled, not cancelled.
    const askAgain = useCallback(
        (next: PendingRequest, reason: string | null) => {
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
            } else if (remembered !== 'commit' || next.canCommit === false) {
                // Anything but an exact `commit` asks: a malformed setting
                // must not commit on the user's behalf.
                ask(next, uncheckedReason);
            } else {
                // A remembered commit that fails falls back to asking.
                commitTabTransactions(client, next.tabs)
                    .then(() => followUp(next, checkFailed))
                    .then(
                        (follow) => (follow ? ask(follow.next, follow.reason) : next.proceed()),
                        (reason) => ask(next, commitFailed(reason)),
                    );
            }
        },
        [ask, checkFailed, client, commitFailed, settings.manualCommitCloseAction],
    );

    const guardTabs = useCallback(
        (tabs: readonly GuardedTab[], proceed: () => void, cancel?: () => void) => {
            const candidates = tabs.filter((tab) => tab.type === 'console').map(toTabRef);
            if (candidates.length === 0) {
                proceed();
                return;
            }
            const recheck = () =>
                refreshAll(client, candidates).then(() =>
                    tabsWithPendingChanges(getTabTransactions(), candidates),
                );
            recheck().then(
                (pending) => decide({tabs: pending, proceed, cancel, recheck}, null),
                // Unknown state: every console may hold changes.
                (reason) =>
                    decide(
                        {tabs: candidates, proceed, cancel, recheck, unchecked: true},
                        checkFailed(reason),
                    ),
            );
        },
        [checkFailed, client, decide],
    );

    const guardConnection = useCallback(
        (connectionId: string, proceed: () => void, cancel?: () => void) => {
            const known = () =>
                connectionTabsWithPendingChanges(getTabTransactions(), connectionId);
            const recheck = () => refreshConnectionTransactions(client, connectionId).then(known);
            recheck().then(
                (pending) => decide({tabs: pending, proceed, cancel, recheck}, null),
                (reason) =>
                    decide(
                        {
                            tabs: known(),
                            proceed,
                            cancel,
                            recheck,
                            canCommit: false,
                            unchecked: true,
                        },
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
            } catch (reason) {
                if (stillAsked()) setError(commitFailed(reason));
                setBusy(false);
                return;
            }
            const follow = await followUp(answered, checkFailed);
            setBusy(false);
            if (!stillAsked()) return;
            if (follow) {
                askAgain(follow.next, follow.reason);
                return;
            }
            show(null);
            answered.proceed();
        },
        [askAgain, checkFailed, client, commitFailed, show, updateSetting],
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
