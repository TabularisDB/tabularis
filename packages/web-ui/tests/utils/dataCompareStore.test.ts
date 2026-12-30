import {beforeEach, describe, expect, it, vi} from 'vitest';
import type {DataCompareResult} from '@/api/contract';
import {createCompareConfig, toggleRow} from '@/utils/dataCompare';
import {
    cancelCompare,
    forgetCompareSessions,
    getCompareSession,
    reportCompareProgress,
    startCompare,
    subscribeCompareSessions,
    updateCompareSession,
} from '@/utils/dataCompareStore';
import {result} from '../support/dataCompare';

const config = createCompareConfig({connectionId: 'a', table: 'customers'});
const call = vi.fn();
const client = {call} as unknown as Parameters<typeof startCompare>[0];
const commands = (name: string) => call.mock.calls.filter(([command]) => command === name);

/** A run that ends when the test says so. */
function pendingRun() {
    let settle!: {resolve: (value: DataCompareResult) => void; reject: (e: Error) => void};
    call.mockImplementation((command: string) =>
        command === 'run_data_compare'
            ? new Promise((resolve, reject) => (settle = {resolve, reject}))
            : Promise.resolve(),
    );
    const done = startCompare(client, 'tab', config);
    const compareId = getCompareSession('tab').run!.compareId;
    return {
        compareId,
        finish: async (change: Partial<DataCompareResult> = {}) => {
            const {reference} = result();
            settle.resolve(result({reference: {...reference, compareId}, ...change}));
            await done;
        },
        fail: async (message: string) => {
            settle.reject(new Error(message));
            await done;
        },
    };
}

describe('compare sessions', () => {
    beforeEach(() => {
        forgetCompareSessions(client, ['tab']);
        call.mockReset();
    });

    it('keeps the result with the settings it was made from', async () => {
        const run = pendingRun();
        await run.finish();
        expect(getCompareSession('tab')).toMatchObject({
            run: null,
            error: null,
            result: {value: {reference: {compareId: run.compareId}}, config},
        });
    });

    it('starts one comparison at a time', async () => {
        const run = pendingRun();
        await startCompare(client, 'tab', config);
        expect(commands('run_data_compare')).toHaveLength(1);
        await run.finish();
    });

    it('frees the previous result only when the next one is there', async () => {
        const first = pendingRun();
        await first.finish();
        updateCompareSession('tab', {
            selection: toggleRow(getCompareSession('tab').selection, 'insert', 1),
        });
        const failed = pendingRun();
        await failed.fail('gone');
        expect(getCompareSession('tab')).toMatchObject({
            error: 'gone',
            result: {value: {reference: {compareId: first.compareId}}},
        });
        expect(commands('release_data_compare')).toHaveLength(0);

        const second = pendingRun();
        await second.finish();
        expect(commands('release_data_compare')).toEqual([
            ['release_data_compare', {compareId: first.compareId}],
        ]);
        // The row ids belong to the old result.
        expect(getCompareSession('tab').selection.insert.except).toEqual([]);
        expect(getCompareSession('tab').error).toBeNull();
    });

    it('reports a stopped run and keeps what was there', async () => {
        const first = pendingRun();
        await first.finish();
        const second = pendingRun();
        await cancelCompare(client, 'tab');
        expect(getCompareSession('tab').run?.cancelling).toBe(true);
        await cancelCompare(client, 'tab');
        expect(commands('cancel_data_compare')).toEqual([
            ['cancel_data_compare', {compareId: second.compareId}],
        ]);
        await second.finish({status: 'cancelled'});
        expect(getCompareSession('tab')).toMatchObject({
            run: null,
            cancelled: true,
            result: {value: {reference: {compareId: first.compareId}}},
        });
    });

    it('can be stopped again when the stop did not arrive', async () => {
        const run = pendingRun();
        call.mockRejectedValueOnce(new Error('offline'));
        await cancelCompare(client, 'tab');
        expect(getCompareSession('tab').run?.cancelling).toBe(false);
        await run.finish();
    });

    it('takes progress of its own run only', async () => {
        const run = pendingRun();
        const progress = {
            phase: 'reading' as const,
            source_rows: 5,
            target_rows: 4,
            differences: 1,
        };
        reportCompareProgress({...progress, compare_id: 'another'});
        expect(getCompareSession('tab').run?.progress).toBeNull();
        reportCompareProgress({...progress, compare_id: run.compareId});
        expect(getCompareSession('tab').run?.progress?.source_rows).toBe(5);
        await run.finish();
    });

    it('stops and frees everything of a closed tab', async () => {
        const first = pendingRun();
        await first.finish();
        const second = pendingRun();
        forgetCompareSessions(client, ['tab', 'never-compared']);
        expect(commands('cancel_data_compare')).toEqual([
            ['cancel_data_compare', {compareId: second.compareId}],
        ]);
        expect(commands('release_data_compare')).toEqual([
            ['release_data_compare', {compareId: first.compareId}],
        ]);
        // It finished before the stop arrived: nobody will ask for it.
        await second.finish();
        expect(commands('release_data_compare')).toHaveLength(2);
        expect(getCompareSession('tab').result).toBeNull();
    });

    it('tells its listeners until they leave', () => {
        const listener = vi.fn();
        const leave = subscribeCompareSessions(listener);
        updateCompareSession('tab', {kinds: ['insert']});
        leave();
        updateCompareSession('tab', {kinds: ['update']});
        expect(listener).toHaveBeenCalledTimes(1);
    });
});
