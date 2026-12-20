import {useCallback, useEffect, useState} from 'react';
import type {TabularisClient} from '@/api/client';
import type {DmlPreview} from '@/api/contract';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import type {PendingApproval} from '@/types/ai';
import {toErrorMessage} from '@/utils/errors';

interface ApprovalPreviewState {
    loading: boolean;
    preview: DmlPreview | null;
    /** Why there is no preview. */
    error: string | null;
    /** The text the preview, or the error, is for. */
    query: string;
}

export interface UseApprovalPreviewResult extends ApprovalPreviewState {
    /** Counts again, for the reviewer's edit when there is one. */
    refresh: (editedQuery?: string) => void;
}

async function readPreview(
    client: TabularisClient,
    approvalId: string,
    query: string,
    editedQuery?: string,
): Promise<ApprovalPreviewState> {
    const answer = {loading: false, preview: null, error: null, query: editedQuery ?? query};
    try {
        const preview = await client.call(
            'preview_pending_approval',
            editedQuery === undefined ? {approvalId} : {approvalId, editedQuery},
        );
        return {...answer, preview};
    } catch (error) {
        return {...answer, error: toErrorMessage(error)};
    }
}

/**
 * Row count and sample of a write waiting for approval. It is read once when
 * the request is shown and then only through `refresh`. Mount it once per
 * approval (`key={approval.id}`), so one approval never shows the answer for
 * another, and keep `refresh` disabled while `loading`.
 */
export function useApprovalPreview(approval: PendingApproval): UseApprovalPreviewResult {
    const client = useTabularisClient();
    const {id: approvalId, query} = approval;
    const [state, setState] = useState<ApprovalPreviewState>({
        loading: true,
        preview: null,
        error: null,
        query,
    });

    useEffect(() => {
        void readPreview(client, approvalId, query).then(setState);
    }, [approvalId, client, query]);

    const refresh = useCallback(
        (editedQuery?: string) => {
            setState((current) => ({...current, loading: true}));
            void readPreview(client, approvalId, query, editedQuery).then(setState);
        },
        [approvalId, client, query],
    );

    return {...state, refresh};
}
