import {useEffect, useId, useRef, useState} from 'react';
import {useTranslation} from 'react-i18next';
import {Bookmark, Loader2, X} from 'lucide-react';
import {Modal} from '@/components/ui/Modal';
import {
    getFilterPresetErrorMessage,
    validateFilterPresetName,
    type FilterPreset,
    type FilterPresetError,
} from '@/utils/filterPresets';
import {toErrorMessage} from '@/utils/errors';

interface FilterPresetNameModalProps {
    isOpen: boolean;
    onClose: () => void;
    /** The table's presets, to reject duplicate names. */
    presets: readonly FilterPreset[];
    /** The preset being renamed; omit to save a new one. */
    preset?: FilterPreset | null;
    /** Resolves with why nothing was saved, or null once saved. */
    onSubmit: (name: string) => Promise<FilterPresetError | null>;
}

type NameFormProps = Omit<FilterPresetNameModalProps, 'isOpen'>;

const FOCUSABLE =
    'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Puts the focus on `initialFocus`, keeps Tab and Shift+Tab inside the dialog
 * while it is mounted, and gives the focus back to whatever had it before (the
 * presets button) once it unmounts.
 */
function useDialogFocus(
    dialog: React.RefObject<HTMLElement | null>,
    initialFocus: React.RefObject<HTMLElement | null>,
) {
    // Read on the first render: by the time effects run, autoFocus has already
    // moved the focus into the dialog.
    const [opener] = useState(() => document.activeElement);
    useEffect(() => {
        // autoFocus covers the first mount. StrictMode then runs this cleanup, which
        // hands the focus back to the opener, and sets the effect up again: without
        // this the dialog would stay open with the focus outside it.
        initialFocus.current?.focus();
        const trapTab = (event: KeyboardEvent) => {
            const root = dialog.current;
            if (event.key !== 'Tab' || !root) return;
            const focusable = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE));
            const first = focusable[0];
            const last = focusable.at(-1);
            if (!first || !last) return;
            const active = document.activeElement;
            if (!root.contains(active)) {
                event.preventDefault();
                first.focus();
            } else if (event.shiftKey && active === first) {
                event.preventDefault();
                last.focus();
            } else if (!event.shiftKey && active === last) {
                event.preventDefault();
                first.focus();
            }
        };
        document.addEventListener('keydown', trapTab, true);
        return () => {
            document.removeEventListener('keydown', trapTab, true);
            if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
        };
    }, [dialog, initialFocus, opener]);
}

// The form only exists while the modal is open, so its state starts fresh on
// every open and needs no reset effect.
const NameForm = ({onClose, presets, preset = null, onSubmit}: NameFormProps) => {
    const {t} = useTranslation();
    const titleId = useId();
    const nameId = useId();
    const errorId = useId();
    const [name, setName] = useState(preset?.name ?? '');
    const [touched, setTouched] = useState(false);
    const [submitError, setSubmitError] = useState('');
    const [busy, setBusy] = useState(false);
    const dialogRef = useRef<HTMLDivElement>(null);
    const nameRef = useRef<HTMLInputElement>(null);
    useDialogFocus(dialogRef, nameRef);
    // A save still running when this form was dismissed must not act on whatever
    // dialog is open by the time it finishes: onClose would close that one.
    const mounted = useRef(true);
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);

    const nameError = validateFilterPresetName(presets, name, preset?.id);
    const visibleError =
        submitError || (touched && nameError ? getFilterPresetErrorMessage(nameError, t) : '');

    const handleSubmit = async (event: React.FormEvent) => {
        event.preventDefault();
        setTouched(true);
        if (nameError || busy) return;
        setBusy(true);
        try {
            const error = await onSubmit(name.trim());
            if (!mounted.current) return;
            if (error) {
                setSubmitError(getFilterPresetErrorMessage(error, t));
                return;
            }
            onClose();
        } catch (err) {
            if (!mounted.current) return;
            setSubmitError(t('toolbar.filterPresets.errorSave', {error: toErrorMessage(err)}));
        } finally {
            if (mounted.current) setBusy(false);
        }
    };

    return (
        <div
            ref={dialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            className="bg-elevated border border-strong rounded-xl shadow-2xl w-[480px] max-w-[90vw] max-h-[90vh] overflow-hidden flex flex-col"
        >
            <div className="flex items-center justify-between p-4 border-b border-default bg-base">
                <div className="flex items-center gap-3">
                    <div className="p-2 bg-accent-primary/15 rounded-lg">
                        <Bookmark size={20} className="text-accent" />
                    </div>
                    <h2 id={titleId} className="text-lg font-semibold text-primary">
                        {preset
                            ? t('toolbar.filterPresets.renameTitle')
                            : t('toolbar.filterPresets.saveTitle')}
                    </h2>
                </div>
                <button
                    type="button"
                    onClick={onClose}
                    aria-label={t('common.cancel')}
                    className="text-secondary hover:text-primary transition-colors rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus"
                >
                    <X size={20} />
                </button>
            </div>

            <form onSubmit={handleSubmit} className="flex flex-col overflow-hidden">
                <div className="p-6 overflow-y-auto">
                    <label
                        htmlFor={nameId}
                        className="block text-xs uppercase font-bold text-muted mb-2"
                    >
                        {t('toolbar.filterPresets.nameLabel')}
                    </label>
                    <input
                        ref={nameRef}
                        id={nameId}
                        autoCorrect="off"
                        autoCapitalize="off"
                        autoComplete="off"
                        spellCheck={false}
                        type="text"
                        autoFocus
                        value={name}
                        onChange={(event) => {
                            setName(event.target.value);
                            setSubmitError('');
                        }}
                        onBlur={() => setTouched(true)}
                        placeholder={t('toolbar.filterPresets.namePlaceholder')}
                        aria-invalid={visibleError ? true : undefined}
                        aria-describedby={visibleError ? errorId : undefined}
                        className="w-full px-3 py-2 bg-base border border-strong rounded-lg text-primary placeholder:text-muted focus:border-focus focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus"
                    />
                    {visibleError && (
                        <div id={errorId} role="alert" className="text-accent-error text-xs mt-2">
                            {visibleError}
                        </div>
                    )}
                </div>

                <div className="p-4 border-t border-default bg-base/50 flex justify-end gap-3">
                    <button
                        type="button"
                        onClick={onClose}
                        className="px-4 py-2 text-secondary hover:text-primary transition-colors text-sm rounded-lg focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus"
                    >
                        {t('common.cancel')}
                    </button>
                    <button
                        type="submit"
                        disabled={busy}
                        aria-busy={busy || undefined}
                        className="px-4 py-2 bg-accent-primary hover:bg-accent-primary/90 text-inverse rounded-lg text-sm font-medium disabled:opacity-50 transition-colors flex items-center gap-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus"
                    >
                        {busy && <Loader2 size={16} className="animate-spin" aria-hidden="true" />}
                        {preset ? t('toolbar.filterPresets.rename') : t('common.save')}
                    </button>
                </div>
            </form>
        </div>
    );
};

export const FilterPresetNameModal = ({isOpen, ...props}: FilterPresetNameModalProps) => (
    <Modal isOpen={isOpen} onClose={props.onClose} closeOnBackdrop>
        <NameForm key={props.preset?.id ?? 'new'} {...props} />
    </Modal>
);
