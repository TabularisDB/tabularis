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
    /** Grid edits wait to be submitted: they would not join a Manual commit transaction. */
    hasStagedGridEdits: boolean;
    onModeChange: (mode: TransactionMode) => void;
    onCommit: () => void;
    onRollback: () => void;
}

const BUTTON =
    'flex items-center gap-2 px-2 @[640px]:px-3 py-1.5 bg-surface-secondary text-primary rounded text-sm font-medium border border-strong shrink-0 enabled:hover:bg-surface disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus';

/**
 * Why the mode cannot change now, as the i18n key of the reason, or null.
 * A run in flight locks it without a reason of its own: the open transaction
 * it may leave is only known once it ends. Staged grid edits only keep a tab
 * out of Manual commit: back in auto-commit they can be submitted.
 */
function modeLockReason(
    mode: TransactionMode,
    support: ManualCommitSupport,
    transaction: TabTransaction | undefined,
    hasStagedGridEdits: boolean,
): string | null {
    if (support === 'unsupported') return 'editor.transaction.unsupported';
    if (transaction) return 'editor.transaction.endFirst';
    if (hasStagedGridEdits && mode === 'auto') return 'editor.transaction.submitGridEditsFirst';
    return null;
}

/**
 * Manual commit switch for a SQL console, with Commit and Rollback while the
 * tab is in Manual commit (#1745). Hidden on read-only connections.
 */
export const TransactionControls = ({
    mode,
    support,
    transaction,
    busy,
    hasStagedGridEdits,
    onModeChange,
    onCommit,
    onRollback,
}: TransactionControlsProps) => {
    const {t} = useTranslation();
    if (support === 'read-only') return null;

    const manual = mode === 'manual';
    const lockReason = modeLockReason(mode, support, transaction, hasStagedGridEdits);
    // A transaction the tab holds can always be ended where the driver
    // supports it, even if the switch shows auto-commit (a rerun that was
    // closed while it ran may open one after the switch changed).
    const holdsTransaction = transaction !== undefined && support === 'supported';
    const showEnd = manual || holdsTransaction;
    const canEnd = transaction !== undefined && !busy;

    return (
        <>
            <button
                type="button"
                onClick={() => onModeChange(manual ? 'auto' : 'manual')}
                disabled={lockReason !== null || busy}
                aria-pressed={manual}
                aria-label={t('editor.transaction.manualCommit')}
                title={t(lockReason ?? 'editor.transaction.modeHint')}
                className={clsx(BUTTON, manual && 'border-accent-warning text-accent-warning')}
            >
                <GitCommitHorizontal size={16} aria-hidden="true" />
                <span className="hidden @[640px]:inline whitespace-nowrap">
                    {t('editor.transaction.manualCommit')}
                </span>
            </button>
            {showEnd && (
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
