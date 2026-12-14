import {useEffect, useId, useLayoutEffect, useRef, type ReactNode} from 'react';
import {useTranslation} from 'react-i18next';
import {X} from 'lucide-react';
import {isInsideSelectMenu} from '@/utils/selectNavigation';
import {Modal} from './Modal';

interface DiagramPanelProps {
    title: string;
    onClose: () => void;
    children: ReactNode;
    id?: string;
}

function panelControls(panel: HTMLElement) {
    return Array.from(
        panel.querySelectorAll<HTMLElement>('button:enabled, input:enabled, summary'),
    ).filter((control) => control.matches('summary') || !control.closest('details:not([open])'));
}

/** A viewport-sized sheet, not limited to the height of a split editor pane. */
export function DiagramPanel({title, onClose, children, id}: DiagramPanelProps) {
    const {t} = useTranslation();
    const titleId = useId();
    const panelRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
        const panel = panelRef.current;
        const previous = document.activeElement;
        if (!panel) return;
        panel.querySelector('button')?.focus({preventScroll: true});
        // A click or text selection on static content can leave focus on body.
        // Listen above the portal, after Select has returned focus to its trigger.
        const trapFocus = (event: KeyboardEvent) => {
            if (
                event.key !== 'Tab' ||
                event.defaultPrevented ||
                event.ctrlKey ||
                event.metaKey ||
                event.altKey
            )
                return;
            const dialogs = document.querySelectorAll('[aria-modal="true"]');
            if (dialogs[dialogs.length - 1] !== panel) return;
            const active = document.activeElement;
            if (isInsideSelectMenu(active)) return;
            const controls = panelControls(panel);
            const index = active instanceof HTMLElement ? controls.indexOf(active) : -1;
            const next = index + (event.shiftKey ? -1 : 1);
            if (index < 0 || next < 0 || next === controls.length) {
                event.preventDefault();
                controls.at(event.shiftKey ? -1 : 0)?.focus();
            } else if (isInsideSelectMenu(event.target)) {
                event.preventDefault();
                controls[next].focus();
            }
        };
        document.addEventListener('keydown', trapFocus);
        return () => {
            document.removeEventListener('keydown', trapFocus);
            if (
                previous instanceof HTMLElement &&
                previous.isConnected &&
                document.activeElement === document.body
            ) {
                previous.focus({preventScroll: true});
            }
        };
    }, []);
    // Removing a focused row can leave focus on body.
    // Walk back to a surviving control (usually the corresponding Add button).
    const focusPath = useRef<HTMLElement[]>([]);
    useLayoutEffect(() => {
        const last = focusPath.current[0];
        if (!last || (last.isConnected && !last.matches(':disabled'))) return;
        const before = focusPath.current.slice(1);
        focusPath.current = [];
        if (document.activeElement !== document.body && document.activeElement !== last) return;
        before.find((control) => control.isConnected && !control.matches(':disabled'))?.focus();
    });
    return (
        <Modal
            isOpen
            onClose={onClose}
            closeOnBackdrop
            overlayClassName="fixed inset-0 z-[100] flex justify-end bg-base/50"
        >
            <div
                ref={panelRef}
                id={id}
                role="dialog"
                aria-modal="true"
                aria-labelledby={titleId}
                onFocusCapture={(event) => {
                    const controls = panelControls(event.currentTarget);
                    focusPath.current = controls
                        .slice(0, controls.indexOf(event.target) + 1)
                        .reverse();
                }}
                className="flex w-96 max-w-full min-w-0 flex-col bg-elevated border-l border-strong shadow-2xl"
            >
                <div className="flex items-center justify-between gap-2 px-4 py-2 bg-base border-b border-default">
                    <h2 id={titleId} className="truncate font-semibold text-primary">
                        {title}
                    </h2>
                    <button
                        type="button"
                        aria-label={t('common.close')}
                        onClick={onClose}
                        className="p-2 pointer-coarse:min-h-touch pointer-coarse:min-w-touch flex justify-center items-center text-secondary hover:text-primary rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                    >
                        <X size={18} />
                    </button>
                </div>
                <div className="min-h-0 overflow-y-auto overscroll-contain custom-scrollbar">
                    {children}
                </div>
            </div>
        </Modal>
    );
}
