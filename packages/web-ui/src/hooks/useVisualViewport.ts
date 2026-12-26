import {useEffect, type RefObject} from 'react';
import {getVisibleViewportRect} from '@/utils/responsive';

/**
 * Binds an overlay container to `window.visualViewport` while `active` so
 * dialogs and sheets stay above the software keyboard on mobile browsers
 * (especially iOS Safari, where `100dvh` does not shrink when the keyboard
 * opens). Clears the custom properties on cleanup so desktop layout is
 * unaffected.
 */
export function useVisualViewportOverlay(
    active: boolean,
    ref: RefObject<HTMLElement | null>,
    topVar: string = '--modal-viewport-top',
    heightVar: string = '--modal-viewport-height',
) {
    useEffect(() => {
        if (!active || typeof window === 'undefined') return;
        const el = ref.current;
        const vv = window.visualViewport;
        if (!el || !vv) return;

        const sync = () => {
            if (vv.scale !== 1 || (vv.height >= window.innerHeight && vv.offsetTop === 0)) {
                el.style.removeProperty(topVar);
                el.style.removeProperty(heightVar);
                return;
            }
            const rect = getVisibleViewportRect();
            el.style.setProperty(topVar, `${rect.offsetTop}px`);
            el.style.setProperty(heightVar, `${rect.height}px`);
        };

        sync();
        vv.addEventListener('resize', sync);
        vv.addEventListener('scroll', sync);
        return () => {
            vv.removeEventListener('resize', sync);
            vv.removeEventListener('scroll', sync);
            el.style.removeProperty(topVar);
            el.style.removeProperty(heightVar);
        };
    }, [active, ref, topVar, heightVar]);
}
