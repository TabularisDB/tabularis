import {useTranslation} from 'react-i18next';
import {KeyRound} from 'lucide-react';
import type {ComparedColumn, DataComparePlan} from '@/api/contract';
import {CHECKBOX} from './compareStyles';

interface CompareColumnsProps {
    plan: DataComparePlan;
    /** The ones of the plan, with what is chosen by now. */
    columns: ComparedColumn[];
    disabled: boolean;
    onToggleKey: (column: string) => void;
    onToggleCompared: (column: string) => void;
}

/** Which columns find a row, and which of the others are compared. */
export function CompareColumns({
    plan,
    columns,
    disabled,
    onToggleKey,
    onToggleCompared,
}: CompareColumnsProps) {
    const {t} = useTranslation();
    // Rows can't be matched without a key, so its last column stays.
    const isOnlyKey = columns.filter((column) => column.isKey).length === 1;
    const leftOut = [
        ['sourceOnlyColumns', plan.sourceOnly],
        ['targetOnlyColumns', plan.targetOnly],
        ['generatedColumns', plan.generated],
    ] as const;

    return (
        <div className="flex flex-col gap-2 rounded-lg border border-default bg-elevated p-3">
            <p className="text-xs text-secondary">{t('dataCompare.columnsHint')}</p>
            <div className="max-h-56 overflow-auto rounded border border-default">
                <table className="w-full text-left text-xs">
                    <caption className="sr-only">{t('dataCompare.columns')}</caption>
                    <thead className="sticky top-0 bg-base text-muted">
                        <tr>
                            <th scope="col" className="w-14 px-2 py-1.5">
                                {t('dataCompare.key')}
                            </th>
                            <th scope="col" className="w-20 px-2 py-1.5">
                                {t('dataCompare.compareColumn')}
                            </th>
                            <th scope="col" className="px-2 py-1.5">
                                {t('dataCompare.column')}
                            </th>
                            <th scope="col" className="px-2 py-1.5">
                                {t('dataCompare.source')}
                            </th>
                            <th scope="col" className="px-2 py-1.5">
                                {t('dataCompare.target')}
                            </th>
                        </tr>
                    </thead>
                    <tbody>
                        {columns.map((column) => (
                            <tr key={column.sourceName} className="border-t border-default">
                                <td className="px-2 py-1">
                                    <input
                                        type="checkbox"
                                        className={CHECKBOX}
                                        aria-label={t('dataCompare.useAsKey', {
                                            column: column.sourceName,
                                        })}
                                        title={
                                            column.canBeKey
                                                ? undefined
                                                : t('dataCompare.issue.unsuitableKey', {
                                                      column: column.sourceName,
                                                  })
                                        }
                                        checked={column.isKey}
                                        disabled={
                                            disabled ||
                                            (column.isKey ? isOnlyKey : !column.canBeKey)
                                        }
                                        onChange={() => onToggleKey(column.sourceName)}
                                    />
                                </td>
                                <td className="px-2 py-1">
                                    <input
                                        type="checkbox"
                                        className={CHECKBOX}
                                        aria-label={t('dataCompare.compareThis', {
                                            column: column.sourceName,
                                        })}
                                        checked={!column.ignored}
                                        disabled={disabled || column.isKey}
                                        onChange={() => onToggleCompared(column.sourceName)}
                                    />
                                </td>
                                <td className="px-2 py-1 font-mono text-primary">
                                    <span className="inline-flex items-center gap-1.5">
                                        {column.sourceName}
                                        {column.targetName !== column.sourceName && (
                                            <span className="text-muted">
                                                ↔ {column.targetName}
                                            </span>
                                        )}
                                        {column.isKey && (
                                            <KeyRound
                                                size={11}
                                                aria-hidden="true"
                                                className="text-semantic-pk"
                                            />
                                        )}
                                    </span>
                                </td>
                                <td className="px-2 py-1 font-mono text-secondary">
                                    {column.sourceType}
                                </td>
                                <td className="px-2 py-1 font-mono text-secondary">
                                    {column.targetType}
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
            {leftOut.map(
                ([label, names]) =>
                    names.length > 0 && (
                        <p key={label} className="text-xs text-muted">
                            {t(`dataCompare.${label}`)}{' '}
                            <span className="font-mono text-secondary">{names.join(', ')}</span>
                        </p>
                    ),
            )}
        </div>
    );
}
