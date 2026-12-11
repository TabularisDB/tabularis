import {useId} from 'react';
import {useTranslation} from 'react-i18next';
import {Select} from '@/components/ui/Select';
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
            <Select
                id={id}
                ariaLabel={t('newConnection.transactionMode')}
                variant="form"
                value={value ?? 'auto'}
                disabled={support === 'unsupported'}
                onChange={(next) => onChange(next === 'manual' ? 'manual' : undefined)}
                ariaDescribedBy={hintId}
                options={['auto', 'manual']}
                labels={{
                    auto: t('newConnection.transactionModeAuto'),
                    manual: t('newConnection.transactionModeManual'),
                }}
            />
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
