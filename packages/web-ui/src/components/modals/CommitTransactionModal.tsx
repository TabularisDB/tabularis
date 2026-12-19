import {useCallback, useId, useRef, useState} from 'react';
import {useTranslation} from 'react-i18next';
import {GitCommitHorizontal, Loader2, X} from 'lucide-react';
import {Modal} from '@/components/ui/Modal';
import {useDialogFocus} from '@/hooks/useDialogFocus';

export type TransactionChoice = 'commit' | 'rollback';

interface CommitTransactionModalProps {
    isOpen: boolean;
    onClose: () => void;
    /** Tabs whose Manual commit transaction holds changes. */
    tabCount: number;
    /** Called with the choice and whether to remember it. */
    onChoose: (choice: TransactionChoice, remember: boolean) => void;
    busy: boolean;
    /** Why the question needs care: a failed commit, a failed check. */
    error: string | null;
    /** False when the tabs are not all known: only Rollback is offered. */
    canCommit: boolean;
    /** Where focus goes when the control that opened the question is gone. */
    fallbackFocus: () => HTMLElement | null;
}

/**
 * Asked before a tab with uncommitted changes goes away (closing it,
 * disconnecting), as DBeaver does. Rollback is what happens today without
 * asking.
 */
export const CommitTransactionModal = ({
    isOpen,
    onClose,
    tabCount,
    onChoose,
    busy,
    error,
    canCommit,
    fallbackFocus,
}: CommitTransactionModalProps) => {
    const {t} = useTranslation();
    const titleId = useId();
    const messageId = useId();
    const rememberId = useId();
    const [remember, setRemember] = useState(false);
    const dialogRef = useRef<HTMLDivElement>(null);
    const cancelRef = useRef<HTMLButtonElement>(null);
    // Cancel takes the focus: Enter keeps the tab and its transaction open.
    const focusCancel = useCallback(() => cancelRef.current, []);
    useDialogFocus(isOpen, dialogRef, focusCancel, fallbackFocus);

    const close = () => {
        if (!busy) onClose();
    };

    return (
        <Modal isOpen={isOpen} onClose={close}>
            <div
                ref={dialogRef}
                role="dialog"
                aria-modal="true"
                aria-labelledby={titleId}
                aria-describedby={messageId}
                aria-busy={busy || undefined}
                className="bg-elevated border border-strong rounded-xl shadow-2xl w-[480px] overflow-hidden flex flex-col max-h-[90dvh]"
            >
                <div className="flex items-center justify-between p-4 border-b border-default bg-base">
                    <div className="flex items-center gap-3">
                        <div className="p-2 bg-accent-warning/15 rounded-lg">
                            <GitCommitHorizontal size={20} className="text-accent-warning" />
                        </div>
                        <h2 id={titleId} className="text-lg font-semibold text-primary">
                            {t('editor.transaction.closeTitle')}
                        </h2>
                    </div>
                    <button
                        type="button"
                        onClick={close}
                        disabled={busy}
                        aria-label={t('common.close')}
                        className="text-secondary hover:text-primary transition-colors disabled:opacity-50"
                    >
                        <X size={20} />
                    </button>
                </div>

                <div className="p-6 space-y-4">
                    <p id={messageId} className="text-sm text-secondary leading-relaxed">
                        {t('editor.transaction.closeMessage', {count: tabCount})}
                    </p>
                    {error && (
                        <p role="alert" className="text-sm text-accent-error">
                            {error}
                        </p>
                    )}
                    <div className="flex items-center gap-2">
                        <input
                            type="checkbox"
                            id={rememberId}
                            checked={remember}
                            onChange={(event) => setRemember(event.target.checked)}
                            className="accent-accent-primary"
                        />
                        <label
                            htmlFor={rememberId}
                            className="text-sm text-secondary select-none cursor-pointer"
                        >
                            {t('editor.transaction.dontAskAgain')}
                        </label>
                    </div>
                </div>

                <div className="p-4 border-t border-default bg-base/50 flex justify-end gap-3">
                    <button
                        ref={cancelRef}
                        type="button"
                        onClick={close}
                        disabled={busy}
                        className="px-4 py-2 text-secondary hover:text-primary transition-colors text-sm disabled:opacity-50"
                    >
                        {t('common.cancel')}
                    </button>
                    <button
                        type="button"
                        onClick={() => onChoose('rollback', remember)}
                        disabled={busy}
                        className="px-4 py-2 bg-surface-secondary hover:bg-surface border border-strong text-primary rounded-lg text-sm font-medium transition-colors disabled:opacity-50"
                    >
                        {t('editor.transaction.rollback')}
                    </button>
                    {canCommit && (
                        <button
                            type="button"
                            onClick={() => onChoose('commit', remember)}
                            disabled={busy}
                            className="px-4 py-2 bg-accent-primary hover:bg-accent-primary/90 text-inverse rounded-lg text-sm font-medium transition-colors disabled:opacity-50"
                        >
                            {busy && (
                                <Loader2
                                    size={14}
                                    className="inline-block mr-2 animate-spin"
                                    aria-hidden="true"
                                />
                            )}
                            {t('editor.transaction.commit')}
                        </button>
                    )}
                </div>
            </div>
        </Modal>
    );
};
