import {isTextCompositionKeyEvent, isTypingTarget} from './keyboardEvents';

/** Window event that opens the keyboard shortcut overlay; see `requestShortcutsOverlay`. */
export const SHORTCUTS_OVERLAY_EVENT = 'tabularis:show-shortcuts';

/** Asks the app to open the keyboard shortcut overlay (used by the command palette). */
export function requestShortcutsOverlay(): void {
    window.dispatchEvent(new CustomEvent(SHORTCUTS_OVERLAY_EVENT));
}

/**
 * Returns whether a keydown should open the shortcut overlay: a plain `?`
 * (Shift is allowed, most layouts need it) pressed outside text fields, the
 * SQL editor and open dialogs. Typing `?` in an input, a grid cell editor, a
 * contenteditable element or Monaco never opens it.
 */
export function isShortcutsOverlayKey(event: KeyboardEvent): boolean {
    if (event.key !== '?' || event.defaultPrevented || event.repeat) return false;
    if (isTextCompositionKeyEvent(event)) return false;
    const altGraph = event.getModifierState?.('AltGraph') ?? false;
    if (event.metaKey || ((event.ctrlKey || event.altKey) && !altGraph)) return false;

    const target = event.target;
    if (isTypingTarget(target)) return false;
    if (target instanceof Element && target.closest('.monaco-editor')) return false;
    return document.querySelector('[aria-modal="true"]') === null;
}
