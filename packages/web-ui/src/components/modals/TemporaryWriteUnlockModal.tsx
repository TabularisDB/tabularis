import {useEffect, useId, useRef, useState, type KeyboardEvent} from 'react';
import {useTranslation} from 'react-i18next';
import {X} from 'lucide-react';
import {Modal} from '@/components/ui/Modal';
import {useSettings} from '@/hooks/useSettings';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {
    applyWriteUnlockStatus,
    bumpWriteUnlockEpoch,
    WRITE_UNLOCK_MINUTES,
    type WriteUnlockMinutes,
} from '@/utils/writeUnlock';

interface TemporaryWriteUnlockModalProps {
    connectionId: string;
    connectionName: string;
    production: boolean;
    onClose: () => void;
}

export function TemporaryWriteUnlockModal({
    connectionId,
    connectionName,
    production,
    onClose,
}: TemporaryWriteUnlockModalProps) {
    const {t} = useTranslation();
    const client = useTabularisClient();
    const {settings} = useSettings();
    const titleId = useId();
    const dialogRef = useRef<HTMLDivElement>(null);
    const [minutes, setMinutes] = useState<WriteUnlockMinutes>(5);
    const [error, setError] = useState<string | null>(null);
    const [pending, setPending] = useState(false);
    const [remaining, setRemaining] = useState(
        production && settings.safetyConfirmationDelayEnabled ? 5 : 0,
    );

    useEffect(() => {
        const opener = document.activeElement;
        dialogRef.current?.querySelector<HTMLInputElement>('input[type="radio"]:checked')?.focus();
        return () => {
            if (opener instanceof HTMLElement) opener.focus();
        };
    }, []);

    const containFocus = (event: KeyboardEvent<HTMLDivElement>) => {
        if (event.key !== 'Tab' || !dialogRef.current) return;
        const items = dialogRef.current.querySelectorAll<HTMLElement>(
            'button, input, [href], [tabindex]:not([tabindex="-1"])',
        );
        if (items.length === 0) return;
        const first = items[0];
        const last = items[items.length - 1];
        if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
        }
    };

    useEffect(() => {
        if (remaining <= 0) return;
        const timeout = setTimeout(() => setRemaining((value) => Math.max(0, value - 1)), 1000);
        return () => clearTimeout(timeout);
    }, [remaining]);

    const confirm = async () => {
        if (pending || remaining > 0) return;
        setPending(true);
        setError(null);
        try {
            const status = await client.call('grant_temporary_writes', {connectionId, minutes});
            applyWriteUnlockStatus(connectionId, status);
            bumpWriteUnlockEpoch(connectionId);
            onClose();
        } catch (caught) {
            setError(caught instanceof Error ? caught.message : String(caught));
            setPending(false);
        }
    };

    return (
        <Modal isOpen onClose={onClose} closeOnBackdrop>
            {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- the dialog owns its Tab focus trap; the rule exempts <dialog> but not role="dialog" */}
            <div
                ref={dialogRef}
                role="dialog"
                aria-modal="true"
                aria-labelledby={titleId}
                onKeyDown={containFocus}
                className="bg-elevated border border-strong rounded-xl shadow-2xl w-[480px] overflow-hidden flex flex-col max-h-[90dvh]"
            >
                <div className="flex items-center justify-between p-4 border-b border-default bg-base">
                    <h2 id={titleId} className="text-lg font-semibold text-primary">
                        {t('readOnly.confirmTitle')}
                    </h2>
                    <button
                        type="button"
                        onClick={onClose}
                        aria-label={t('readOnly.closeDialog')}
                        className="text-secondary hover:text-primary transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                    >
                        <X size={20} aria-hidden="true" />
                    </button>
                </div>
                <div className="p-6 space-y-4">
                    <p className="text-sm text-secondary leading-relaxed">
                        {t('readOnly.confirmBody', {name: connectionName})}
                    </p>
                    {production && (
                        <p className="text-sm text-accent-warning leading-relaxed">
                            {t('readOnly.confirmProduction')}
                        </p>
                    )}
                    <div
                        role="radiogroup"
                        aria-label={t('readOnly.durationLabel')}
                        className="flex gap-2"
                    >
                        {WRITE_UNLOCK_MINUTES.map((choice) => (
                            <label
                                key={choice}
                                className="flex items-center gap-2 px-3 py-2 rounded-lg border border-default text-sm text-primary cursor-pointer"
                            >
                                <input
                                    type="radio"
                                    name="temporary-write-duration"
                                    checked={minutes === choice}
                                    autoFocus={choice === 5}
                                    onChange={() => setMinutes(choice)}
                                    className="focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                                />
                                {t(`readOnly.duration${choice}`)}
                            </label>
                        ))}
                    </div>
                    {error && (
                        <p role="alert" className="text-sm text-accent-error">
                            {error}
                        </p>
                    )}
                </div>
                <div className="p-4 border-t border-default bg-base/50 flex justify-end gap-3">
                    <button
                        type="button"
                        onClick={onClose}
                        className="px-4 py-2 text-secondary hover:text-primary transition-colors text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                    >
                        {t('common.cancel')}
                    </button>
                    <button
                        type="button"
                        onClick={() => void confirm()}
                        disabled={pending || remaining > 0}
                        className="px-4 py-2 bg-accent-warning hover:bg-accent-warning/90 text-on-accent-warning rounded-lg text-sm font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                    >
                        {remaining > 0
                            ? `${t('readOnly.confirmAction')} (${remaining})`
                            : t('readOnly.confirmAction')}
                    </button>
                </div>
            </div>
        </Modal>
    );
}
