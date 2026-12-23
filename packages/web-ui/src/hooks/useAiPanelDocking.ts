import {useCallback, useSyncExternalStore, type RefObject} from 'react';

/** A split pane can be narrow even on a large display. Measure the pane including its padding. */
export function useAiPanelDocking(
    root: RefObject<HTMLElement | null>,
    open: boolean,
    verticalTabs: boolean,
) {
    const subscribe = useCallback(
        (notify: () => void) => {
            if (!open || !root.current || typeof ResizeObserver === 'undefined') return () => {};
            const observer = new ResizeObserver(notify);
            observer.observe(root.current);
            return () => observer.disconnect();
        },
        [open, root],
    );

    return useSyncExternalStore(subscribe, () => {
        if (!open || !root.current) return false;
        const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
        // Keep 30rem for the console beside the 24rem panel and optional 14rem tab rail.
        return root.current.clientWidth >= (54 + (verticalTabs ? 14 : 0)) * rem;
    });
}
