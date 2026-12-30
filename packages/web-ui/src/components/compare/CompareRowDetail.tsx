import {useEffect, useState} from 'react';
import {useTranslation} from 'react-i18next';
import clsx from 'clsx';
import {ChevronDown, ChevronUp, X} from 'lucide-react';
import type {ComparedColumn, CompareRow, CompareValue, DataCompareRef} from '@/api/contract';
import {CellDiffEditor} from '@/components/ui/CellDiffEditor';
import {Chip} from '@/components/ui/Chip';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {MASKED_PLACEHOLDER} from '@/utils/columnMasking';
import {rowKey} from '@/utils/dataCompare';
import {toErrorMessage} from '@/utils/errors';
import {CHECKBOX, ICON_BUTTON, KIND_STYLE} from './compareStyles';

/** A value longer than this is easier to read as a text comparison. */
const LONG_VALUE = 60;

interface CompareRowDetailProps {
    compare: DataCompareRef;
    columns: ComparedColumn[];
    order: number[];
    /** As the grid has it, with long values cut. */
    row: CompareRow;
    /** Sensitive columns whose values aren't shown. */
    hidden: ReadonlySet<number>;
    nullLabel: string;
    hasPrevious: boolean;
    hasNext: boolean;
    onStep: (step: 1 | -1) => void;
    onClose: () => void;
}

function isLong(value: CompareValue | null | undefined): boolean {
    return !!value && (value.text.length > LONG_VALUE || value.text.includes('\n'));
}

