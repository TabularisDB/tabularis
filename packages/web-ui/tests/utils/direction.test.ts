import {afterEach, describe, expect, it} from 'vitest';
import {
    backwardArrowKey,
    distanceFromStart,
    forwardArrowKey,
    isRtl,
    startEdge,
} from '@/utils/direction';
import {getTabScrollState} from '@/utils/tabScroll';

describe('direction helpers', () => {
    afterEach(() => {
        document.documentElement.style.direction = '';
    });

    it('uses the left side as the start in left-to-right pages', () => {
        expect(isRtl()).toBe(false);
        expect(distanceFromStart(100)).toBe(100);
        expect(startEdge({left: 10, right: 50})).toBe(10);
        expect([forwardArrowKey(), backwardArrowKey()]).toEqual(['ArrowRight', 'ArrowLeft']);
    });

    it('uses the right side as the start in right-to-left pages', () => {
        document.documentElement.style.direction = 'rtl';
        expect(isRtl()).toBe(true);
        expect(distanceFromStart(100)).toBe(window.innerWidth - 100);
        expect(startEdge({left: 10, right: 50})).toBe(50);
        expect([forwardArrowKey(), backwardArrowKey()]).toEqual(['ArrowLeft', 'ArrowRight']);
    });

    it('reads the negative scroll positions of right-to-left tab strips', () => {
        const strip = {clientWidth: 100, scrollWidth: 300};
        expect(getTabScrollState({...strip, scrollLeft: 0})).toEqual({
            canScrollLeft: false,
            canScrollRight: true,
        });
        expect(getTabScrollState({...strip, scrollLeft: -200})).toEqual({
            canScrollLeft: true,
            canScrollRight: false,
        });
    });
});
