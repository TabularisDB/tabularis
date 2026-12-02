/** Open transactions of editor tabs, as the backend reports them (#1745). */
import type {TypedCommandCaller} from '@/api/contract';
import type {TabTransactionStateEvent} from '@/api/events';

export interface TabTransaction {
    connectionId: string;
    /** Statements that may have changed something and wait for a commit. */
    pendingStatements: number;
}

/** Tab id to its open transaction. A tab without one has no entry. */
export type TabTransactions = ReadonlyMap<string, TabTransaction>;

/** The transactions after a state event. Unchanged state returns `current`. */
export function applyTransactionState(
    current: TabTransactions,
    event: TabTransactionStateEvent,
): TabTransactions {
    const previous = current.get(event.session_id);
    if (!event.in_transaction) {
        if (!previous) return current;
        const next = new Map(current);
        next.delete(event.session_id);
        return next;
    }
    if (
        previous?.connectionId === event.connection_id &&
        previous.pendingStatements === event.pending_statements
    ) {
        return current;
    }
    return new Map(current).set(event.session_id, {
        connectionId: event.connection_id,
        pendingStatements: event.pending_statements,
    });
}

/**
 * The transactions once a connection's tabs are replaced by `open`, the
 * backend's list of that connection's open transactions. A tab for which
 * `isNewer` holds keeps its current state: an event newer than the list.
 */
export function replaceConnectionTransactions(
    current: TabTransactions,
    connectionId: string,
    open: readonly TabTransactionStateEvent[],
    isNewer: (tabId: string) => boolean = () => false,
): TabTransactions {
    const next = new Map(
        [...current].filter(
            ([tabId, transaction]) => transaction.connectionId !== connectionId || isNewer(tabId),
        ),
    );
    return open.filter((state) => !isNewer(state.session_id)).reduce(applyTransactionState, next);
}

/** An editor tab and the connection it runs on. */
export interface TabRef {
    tabId: string;
    connectionId: string;
}

/** Tabs whose transaction holds changes, the ones to ask about before they go. */
export function tabsWithPendingChanges(
    transactions: TabTransactions,
    tabs: readonly TabRef[],
): TabRef[] {
    return tabs.filter(({tabId}) => (transactions.get(tabId)?.pendingStatements ?? 0) > 0);
}

/** Tabs of a connection whose transaction holds changes. */
export function connectionTabsWithPendingChanges(
    transactions: TabTransactions,
    connectionId: string,
): TabRef[] {
    return [...transactions]
        .filter(([, tx]) => tx.connectionId === connectionId && tx.pendingStatements > 0)
        .map(([tabId]) => ({tabId, connectionId}));
}

/**
 * Commits the transactions of `tabs`, one after the other. Stops at the
 * first failure, which it throws, so the remaining tabs keep theirs. A tab
 * with no transaction left has nothing to commit, which is not an error.
 */
export async function commitTabTransactions(
    client: TypedCommandCaller,
    tabs: readonly TabRef[],
): Promise<void> {
    for (const {tabId, connectionId} of tabs) {
        await client.call('commit_query_session', {connectionId, sessionId: tabId});
    }
}
