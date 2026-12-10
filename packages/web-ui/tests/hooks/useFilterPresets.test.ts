import {act, renderHook} from '@testing-library/react';
import {describe, expect, it, vi} from 'vitest';
import type {TabularisClient} from '@/api/client';
import {useFilterPresets} from '@/hooks/useFilterPresets';
import {UI_STATE_KEYS, UiStateStore} from '@/utils/uiStateStore';
import {
    MAX_FILTER_PRESETS_PER_TABLE,
    filterPresetsScope,
    type FilterPreset,
    type FilterPresetError,
} from '@/utils/filterPresets';
import type {StructuredFilter} from '@/utils/filterBar';

const KEY = UI_STATE_KEYS.filterPresets.key;
const ORDERS = filterPresetsScope('shop', 'public', 'orders');

const pending: StructuredFilter = {id: 'f1', column: 'status', operator: '=', value: 'pending'};
const big: StructuredFilter = {id: 'f2', column: 'amount', operator: '>', value: '1000'};

const newStore = () => new UiStateStore([UI_STATE_KEYS.filterPresets]);

const renderPresets = (store: UiStateStore, table: string | null = 'orders', conn = 'conn-1') =>
    renderHook(() => useFilterPresets(conn, 'shop', 'public', table, {store}));

/**
 * A backend that keeps one value per key and holds every write until `release`,
 * so a test decides when each write lands.
 */
function heldBackend(initial: Record<string, unknown> = {}) {
    const data: Record<string, unknown> = {...initial};
    const held: (() => void)[] = [];
    const call = vi.fn(async (command: string, args: {key?: string; value?: unknown}) => {
        if (command === 'get_ui_state') return {...data};
        if (command === 'set_ui_state') {
            await new Promise<void>((resolve) => held.push(resolve));
            data[args.key as string] = args.value;
        }
        return undefined;
    });
    const client = {
        call,
        subscribe: vi.fn(async () => () => {}),
    } as unknown as TabularisClient;
    return {
        data,
        client,
        held,
        /** Lets the oldest held write land. */
        release: () => held.shift()?.(),
    };
}

