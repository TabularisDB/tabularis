import {act, renderHook} from '@testing-library/react';
import {describe, expect, it, vi} from 'vitest';
import {useFilterPresets} from '@/hooks/useFilterPresets';
import {UI_STATE_KEYS, UiStateStore} from '@/utils/uiStateStore';
import {
    MAX_FILTER_PRESETS_PER_TABLE,
    filterPresetsScope,
    type FilterPreset,
    type FilterPresetError,
} from '@/utils/filterPresets';
import type {StructuredFilter} from '@/utils/filterBar';
import {sharedUiStateBackend} from '../support/uiStateBackend';

const KEY = UI_STATE_KEYS.filterPresets.key;
const ORDERS = filterPresetsScope('shop', 'public', 'orders');
const CUSTOMERS = filterPresetsScope('shop', 'public', 'customers');

const pending: StructuredFilter = {id: 'f1', column: 'status', operator: '=', value: 'pending'};
const big: StructuredFilter = {id: 'f2', column: 'amount', operator: '>', value: '1000'};

const bareStore = () => new UiStateStore([UI_STATE_KEYS.filterPresets]);

const renderPresets = (store: UiStateStore, table: string | null = 'orders', conn = 'conn-1') =>
    renderHook(() => useFilterPresets(conn, 'shop', 'public', table, {store}));

