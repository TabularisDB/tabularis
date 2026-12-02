import {useSyncExternalStore} from 'react';
import type {TabTransactionStateEvent} from '@/api/events';
import type {TypedCommandCaller} from '@/api/contract';
import {
    applyTransactionState,
    replaceConnectionTransactions,
    type TabTransactions,
} from '@/utils/tabTransactions';

// Module-level so every reader sees the same state: the editor shows it, and
// closing a tab or disconnecting asks about the changes it holds. Fed by the
// `session-transaction-state` event (see TabTransactionMonitor).
let transactions: TabTransactions = new Map();
// State events received per connection, so a reload that was in flight when
// one arrived does not overwrite it with an older answer.
const eventCounts = new Map<string, number>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

function update(next: TabTransactions) {
    if (next === transactions) return;
    transactions = next;
    listeners.forEach((listener) => listener());
}

/** Records a state event from the backend. */
export function recordTabTransactionState(event: TabTransactionStateEvent) {
    eventCounts.set(event.connection_id, (eventCounts.get(event.connection_id) ?? 0) + 1);
    update(applyTransactionState(transactions, event));
}

/**
 * Reloads a connection's open transactions from the backend, for when events
 * may have been missed (a reconnect, a page reload) or before deciding
 * whether closing tabs needs to ask. Rejects when the backend cannot answer.
 * An event received meanwhile is newer than the answer, which is dropped.
 */
export async function refreshConnectionTransactions(
    client: TypedCommandCaller,
    connectionId: string,
): Promise<void> {
    const eventsBefore = eventCounts.get(connectionId) ?? 0;
    const open = await client.call('get_open_transactions', {connectionId});
    if ((eventCounts.get(connectionId) ?? 0) !== eventsBefore) return;
    update(replaceConnectionTransactions(transactions, connectionId, open));
}

/** The current transactions, for code outside React (closing tabs). */
export function getTabTransactions(): TabTransactions {
    return transactions;
}

/** Forgets every transaction. Exposed for tests. */
export function resetTabTransactions() {
    eventCounts.clear();
    update(new Map());
}

/** Open transactions of editor tabs, keyed by tab id. */
export function useTabTransactions(): TabTransactions {
    return useSyncExternalStore(subscribe, getTabTransactions);
}
