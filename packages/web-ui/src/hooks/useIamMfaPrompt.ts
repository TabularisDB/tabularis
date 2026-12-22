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
    /** True while an MFA response or cancellation is being delivered. */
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
    const [submitting, setSubmitting] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const submittingRef = useRef(false);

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
                setQueue((prev) => {
                    const next = prev.filter((request) => request.id !== id);
                    if (prev[0]?.id === id) {
                        setError(null);
                    }
                    return next;
                });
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
            if (submittingRef.current) return;
            submittingRef.current = true;
            setSubmitting(true);
            setError(null);
            try {
                await client.call('respond_iam_mfa_prompt', {id, code});
                setQueue((prev) => prev.filter((request) => request.id !== id));
            } catch (err: unknown) {
                const message = toErrorMessage(err);
                if (TERMINAL_PROMPT_ERROR.test(message)) {
                    setQueue((prev) => prev.filter((request) => request.id !== id));
                    setError(null);
                } else {
                    setError(message);
                }
            } finally {
                submittingRef.current = false;
                setSubmitting(false);
            }
        },
        [client],
    );

    return {current: queue[0] ?? null, submitting, error, respond};
}
