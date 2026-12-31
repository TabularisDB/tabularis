/** Whether an element lays out right to left. Defaults to the whole page. */
export const isRtl = (element: Element = document.documentElement): boolean =>
    getComputedStyle(element).direction === 'rtl';

/** Distance of a pointer from the edge of the window where a line of text starts. */
export const distanceFromStart = (clientX: number): number =>
    isRtl() ? window.innerWidth - clientX : clientX;

/** The arrow key that points along the reading direction. */
export const forwardArrowKey = (): 'ArrowLeft' | 'ArrowRight' =>
    isRtl() ? 'ArrowLeft' : 'ArrowRight';

/** The arrow key that points against the reading direction. */
export const backwardArrowKey = (): 'ArrowLeft' | 'ArrowRight' =>
    isRtl() ? 'ArrowRight' : 'ArrowLeft';

/** Horizontal position of the edge of a box where a line of text starts. */
export const startEdge = (rect: Pick<DOMRect, 'left' | 'right'>): number =>
    isRtl() ? rect.right : rect.left;
