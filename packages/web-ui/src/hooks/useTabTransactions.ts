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
// When each tab last received a state event, so a reload that was in flight
// when one arrived keeps that tab's newer state.
let eventCount = 0;
const lastEvents = new Map<string, number>();
// Reloads are numbered, and an answer older than one already applied for
// its connection is dropped: replies may arrive out of order.
let refreshCount = 0;
const appliedRefreshes = new Map<string, number>();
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
    eventCount += 1;
    lastEvents.set(event.session_id, eventCount);
    update(applyTransactionState(transactions, event));
}

/**
 * Reloads a connection's open transactions from the backend, for when events
 * may have been missed (a reconnect, a page reload) or before deciding
 * whether closing tabs needs to ask. Rejects when the backend cannot answer.
 * A tab that received an event meanwhile keeps that newer state.
 */
export async function refreshConnectionTransactions(
    client: TypedCommandCaller,
    connectionId: string,
): Promise<void> {
    const asked = eventCount;
    const refresh = ++refreshCount;
    const open = await client.call('get_open_transactions', {connectionId});
    if ((appliedRefreshes.get(connectionId) ?? 0) > refresh) return;
    appliedRefreshes.set(connectionId, refresh);
    const isNewer = (tabId: string) => (lastEvents.get(tabId) ?? 0) > asked;
    update(replaceConnectionTransactions(transactions, connectionId, open, isNewer));
}

/** The current transactions, for code outside React (closing tabs). */
export function getTabTransactions(): TabTransactions {
    return transactions;
}

/** Forgets every transaction. Exposed for tests. */
export function resetTabTransactions() {
    eventCount = 0;
    lastEvents.clear();
    refreshCount = 0;
    appliedRefreshes.clear();
    update(new Map());
}

/** Open transactions of editor tabs, keyed by tab id. */
export function useTabTransactions(): TabTransactions {
    return useSyncExternalStore(subscribe, getTabTransactions);
}
