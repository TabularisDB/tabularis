import {useSyncExternalStore} from 'react';
import type {TabTransactionStateEvent} from '@/api/events';
import {applyTransactionState, type TabTransactions} from '@/utils/tabTransactions';

// Module-level so every reader sees the same state: the editor shows it, and
// closing a tab or disconnecting asks about the changes it holds. Fed by the
// `session-transaction-state` event (see TabTransactionMonitor).
let transactions: TabTransactions = new Map();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

/** Records a state event from the backend. */
export function recordTabTransactionState(event: TabTransactionStateEvent) {
    const next = applyTransactionState(transactions, event);
    if (next === transactions) return;
    transactions = next;
    listeners.forEach((listener) => listener());
}

/** The current transactions, for code outside React (closing tabs). */
export function getTabTransactions(): TabTransactions {
    return transactions;
}

/** Forgets every transaction. Exposed for tests. */
export function resetTabTransactions() {
    transactions = new Map();
    listeners.forEach((listener) => listener());
}

/** Open transactions of editor tabs, keyed by tab id. */
export function useTabTransactions(): TabTransactions {
    return useSyncExternalStore(subscribe, getTabTransactions);
}
