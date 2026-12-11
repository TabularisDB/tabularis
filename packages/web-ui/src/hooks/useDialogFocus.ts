import {useEffect, type RefObject} from 'react';

const FOCUSABLE =
    'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * While `active`, moves focus to `initialFocus()` inside the dialog, keeps
 * Tab and Shift+Tab inside it, and returns focus to the element that had it
 * when the dialog closes.
 *
 * When the dialog's answer can remove that element (closing the tab whose
 * button opened it), pass `fallbackFocus`: focus then returns once the
 * answer has rendered, to the element if it is still there, otherwise to
 * `fallbackFocus()`.
 */
export function useDialogFocus(
    active: boolean,
    dialogRef: RefObject<HTMLElement | null>,
    initialFocus: () => HTMLElement | null,
    fallbackFocus?: () => HTMLElement | null,
) {
    useEffect(() => {
        if (!active) return;
        const previous = document.activeElement;
        initialFocus()?.focus();

        const trapTab = (event: KeyboardEvent) => {
            const dialog = dialogRef.current;
            if (event.key !== 'Tab' || !dialog) return;
            const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE));
            const first = focusable[0];
            const last = focusable.at(-1);
            if (!first || !last) return;
            const focused = document.activeElement;
            if (!dialog.contains(focused)) {
                event.preventDefault();
                first.focus();
            } else if (event.shiftKey && focused === first) {
                event.preventDefault();
                last.focus();
            } else if (!event.shiftKey && focused === last) {
                event.preventDefault();
                first.focus();
            }
        };
        document.addEventListener('keydown', trapTab, true);

        const restoreFocus = () => {
            const stillThere = previous instanceof HTMLElement && previous.isConnected;
            (stillThere ? previous : fallbackFocus?.())?.focus();
        };
        return () => {
            document.removeEventListener('keydown', trapTab, true);
            if (fallbackFocus) requestAnimationFrame(restoreFocus);
            else restoreFocus();
        };
    }, [active, dialogRef, initialFocus, fallbackFocus]);
}
