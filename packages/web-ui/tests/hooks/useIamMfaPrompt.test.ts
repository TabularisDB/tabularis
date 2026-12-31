import {createElement, type ReactNode} from 'react';
import {describe, it, expect, vi, beforeEach} from 'vitest';
import {renderHook as renderHookBase, act} from '@testing-library/react';
import {listen, type EventCallback} from '@tauri-apps/api/event';
import {invoke} from '@tauri-apps/api/core';
import {TabularisClient} from '@/api/client';
import {TauriTransport} from '@/api/transports/tauriTransport';
import {TabularisClientProvider} from '@/contexts/TabularisClientProvider';
import {useIamMfaPrompt} from '@/hooks/useIamMfaPrompt';
import type {IamMfaRequest} from '@/types/iamMfa';

vi.mock('@tauri-apps/api/event', () => ({
    listen: vi.fn(),
    emit: vi.fn(),
}));

const listenMock = vi.mocked(listen);
const invokeMock = vi.mocked(invoke);

describe('useIamMfaPrompt', () => {
    let handlers: Record<string, EventCallback<unknown>>;
    const client = new TabularisClient(new TauriTransport());
    const wrapper = ({children}: {children: ReactNode}) =>
        createElement(TabularisClientProvider, {client}, children);
    const renderHook = <Result>(callback: () => Result) => renderHookBase(callback, {wrapper});

    beforeEach(() => {
        handlers = {};
        listenMock.mockReset();
        invokeMock.mockReset();
        listenMock.mockImplementation((event, handler) => {
            handlers[event as string] = handler as EventCallback<unknown>;
            return Promise.resolve(() => {});
        });
        invokeMock.mockResolvedValue(undefined);
    });

    const emitRequest = (payload: IamMfaRequest) => {
        act(() => {
            handlers['iam-mfa://request']({
                event: 'iam-mfa://request',
                id: 1,
                payload,
            });
        });
    };

    const emitDismiss = (id: number) => {
        act(() => {
            handlers['iam-mfa://dismiss']({
                event: 'iam-mfa://dismiss',
                id: 2,
                payload: id,
            });
        });
    };

    it('queues MFA requests and responds via respond_iam_mfa_prompt', async () => {
        const {result} = renderHook(() => useIamMfaPrompt());
        expect(result.current.current).toBeNull();

        emitRequest({id: 10, connectionName: 'prod-mysql', awsProfile: 'rds'});
        emitRequest({id: 11, connectionName: 'staging-mysql'});
        expect(result.current.current).toEqual({
            id: 10,
            connectionName: 'prod-mysql',
            awsProfile: 'rds',
        });

        await act(async () => {
            await result.current.respond(10, '482917');
        });
        expect(invokeMock).toHaveBeenCalledWith('respond_iam_mfa_prompt', {
            id: 10,
            code: '482917',
        });
        expect(result.current.current?.id).toBe(11);

        emitDismiss(11);
        expect(result.current.current).toBeNull();
    });

    it('keeps the prompt retryable on transient delivery failure and clears terminal errors', async () => {
        const {result} = renderHook(() => useIamMfaPrompt());
        emitRequest({id: 21, connectionName: 'prod-mysql'});

        invokeMock.mockRejectedValueOnce(new Error('Network offline'));
        await act(async () => {
            await result.current.respond(21, '123456');
        });
        expect(result.current.current?.id).toBe(21);
        expect(result.current.error).toBe('Network offline');

        // Retry succeeds and clears the prompt.
        invokeMock.mockResolvedValueOnce(undefined);
        await act(async () => {
            await result.current.respond(21, '123456');
        });
        expect(result.current.current).toBeNull();
        expect(result.current.error).toBeNull();

        // Terminal backend error removes the stale prompt.
        emitRequest({id: 22, connectionName: 'prod-mysql'});
        invokeMock.mockRejectedValueOnce(new Error('MFA prompt is no longer pending'));
        await act(async () => {
            await result.current.respond(22, '654321');
        });
        expect(result.current.current).toBeNull();
        expect(result.current.error).toBeNull();
    });

    it('scopes submitting and error state to each request id when a prompt is dismissed in flight', async () => {
        let rejectFirst: ((err: Error) => void) | null = null;
        invokeMock.mockImplementationOnce(
            () =>
                new Promise((_, reject) => {
                    rejectFirst = reject;
                }),
        );

        const {result} = renderHook(() => useIamMfaPrompt());
        emitRequest({id: 31, connectionName: 'first-mysql'});
        emitRequest({id: 32, connectionName: 'second-mysql'});

        let inFlight: Promise<void> | undefined;
        act(() => {
            inFlight = result.current.respond(31, '111111');
        });
        expect(result.current.submitting).toBe(true);

        // Prompt 31 is dismissed while its response RPC is still pending:
        // prompt 32 becomes current and must not inherit 31's submitting or error state.
        emitDismiss(31);
        expect(result.current.current?.id).toBe(32);
        expect(result.current.submitting).toBe(false);

        await act(async () => {
            rejectFirst?.(new Error('Stale network failure'));
            await inFlight;
        });
        expect(result.current.current?.id).toBe(32);
        expect(result.current.error).toBeNull();
    });
});
