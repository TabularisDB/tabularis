import {useCallback, useEffect, useState} from 'react';
import type {IamMfaRequest} from '@/types/iamMfa';
import {useTabularisClient} from './useTabularisClient';

const REQUEST_EVENT = 'iam-mfa://request' as const;
const DISMISS_EVENT = 'iam-mfa://dismiss' as const;

export interface UseIamMfaPromptResult {
    /** Oldest pending MFA prompt, shown one at a time. */
    current: IamMfaRequest | null;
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

    useEffect(() => {
        const unlistenRequest = client
            .subscribe(REQUEST_EVENT, (payload) => {
                setQueue((prev) => [...prev, payload]);
            })
            .catch((error: unknown) => {
                console.error('Failed to subscribe to IAM MFA requests:', error);
                return () => {};
            });
        const unlistenDismiss = client
            .subscribe(DISMISS_EVENT, (id) => {
                setQueue((prev) => prev.filter((request) => request.id !== id));
            })
            .catch((error: unknown) => {
                console.error('Failed to subscribe to IAM MFA dismissals:', error);
                return () => {};
            });
        return () => {
            unlistenRequest.then((fn) => fn()).catch(() => {});
            unlistenDismiss.then((fn) => fn()).catch(() => {});
        };
    }, [client]);

    const respond = useCallback(
        async (id: number, code: string | null) => {
            setQueue((prev) => prev.filter((request) => request.id !== id));
            await client.call('respond_iam_mfa_prompt', {id, code});
        },
        [client],
    );

    return {current: queue[0] ?? null, respond};
}
