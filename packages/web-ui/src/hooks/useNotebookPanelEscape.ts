import {createContext, useContext, useEffect, useEffectEvent} from 'react';

export const NotebookKeyScope = createContext<(event?: KeyboardEvent) => boolean>(() => true);

// Unlike a modal, an inline panel shares focus with the editors. Dismiss the
// newest panel only if neither the modal stack nor the focused control took Escape.
const panels: Array<(event: KeyboardEvent) => boolean> = [];

function dismissPanel(event: KeyboardEvent) {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    // Preserve nesting within the source notebook, not across split panes.
    for (let i = panels.length - 1; i >= 0; i--) {
        if (panels[i](event)) return;
    }
}

// Pass a stable panel name instead of true when one open panel can replace
// another without closing first. A new name moves it to the top of the stack.
export function useNotebookPanelEscape(open: boolean | string, onClose: () => void) {
    const ownsKey = useContext(NotebookKeyScope);
    const close = useEffectEvent((event: KeyboardEvent) => {
        if (!ownsKey(event)) return false;
        event.preventDefault();
        onClose();
        return true;
    });
    useEffect(() => {
        if (!open) return;
        const dismiss = (event: KeyboardEvent) => close(event);
        panels.push(dismiss);
        window.addEventListener('keydown', dismissPanel);
        return () => {
            panels.splice(panels.indexOf(dismiss), 1);
            if (!panels.length) window.removeEventListener('keydown', dismissPanel);
        };
    }, [open]);
}
