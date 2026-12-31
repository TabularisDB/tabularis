import {useId, useState} from 'react';
import {useTranslation} from 'react-i18next';
import {AlertTriangle, Loader2, X} from 'lucide-react';
import {Modal} from '@/components/ui/Modal';
import type {RowConflictResolution, RowEditConflict} from '@/utils/gridConflicts';

interface GridEditConflictModalProps {
    batchId?: string | number;
    isOpen: boolean;
    conflicts: RowEditConflict[];
    savedCount: number;
    busy?: boolean;
    onClose: () => void;
    onResolve: (resolutions: Record<string, RowConflictResolution>) => void | Promise<void>;
}

const focusRingClass =
    'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus';

const actionBtnClass = `px-3 py-1.5 rounded-lg text-xs font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${focusRingClass}`;
const footerBtnClass = `px-4 py-2 rounded-lg text-sm font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${focusRingClass}`;

function formatConflictValue(
    value: unknown,
    nullText: string,
    unavailableText: string,
): React.ReactNode {
    if (value === undefined) {
        return <span className="italic text-muted">{unavailableText}</span>;
    }
    if (value === null) {
        return <span className="italic text-muted">{nullText}</span>;
    }
    if (typeof value === 'object') {
        return JSON.stringify(value);
    }
    return String(value);
}

function formatPkSummary(pkVal: Record<string, unknown>): string {
    return Object.entries(pkVal)
        .map(([col, val]) => `${col} = ${val === null ? 'NULL' : String(val)}`)
        .join(', ');
}

/** The primary key of the row, after its table when the save covers several. */
function formatRowSummary({table, pkVal}: RowEditConflict): string {
    const pk = formatPkSummary(pkVal);
    return table ? `${table}: ${pk}` : pk;
}

