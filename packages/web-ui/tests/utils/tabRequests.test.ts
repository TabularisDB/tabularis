import {afterEach, describe, expect, it, vi} from 'vitest';
import {
    getTabRequest,
    requestTab,
    subscribeTabRequests,
    type TabRequest,
    takeTabRequest,
} from '@/utils/tabRequests';

const request: TabRequest = {
    connectionId: 'a',
    tab: {type: 'console', title: 'Changes', query: 'SELECT 1'},
};

describe('tab requests', () => {
    afterEach(() => requestTab(null));

    it('hands a request to the first editor that takes it', () => {
        const listener = vi.fn();
        const leave = subscribeTabRequests(listener);
        requestTab(request);
        expect(listener).toHaveBeenCalledTimes(1);
        expect(getTabRequest()).toBe(request);
        expect(takeTabRequest(request)).toBe(true);
        expect(takeTabRequest(request)).toBe(false);
        expect(getTabRequest()).toBeNull();
        leave();
    });

    it('does not hand out a request that was replaced', () => {
        requestTab(request);
        requestTab({...request, connectionId: 'b'});
        expect(takeTabRequest(request)).toBe(false);
        expect(getTabRequest()?.connectionId).toBe('b');
    });
});
