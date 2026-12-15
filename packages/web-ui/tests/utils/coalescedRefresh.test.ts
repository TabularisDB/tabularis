import {describe, it, expect, vi} from 'vitest';
import {createCoalescedRefresh} from '@/utils/coalescedRefresh';

/** A refresh that stays open until the test settles it. */
function controlled() {
    const settlers: Array<{resolve: () => void; reject: (error: unknown) => void}> = [];
    const refresh = vi.fn(
        () =>
            new Promise<void>((resolve, reject) => {
                settlers.push({resolve, reject});
            }),
    );
    return {refresh, settlers};
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('createCoalescedRefresh', () => {
    it('runs a refresh for a key that is idle', async () => {
        const {refresh, settlers} = controlled();
        const coalesced = createCoalescedRefresh(refresh, vi.fn());
        coalesced.trigger('a');
        expect(refresh).toHaveBeenCalledWith('a');
        settlers[0].resolve();
        await flush();
        expect(refresh).toHaveBeenCalledTimes(1);
    });

    it('never runs two passes for one key at once', async () => {
        const {refresh, settlers} = controlled();
        const coalesced = createCoalescedRefresh(refresh, vi.fn());
        coalesced.trigger('a');
        coalesced.trigger('a');
        expect(refresh).toHaveBeenCalledTimes(1);
        settlers[0].resolve();
        await flush();
        expect(refresh).toHaveBeenCalledTimes(2);
    });

    it('folds every request made during a pass into one follow-up', async () => {
        const {refresh, settlers} = controlled();
        const coalesced = createCoalescedRefresh(refresh, vi.fn());
        coalesced.trigger('a');
        coalesced.trigger('a');
        coalesced.trigger('a');
        coalesced.trigger('a');
        settlers[0].resolve();
        await flush();
        expect(refresh).toHaveBeenCalledTimes(2);
        settlers[1].resolve();
        await flush();
        expect(refresh).toHaveBeenCalledTimes(2);
    });

    it('keeps keys independent', () => {
        const {refresh} = controlled();
        const coalesced = createCoalescedRefresh(refresh, vi.fn());
        coalesced.trigger('a');
        coalesced.trigger('b');
        expect(refresh).toHaveBeenCalledTimes(2);
    });

    it('reports a failed pass and still serves the next request', async () => {
        const {refresh, settlers} = controlled();
        const onError = vi.fn();
        const coalesced = createCoalescedRefresh(refresh, onError);
        coalesced.trigger('a');
        settlers[0].reject(new Error('offline'));
        await flush();
        expect(onError).toHaveBeenCalledTimes(1);
        coalesced.trigger('a');
        expect(refresh).toHaveBeenCalledTimes(2);
    });

    it('drops queued follow-ups once disposed', async () => {
        const {refresh, settlers} = controlled();
        const coalesced = createCoalescedRefresh(refresh, vi.fn());
        coalesced.trigger('a');
        coalesced.trigger('a');
        coalesced.dispose();
        settlers[0].resolve();
        await flush();
        coalesced.trigger('a');
        expect(refresh).toHaveBeenCalledTimes(1);
    });
});
