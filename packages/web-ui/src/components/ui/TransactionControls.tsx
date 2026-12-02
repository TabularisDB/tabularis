import {useTranslation} from 'react-i18next';
import clsx from 'clsx';
import {Check, GitCommitHorizontal, Undo2} from 'lucide-react';
import type {TabTransaction} from '@/utils/tabTransactions';
import type {ManualCommitSupport, TransactionMode} from '@/utils/transactionMode';

interface TransactionControlsProps {
    mode: TransactionMode;
    support: ManualCommitSupport;
    /** The tab's open transaction, if any. */
    transaction: TabTransaction | undefined;
    /** A run or a commit is in flight. */
    busy: boolean;
    onModeChange: (mode: TransactionMode) => void;
    onCommit: () => void;
    onRollback: () => void;
}

const BUTTON =
    'flex items-center gap-2 px-2 @[640px]:px-3 py-1.5 bg-surface-secondary text-primary rounded text-sm font-medium border border-strong shrink-0 enabled:hover:bg-surface disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus';

/**
 * Manual commit switch for a SQL console, with Commit and Rollback while the
 * tab is in Manual commit (#1745). Hidden on read-only connections.
 */
export const TransactionControls = ({
    mode,
    support,
    transaction,
    busy,
    onModeChange,
    onCommit,
    onRollback,
}: TransactionControlsProps) => {
    const {t} = useTranslation();
    if (support === 'read-only') return null;

    const manual = mode === 'manual';
    const modeLocked = transaction !== undefined;
    const modeTitle =
        support === 'unsupported'
            ? t('editor.transaction.unsupported')
            : modeLocked
              ? t('editor.transaction.endFirst')
              : t('editor.transaction.modeHint');
    const canEnd = manual && transaction !== undefined && !busy;

    return (
        <>
            <button
                type="button"
                onClick={() => onModeChange(manual ? 'auto' : 'manual')}
                disabled={support === 'unsupported' || modeLocked}
                aria-pressed={manual}
                title={modeTitle}
                className={clsx(BUTTON, manual && 'border-accent-warning text-accent-warning')}
            >
                <GitCommitHorizontal size={16} aria-hidden="true" />
                <span className="hidden @[640px]:inline whitespace-nowrap">
                    {t('editor.transaction.manualCommit')}
                </span>
            </button>
            {manual && (
                <>
                    <button
                        type="button"
                        onClick={onCommit}
                        disabled={!canEnd}
                        title={t('editor.transaction.commitHint')}
                        aria-label={t('editor.transaction.commit')}
                        className={BUTTON}
                    >
                        <Check size={16} className="text-accent-success" aria-hidden="true" />
                        <span className="hidden @[640px]:inline whitespace-nowrap">
                            {t('editor.transaction.commit')}
                        </span>
                    </button>
                    <button
                        type="button"
                        onClick={onRollback}
                        disabled={!canEnd}
                        title={t('editor.transaction.rollback')}
                        aria-label={t('editor.transaction.rollback')}
                        className={BUTTON}
                    >
                        <Undo2 size={16} className="text-accent-warning" aria-hidden="true" />
                        <span className="hidden @[640px]:inline whitespace-nowrap">
                            {t('editor.transaction.rollback')}
                        </span>
                    </button>
                </>
            )}
        </>
    );
};
