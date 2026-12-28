import {act, renderHook} from '@testing-library/react';
import {beforeEach, describe, expect, it} from 'vitest';
import {
    forgetPinnedResults,
    forgetPinnedResultsOutside,
    pinResult,
    resetPinnedResults,
    showPinnedResult,
    unpinResult,
    usePinnedResult,
} from '@/hooks/usePinnedResult';
import type {PinnedResult} from '@/utils/pinnedResult';

const pin = (connectionId: string, rows: unknown[][] = [[1]]): PinnedResult => ({
    columns: ['id'],
    rows,
    capturedAt: 0,
    page: null,
    truncated: false,
    maskedColumns: [],
    connectionId,
    tableName: null,
});

describe('usePinnedResult', () => {
    beforeEach(() => {
        resetPinnedResults();
    });

    it('keeps one copy per tab, shown when pinned, and replaces it', () => {
        const {result} = renderHook(() => ({a: usePinnedResult('a'), b: usePinnedResult('b')}));
        expect(result.current.a).toBeNull();

        act(() => pinResult('a', pin('c1')));
        expect(result.current.a).toEqual({pinned: pin('c1'), showing: true});
        expect(result.current.b).toBeNull();

        act(() => showPinnedResult('a', false));
        expect(result.current.a?.showing).toBe(false);

        act(() => pinResult('a', pin('c1', [[2]])));
        expect(result.current.a).toEqual({pinned: pin('c1', [[2]]), showing: true});

        act(() => unpinResult('a'));
        expect(result.current.a).toBeNull();
        // Showing a tab without a pin does nothing.
        act(() => showPinnedResult('a', true));
        expect(result.current.a).toBeNull();
    });

    it('forgets the pins of closed tabs and of closed connections', () => {
        const {result} = renderHook(() => ({
            a: usePinnedResult('a'),
            b: usePinnedResult('b'),
            c: usePinnedResult('c'),
        }));
        act(() => {
            pinResult('a', pin('c1'));
            pinResult('b', pin('c1'));
            pinResult('c', pin('c2'));
        });

        act(() => forgetPinnedResults(['a']));
        expect(result.current.a).toBeNull();
        expect(result.current.b).not.toBeNull();

        act(() => forgetPinnedResultsOutside(['c1']));
        expect(result.current.b).not.toBeNull();
        expect(result.current.c).toBeNull();

        act(() => forgetPinnedResultsOutside([]));
        expect(result.current.b).toBeNull();
    });
});
