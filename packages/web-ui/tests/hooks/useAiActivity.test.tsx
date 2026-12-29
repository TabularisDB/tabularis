import {createElement, type ReactNode} from 'react';
import {act, renderHook as renderHookBase, waitFor} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {invoke} from '@tauri-apps/api/core';
import {listen, type EventCallback} from '@tauri-apps/api/event';
import {TabularisClient} from '@/api/client';
import {TauriTransport} from '@/api/transports/tauriTransport';
import {TabularisClientProvider} from '@/contexts/TabularisClientProvider';
import {
    clearAiActivity,
    undoAiWrite,
    useAiActivityEvents,
    usePendingApprovals,
} from '@/hooks/useAiActivity';
import type {PendingApproval} from '@/types/ai';

vi.mock('@tauri-apps/api/event', () => ({
    listen: vi.fn(),
    emit: vi.fn(),
}));

const invokeMock = vi.mocked(invoke);
const listenMock = vi.mocked(listen);
const client = new TabularisClient(new TauriTransport());
const wrapper = ({children}: {children: ReactNode}) =>
    createElement(TabularisClientProvider, {client}, children);
const renderHook = <Result,>(callback: () => Result) => renderHookBase(callback, {wrapper});

const pending: PendingApproval = {
    id: 'approval-1',
    createdAt: '2026-08-22T00:00:00Z',
    sessionId: 'mcp-session',
    connectionId: 'connection-1',
    connectionName: 'Fixture',
    query: 'DELETE FROM values',
    queryKind: 'write',
    clientHint: null,
    explainPlan: null,
    explainError: null,
};

describe('useAiActivity', () => {
    let eventHandler: EventCallback<PendingApproval> | undefined;

    beforeEach(() => {
        invokeMock.mockReset();
        listenMock.mockReset();
        eventHandler = undefined;
        listenMock.mockImplementation((event, handler) => {
            if (event === 'ai://pending_approval') {
                eventHandler = handler as EventCallback<PendingApproval>;
            }
            return Promise.resolve(() => {});
        });
    });

    it('loads filtered activity through the typed client', async () => {
        invokeMock.mockResolvedValue([]);
        const {result} = renderHook(() => useAiActivityEvents({status: 'success'}));

        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(invokeMock).toHaveBeenCalledWith('get_ai_activity', {
            filter: {status: 'success'},
        });
    });

    it('handles a rejected approval subscription before unmount', async () => {
        invokeMock.mockResolvedValue([]);
        const error = new Error('The session is not authorized for this event');
        listenMock.mockRejectedValue(error);
        const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            const {result, unmount} = renderHook(() => usePendingApprovals());
            await waitFor(() =>
                expect(logged).toHaveBeenCalledWith(
                    'Failed to subscribe to pending AI approvals:',
                    expect.objectContaining({message: error.message}),
                ),
            );
            expect(result.current.pending).toEqual([]);
            expect(result.current.loading).toBe(false);
            unmount();
        } finally {
            logged.mockRestore();
        }
    });

    it('releases an approval subscription that finishes after unmount', async () => {
        invokeMock.mockResolvedValue([]);
        const release = vi.fn();
        let resolveListener!: (unlisten: () => void) => void;
        listenMock.mockImplementation(
            () =>
                new Promise((resolve) => {
                    resolveListener = resolve;
                }),
        );
        const {unmount} = renderHook(() => usePendingApprovals());
        unmount();
        await act(async () => {
            resolveListener(release);
        });
        expect(release).toHaveBeenCalledOnce();
    });

    it('refreshes and decides approvals through the shared event and RPC contract', async () => {
        invokeMock.mockImplementation((command) => {
            if (command === 'list_pending_approvals') return Promise.resolve([pending]);
            return Promise.resolve(undefined);
        });
        const {result} = renderHook(() => usePendingApprovals());

        await waitFor(() => expect(result.current.pending).toEqual([pending]));
        expect(listenMock).toHaveBeenCalledWith('ai://pending_approval', expect.any(Function));

        await act(async () => {
            eventHandler?.({
                event: 'ai://pending_approval',
                id: 1,
                payload: pending,
            });
        });
        await waitFor(() => {
            expect(
                invokeMock.mock.calls.filter(([command]) => command === 'list_pending_approvals'),
            ).toHaveLength(2);
        });

        await act(async () => {
            await result.current.decide({
                approvalId: pending.id,
                decision: 'deny',
                reason: 'fixture',
            });
        });
        expect(invokeMock).toHaveBeenCalledWith('decide_pending_approval', {
            approvalId: pending.id,
            decision: 'deny',
            reason: 'fixture',
            editedQuery: undefined,
        });
    });

    it('drops an approval that no longer exists when deciding on it fails', async () => {
        let listed: PendingApproval[] = [pending];
        invokeMock.mockImplementation((command) => {
            if (command === 'list_pending_approvals') return Promise.resolve(listed);
            if (command === 'decide_pending_approval') {
                return Promise.reject('The pending AI approval no longer exists');
            }
            return Promise.resolve(undefined);
        });
        const {result} = renderHook(() => usePendingApprovals());
        await waitFor(() => expect(result.current.pending).toEqual([pending]));

        listed = [];
        await act(async () => {
            await expect(
                result.current.decide({approvalId: pending.id, decision: 'approve'}),
            ).rejects.toThrow('The pending AI approval no longer exists');
        });

        expect(result.current.pending).toEqual([]);
    });

    it('undoes a write through the typed client', async () => {
        invokeMock.mockResolvedValue({status: 'undone', rows: 2});
        await expect(undoAiWrite(client, 'event-1')).resolves.toEqual({status: 'undone', rows: 2});
        expect(invokeMock).toHaveBeenCalledWith('undo_ai_write', {eventId: 'event-1'});
    });

    it('clears activity through the typed client', async () => {
        invokeMock.mockResolvedValue(undefined);
        await clearAiActivity(client);
        expect(invokeMock).toHaveBeenCalledWith('clear_ai_activity', undefined);
    });
});
