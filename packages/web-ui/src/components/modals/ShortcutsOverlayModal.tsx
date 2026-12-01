import {useCallback, useEffect, useId, useRef, useState} from 'react';
import {useTranslation} from 'react-i18next';
import {useNavigate} from 'react-router-dom';
import {Keyboard, Settings, X} from 'lucide-react';
import {Modal} from '@/components/ui/Modal';
import {ShortcutList, ShortcutSearchField} from '@/components/settings/ShortcutList';
import {useKeybindings} from '@/hooks/useKeybindings';
import {SPOTLIGHT_PALETTE_SELECTOR} from '@/utils/spotlightPalette';
import {isShortcutsOverlayKey, SHORTCUTS_OVERLAY_EVENT} from '@/utils/shortcutsOverlay';

const FOCUSABLE =
    'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

interface ShortcutsOverlayModalProps {
    isOpen: boolean;
    onClose: () => void;
}

/**
 * Read-only reference of every keyboard shortcut, with the key combinations
 * of the current platform and the user's overrides applied.
 */
export function ShortcutsOverlayModal({isOpen, onClose}: ShortcutsOverlayModalProps) {
    const {t} = useTranslation();
    const navigate = useNavigate();
    const {shortcuts, overrides, isMac} = useKeybindings();
    const [query, setQuery] = useState('');
    const titleId = useId();
    const subtitleId = useId();
    const dialogRef = useRef<HTMLDivElement>(null);
    const searchRef = useRef<HTMLInputElement>(null);

    useEffect(() => {
        if (!isOpen) return;
        let previous: Element | null = null;
        let frame = 0;
        const takeFocus = () => {
            previous = document.activeElement;
            searchRef.current?.focus();
        };
        const active = document.activeElement;
        if (!active || active === document.body || active.closest(SPOTLIGHT_PALETTE_SELECTOR)) {
            // Opened from the command palette (still focused, or just removed),
            // which hands focus back to where it was on its next frame. Take
            // focus after that, so closing the overlay returns there instead of
            // to the removed palette.
            frame = window.requestAnimationFrame(() => {
                frame = window.requestAnimationFrame(takeFocus);
            });
        } else {
            takeFocus();
        }

        const trapTab = (event: KeyboardEvent) => {
            const dialog = dialogRef.current;
            if (event.key !== 'Tab' || !dialog) return;
            const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE));
            const first = focusable[0];
            const last = focusable.at(-1);
            if (!first || !last) return;
            const active = document.activeElement;
            if (!dialog.contains(active)) {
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
            window.cancelAnimationFrame(frame);
            document.removeEventListener('keydown', trapTab, true);
            if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
        };
    }, [isOpen]);

    const openSettings = () => {
        onClose();
        navigate('/settings?tab=shortcuts');
    };

    return (
        <Modal isOpen={isOpen} onClose={onClose} closeOnBackdrop>
            <div
                ref={dialogRef}
                role="dialog"
                aria-modal="true"
                aria-labelledby={titleId}
                aria-describedby={subtitleId}
                className="bg-elevated border border-strong rounded-xl shadow-2xl w-[600px] max-w-[calc(100vw-2rem)] max-h-[90vh] overflow-hidden flex flex-col"
            >
                {/* Header */}
                <div className="flex items-center justify-between p-4 border-b border-default bg-base">
                    <div className="flex items-center gap-3">
                        <div className="p-2 bg-accent-primary/15 rounded-lg">
                            <Keyboard size={20} className="text-accent" />
                        </div>
                        <div>
                            <h2 id={titleId} className="text-lg font-semibold text-primary">
                                {t('settings.shortcuts.title')}
                            </h2>
                            <p id={subtitleId} className="text-xs text-secondary">
                                {t('settings.shortcuts.overlaySubtitle')}
                            </p>
                        </div>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        aria-label={t('common.close')}
                        className="text-secondary hover:text-primary transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                    >
                        <X size={20} />
                    </button>
                </div>

                {/* Search */}
                <div className="px-6 pt-4">
                    <ShortcutSearchField value={query} onChange={setQuery} inputRef={searchRef} />
                </div>

                {/* Content */}
                <div className="p-6 space-y-4 overflow-y-auto">
                    <ShortcutList
                        shortcuts={shortcuts}
                        overrides={overrides}
                        isMac={isMac}
                        query={query}
                    />
                </div>

                {/* Footer */}
                <div className="p-4 border-t border-default bg-base/50 flex justify-end gap-3">
                    <button
                        type="button"
                        onClick={openSettings}
                        className="flex items-center gap-2 px-4 py-2 text-secondary hover:text-primary transition-colors text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                    >
                        <Settings size={14} />
                        {t('settings.shortcuts.editInSettings')}
                    </button>
                </div>
            </div>
        </Modal>
    );
}

/**
 * Opens the shortcut overlay on `?` outside text fields and when the command
 * palette asks for it. Mounted once in the main layout.
 */
export function ShortcutsOverlayGate() {
    const [isOpen, setIsOpen] = useState(false);

    useEffect(() => {
        const open = () => setIsOpen(true);
        const handleKeyDown = (event: KeyboardEvent) => {
            if (!isShortcutsOverlayKey(event)) return;
            event.preventDefault();
            setIsOpen(true);
        };
        window.addEventListener(SHORTCUTS_OVERLAY_EVENT, open);
        window.addEventListener('keydown', handleKeyDown);
        return () => {
            window.removeEventListener(SHORTCUTS_OVERLAY_EVENT, open);
            window.removeEventListener('keydown', handleKeyDown);
        };
    }, []);

    const close = useCallback(() => setIsOpen(false), []);

    // Mounted only while open, so each opening starts with an empty search.
    return isOpen ? <ShortcutsOverlayModal isOpen onClose={close} /> : null;
}