/** Every value of one difference in full, field by field. */
export function CompareRowDetail({
    compare,
    columns,
    order,
    row: preview,
    hidden,
    nullLabel,
    hasPrevious,
    hasNext,
    onStep,
    onClose,
}: CompareRowDetailProps) {
    const {t} = useTranslation();
    const client = useTabularisClient();
    const [full, setFull] = useState<{key: string; row: CompareRow} | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [changedOnly, setChangedOnly] = useState(true);
    const [picked, setPicked] = useState<{key: string; field: number} | null>(null);
    const request = JSON.stringify({compare, id: preview.id});

    useEffect(() => {
        let stale = false;
        client
            .call('get_data_compare_row', {
                request: JSON.parse(request) as {compare: DataCompareRef; id: number},
            })
            .then(
                (row) => {
                    if (stale) return;
                    setFull({key: request, row});
                    setError(null);
                },
                (failure: unknown) => {
                    if (!stale) setError(toErrorMessage(failure));
                },
            );
        return () => {
            stale = true;
        };
    }, [client, request]);

    const row = full?.key === request ? full.row : preview;
    const isUpdate = row.kind === 'update';
    const fields =
        isUpdate && changedOnly ? order.filter((index) => row.changed.includes(index)) : order;
    const firstLong = row.changed.find(
        (index) =>
            !hidden.has(index) && (isLong(row.source?.[index]) || isLong(row.target?.[index])),
    );
    const field = picked?.key === request ? picked.field : firstLong;
    const showDiff = isUpdate && field !== undefined && !hidden.has(field) && full?.key === request;

    const value = (cell: CompareValue | null | undefined, index: number) =>
        hidden.has(index) ? (
            <span className="tracking-widest text-secondary">{MASKED_PLACEHOLDER}</span>
        ) : cell ? (
            <span className="whitespace-pre-wrap break-all">
                {cell.text}
                {cell.cut && <span className="text-secondary">… {t('dataCompare.valueCut')}</span>}
            </span>
        ) : (
            <span className="italic text-secondary">{nullLabel}</span>
        );

    return (
        <section
            aria-label={t('dataCompare.detailLabel')}
            className="flex h-64 shrink-0 flex-col overflow-hidden rounded-lg border border-default bg-elevated"
        >
            <div className="flex items-center gap-2 border-b border-default px-3 py-1.5">
                <h3 className="truncate font-mono text-xs font-semibold text-primary">
                    {rowKey(columns, row, hidden)}
                </h3>
                <Chip>
                    <span className={KIND_STYLE[row.kind].text} aria-hidden="true">
                        {KIND_STYLE[row.kind].sign}
                    </span>
                    {t(`dataCompare.kind.${row.kind}`)}
                </Chip>
                {isUpdate && (
                    <label className="flex items-center gap-1.5 text-xs text-secondary">
                        <input
                            type="checkbox"
                            className={CHECKBOX}
                            checked={changedOnly}
                            onChange={(event) => setChangedOnly(event.target.checked)}
                        />
                        {t('dataCompare.changedFieldsOnly')}
                    </label>
                )}
                <div className="ml-auto flex items-center">
                    <button
                        type="button"
                        className={ICON_BUTTON}
                        disabled={!hasPrevious}
                        onClick={() => onStep(-1)}
                        aria-label={t('dataCompare.previous')}
                        title={t('dataCompare.previous')}
                    >
                        <ChevronUp size={14} />
                    </button>
                    <button
                        type="button"
                        className={ICON_BUTTON}
                        disabled={!hasNext}
                        onClick={() => onStep(1)}
                        aria-label={t('dataCompare.next')}
                        title={t('dataCompare.next')}
                    >
                        <ChevronDown size={14} />
                    </button>
                    <button
                        type="button"
                        className={ICON_BUTTON}
                        onClick={onClose}
                        aria-label={t('common.close')}
                        title={t('common.close')}
                    >
                        <X size={14} />
                    </button>
                </div>
            </div>
            {error && (
                <p role="alert" className="px-3 py-2 text-xs text-accent-error">
                    {error}
                </p>
            )}
            <div className="flex min-h-0 flex-1">
                <div className="min-w-0 flex-1 overflow-auto">
                    <table className="w-full table-fixed text-left text-xs">
                        <thead className="sticky top-0 bg-elevated text-muted">
                            <tr>
                                <th scope="col" className="w-44 px-3 py-1.5">
                                    {t('dataCompare.column')}
                                </th>
                                {row.source && (
                                    <th scope="col" className="px-3 py-1.5">
                                        {t('dataCompare.source')}
                                    </th>
                                )}
                                {row.target && (
                                    <th scope="col" className="px-3 py-1.5">
                                        {t('dataCompare.target')}
                                    </th>
                                )}
                            </tr>
                        </thead>
                        <tbody className="font-mono">
                            {fields.map((index) => {
                                const changed = row.changed.includes(index);
                                return (
                                    <tr
                                        key={index}
                                        className={clsx(
                                            'border-t border-default align-top',
                                            changed && 'bg-semantic-modified/10',
                                        )}
                                    >
                                        <th scope="row" className="px-3 py-1 font-normal">
                                            {changed && !hidden.has(index) ? (
                                                <button
                                                    type="button"
                                                    aria-pressed={showDiff && field === index}
                                                    title={t('dataCompare.showDiff')}
                                                    onClick={() =>
                                                        setPicked({key: request, field: index})
                                                    }
                                                    className="max-w-full truncate rounded text-left font-semibold text-primary underline decoration-dotted underline-offset-2 hover:decoration-solid focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                                                >
                                                    {columns[index].sourceName}
                                                </button>
                                            ) : (
                                                <span className="text-secondary">
                                                    {columns[index].sourceName}
                                                </span>
                                            )}
                                        </th>
                                        {row.source && (
                                            <td className="px-3 py-1 text-primary">
                                                {value(row.source[index], index)}
                                            </td>
                                        )}
                                        {row.target && (
                                            <td className="px-3 py-1 text-primary">
                                                {value(row.target[index], index)}
                                            </td>
                                        )}
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                </div>
                {showDiff && (
                    <div className="flex min-w-0 flex-1 flex-col border-l border-default">
                        <p className="truncate px-3 py-1.5 text-xs text-muted">
                            <span className="font-mono text-secondary">
                                {columns[field].sourceName}
                            </span>{' '}
                            <span className="text-semantic-deleted">
                                − {t('dataCompare.target')}
                            </span>{' '}
                            <span className="text-semantic-new">+ {t('dataCompare.source')}</span>
                        </p>
                        <div className="min-h-0 flex-1">
                            {/* From what the target holds to what the script writes. */}
                            <CellDiffEditor
                                original={row.target?.[field]?.text ?? ''}
                                modified={row.source?.[field]?.text ?? ''}
                                language="plaintext"
                                readOnly
                            />
                        </div>
                    </div>
                )}
            </div>
        </section>
    );
}
