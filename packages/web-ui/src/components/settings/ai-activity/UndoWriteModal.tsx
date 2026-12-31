import {useState} from 'react';
import {useTranslation} from 'react-i18next';
import {ConfirmModal} from '@/components/modals/ConfirmModal';
import {undoAiWrite} from '@/hooks/useAiActivity';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import type {AiActivityEvent} from '@/types/ai';
import {eventConnectionLabel, undoReasonKey} from '@/utils/aiActivity';
import {toErrorMessage} from '@/utils/errors';

interface UndoWriteModalProps {
    event: AiActivityEvent;
    onClose: () => void;
    onUndone: (rows: number) => void;
    /** The entry can have another undo state now, whatever came out. */
    onSettled: () => void;
}

/** Why nothing was restored. */
interface Failure {
    message: string;
    keys: string[];
    total: number;
}

export function UndoWriteModal({event, onClose, onUndone, onSettled}: UndoWriteModalProps) {
    const {t} = useTranslation();
    const client = useTabularisClient();
    const [busy, setBusy] = useState(false);
    const [failure, setFailure] = useState<Failure | null>(null);

    const handleConfirm = async () => {
        setBusy(true);
        try {
            const outcome = await undoAiWrite(client, event.id);
            if (outcome.status === 'undone') {
                onUndone(outcome.rows);
            } else if (outcome.status === 'conflict') {
                setFailure({
                    message: t('aiActivity.undo.conflict', {rows: outcome.total}),
                    keys: outcome.keys,
                    total: outcome.total,
                });
            } else {
                setFailure({message: t(undoReasonKey(outcome.reason)), keys: [], total: 0});
            }
        } catch (err) {
            setFailure({message: toErrorMessage(err), keys: [], total: 0});
        } finally {
            setBusy(false);
            onSettled();
        }
    };

    return (
        <ConfirmModal
            isOpen
            onClose={onClose}
            title={t('aiActivity.undo.title')}
            message={t('aiActivity.undo.message', {
                connection: eventConnectionLabel(event) ?? event.connectionId ?? '',
            })}
            sql={event.query ?? undefined}
            confirmLabel={t('aiActivity.undo.confirm')}
            cancelLabel={failure ? t('common.close') : undefined}
            confirmDisabled={failure !== null}
            busy={busy}
            onConfirm={handleConfirm}
            variant="warning"
            initialFocus="cancel"
        >
            {failure && (
                <div role="alert" className="text-sm text-accent-error space-y-2">
                    <p className="break-words">{failure.message}</p>
                    {failure.keys.length > 0 && (
                        <ul
                            // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a long list scrolls, also without a mouse
                            tabIndex={0}
                            aria-label={t('aiActivity.undo.conflict', {rows: failure.total})}
                            className="max-h-40 overflow-auto rounded border border-default bg-base p-2 font-mono text-xs text-secondary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                        >
                            {failure.keys.map((key) => (
                                <li key={key}>{key}</li>
                            ))}
                        </ul>
                    )}
                    {failure.total > failure.keys.length && (
                        <p className="text-xs text-muted">
                            {t('aiActivity.undo.conflictShown', {shown: failure.keys.length})}
                        </p>
                    )}
                </div>
            )}
        </ConfirmModal>
    );
}
