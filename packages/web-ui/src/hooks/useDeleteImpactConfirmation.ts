import {useCallback, useEffect, useRef, useState} from 'react';
import type {TabularisClient} from '@/api/client';
import type {DeleteImpact} from '@/api/contract';
import type {DeleteImpactPhase} from '@/components/modals/DeleteImpactModal';
import type {DriverCapabilities} from '@/types/plugins';
import {
    DELETE_IMPACT_LOADING_DELAY_MS,
    needsImpactConfirmation,
    supportsDeleteImpact,
} from '@/utils/deleteImpact';

export interface DeleteImpactDialogState {
    phase: DeleteImpactPhase;
    table: string;
    rowCount: number;
    impact: DeleteImpact | null;
    error: string | null;
}

export interface DeleteImpactScope {
    schema?: string;
    database?: string;
}

/**
 * The delete impact check that runs before grid deletions are submitted
 * (#1714). `confirmDeleteImpact` resolves true to go on with the delete. With
 * nothing referencing the rows, or a driver that can't tell, it resolves true
 * without showing anything; a check that is still running after a short delay
 * shows its progress so the user can skip it.
 */
export function useDeleteImpactConfirmation(
    client: TabularisClient,
    connectionId: string | null | undefined,
    capabilities: DriverCapabilities | null | undefined,
) {
    const [dialog, setDialog] = useState<DeleteImpactDialogState | null>(null);
    const generationRef = useRef(0);
    const decisionRef = useRef<((proceed: boolean) => void) | null>(null);
    const runRef = useRef<((force: boolean) => void) | null>(null);

    const finish = useCallback((proceed: boolean) => {
        generationRef.current++;
        runRef.current = null;
        setDialog(null);
        const decide = decisionRef.current;
        decisionRef.current = null;
        decide?.(proceed);
    }, []);

    // A pending check never outlives the editor: unmounting cancels the delete.
    useEffect(() => () => finish(false), [finish]);

    const confirmDeleteImpact = useCallback(
        (table: string, rows: Record<string, unknown>[], scope: DeleteImpactScope) => {
            if (!connectionId || rows.length === 0 || !supportsDeleteImpact(capabilities)) {
                return Promise.resolve(true);
            }
            // A second submit while one is pending replaces it; the first one does not delete.
            finish(false);
            return new Promise<boolean>((resolve) => {
                decisionRef.current = resolve;
                const base = {table, rowCount: rows.length, impact: null, error: null};
                const run = async (force: boolean) => {
                    const generation = ++generationRef.current;
                    const reveal = setTimeout(
                        () => {
                            if (generationRef.current === generation) {
                                setDialog({...base, phase: 'loading'});
                            }
                        },
                        force ? 0 : DELETE_IMPACT_LOADING_DELAY_MS,
                    );
                    try {
                        const impact = await client.call('preview_delete_impact', {
                            connectionId,
                            table,
                            rows,
                            ...scope,
                            ...(force ? {force: true} : {}),
                        });
                        if (generationRef.current !== generation) return;
                        if (!needsImpactConfirmation(impact)) {
                            finish(true);
                            return;
                        }
                        setDialog({...base, phase: 'result', impact});
                    } catch (err) {
                        if (generationRef.current !== generation) return;
                        setDialog({...base, phase: 'error', error: String(err)});
                    } finally {
                        clearTimeout(reveal);
                    }
                };
                runRef.current = (force) => void run(force);
                void run(false);
            });
        },
        [capabilities, client, connectionId, finish],
    );

    const modalProps = {
        isOpen: dialog !== null,
        phase: dialog?.phase ?? ('loading' as DeleteImpactPhase),
        table: dialog?.table ?? '',
        rowCount: dialog?.rowCount ?? 0,
        impact: dialog?.impact ?? null,
        error: dialog?.error ?? null,
        onClose: () => finish(false),
        onConfirm: () => finish(true),
        onSkip: () => finish(true),
        onCheckAnyway: () => runRef.current?.(true),
    };

    return {confirmDeleteImpact, modalProps};
}
