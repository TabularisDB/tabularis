import {act, renderHook, waitFor} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {useComparePlan} from '@/hooks/useComparePlan';
import {createCompareConfig, withSide} from '@/utils/dataCompare';
import {plan} from '../support/dataCompare';

const client = vi.hoisted(() => ({call: vi.fn()}));
vi.mock('@/hooks/useTabularisClient', () => ({useTabularisClient: () => client}));

const config = withSide(createCompareConfig({connectionId: 'a', table: 't'}), 'target', {
    connectionId: 'b',
    table: 't',
});

const shown = {active: true, ready: true};

describe('useComparePlan', () => {
    beforeEach(() => {
        client.call.mockReset().mockResolvedValue(plan());
    });

    it('asks nothing before the setup is complete or while the tab is hidden', () => {
        renderHook(() => useComparePlan(config, {active: true, ready: false}));
        renderHook(() => useComparePlan(config, {active: false, ready: true}));
        expect(client.call).not.toHaveBeenCalled();
    });

    it('keeps the columns on screen while a changed filter is checked', async () => {
        const {result, rerender} = renderHook(({value}) => useComparePlan(value, shown), {
            initialProps: {value: config},
        });
        expect(result.current.loading).toBe(true);
        await waitFor(() => expect(result.current.plan).not.toBeNull());

        let answer!: (value: ReturnType<typeof plan>) => void;
        client.call.mockReturnValue(new Promise((resolve) => (answer = resolve)));
        rerender({value: withSide(config, 'source', {filter: 'id > 1'})});
        expect(result.current).toMatchObject({loading: true, plan: plan()});
        await act(async () => answer(plan({issues: [{code: 'noKey'}]})));
        expect(result.current.plan?.issues).toHaveLength(1);

        client.call.mockReturnValue(new Promise(() => {}));
        rerender({value: withSide(config, 'source', {table: 'other'})});
        expect(result.current.plan).toBeNull();
    });

    it('reports a failure and can ask again', async () => {
        client.call.mockRejectedValueOnce(new Error('no route to host'));
        const {result} = renderHook(() => useComparePlan(config, shown));
        await waitFor(() => expect(result.current.error).toBe('no route to host'));
        act(() => result.current.reload());
        await waitFor(() => expect(result.current.plan).not.toBeNull());
        expect(result.current.error).toBeNull();

        // The columns stay while the tables are read again.
        client.call.mockResolvedValueOnce(plan({columns: []}));
        act(() => result.current.reload());
        expect(result.current).toMatchObject({loading: true, plan: plan()});
        await waitFor(() => expect(result.current.plan?.columns).toEqual([]));
    });
});