async function settle() {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

/** A store whose initial load succeeded, on its own or a shared backend. */
async function newStore(backend = sharedUiStateBackend()) {
    const store = bareStore();
    store.attach(backend.client());
    await act(settle);
    return store;
}

const storedPresets = (backend: ReturnType<typeof sharedUiStateBackend>, scope = ORDERS) =>
    (backend.data[KEY] as Record<string, Record<string, FilterPreset[]>>)['conn-1'][scope].map(
        (preset) => preset.name,
    );

async function run(action: () => Promise<FilterPresetError | null>) {
    let result: FilterPresetError | null = null;
    await act(async () => {
        result = await action();
    });
    return result;
}

describe('useFilterPresets', () => {
    it('saves presets with disabled conditions and the combinator', async () => {
        const store = await newStore();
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
        const store = await newStore();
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
        const store = await newStore();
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
        const store = await newStore();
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
        const store = await newStore();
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
        const store = await newStore();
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
        const store = await newStore();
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
        const backend = sharedUiStateBackend({holdWrites: true});
        const store = await newStore(backend);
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
        expect(backend.heldWrites).toHaveLength(1);
        await act(async () => {
            backend.release();
            await settle();
        });
        // The second write is sent only once the first landed, built on top of it.
        expect(backend.heldWrites).toHaveLength(1);
        await act(async () => {
            backend.release();
            await settle();
        });

        expect(await ordersSave).toBeNull();
        expect(await customersSave).toBeNull();
        expect(orders.result.current.presets.map((p) => p.name)).toEqual(['Pending']);
        expect(customers.result.current.presets.map((p) => p.name)).toEqual(['Big']);
        expect(storedPresets(backend)).toEqual(['Pending']);
        expect(storedPresets(backend, CUSTOMERS)).toEqual(['Big']);
        // Queued in the window, so neither write had to be redone.
        expect(backend.outcomes.every((outcome) => outcome.applied)).toBe(true);
    });

    // Two windows (independent stores) on one backend, both writes in flight at once.
    it.each([
        ['different tables', 'customers', CUSTOMERS],
        ['the same table', 'orders', ORDERS],
    ])(
        'keeps both acknowledged saves from two windows on %s',
        async (_case, otherTable, otherScope) => {
            const backend = sharedUiStateBackend({holdWrites: true});
            const first = await newStore(backend);
            const second = await newStore(backend);
            const inFirst = renderPresets(first, 'orders');
            const inSecond = renderPresets(second, otherTable);

            let firstSave!: Promise<FilterPresetError | null>;
            let secondSave!: Promise<FilterPresetError | null>;
            await act(async () => {
                firstSave = inFirst.result.current.savePreset('Pending', [pending], 'AND');
                secondSave = inSecond.result.current.savePreset('Big', [big], 'AND');
                await settle();
            });
            // Both read the same stored value and both writes are in flight.
            expect(backend.heldWrites).toHaveLength(2);

            await act(async () => {
                backend.release(); // the first lands
                backend.release(); // the second conflicts and is redone on top
                await settle();
                backend.release();
                await settle();
            });

            expect(await firstSave).toBeNull();
            expect(await secondSave).toBeNull();
            expect(backend.outcomes.map((outcome) => outcome.applied)).toEqual([true, false, true]);
            const expected =
                otherScope === ORDERS
                    ? [[ORDERS, ['Pending', 'Big']]]
                    : [
                          [ORDERS, ['Pending']],
                          [CUSTOMERS, ['Big']],
                      ];
            for (const [scope, names] of expected) {
                expect(storedPresets(backend, scope as string)).toEqual(names);
            }
            // Both windows show both saves.
            expect(inFirst.result.current.presets.map((p) => p.name)).toEqual(
                otherScope === ORDERS ? ['Pending', 'Big'] : ['Pending'],
            );
            expect(inSecond.result.current.presets.map((p) => p.name)).toEqual(
                otherScope === ORDERS ? ['Pending', 'Big'] : ['Big'],
            );
        },
    );

    it('keeps the stored presets when a late notification carries an older value', async () => {
        const backend = sharedUiStateBackend();
        const store = await newStore(backend);
        const {result} = renderPresets(store);
        await run(() => result.current.savePreset('Pending', [pending], 'AND'));

        // A notification for a value older than the save arrives late: the store
        // reads the key again instead of showing it.
        act(() => backend.announce(KEY, {}));
        await act(settle);
        expect(result.current.presets.map((p) => p.name)).toEqual(['Pending']);

        expect(await run(() => result.current.savePreset('Big', [big], 'AND'))).toBeNull();
        expect(storedPresets(backend)).toEqual(['Pending', 'Big']);
        expect(result.current.presets.map((p) => p.name)).toEqual(['Pending', 'Big']);
    });

    it('reports a conflict when other windows keep changing the presets', async () => {
        const backend = sharedUiStateBackend();
        const store = await newStore(backend);
        const {result} = renderPresets(store);
        const update = store.update.bind(store);
        vi.spyOn(store, 'update').mockImplementation((key, change) =>
            update(key, (current) => {
                // Another window writes before every attempt lands.
                backend.data[KEY] = {other: Math.random()};
                return change(current);
            }),
        );

        expect(await run(() => result.current.savePreset('Pending', [pending], 'AND'))).toBe(
            'conflict',
        );
        expect(backend.outcomes.map((outcome) => outcome.applied)).toEqual([false, false, false]);
    });

    it('runs the next change after one that failed', async () => {
        const store = await newStore();
        const {result} = renderPresets(store);
        const update = vi.spyOn(store, 'update').mockRejectedValueOnce(new Error('disk full'));

        let failed!: Promise<FilterPresetError | null>;
        let next!: Promise<FilterPresetError | null>;
        await act(async () => {
            failed = result.current.savePreset('Pending', [pending], 'AND');
            next = result.current.savePreset('Big', [big], 'AND');
            await settle();
        });

        await expect(failed).rejects.toThrow('disk full');
        expect(await next).toBeNull();
        expect(update).toHaveBeenCalledTimes(2);
        expect(result.current.presets.map((p) => p.name)).toEqual(['Big']);
    });

    it('ignores malformed stored values', async () => {
        const store = await newStore();
        store.set(KEY, {'conn-1': {[ORDERS]: [{id: 'bad'}, 'nope']}});
        const {result} = renderPresets(store);
        expect(result.current.presets).toEqual([]);
    });

    it('refuses changes until the stored presets were loaded', async () => {
        const store = bareStore();
        const {result} = renderPresets(store);

        expect(result.current.loadStatus).toBe('loading');
        expect(await run(() => result.current.savePreset('Pending', [pending], 'AND'))).toBe(
            'loading',
        );
        expect(store.get(KEY, null)).toBeNull();

        store.attach(sharedUiStateBackend().client());
        await act(settle);
        expect(result.current.loadStatus).toBe('loaded');
        expect(await run(() => result.current.savePreset('Pending', [pending], 'AND'))).toBeNull();
    });

    it('refuses changes after the stored presets failed to load', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const backend = sharedUiStateBackend({failReads: true});
        const client = backend.client();
        const store = bareStore();
        store.attach(client);
        await act(settle);
        const {result} = renderPresets(store);

        // The store is ready (it fell back to local values), but did not load.
        expect(store.isReady()).toBe(true);
        expect(result.current.loadStatus).toBe('failed');
        expect(await run(() => result.current.savePreset('Pending', [pending], 'AND'))).toBe(
            'loadFailed',
        );
        expect(client.call).not.toHaveBeenCalledWith('set_ui_state', expect.anything());
        vi.restoreAllMocks();
    });

    it('enables changes after the presets alone recover from a failed load', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const backend = sharedUiStateBackend();
        const client = backend.client();
        client.call.mockRejectedValueOnce(new Error('offline'));
        const store = new UiStateStore();
        store.attach(client);
        await act(settle);
        const {result} = renderPresets(store);
        expect(result.current.loadStatus).toBe('failed');
        expect(warn).toHaveBeenCalled();
        warn.mockRestore();

        await act(async () => {
            backend.announce(KEY, null);
            await settle();
        });
        expect(result.current.loadStatus).toBe('loaded');
        expect(store.getLoadStatus()).toBe('failed');
        expect(await run(() => result.current.savePreset('Pending', [pending], 'AND'))).toBeNull();
        expect(storedPresets(backend)).toEqual(['Pending']);
    });

    it('has no presets without a table', async () => {
        const store = await newStore();
        const {result} = renderPresets(store, null);

        expect(result.current.available).toBe(false);
        expect(result.current.presets).toEqual([]);
        expect(await run(() => result.current.savePreset('Pending', [pending], 'AND'))).toBe(
            'notFound',
        );
        expect(store.get(KEY, null)).toBeNull();
    });
});
