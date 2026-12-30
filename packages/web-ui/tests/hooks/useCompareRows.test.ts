import {act, renderHook, waitFor} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import type {CompareRow, DiffKind} from '@/api/contract';
import {useCompareRows} from '@/hooks/useCompareRows';

const client = vi.hoisted(() => ({call: vi.fn()}));
vi.mock('@/hooks/useTabularisClient', () => ({useTabularisClient: () => client}));

const compare = {compareId: 'run', sourceConnectionId: 'a', targetConnectionId: 'b'};
const page = (offset: number, count: number): CompareRow[] =>
    Array.from({length: count}, (_, index) => ({
        id: offset + index,
        kind: 'insert',
        source: [],
        target: null,
        changed: [],
    }));
const offsets = () => client.call.mock.calls.map(([, {request}]) => request.offset);

describe('useCompareRows', () => {
    beforeEach(() => {
        client.call
            .mockReset()
            .mockImplementation((_command, {request}) =>
                Promise.resolve({total: 450, rows: page(request.offset, 200)}),
            );
    });

    it('loads each page once, when it comes into view', async () => {
        const kinds: DiffKind[] = ['insert'];
        const {result} = renderHook(() => useCompareRows(compare, kinds));
        await waitFor(() => expect(result.current.total).toBe(450));
        expect(result.current.rowAt(199)?.id).toBe(199);
        expect(result.current.rowAt(200)).toBeUndefined();
        act(() => result.current.ensureRows(190, 210));
        act(() => result.current.ensureRows(195, 220));
        await waitFor(() => expect(result.current.rowAt(200)?.id).toBe(200));
        expect(offsets()).toEqual([0, 200]);
    });

    it('starts over for other kinds and ignores a late answer', async () => {
        const answers: ((value: {total: number; rows: CompareRow[]}) => void)[] = [];
        client.call.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
        const {result, rerender} = renderHook(
            ({kinds}: {kinds: DiffKind[]}) => useCompareRows(compare, kinds),
            {initialProps: {kinds: ['insert'] as DiffKind[]}},
        );
        rerender({kinds: ['delete']});
        await act(async () => answers[1]({total: 1, rows: page(7, 1)}));
        await act(async () => answers[0]({total: 450, rows: page(0, 200)}));
        expect(result.current.total).toBe(1);
        expect(result.current.rowAt(0)?.id).toBe(7);
    });

    it('asks again for a first page that failed', async () => {
        client.call.mockRejectedValueOnce(new Error('connection lost'));
        const kinds: DiffKind[] = ['insert'];
        const {result} = renderHook(() => useCompareRows(compare, kinds));
        await waitFor(() => expect(result.current.error).toBe('connection lost'));
        expect(result.current.total).toBeNull();
        act(() => result.current.retry());
        expect(result.current.error).toBeNull();
        await waitFor(() => expect(result.current.total).toBe(450));
        act(() => result.current.retry());
        expect(offsets()).toEqual([0, 0]);
    });

    it('reports a failed page and asks for it again', async () => {
        client.call.mockRejectedValueOnce(new Error('no longer in memory'));
        const kinds: DiffKind[] = ['insert'];
        const {result} = renderHook(() => useCompareRows(compare, kinds));
        await waitFor(() => expect(result.current.error).toBe('no longer in memory'));
        act(() => result.current.ensureRows(0, 10));
        await waitFor(() => expect(result.current.total).toBe(450));
        expect(result.current.error).toBeNull();
    });
});
