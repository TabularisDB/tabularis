import {describe, expect, it} from 'vitest';
import type {TabTransactionStateEvent} from '@/api/events';
import {
    applyTransactionState,
    connectionTabsWithPendingChanges,
    replaceConnectionTransactions,
    tabsWithPendingChanges,
    type TabTransactions,
} from '@/utils/tabTransactions';

const state = (
    sessionId: string,
    inTransaction: boolean,
    pending = 0,
    connectionId = 'db',
): TabTransactionStateEvent => ({
    session_id: sessionId,
    connection_id: connectionId,
    in_transaction: inTransaction,
    pending_statements: pending,
});

describe('tabTransactions', () => {
    const empty: TabTransactions = new Map();

    it('tracks a tab while its transaction is open', () => {
        const open = applyTransactionState(empty, state('tab', true, 2));
        expect(open.get('tab')).toEqual({connectionId: 'db', pendingStatements: 2});
        expect(applyTransactionState(open, state('tab', false)).has('tab')).toBe(false);
    });

    it('keeps the same map when nothing changed', () => {
        const open = applyTransactionState(empty, state('tab', true, 1));
        expect(applyTransactionState(open, state('tab', true, 1))).toBe(open);
        expect(applyTransactionState(empty, state('other', false))).toBe(empty);
    });

    it("replaces one connection's transactions with the backend's list", () => {
        let transactions = applyTransactionState(empty, state('stale', true, 1));
        transactions = applyTransactionState(transactions, state('other', true, 2, 'other'));

        const replaced = replaceConnectionTransactions(transactions, 'db', [
            state('open', true, 4),
        ]);

        expect([...replaced.keys()].sort()).toEqual(['open', 'other']);
        expect(replaced.get('open')?.pendingStatements).toBe(4);
    });

    it('lists only the tabs holding changes', () => {
        let transactions = applyTransactionState(empty, state('reads-only', true, 0));
        transactions = applyTransactionState(transactions, state('writes', true, 3));
        transactions = applyTransactionState(transactions, state('elsewhere', true, 1, 'other'));

        const tabs = ['reads-only', 'writes', 'closed'].map((tabId) => ({
            tabId,
            connectionId: 'db',
        }));
        const writes = {tabId: 'writes', connectionId: 'db'};

        expect(tabsWithPendingChanges(transactions, tabs)).toEqual([writes]);
        expect(connectionTabsWithPendingChanges(transactions, 'db')).toEqual([writes]);
    });
});
