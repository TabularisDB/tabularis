import {act, renderHook} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {useCompareSession} from '@/hooks/useCompareSession';
import {forgetCompareSessions, updateCompareSession} from '@/utils/dataCompareStore';

/** Keeps each handler once, like the browser's transport. */
const handlers = vi.hoisted(() => new Set<(progress: unknown) => void>());
const client = vi.hoisted(() => ({
    call: vi.fn(() => Promise.resolve()),
    subscribe: vi.fn((_event: string, handler: (progress: unknown) => void) => {
        handlers.add(handler);
        return Promise.resolve(() => handlers.delete(handler));
    }),
}));
vi.mock('@/hooks/useTabularisClient', () => ({useTabularisClient: () => client}));

const start = (tab: string) =>
    updateCompareSession(tab, {run: {compareId: tab, progress: null, cancelling: false}});

describe('useCompareSession', () => {
    beforeEach(() => {
        forgetCompareSessions(client as never, ['one', 'two']);
        handlers.clear();
    });

    it('goes on with the progress of a tab when another one has finished', async () => {
        const one = renderHook(() => useCompareSession('one'));
        const two = renderHook(() => useCompareSession('two'));
        await act(async () => {
            start('one');
            start('two');
        });
        await act(async () => updateCompareSession('one', {run: null}));
        expect(one.result.current.run).toBeNull();
        expect(handlers.size).toBe(1);
        act(() => {
            for (const handler of handlers) {
                handler({
                    compare_id: 'two',
                    phase: 'reading',
                    source_rows: 7,
                    target_rows: 5,
                    differences: 1,
                });
            }
        });
        expect(two.result.current.run?.progress).toMatchObject({source_rows: 7});
        one.unmount();
        two.unmount();
        await act(async () => {});
        expect(handlers.size).toBe(0);
    });
});