async function settle() {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

async function run(action: () => Promise<FilterPresetError | null>) {
    let result: FilterPresetError | null = null;
    await act(async () => {
        result = await action();
    });
    return result;
}

describe('useFilterPresets', () => {
    it('saves presets with disabled conditions and the combinator', async () => {
        const store = newStore();
        const {result} = renderPresets(store);

        expect(result.current.available).toBe(true);
        expect(result.current.presets).toEqual([]);

        const error = await run(() =>
            result.current.savePreset(
                '  Pending or big ',
                [
                    pending,
                    {...big, enabled: false},
                    {id: 'f3', column: 'id', operator: '=', value: ''},
                ],
                'OR',
            ),
        );

        expect(error).toBeNull();
        expect(result.current.presets).toHaveLength(1);
        const [saved] = result.current.presets;
        expect(saved.name).toBe('Pending or big');
        expect(saved.combinator).toBe('OR');
        // The incomplete condition is dropped; the disabled one is kept.
        expect(saved.filters).toEqual([pending, {...big, enabled: false}]);
    });

    it('renames and deletes a preset', async () => {
        const store = newStore();
        const {result} = renderPresets(store);
        await run(() => result.current.savePreset('Pending', [pending], 'AND'));
        await run(() => result.current.savePreset('Big', [big], 'AND'));
        const [first, second] = result.current.presets;

        expect(await run(() => result.current.renamePreset(first.id, 'Pending only'))).toBeNull();
        expect(result.current.presets.map((p) => p.name)).toEqual(['Pending only', 'Big']);

        expect(await run(() => result.current.deletePreset(second.id))).toBeNull();
        expect(result.current.presets.map((p) => p.name)).toEqual(['Pending only']);

        expect(await run(() => result.current.deletePreset(first.id))).toBeNull();
        expect(result.current.presets).toEqual([]);
        // Empty tables and connections are dropped from storage.
        expect(store.get(KEY, null)).toEqual({});
    });

    it('reports why a change was not saved', async () => {
        const store = newStore();
        const {result} = renderPresets(store);
        await run(() => result.current.savePreset('Pending', [pending], 'AND'));
        const [preset] = result.current.presets;

        expect(await run(() => result.current.savePreset('  ', [pending], 'AND'))).toBe('empty');
        expect(await run(() => result.current.savePreset('x'.repeat(81), [pending], 'AND'))).toBe(
            'tooLong',
        );
        expect(await run(() => result.current.savePreset('PENDING', [big], 'AND'))).toBe(
            'duplicate',
        );
        expect(
            await run(() => result.current.savePreset('Empty', [{...pending, value: ''}], 'AND')),
        ).toBe('noFilters');
        expect(await run(() => result.current.renamePreset('missing', 'X'))).toBe('notFound');
        expect(await run(() => result.current.deletePreset('missing'))).toBe('notFound');
        expect(await run(() => result.current.renamePreset(preset.id, ' pending '))).toBeNull();
        expect(result.current.presets).toHaveLength(1);
    });

    it('refuses more than the per-table limit', async () => {
        const store = newStore();
        const {result} = renderPresets(store);
        for (let i = 0; i < MAX_FILTER_PRESETS_PER_TABLE; i++) {
            expect(
                await run(() => result.current.savePreset(`P${i}`, [pending], 'AND')),
            ).toBeNull();
        }
        expect(await run(() => result.current.savePreset('One more', [pending], 'AND'))).toBe(
            'limit',
        );
        expect(result.current.presets).toHaveLength(MAX_FILTER_PRESETS_PER_TABLE);
    });

    it('refuses a save that would not fit in one UI state value', async () => {
        const store = newStore();
        const huge: FilterPreset = {
            id: 'huge',
            name: 'Huge',
            filters: [{...pending, value: 'x'.repeat(57 * 1024)}],
            combinator: 'AND',
        };
        store.set(KEY, {'conn-1': {[filterPresetsScope('shop', 'public', 'users')]: [huge]}});
        const {result} = renderPresets(store);

        expect(await run(() => result.current.savePreset('Pending', [pending], 'AND'))).toBe(
            'tooLarge',
        );
        expect(result.current.presets).toEqual([]);
    });

    it('keeps presets apart per connection and table', async () => {
        const store = newStore();
        const orders = renderPresets(store);
        const users = renderPresets(store, 'users');
        const otherConn = renderPresets(store, 'orders', 'conn-2');

        await run(() => orders.result.current.savePreset('Pending', [pending], 'AND'));

        expect(orders.result.current.presets).toHaveLength(1);
        expect(users.result.current.presets).toEqual([]);
        expect(otherConn.result.current.presets).toEqual([]);

        await run(() => users.result.current.savePreset('Pending', [pending], 'AND'));
        expect(users.result.current.presets).toHaveLength(1);
        expect(orders.result.current.presets).toHaveLength(1);
    });

    it('keeps changes another window saved in the meantime', async () => {
        const store = newStore();
        const {result} = renderPresets(store);
        const fromOtherWindow: FilterPreset = {
            id: 'remote',
            name: 'Remote',
            filters: [big],
            combinator: 'AND',
        };
        act(() => {
            store.set(KEY, {'conn-1': {[ORDERS]: [fromOtherWindow]}});
        });

        await run(() => result.current.savePreset('Local', [pending], 'AND'));

        expect(result.current.presets.map((p) => p.name)).toEqual(['Remote', 'Local']);
    });

    it('keeps both of two saves in flight at the same time', async () => {
        const backend = heldBackend();
        const store = newStore();
        store.attach(backend.client);
        await act(settle);
        const orders = renderPresets(store, 'orders');
        const customers = renderPresets(store, 'customers');

        let ordersSave!: Promise<FilterPresetError | null>;
        let customersSave!: Promise<FilterPresetError | null>;
        await act(async () => {
            ordersSave = orders.result.current.savePreset('Pending', [pending], 'AND');
            customersSave = customers.result.current.savePreset('Big', [big], 'AND');
            await settle();
        });

        // Both saves started and neither has finished: the first write is held.
        expect(backend.held).toHaveLength(1);
        await act(async () => {
            backend.release();
            await settle();
        });
        // The second write is sent only once the first landed, built on top of it.
        expect(backend.held).toHaveLength(1);
        await act(async () => {
            backend.release();
            await settle();
        });

        expect(await ordersSave).toBeNull();
        expect(await customersSave).toBeNull();
        expect(orders.result.current.presets.map((p) => p.name)).toEqual(['Pending']);
        expect(customers.result.current.presets.map((p) => p.name)).toEqual(['Big']);
        const stored = backend.data[KEY] as Record<string, Record<string, FilterPreset[]>>;
        expect(Object.keys(stored['conn-1']).sort()).toEqual(
            [filterPresetsScope('shop', 'public', 'customers'), ORDERS].sort(),
        );
    });

    it('runs the next change after one that failed', async () => {
        const store = newStore();
        const {result} = renderPresets(store);
        const commit = vi.spyOn(store, 'commit').mockRejectedValueOnce(new Error('disk full'));

        let failed!: Promise<FilterPresetError | null>;
        let next!: Promise<FilterPresetError | null>;
        await act(async () => {
            failed = result.current.savePreset('Pending', [pending], 'AND');
            next = result.current.savePreset('Big', [big], 'AND');
            await settle();
        });

        await expect(failed).rejects.toThrow('disk full');
        expect(await next).toBeNull();
        expect(commit).toHaveBeenCalledTimes(2);
        expect(result.current.presets.map((p) => p.name)).toEqual(['Big']);
    });

    it('ignores malformed stored values', () => {
        const store = newStore();
        store.set(KEY, {'conn-1': {[ORDERS]: [{id: 'bad'}, 'nope']}});
        const {result} = renderPresets(store);
        expect(result.current.presets).toEqual([]);
    });

    it('has no presets without a table', async () => {
        const store = newStore();
        const {result} = renderPresets(store, null);

        expect(result.current.available).toBe(false);
        expect(result.current.presets).toEqual([]);
        expect(await run(() => result.current.savePreset('Pending', [pending], 'AND'))).toBe(
            'notFound',
        );
        expect(store.get(KEY, null)).toBeNull();
    });
});
