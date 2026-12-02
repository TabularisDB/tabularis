import {useId} from 'react';
import {useTranslation} from 'react-i18next';
import type {ManualCommitSupport, TransactionMode} from '@/utils/transactionMode';

interface TransactionModeSelectProps {
    value: TransactionMode | undefined;
    support: ManualCommitSupport;
    onChange: (mode: TransactionMode | undefined) => void;
}

/**
 * The connection's default commit mode for new SQL consoles (#1745). Each
 * console can switch from the editor toolbar. Hidden on read-only
 * connections, disabled with the reason when the driver cannot hold a
 * transaction.
 */
export function TransactionModeSelect({value, support, onChange}: TransactionModeSelectProps) {
    const {t} = useTranslation();
    const id = useId();
    const hintId = useId();
    if (support === 'read-only') return null;

    return (
        <div className="space-y-1.5">
            <label htmlFor={id} className="block text-xs font-medium text-secondary">
                {t('newConnection.transactionMode')}
            </label>
            <select
                id={id}
                value={value ?? 'auto'}
                disabled={support === 'unsupported'}
                onChange={(event) =>
                    onChange(event.target.value === 'manual' ? 'manual' : undefined)
                }
                aria-describedby={hintId}
                className="w-full rounded-lg border border-strong bg-base px-3 py-2 text-sm text-primary disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
            >
                <option value="auto">{t('newConnection.transactionModeAuto')}</option>
                <option value="manual">{t('newConnection.transactionModeManual')}</option>
            </select>
            <p id={hintId} className="text-xs text-muted">
                {t(
                    support === 'supported'
                        ? 'newConnection.transactionModeHint'
                        : 'editor.transaction.unsupported',
                )}
            </p>
        </div>
    );
}
