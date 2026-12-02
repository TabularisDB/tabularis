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
 * backend's list of that connection's open transactions.
 */
export function replaceConnectionTransactions(
    current: TabTransactions,
    connectionId: string,
    open: readonly TabTransactionStateEvent[],
): TabTransactions {
    const next = new Map(
        [...current].filter(([, transaction]) => transaction.connectionId !== connectionId),
    );
    return open.reduce(applyTransactionState, next);
}

/** Tabs whose transaction holds changes, the ones to ask about before they go. */
export function tabsWithPendingChanges(
    transactions: TabTransactions,
    tabIds: readonly string[],
): string[] {
    return tabIds.filter((id) => (transactions.get(id)?.pendingStatements ?? 0) > 0);
}

/** Tabs of a connection whose transaction holds changes. */
export function connectionTabsWithPendingChanges(
    transactions: TabTransactions,
    connectionId: string,
): string[] {
    return [...transactions]
        .filter(([, tx]) => tx.connectionId === connectionId && tx.pendingStatements > 0)
        .map(([tabId]) => tabId);
}

/**
 * Commits the transactions of `tabIds`, one after the other. Stops at the
 * first failure, which it throws, so the remaining tabs keep theirs.
 */
export async function commitTabTransactions(
    client: TypedCommandCaller,
    transactions: TabTransactions,
    tabIds: readonly string[],
): Promise<void> {
    for (const tabId of tabIds) {
        const transaction = transactions.get(tabId);
        if (!transaction) continue;
        await client.call('commit_query_session', {
            connectionId: transaction.connectionId,
            sessionId: tabId,
        });
    }
}
