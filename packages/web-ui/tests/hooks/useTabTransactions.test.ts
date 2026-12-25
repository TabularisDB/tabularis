import {afterEach, describe, expect, it} from 'vitest';
import type {TypedCommandCaller} from '@/api/contract';
import type {TabTransactionStateEvent} from '@/api/events';
import {
    getTabTransactions,
    recordTabTransactionState,
    refreshConnectionTransactions,
    resetTabTransactions,
} from '@/hooks/useTabTransactions';

const open = (sessionId: string, pending: number): TabTransactionStateEvent => ({
    session_id: sessionId,
    connection_id: 'db',
    in_transaction: true,
    pending_statements: pending,
});

/** A client whose get_open_transactions answers when `answer` is called. */
function slowClient() {
    let answer: (open: TabTransactionStateEvent[]) => void = () => {};
    const client = {
        call: () =>
            new Promise<TabTransactionStateEvent[]>((resolve) => {
                answer = resolve;
            }),
    } as unknown as TypedCommandCaller;
    return {client, answer: (list: TabTransactionStateEvent[]) => answer(list)};
}

describe('refreshConnectionTransactions', () => {
    afterEach(() => resetTabTransactions());

    it("replaces the connection's transactions with the backend's list", async () => {
        const {client, answer} = slowClient();
        const refreshed = refreshConnectionTransactions(client, 'db');
        answer([open('tab', 2)]);
        await refreshed;
        expect(getTabTransactions().get('tab')?.pendingStatements).toBe(2);
    });

    it("keeps the reload's other tabs when one tab got an event meanwhile", async () => {
        const {client, answer} = slowClient();
        const refreshed = refreshConnectionTransactions(client, 'db');
        // Tab A's state was missed; tab B gets an event during the reload.
        recordTabTransactionState(open('b', 1));
        answer([open('a', 2), open('b', 0)]);
        await refreshed;
        expect(getTabTransactions().get('a')?.pendingStatements).toBe(2);
        expect(getTabTransactions().get('b')?.pendingStatements).toBe(1);
    });

    it('keeps a state event that arrived while the reload ran', async () => {
        const {client, answer} = slowClient();
        const refreshed = refreshConnectionTransactions(client, 'db');
        recordTabTransactionState(open('tab', 3));
        answer([]);
        await refreshed;
        expect(getTabTransactions().get('tab')?.pendingStatements).toBe(3);
    });

    it('rejects when the backend cannot answer', async () => {
        const client = {
            call: () => Promise.reject(new Error('offline')),
        } as unknown as TypedCommandCaller;
        await expect(refreshConnectionTransactions(client, 'db')).rejects.toThrow('offline');
    });

    it('drops an answer older than one already applied', async () => {
        const older = slowClient();
        const newer = slowClient();
        const first = refreshConnectionTransactions(older.client, 'db');
        const second = refreshConnectionTransactions(newer.client, 'db');
        newer.answer([open('tab', 1)]);
        await second;
        older.answer([]);
        await first;
        expect(getTabTransactions().get('tab')?.pendingStatements).toBe(1);
    });
});
