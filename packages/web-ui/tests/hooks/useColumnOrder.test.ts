import {describe, it, expect, beforeEach} from 'vitest';
import {act, renderHook} from '@testing-library/react';
import {forgetColumnOrders, resetColumnOrders, useColumnOrder} from '@/hooks/useColumnOrder';

const columns = ['id', 'name', 'created_at'];

describe('useColumnOrder', () => {
    beforeEach(() => {
        resetColumnOrders();
    });

    it('starts with the result order', () => {
        const {result} = renderHook(() => useColumnOrder('tab-1', columns));
        expect(result.current.order).toEqual([0, 1, 2]);
    });

    it('stores the order per key', () => {
        const {result} = renderHook(() => ({
            a: useColumnOrder('tab-a', columns),
            b: useColumnOrder('tab-b', columns),
        }));
        act(() => result.current.a.setOrder([2, 0, 1]));
        expect(result.current.a.order).toEqual([2, 0, 1]);
        expect(result.current.b.order).toEqual([0, 1, 2]);
    });

    it('keeps the order when the grid remounts with the same columns', () => {
        const first = renderHook(() => useColumnOrder('tab-1', columns));
        act(() => first.result.current.setOrder([1, 2, 0]));
        first.unmount();

        // A refresh or re-run hands over a new array with the same names.
        const second = renderHook(() => useColumnOrder('tab-1', [...columns]));
        expect(second.result.current.order).toEqual([1, 2, 0]);
    });

    it('shows the result order for a result with other columns', () => {
        const {result, rerender} = renderHook(({cols}) => useColumnOrder('tab-1', cols), {
            initialProps: {cols: columns},
        });
        act(() => result.current.setOrder([2, 1, 0]));

        rerender({cols: ['id', 'email']});
        expect(result.current.order).toEqual([0, 1]);
    });

    it('shares the order between consumers of the same key', () => {
        const {result} = renderHook(() => ({
            grid: useColumnOrder('tab-1-result-0', columns),
            header: useColumnOrder('tab-1-result-0', columns),
        }));
        act(() => result.current.grid.setOrder([1, 0, 2]));
        expect(result.current.header.order).toEqual([1, 0, 2]);
    });

    it('goes back to the result order when it is set to the result order', () => {
        const {result} = renderHook(() => useColumnOrder('tab-1', columns));
        act(() => result.current.setOrder([1, 0, 2]));
        act(() => result.current.setOrder([0, 1, 2]));
        expect(result.current.order).toEqual([0, 1, 2]);
    });

    it('ignores writes without a key', () => {
        const {result} = renderHook(() => useColumnOrder(null, columns));
        act(() => result.current.setOrder([2, 1, 0]));
        expect(result.current.order).toEqual([0, 1, 2]);
    });

    it('forgets the order of closed tabs and their result entries', () => {
        const {result} = renderHook(() => ({
            tab: useColumnOrder('tab-1', columns),
            entry: useColumnOrder('tab-1-result-0', columns),
            other: useColumnOrder('tab-2', columns),
        }));
        act(() => {
            result.current.tab.setOrder([1, 0, 2]);
            result.current.entry.setOrder([2, 0, 1]);
            result.current.other.setOrder([1, 2, 0]);
        });

        act(() => forgetColumnOrders(['tab-1']));
        expect(result.current.tab.order).toEqual([0, 1, 2]);
        expect(result.current.entry.order).toEqual([0, 1, 2]);
        expect(result.current.other.order).toEqual([1, 2, 0]);
    });
});
