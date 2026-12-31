import {useEffect, useId, useRef, type KeyboardEvent} from 'react';
import {useTranslation} from 'react-i18next';
import {AlertTriangle, Loader2, X} from 'lucide-react';
import {Modal} from '@/components/ui/Modal';
import type {DeleteImpact, DeleteImpactAction} from '@/api/contract';
import {impactTableName, sortImpactEntries, totalsByAction} from '@/utils/deleteImpact';

export type DeleteImpactPhase = 'loading' | 'result' | 'error';

interface DeleteImpactModalProps {
    isOpen: boolean;
    phase: DeleteImpactPhase;
    table: string;
    rowCount: number;
    impact: DeleteImpact | null;
    error: string | null;
    /** Close without deleting. */
    onClose: () => void;
    /** Go on with the delete. */
    onConfirm: () => void;
    /** Stop waiting for the check and go on with the delete. */
    onSkip: () => void;
    /** Run the check on a selection over the row cap. */
    onCheckAnyway: () => void;
}

const ACTION_LABEL: Record<DeleteImpactAction, string> = {
    cascade: 'editor.deleteImpact.action.cascade',
    setNull: 'editor.deleteImpact.action.setNull',
    setDefault: 'editor.deleteImpact.action.setDefault',
    block: 'editor.deleteImpact.action.block',
    unknown: 'editor.deleteImpact.action.unknown',
};

const ACTION_TONE: Record<DeleteImpactAction, string> = {
    cascade: 'text-accent-warning',
    setNull: 'text-secondary',
    setDefault: 'text-secondary',
    block: 'text-accent-error font-medium',
    unknown: 'text-muted',
};

const FOCUS_RING =
    'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus';

