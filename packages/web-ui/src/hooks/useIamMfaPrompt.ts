import {useCallback, useEffect, useRef, useState} from 'react';
import type {IamMfaRequest} from '@/types/iamMfa';
import {toErrorMessage} from '@/utils/errors';
import {useTabularisClient} from './useTabularisClient';

const REQUEST_EVENT = 'iam-mfa://request' as const;
const DISMISS_EVENT = 'iam-mfa://dismiss' as const;

const TERMINAL_PROMPT_ERROR = /no longer pending|no longer accepting/i;

export interface UseIamMfaPromptResult {
    /** Oldest pending MFA prompt, shown one at a time. */
    current: IamMfaRequest | null;
    /** True while the current prompt's response or cancellation is in flight. */
    submitting: boolean;
    /** Retryable delivery error for the current prompt, if any. */
    error: string | null;
    /** Submit an MFA code, or `null` when the user cancels. */
    respond: (id: number, code: string | null) => Promise<void>;
}

/**
 * Queue of AWS RDS IAM MFA prompts emitted by the backend while connecting or
 * testing a connection. Mounted once at the App level via `IamMfaGate`.
 */
export function useIamMfaPrompt(): UseIamMfaPromptResult {
    const client = useTabularisClient();
    const [queue, setQueue] = useState<IamMfaRequest[]>([]);
    const [submittingId, setSubmittingId] = useState<number | null>(null);
    const [errorState, setErrorState] = useState<{id: number; message: string} | null>(null);
    const submittingIdRef = useRef<number | null>(null);

    useEffect(() => {
        const unlistenRequest = client
            .subscribe(REQUEST_EVENT, (payload) => {
                setQueue((prev) => [...prev, payload]);
            })
            .catch((err: unknown) => {
                console.error('Failed to subscribe to IAM MFA requests:', err);
                return () => {};
            });
        const unlistenDismiss = client
            .subscribe(DISMISS_EVENT, (id) => {
                setQueue((prev) => prev.filter((request) => request.id !== id));
                if (submittingIdRef.current === id) {
                    submittingIdRef.current = null;
                    setSubmittingId(null);
                }
                setErrorState((prev) => (prev?.id === id ? null : prev));
            })
            .catch((err: unknown) => {
                console.error('Failed to subscribe to IAM MFA dismissals:', err);
                return () => {};
            });
        return () => {
            unlistenRequest.then((fn) => fn()).catch(() => {});
            unlistenDismiss.then((fn) => fn()).catch(() => {});
        };
    }, [client]);

    const respond = useCallback(
        async (id: number, code: string | null) => {
            if (submittingIdRef.current === id) return;
            submittingIdRef.current = id;
            setSubmittingId(id);
            setErrorState((prev) => (prev?.id === id ? null : prev));
            try {
                await client.call('respond_iam_mfa_prompt', {id, code});
                setQueue((prev) => prev.filter((request) => request.id !== id));
            } catch (err: unknown) {
                const message = toErrorMessage(err);
                if (TERMINAL_PROMPT_ERROR.test(message)) {
                    setQueue((prev) => prev.filter((request) => request.id !== id));
                    setErrorState((prev) => (prev?.id === id ? null : prev));
                } else {
                    setErrorState({id, message});
                }
            } finally {
                if (submittingIdRef.current === id) {
                    submittingIdRef.current = null;
                    setSubmittingId(null);
                }
            }
        },
        [client],
    );

    const current = queue[0] ?? null;
    const submitting = current !== null && submittingId === current.id;
    const error = current !== null && errorState?.id === current.id ? errorState.message : null;

    return {current, submitting, error, respond};
}
