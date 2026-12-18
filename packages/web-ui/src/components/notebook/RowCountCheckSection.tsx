import {useId, useState} from 'react';
import {useTranslation} from 'react-i18next';
import type {RowCountCheck} from '@/types/notebook';
import {AlertTriangle, CheckCircle2, Clock, XCircle} from 'lucide-react';
import {
    describeRowCountCheck,
    rowCountCheckTone,
    type RowCountCheckState,
} from '@/utils/notebookRowCountCheck';
import {TONE_TEXT_CLASS} from '@/utils/tones';
import {CellSectionHeader} from './CellSectionHeader';
import {CompactSelect} from './CompactSelect';

const fieldLabelClass = 'text-[10px] text-muted uppercase font-semibold';
const inputClass =
    'text-[10px] bg-surface-secondary border rounded px-1 py-0.5 text-secondary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus';

interface RowCountCheckSectionProps {
    check: RowCountCheck | null;
    /** Null when there is no check. */
    state: RowCountCheckState | null;
    onChange: (check: RowCountCheck | null) => void;
    open: boolean;
    onToggle: () => void;
}

/**
 * The cell's row count check (#1873): its outcome in the section header, and
 * the expectation when the section is open. Editing it only updates the cell.
 */
export function RowCountCheckSection({
    check,
    state,
    onChange,
    open,
    onToggle,
}: RowCountCheckSectionProps) {
    const {t} = useTranslation();
    const id = useId();
    const storedCount = check?.kind === 'exactly' ? String(check.count) : '';
    // The typed text belongs to the count it was typed over: undo or another
    // change of the stored count shows that count again.
    const [draft, setDraft] = useState({text: storedCount, over: storedCount});
    const countText = draft.over === storedCount ? draft.text : storedCount;
    const countInvalid = check?.kind === 'exactly' && countText !== storedCount;

    const Icon =
        state?.status === 'passed'
            ? CheckCircle2
            : state?.status === 'failed'
              ? XCircle
              : state?.status === 'inconclusive' || state?.status === 'outdated'
                ? AlertTriangle
                : Clock;
    const kindOptions = [
        {value: 'none', label: t('editor.notebook.rowCountCheck.none')},
        {value: 'zero', label: t('editor.notebook.rowCountCheck.zero')},
        {value: 'atLeastOne', label: t('editor.notebook.rowCountCheck.atLeastOne')},
        {value: 'exactly', label: t('editor.notebook.rowCountCheck.exactly')},
    ];

    const changeKind = (kind: string) => {
        // A new expectation starts from its stored count, not text typed for an earlier one.
        const count = check?.kind === 'exactly' ? check.count : 1;
        setDraft({text: String(count), over: String(count)});
        if (kind === 'none') onChange(null);
        else if (kind === 'zero' || kind === 'atLeastOne') onChange({kind});
        else if (kind === 'exactly') onChange({kind, count});
    };
    const changeCount = (text: string) => {
        // Only a whole number of 0 or more is stored: an empty field is not 0.
        if (/^\d+$/.test(text.trim()) && Number.isSafeInteger(Number(text))) {
            // The field then follows the stored count, so undoing it shows the old count.
            const count = String(Number(text));
            setDraft({text: count, over: count});
            onChange({kind: 'exactly', count: Number(text)});
        } else {
            setDraft({text, over: storedCount});
        }
    };

    return (
        <>
            <CellSectionHeader
                label={t('editor.notebook.rowCountCheck.section')}
                collapsed={!open}
                onToggle={onToggle}
            >
                {check && state && (
                    <span
                        role="status"
                        className={`flex items-center gap-1 min-w-0 wrap-anywhere ${TONE_TEXT_CLASS[rowCountCheckTone(state)]}`}
                    >
                        <Icon size={12} className="shrink-0" aria-hidden="true" />
                        {describeRowCountCheck(t, check, state)}
                    </span>
                )}
            </CellSectionHeader>
            {open && (
                <div className="notebook-config flex items-center gap-3 px-3 py-1.5 bg-elevated border-t border-default flex-wrap">
                    <div className="flex items-center gap-1.5">
                        <label htmlFor={`${id}-kind`} className={fieldLabelClass}>
                            {t('editor.notebook.rowCountCheck.expectation')}
                        </label>
                        <CompactSelect
                            id={`${id}-kind`}
                            value={check?.kind ?? 'none'}
                            options={kindOptions}
                            onChange={changeKind}
                        />
                    </div>
                    {check?.kind === 'exactly' && (
                        <div className="flex items-center gap-1.5">
                            <label htmlFor={`${id}-count`} className={fieldLabelClass}>
                                {t('editor.notebook.rowCountCheck.count')}
                            </label>
                            <input
                                id={`${id}-count`}
                                type="number"
                                inputMode="numeric"
                                min={0}
                                step={1}
                                value={countText}
                                onChange={(e) => changeCount(e.target.value)}
                                aria-invalid={countInvalid || undefined}
                                aria-describedby={countInvalid ? `${id}-count-error` : undefined}
                                className={`${inputClass} w-16 ${
                                    countInvalid ? 'border-accent-error' : 'border-strong'
                                }`}
                            />
                            {countInvalid && (
                                <span
                                    id={`${id}-count-error`}
                                    className="text-[10px] text-accent-error"
                                >
                                    {t('editor.notebook.rowCountCheck.countInvalid', {
                                        expected: check.count,
                                    })}
                                </span>
                            )}
                        </div>
                    )}
                </div>
            )}
        </>
    );
}