export const DeleteImpactModal = ({
    isOpen,
    phase,
    table,
    rowCount,
    impact,
    error,
    onClose,
    onConfirm,
    onSkip,
    onCheckAnyway,
}: DeleteImpactModalProps) => {
    const {t} = useTranslation();
    const titleId = useId();
    const cancelRef = useRef<HTMLButtonElement>(null);

    // Give focus back to whatever had it before the dialog opened, once it
    // closes or unmounts. Declared before the effect that focuses Cancel, so it
    // reads the opener first, and kept apart from it, since that one runs again
    // on every phase change.
    useEffect(() => {
        if (!isOpen) return;
        const opener =
            document.activeElement instanceof HTMLElement ? document.activeElement : null;
        return () => {
            if (opener?.isConnected) opener.focus();
        };
    }, [isOpen]);

    useEffect(() => {
        if (isOpen) cancelRef.current?.focus();
    }, [isOpen, phase]);

    // Keep Tab and Shift+Tab inside the dialog while it is open.
    const keepFocusInside = (event: KeyboardEvent<HTMLDivElement>) => {
        if (event.key !== 'Tab') return;
        const focusable = Array.from(
            event.currentTarget.querySelectorAll<HTMLElement>(
                'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
            ),
        );
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
        }
    };

    const tooManyRows = phase === 'result' && impact?.status === 'tooManyRows';
    const timedOut = phase === 'result' && impact?.status === 'timedOut';
    const entries = phase === 'result' && impact ? sortImpactEntries(impact.entries) : [];
    const blocked = phase === 'result' && !!impact?.blocked;
    const hasCycle = entries.some((entry) => entry.cycle);

    return (
        <Modal isOpen={isOpen} onClose={onClose}>
            {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- the dialog owns its Tab focus trap; the rule exempts <dialog> but not role="dialog" */}
            <div
                role="dialog"
                aria-modal="true"
                aria-labelledby={titleId}
                onKeyDown={keepFocusInside}
                className="bg-elevated border border-strong rounded-xl shadow-2xl w-[min(96vw,48rem)] max-h-[85vh] overflow-hidden flex flex-col"
            >
                <div className="flex items-center justify-between p-4 border-b border-default bg-base shrink-0">
                    <div className="flex items-center gap-3">
                        <div className="p-2 bg-accent-error/15 rounded-lg">
                            <AlertTriangle size={20} className="text-accent-error" />
                        </div>
                        <div>
                            <h2 id={titleId} className="text-lg font-semibold text-primary">
                                {t('editor.deleteImpact.title', {table})}
                            </h2>
                            <p className="text-xs text-secondary">
                                {t('editor.deleteImpact.subtitle', {rows: rowCount})}
                            </p>
                        </div>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        className={`text-secondary hover:text-primary transition-colors p-1 rounded ${FOCUS_RING}`}
                        aria-label={t('editor.deleteImpact.cancel')}
                    >
                        <X size={20} />
                    </button>
                </div>

                <div className="p-6 space-y-4 overflow-y-auto flex-1 min-h-0">
                    {phase === 'loading' && (
                        <div
                            className="flex items-center gap-2 text-sm text-secondary"
                            role="status"
                        >
                            <Loader2 size={16} className="animate-spin" />
                            {t('editor.deleteImpact.loading')}
                        </div>
                    )}
                    {phase === 'error' && (
                        <div
                            className="text-sm text-error-text bg-error-bg border border-error-border rounded px-3 py-2"
                            role="alert"
                        >
                            {t('editor.deleteImpact.error', {error})}
                        </div>
                    )}
                    {tooManyRows && impact && (
                        <p className="text-sm text-secondary">
                            {t('editor.deleteImpact.tooManyRows', {
                                rows: rowCount,
                                cap: impact.rowCap,
                            })}
                        </p>
                    )}
                    {timedOut && impact && (
                        <p
                            className="text-sm text-accent-warning bg-accent-warning/10 border border-accent-warning/30 rounded px-3 py-2"
                            role="status"
                        >
                            {t('editor.deleteImpact.timedOut', {seconds: impact.timeoutSecs})}
                        </p>
                    )}
                    {phase === 'result' && impact?.limitReached && (
                        <p className="text-sm text-secondary" role="status">
                            {t('editor.deleteImpact.limitReached', {
                                depth: impact.maxDepth,
                            })}
                        </p>
                    )}
                    {phase === 'result' && impact?.incomplete && (
                        <p className="text-sm text-secondary" role="status">
                            {t('editor.deleteImpact.incomplete')}
                        </p>
                    )}
                    {entries.length > 0 && impact && (
                        <>
                            {blocked && (
                                <p
                                    className="text-sm text-error-text bg-error-bg border border-error-border rounded px-3 py-2"
                                    role="alert"
                                >
                                    {t('editor.deleteImpact.blocked')}
                                </p>
                            )}
                            <ul
                                className="flex flex-wrap gap-2"
                                aria-label={t('editor.deleteImpact.summary')}
                            >
                                {totalsByAction(entries).map((total) => (
                                    <li
                                        key={total.action}
                                        className="text-xs px-2 py-1 rounded border border-default bg-surface-secondary"
                                    >
                                        <span className={ACTION_TONE[total.action]}>
                                            {t(ACTION_LABEL[total.action])}
                                        </span>
                                        <span className="text-primary font-mono ms-2">
                                            {total.rows.toLocaleString()}
                                        </span>
                                    </li>
                                ))}
                            </ul>
                            <div className="overflow-auto border border-default rounded max-h-[40vh]">
                                <table className="min-w-full text-xs border-collapse">
                                    <thead className="bg-surface-secondary sticky top-0">
                                        <tr>
                                            <th
                                                scope="col"
                                                className="text-start font-medium text-secondary px-3 py-2"
                                            >
                                                {t('editor.deleteImpact.colTable')}
                                            </th>
                                            <th
                                                scope="col"
                                                className="text-start font-medium text-secondary px-3 py-2"
                                            >
                                                {t('editor.deleteImpact.colReferences')}
                                            </th>
                                            <th
                                                scope="col"
                                                className="text-end font-medium text-secondary px-3 py-2"
                                            >
                                                {t('editor.deleteImpact.colRows')}
                                            </th>
                                            <th
                                                scope="col"
                                                className="text-start font-medium text-secondary px-3 py-2"
                                            >
                                                {t('editor.deleteImpact.colEffect')}
                                            </th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {entries.map((entry) => (
                                            <tr
                                                key={`${entry.depth}-${entry.via}-${entry.schema ?? ''}-${entry.table}-${entry.constraint}`}
                                                className="border-t border-default"
                                            >
                                                <td className="px-3 py-1.5 font-mono text-primary whitespace-nowrap">
                                                    {impactTableName(entry)}
                                                    {entry.cycle && (
                                                        <span
                                                            className="ms-1 text-muted"
                                                            aria-hidden="true"
                                                        >
                                                            ↺
                                                        </span>
                                                    )}
                                                </td>
                                                <td className="px-3 py-1.5 font-mono text-secondary whitespace-nowrap">
                                                    <bdi>{`(${entry.columns.join(', ')}) → ${entry.via}`}</bdi>
                                                </td>
                                                <td className="px-3 py-1.5 font-mono text-primary text-end">
                                                    {entry.rows.toLocaleString()}
                                                </td>
                                                <td
                                                    className={`px-3 py-1.5 whitespace-nowrap ${ACTION_TONE[entry.action]}`}
                                                >
                                                    {t(ACTION_LABEL[entry.action])}
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                            {hasCycle && (
                                <p className="text-sm text-secondary">
                                    {t('editor.deleteImpact.cycle')}
                                </p>
                            )}
                            <p className="text-sm text-muted">
                                {t('editor.deleteImpact.canDiffer')}
                            </p>
                        </>
                    )}
                </div>

                <div className="p-4 border-t border-default bg-base/50 flex justify-end gap-3 shrink-0">
                    <button
                        ref={cancelRef}
                        type="button"
                        onClick={onClose}
                        className={`px-4 py-2 text-secondary hover:text-primary transition-colors text-sm rounded ${FOCUS_RING}`}
                    >
                        {t('editor.deleteImpact.cancel')}
                    </button>
                    {phase === 'loading' && (
                        <button
                            type="button"
                            onClick={onSkip}
                            className={`px-4 py-2 text-sm font-medium text-primary border border-strong rounded-lg hover:bg-surface-secondary transition-colors ${FOCUS_RING}`}
                        >
                            {t('editor.deleteImpact.skip')}
                        </button>
                    )}
                    {tooManyRows && (
                        <button
                            type="button"
                            onClick={onCheckAnyway}
                            className={`px-4 py-2 text-sm font-medium text-primary border border-strong rounded-lg hover:bg-surface-secondary transition-colors ${FOCUS_RING}`}
                        >
                            {t('editor.deleteImpact.checkAnyway')}
                        </button>
                    )}
                    {phase !== 'loading' && (
                        <button
                            type="button"
                            onClick={onConfirm}
                            disabled={blocked}
                            title={blocked ? t('editor.deleteImpact.blocked') : undefined}
                            className={`px-4 py-2 bg-accent-error hover:bg-accent-error/90 text-on-accent-error rounded-lg text-sm font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${FOCUS_RING}`}
                        >
                            {tooManyRows
                                ? t('editor.deleteImpact.deleteWithoutCheck')
                                : t('editor.deleteImpact.confirm')}
                        </button>
                    )}
                </div>
            </div>
        </Modal>
    );
};
