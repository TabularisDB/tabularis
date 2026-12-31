import {act, renderHook} from '@testing-library/react';
import {afterEach, describe, expect, it} from 'vitest';
import {useColumnResize} from '@/hooks/useColumnResize';

const mouse = (clientX: number) =>
    ({clientX, preventDefault() {}, stopPropagation() {}}) as unknown as React.MouseEvent;
const arrow = (key: string) =>
    ({
        key,
        shiftKey: false,
        preventDefault() {},
        stopPropagation() {},
    }) as unknown as React.KeyboardEvent;

afterEach(() => {
    document.documentElement.style.direction = '';
});

describe('useColumnResize', () => {
    it.each([
        ['ltr', 130, 'ArrowRight'],
        ['rtl', 70, 'ArrowLeft'],
    ])('widens the column when its handle moves outwards (%s)', (direction, clientX, key) => {
        document.documentElement.style.direction = direction;
        const {result} = renderHook(() => useColumnResize(2, 100));

        act(() => result.current.startResize(0, mouse(100)));
        act(() => {
            window.dispatchEvent(new MouseEvent('mousemove', {clientX}));
            window.dispatchEvent(new MouseEvent('mouseup'));
        });
        expect(result.current.widths).toEqual([130, 100]);

        act(() => result.current.onResizeKeyDown(0, arrow(key)));
        expect(result.current.widths[0]).toBeGreaterThan(130);
    });
});
