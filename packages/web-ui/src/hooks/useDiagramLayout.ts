import {useEffect, useRef, useState} from 'react';
import {useTranslation} from 'react-i18next';
import {BREAKPOINTS} from '@/utils/responsive';
import {useViewportLayout} from './useMediaQuery';

// Editor tabs stay mounted. A body portal (including a Select listbox) does not
// inherit display:none from its opener, so hide transient controls explicitly.
export function useDiagramLayout(active = true) {
    const ref = useRef<HTMLDivElement>(null);
    const viewport = useViewportLayout();
    const [narrow, setNarrow] = useState(false);
    const [hidden, setHidden] = useState(false);
    const {t} = useTranslation();

    useEffect(() => {
        const root = ref.current;
        if (!root || !active) return;
        const parents: HTMLElement[] = [];
        for (let el: HTMLElement | null = root; el; el = el.parentElement) parents.push(el);
        let collapsed = false;
        const check = () => {
            setHidden(
                document.hidden ||
                    collapsed ||
                    parents.some((el) => {
                        const style = getComputedStyle(el);
                        return (
                            el.hidden ||
                            el.getAttribute('aria-hidden') === 'true' ||
                            style.display === 'none' ||
                            style.visibility === 'hidden'
                        );
                    }),
            );
        };
        const resize = new ResizeObserver(([entry]) => {
            const {width, height} = entry.contentRect;
            collapsed = !width || !height;
            // A split editor can be narrow even on a wide desktop.
            if (width) {
                const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
                setNarrow(width < BREAKPOINTS.intermediate * rem);
            }
            check();
        });
        resize.observe(root);
        const observer = new MutationObserver(check);
        for (const el of parents) {
            observer.observe(el, {attributeFilter: ['hidden', 'style', 'class', 'aria-hidden']});
        }
        document.addEventListener('visibilitychange', check);
        const frame = requestAnimationFrame(check);
        return () => {
            cancelAnimationFrame(frame);
            resize.disconnect();
            observer.disconnect();
            document.removeEventListener('visibilitychange', check);
        };
    }, [active]);

    return {
        ref,
        compact: narrow || viewport !== 'wide',
        visible: active && !hidden,
        ariaLabelConfig: {
            'controls.zoomIn.ariaLabel': t('erDiagram.zoomIn'),
            'controls.zoomOut.ariaLabel': t('erDiagram.zoomOut'),
            'controls.fitView.ariaLabel': t('erDiagram.fitView'),
        },
    };
}