export const GridEditConflictModal = ({
    batchId,
    isOpen,
    conflicts,
    savedCount,
    busy = false,
    onClose,
    onResolve,
}: GridEditConflictModalProps) => {
    const {t} = useTranslation();
    const titleId = useId();
    const descriptionId = useId();
    const conflictsKey = `${batchId ?? ''}:${isOpen ? 'open' : 'closed'}:${conflicts.map((conflict) => conflict.rowKey).join('|')}`;
    const [selectionState, setSelectionState] = useState<{
        key: string;
        map: Record<string, RowConflictResolution>;
    }>({key: '', map: {}});

    const resolutions: Record<string, RowConflictResolution> = {};
    for (const conflict of conflicts) {
        const stored =
            selectionState.key === conflictsKey ? selectionState.map[conflict.rowKey] : undefined;
        resolutions[conflict.rowKey] = stored ?? 'skip';
    }

    const setAll = (choice: RowConflictResolution) => {
        const next: Record<string, RowConflictResolution> = {};
        for (const conflict of conflicts) {
            next[conflict.rowKey] =
                choice === 'overwrite' && conflict.kind === 'deleted' ? 'skip' : choice;
        }
        setSelectionState({key: conflictsKey, map: next});
    };

    const handleRowChoice = (rowKey: string, choice: RowConflictResolution) => {
        setSelectionState((prev) => ({
            key: conflictsKey,
            map: {
                ...(prev.key === conflictsKey ? prev.map : {}),
                [rowKey]: choice,
            },
        }));
    };

    return (
        <Modal
            isOpen={isOpen}
            onClose={() => {
                if (!busy) onClose();
            }}
        >
            <div
                role="dialog"
                aria-modal="true"
                aria-labelledby={titleId}
                aria-describedby={descriptionId}
                aria-busy={busy || undefined}
                className="bg-elevated border border-strong rounded-xl shadow-2xl w-[720px] max-w-[95vw] max-h-[90vh] overflow-hidden flex flex-col"
            >
                <div className="flex items-center justify-between p-4 border-b border-default bg-base">
                    <div className="flex items-center gap-3">
                        <div className="p-2 bg-accent-warning/15 rounded-lg">
                            <AlertTriangle
                                size={20}
                                className="text-accent-warning"
                                aria-hidden="true"
                            />
                        </div>
                        <div>
                            <h2 id={titleId} className="text-lg font-semibold text-primary">
                                {t('dataGrid.conflict.title')}
                            </h2>
                            <p id={descriptionId} className="text-xs text-secondary">
                                {savedCount > 0
                                    ? t('dataGrid.conflict.subtitleWithSaved', {
                                          count: conflicts.length,
                                          saved: savedCount,
                                      })
                                    : t('dataGrid.conflict.subtitle', {
                                          count: conflicts.length,
                                      })}
                            </p>
                        </div>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        disabled={busy}
                        aria-label={t('common.close')}
                        className={`text-secondary hover:text-primary transition-colors disabled:opacity-50 ${focusRingClass}`}
                    >
                        <X size={20} aria-hidden="true" />
                    </button>
                </div>

                <div className="px-6 pt-4 pb-2 border-b border-default bg-base/40 flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs text-secondary">
                        {t('dataGrid.conflict.choosePerRow')}
                    </span>
                    <div className="flex items-center gap-2">
                        <button
                            type="button"
                            disabled={busy || conflicts.every((c) => c.kind === 'deleted')}
                            onClick={() => setAll('overwrite')}
                            className={`${actionBtnClass} border border-default text-primary hover:bg-surface-secondary`}
                        >
                            {t('dataGrid.conflict.overwriteAll')}
                        </button>
                        <button
                            type="button"
                            disabled={busy}
                            onClick={() => setAll('discard')}
                            className={`${actionBtnClass} border border-default text-primary hover:bg-surface-secondary`}
                        >
                            {t('dataGrid.conflict.discardAll')}
                        </button>
                        <button
                            type="button"
                            disabled={busy}
                            onClick={() => setAll('skip')}
                            className={`${actionBtnClass} border border-default text-primary hover:bg-surface-secondary`}
                        >
                            {t('dataGrid.conflict.skipAll')}
                        </button>
                    </div>
                </div>

                <div className="p-6 space-y-4 overflow-y-auto">
                    {conflicts.map((conflict) => {
                        const selected = resolutions[conflict.rowKey] ?? 'skip';
                        const isDeleted = conflict.kind === 'deleted';
                        return (
                            <section
                                key={conflict.rowKey}
                                aria-label={formatRowSummary(conflict)}
                                className="bg-base border border-default rounded-lg overflow-hidden"
                            >
                                <div className="px-4 py-2.5 border-b border-default flex flex-wrap items-center justify-between gap-2 bg-base/80">
                                    <div className="flex items-center gap-2 min-w-0">
                                        <span className="font-mono text-xs text-primary truncate">
                                            {formatRowSummary(conflict)}
                                        </span>
                                        <span
                                            className={`px-2 py-0.5 rounded text-[11px] font-medium ${
                                                isDeleted
                                                    ? 'bg-accent-error/15 text-accent-error'
                                                    : 'bg-accent-warning/15 text-accent-warning'
                                            }`}
                                        >
                                            {isDeleted
                                                ? t('dataGrid.conflict.statusDeleted')
                                                : conflict.kind === 'modified'
                                                  ? t('dataGrid.conflict.statusModified')
                                                  : t('dataGrid.conflict.statusUnknown')}
                                        </span>
                                    </div>
                                    <div
                                        role="group"
                                        aria-label={t('dataGrid.conflict.rowActionGroup', {
                                            row: formatRowSummary(conflict),
                                        })}
                                        className="flex items-center gap-1"
                                    >
                                        <button
                                            type="button"
                                            disabled={busy || isDeleted}
                                            aria-pressed={selected === 'overwrite'}
                                            title={
                                                isDeleted
                                                    ? t(
                                                          'dataGrid.conflict.overwriteDisabledDeleted',
                                                      )
                                                    : undefined
                                            }
                                            onClick={() =>
                                                handleRowChoice(conflict.rowKey, 'overwrite')
                                            }
                                            className={`${actionBtnClass} border ${
                                                selected === 'overwrite'
                                                    ? 'bg-accent-warning text-on-accent-warning border-accent-warning'
                                                    : 'border-default text-secondary hover:text-primary hover:bg-surface-secondary'
                                            }`}
                                        >
                                            {t('dataGrid.conflict.actionOverwrite')}
                                        </button>
                                        <button
                                            type="button"
                                            disabled={busy}
                                            aria-pressed={selected === 'discard'}
                                            onClick={() =>
                                                handleRowChoice(conflict.rowKey, 'discard')
                                            }
                                            className={`${actionBtnClass} border ${
                                                selected === 'discard'
                                                    ? 'bg-accent-error text-on-accent-error border-accent-error'
                                                    : 'border-default text-secondary hover:text-primary hover:bg-surface-secondary'
                                            }`}
                                        >
                                            {t('dataGrid.conflict.actionDiscard')}
                                        </button>
                                        <button
                                            type="button"
                                            disabled={busy}
                                            aria-pressed={selected === 'skip'}
                                            onClick={() => handleRowChoice(conflict.rowKey, 'skip')}
                                            className={`${actionBtnClass} border ${
                                                selected === 'skip'
                                                    ? 'bg-accent-primary text-inverse border-accent-primary'
                                                    : 'border-default text-secondary hover:text-primary hover:bg-surface-secondary'
                                            }`}
                                        >
                                            {t('dataGrid.conflict.actionSkip')}
                                        </button>
                                    </div>
                                </div>

                                <div className="overflow-x-auto">
                                    <table className="w-full text-start border-collapse text-xs">
                                        <thead>
                                            <tr className="border-b border-default text-secondary bg-elevated/50">
                                                <th scope="col" className="px-3 py-1.5 font-medium">
                                                    {t('dataGrid.conflict.colColumn')}
                                                </th>
                                                <th scope="col" className="px-3 py-1.5 font-medium">
                                                    {t('dataGrid.conflict.colOriginal')}
                                                </th>
                                                <th scope="col" className="px-3 py-1.5 font-medium">
                                                    {t('dataGrid.conflict.colEdited')}
                                                </th>
                                                <th scope="col" className="px-3 py-1.5 font-medium">
                                                    {t('dataGrid.conflict.colServer')}
                                                </th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {conflict.cells.map((cell) => (
                                                <tr
                                                    key={cell.colName}
                                                    className="border-b last:border-b-0 border-default/60"
                                                >
                                                    <td className="px-3 py-2 font-mono font-medium text-primary">
                                                        {cell.colName}
                                                    </td>
                                                    <td className="px-3 py-2 font-mono text-secondary break-all">
                                                        <bdi>
                                                            {formatConflictValue(
                                                                cell.originalValue,
                                                                t('dataGrid.null'),
                                                                t('dataGrid.conflict.unavailable'),
                                                            )}
                                                        </bdi>
                                                    </td>
                                                    <td className="px-3 py-2 font-mono text-primary break-all">
                                                        <bdi>
                                                            {formatConflictValue(
                                                                cell.editedValue,
                                                                t('dataGrid.null'),
                                                                t('dataGrid.conflict.unavailable'),
                                                            )}
                                                        </bdi>
                                                    </td>
                                                    <td className="px-3 py-2 font-mono text-accent-warning break-all">
                                                        {isDeleted ? (
                                                            <span className="italic text-accent-error">
                                                                {t(
                                                                    'dataGrid.conflict.deletedValue',
                                                                )}
                                                            </span>
                                                        ) : (
                                                            <bdi>
                                                                {formatConflictValue(
                                                                    cell.serverValue,
                                                                    t('dataGrid.null'),
                                                                    t(
                                                                        'dataGrid.conflict.unavailable',
                                                                    ),
                                                                )}
                                                            </bdi>
                                                        )}
                                                    </td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                            </section>
                        );
                    })}
                </div>

                <div className="p-4 border-t border-default bg-base/50 flex justify-end gap-3">
                    <button
                        type="button"
                        onClick={onClose}
                        disabled={busy}
                        className={`${footerBtnClass} text-secondary hover:text-primary`}
                    >
                        {t('common.cancel')}
                    </button>
                    <button
                        type="button"
                        onClick={() => void onResolve(resolutions)}
                        disabled={busy}
                        className={`${footerBtnClass} bg-accent-primary hover:bg-accent-primary/90 text-inverse flex items-center gap-2`}
                    >
                        {busy && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
                        {t('dataGrid.conflict.applyResolutions')}
                    </button>
                </div>
            </div>
        </Modal>
    );
};
