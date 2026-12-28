import {useCallback, useId, useRef} from 'react';
import {useTranslation} from 'react-i18next';
import {Undo2, X} from 'lucide-react';
import type {AiActivityEvent} from '@/types/ai';
import {
    eventConnectionLabel,
    formatDurationMs,
    formatLocalTimestamp,
    undoReasonKey,
} from '@/utils/aiActivity';
import {Modal} from '@/components/ui/Modal';
import {useDialogFocus} from '@/hooks/useDialogFocus';
import {useSettings} from '@/hooks/useSettings';
import {StatusBadge} from './StatusBadge';
import {QueryKindBadge} from './QueryKindBadge';

interface EventDetailModalProps {
    event: AiActivityEvent;
    onClose: () => void;
    /** Asks to undo the write of this entry. */
    onUndo: () => void;
}

export function EventDetailModal({event, onClose, onUndo}: EventDetailModalProps) {
    const {t} = useTranslation();
    const {settings} = useSettings();
    const titleId = useId();
    const dialogRef = useRef<HTMLDivElement>(null);
    const closeRef = useRef<HTMLButtonElement>(null);
    const pickInitialFocus = useCallback(() => closeRef.current, []);
    useDialogFocus(true, dialogRef, pickInitialFocus);
    return (
        <Modal isOpen onClose={onClose}>
            <div
                ref={dialogRef}
                role="dialog"
                aria-modal="true"
                aria-labelledby={titleId}
                className="bg-elevated border border-strong rounded-xl shadow-2xl w-[640px] max-h-[80vh] overflow-hidden flex flex-col"
            >
                <div className="flex items-center justify-between p-4 border-b border-default bg-base">
                    <div>
                        <h2 id={titleId} className="text-base font-semibold text-primary">
                            {t('aiActivity.detailTitle')}
                        </h2>
                        <p className="text-xs text-muted font-mono">{event.id}</p>
                    </div>
                    <button
                        ref={closeRef}
                        type="button"
                        onClick={onClose}
                        aria-label={t('common.close')}
                        className="rounded text-secondary hover:text-primary transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                    >
                        <X size={18} />
                    </button>
                </div>
                <div className="p-5 space-y-3 overflow-y-auto text-sm">
                    <DetailRow
                        label={t('aiActivity.col.timestamp')}
                        value={formatLocalTimestamp(event.timestamp, settings.displayTimezone)}
                    />
                    <DetailRow label={t('aiActivity.col.tool')} value={event.tool} />
                    <DetailRow
                        label={t('aiActivity.col.connection')}
                        value={
                            event.connectionName
                                ? `${eventConnectionLabel(event)} (${event.connectionId ?? '?'})`
                                : '—'
                        }
                    />
                    <DetailRow
                        label={t('aiActivity.col.duration')}
                        value={formatDurationMs(event.durationMs)}
                    />
                    <div className="flex gap-3">
                        <div className="text-xs text-muted uppercase font-bold w-32 shrink-0">
                            {t('aiActivity.col.status')}
                        </div>
                        <div className="flex items-center gap-2">
                            <StatusBadge status={event.status} />
                            {event.queryKind && <QueryKindBadge kind={event.queryKind} />}
                        </div>
                    </div>
                    {event.clientHint && (
                        <DetailRow label={t('aiActivity.client')} value={event.clientHint} />
                    )}
                    {event.rows !== null && event.rows !== undefined && (
                        <DetailRow
                            label={t(
                                event.undoOf
                                    ? 'aiActivity.undo.rowsRestored'
                                    : 'aiActivity.rowsReturned',
                            )}
                            value={String(event.rows)}
                        />
                    )}
                    {event.approvalId && (
                        <DetailRow label={t('aiActivity.approvalId')} value={event.approvalId} />
                    )}
                    {event.undoOf && (
                        <DetailRow label={t('aiActivity.undo.of')} value={event.undoOf} />
                    )}
                    {event.undo && (
                        <div className="flex gap-3">
                            <div className="text-xs text-muted uppercase font-bold w-32 shrink-0">
                                {t('aiActivity.undo.label')}
                            </div>
                            <div className="text-primary text-sm space-y-2">
                                <p>
                                    {event.undo.available
                                        ? t('aiActivity.undo.available')
                                        : t(undoReasonKey(event.undo.reason))}
                                </p>
                                {event.undo.available && (
                                    <button
                                        type="button"
                                        onClick={onUndo}
                                        className="inline-flex items-center gap-1.5 rounded border border-strong bg-base px-2.5 py-1.5 text-xs text-secondary transition-colors hover:bg-surface-tertiary hover:text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                                    >
                                        <Undo2 size={12} aria-hidden="true" />
                                        {t('aiActivity.undo.action')}
                                    </button>
                                )}
                            </div>
                        </div>
                    )}
                    {event.error && (
                        <div>
                            <div className="text-xs text-muted uppercase font-bold mb-1">
                                {t('common.error')}
                            </div>
                            <pre className="bg-accent-error/5 border border-accent-error/15 rounded p-3 text-xs text-accent-error whitespace-pre-wrap break-words">
                                {event.error}
                            </pre>
                        </div>
                    )}
                    {event.query && (
                        <div>
                            <div className="text-xs text-muted uppercase font-bold mb-1">
                                {t('aiActivity.col.query')}
                            </div>
                            <pre className="bg-base border border-default rounded p-3 text-xs text-secondary font-mono whitespace-pre-wrap break-words max-h-64 overflow-auto">
                                {event.query}
                            </pre>
                        </div>
                    )}
                    {event.previewSql && (
                        <div>
                            <div className="text-xs text-muted uppercase font-bold mb-1">
                                {t('editor.dmlPreview.previewSql')}
                            </div>
                            {event.previewStale && (
                                <p className="text-xs text-accent-warning mb-1">
                                    {t('aiActivity.previewStale')}
                                </p>
                            )}
                            <pre className="bg-base border border-default rounded p-3 text-xs text-secondary font-mono whitespace-pre-wrap break-words max-h-64 overflow-auto">
                                {event.previewSql}
                            </pre>
                        </div>
                    )}
                </div>
            </div>
        </Modal>
    );
}

function DetailRow({label, value}: {label: string; value: string}) {
    return (
        <div className="flex gap-3">
            <div className="text-xs text-muted uppercase font-bold w-32 shrink-0">{label}</div>
            <div className="text-primary text-sm break-all">{value}</div>
        </div>
    );
}
