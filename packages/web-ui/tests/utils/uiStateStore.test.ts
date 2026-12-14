import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {TabularisClient} from '@/api/client';
import {
    UI_STATE_CACHE_KEY,
    UI_STATE_KEYS,
    UI_STATE_UPDATE_ATTEMPTS,
    UiStateStore,
} from '@/utils/uiStateStore';
import {sharedUiStateBackend} from '../support/uiStateBackend';

const SIDEBAR = UI_STATE_KEYS.sidebarWidth.key;
const LAST_SEEN = UI_STATE_KEYS.lastSeenVersion.key;
const SUPPORT = UI_STATE_KEYS.supportPromptDismissed.key;

type ChangeHandler = (payload: {key: string; value: unknown}) => void;

function mockClient(remote: Record<string, unknown> | Error = {}) {
    let handler: ChangeHandler | undefined;
    const unsubscribe = vi.fn();
    const call = vi.fn(async (command: string) => {
        if (command === 'get_ui_state') {
            if (remote instanceof Error) throw remote;
            return remote;
        }
        return undefined;
    });
    const subscribe = vi.fn(async (_event: string, next: ChangeHandler) => {
        handler = next;
        return unsubscribe;
    });
    return {
        call,
        subscribe,
        unsubscribe,
        emit: (key: string, value: unknown) => handler?.({key, value}),
        client: {call, subscribe} as unknown as TabularisClient,
    };
}

async function settle() {
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

describe('UiStateStore', () => {
    beforeEach(() => {
        localStorage.clear();
        vi.spyOn(console, 'warn').mockImplementation(() => {});
    });
    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('loads every known key once and becomes ready', async () => {
        const store = new UiStateStore();
        const mock = mockClient({[SIDEBAR]: 320, [LAST_SEEN]: '1.0.0'});
        const listener = vi.fn();
        store.subscribe(listener);

        expect(store.isReady()).toBe(false);
        expect(store.getLoadStatus()).toBe('loading');
        store.attach(mock.client);
        await settle();

        expect(store.getLoadStatus()).toBe('loaded');
        expect(mock.call).toHaveBeenCalledTimes(1);
        expect(mock.call).toHaveBeenCalledWith('get_ui_state', {
            keys: Object.values(UI_STATE_KEYS).map(({key}) => key),
        });
        expect(store.isReady()).toBe(true);
        expect(store.get(SIDEBAR, 256)).toBe(320);
        expect(store.get(LAST_SEEN, null)).toBe('1.0.0');
        expect(store.get(SUPPORT, false)).toBe(false);
        expect(listener).toHaveBeenCalled();
    });

    it('writes values through the backend and deletes cleared ones', async () => {
        const store = new UiStateStore();
        const mock = mockClient();
        store.attach(mock.client);
        await settle();

        store.set(LAST_SEEN, '2.0.0');
        store.set(LAST_SEEN, null);
        await settle();

        expect(mock.call).toHaveBeenCalledWith('set_ui_state', {key: LAST_SEEN, value: '2.0.0'});
        expect(mock.call).toHaveBeenCalledWith('delete_ui_state', {key: LAST_SEEN});
        expect(store.get(LAST_SEEN, 'fallback')).toBe('fallback');
    });

    it('debounces rapid writes and flushes them on demand', async () => {
        vi.useFakeTimers();
        const store = new UiStateStore();
        const mock = mockClient();
        store.attach(mock.client);
        await settle();
        mock.call.mockClear();

        store.set(SIDEBAR, 300, {debounceMs: 200});
        store.set(SIDEBAR, 310, {debounceMs: 200});
        expect(store.get(SIDEBAR, 0)).toBe(310);
        expect(mock.call).not.toHaveBeenCalled();

        vi.advanceTimersByTime(200);
        expect(mock.call).toHaveBeenCalledTimes(1);
        expect(mock.call).toHaveBeenCalledWith('set_ui_state', {key: SIDEBAR, value: 310});

        store.set(SIDEBAR, 330, {debounceMs: 200});
        store.flush();
        expect(mock.call).toHaveBeenLastCalledWith('set_ui_state', {key: SIDEBAR, value: 330});
        vi.advanceTimersByTime(500);
        expect(mock.call).toHaveBeenCalledTimes(2);
    });

    it('follows changes from other windows but keeps a pending local write', async () => {
        vi.useFakeTimers();
        const store = new UiStateStore();
        const mock = mockClient();
        store.attach(mock.client);
        await settle();

        mock.emit(LAST_SEEN, '3.0.0');
        expect(store.get(LAST_SEEN, null)).toBe('3.0.0');
        mock.emit(LAST_SEEN, null);
        expect(store.get(LAST_SEEN, null)).toBeNull();

        store.set(SIDEBAR, 400, {debounceMs: 200});
        mock.emit(SIDEBAR, 250);
        expect(store.get(SIDEBAR, 0)).toBe(400);
    });

    it('migrates values older versions kept in localStorage', async () => {
        localStorage.setItem(SIDEBAR, '300');
        localStorage.setItem(SUPPORT, 'true');
        localStorage.setItem(LAST_SEEN, '0.9.0');
        const store = new UiStateStore();
        const mock = mockClient({[LAST_SEEN]: '1.2.0'});
        store.attach(mock.client);
        await settle();

        expect(mock.call).toHaveBeenCalledWith('set_ui_state', {key: SIDEBAR, value: 300});
        expect(mock.call).toHaveBeenCalledWith('set_ui_state', {key: SUPPORT, value: true});
        // The backend value wins over the one this host had.
        expect(mock.call).not.toHaveBeenCalledWith('set_ui_state', {
            key: LAST_SEEN,
            value: '0.9.0',
        });
        expect(store.get(LAST_SEEN, null)).toBe('1.2.0');
        expect(store.get(SUPPORT, false)).toBe(true);
        for (const key of [SIDEBAR, SUPPORT, LAST_SEEN]) {
            expect(localStorage.getItem(key)).toBeNull();
        }
    });

    it('ignores legacy values it cannot parse', async () => {
        localStorage.setItem(SUPPORT, 'false');
        const store = new UiStateStore();
        const mock = mockClient();
        store.attach(mock.client);
        await settle();

        expect(mock.call).not.toHaveBeenCalledWith('set_ui_state', expect.anything());
        expect(store.get(SUPPORT, false)).toBe(false);
    });

    it('keeps the legacy value when migrating it fails', async () => {
        localStorage.setItem(SUPPORT, 'true');
        const store = new UiStateStore();
        const mock = mockClient();
        mock.call.mockImplementation(async (command: string) => {
            if (command === 'get_ui_state') return {};
            throw new Error('disk full');
        });
        store.attach(mock.client);
        await settle();

        expect(store.get(SUPPORT, false)).toBe(true);
        expect(localStorage.getItem(SUPPORT)).toBe('true');
    });

    it('falls back to local values when the backend cannot be read', async () => {
        localStorage.setItem(SIDEBAR, '300');
        const store = new UiStateStore();
        const mock = mockClient(new Error('offline'));
        store.attach(mock.client);
        await settle();

        expect(store.isReady()).toBe(true);
        // Ready, but not loaded: callers that replace a whole value can tell.
        expect(store.getLoadStatus()).toBe('failed');
        expect(store.get(SIDEBAR, 256)).toBe(300);
        expect(localStorage.getItem(SIDEBAR)).toBe('300');
    });

    it('does not let a slow load overwrite a local change', async () => {
        let resolve: (value: Record<string, unknown>) => void = () => {};
        const store = new UiStateStore();
        const mock = mockClient();
        mock.call.mockImplementation((command: string) =>
            command === 'get_ui_state'
                ? new Promise((next) => {
                      resolve = next;
                  })
                : Promise.resolve(undefined),
        );
        store.attach(mock.client);
        store.set(SIDEBAR, 450);
        resolve({[SIDEBAR]: 200});
        await settle();

        expect(store.get(SIDEBAR, 0)).toBe(450);
    });

    it('keeps layout values in a first-paint cache only', async () => {
        const store = new UiStateStore();
        store.attach(mockClient().client);
        await settle();
        store.set(SIDEBAR, 333);
        store.set(LAST_SEEN, '1.0.0');

        expect(JSON.parse(localStorage.getItem(UI_STATE_CACHE_KEY) ?? '{}')).toEqual({
            [SIDEBAR]: 333,
        });
        const next = new UiStateStore();
        expect(next.get(SIDEBAR, 256)).toBe(333);
        expect(next.get(LAST_SEEN, null)).toBeNull();
    });

    it('commits before notifying and rejects without changing the value', async () => {
        const store = new UiStateStore();
        const mock = mockClient();
        store.attach(mock.client);
        await settle();
        const listener = vi.fn();
        store.subscribe(listener);

        mock.call.mockRejectedValueOnce(new Error('denied'));
        await expect(store.commit(SUPPORT, true)).rejects.toThrow('denied');
        expect(store.get(SUPPORT, false)).toBe(false);
        expect(listener).not.toHaveBeenCalled();

        await store.commit(SUPPORT, true);
        expect(store.get(SUPPORT, false)).toBe(true);
        expect(listener).toHaveBeenCalledOnce();
    });

    it('stops following changes and flushes writes when detached', async () => {
        vi.useFakeTimers();
        const store = new UiStateStore();
        const mock = mockClient();
        const detach = store.attach(mock.client);
        await settle();

        store.set(SIDEBAR, 290, {debounceMs: 200});
        detach();

        expect(mock.unsubscribe).toHaveBeenCalledOnce();
        expect(mock.call).toHaveBeenCalledWith('set_ui_state', {key: SIDEBAR, value: 290});
    });
});

describe('UiStateStore.update', () => {
    const KEY = UI_STATE_KEYS.filterPresets.key;

    async function connected(backend: ReturnType<typeof sharedUiStateBackend>) {
        const store = new UiStateStore([UI_STATE_KEYS.filterPresets]);
        store.attach(backend.client());
        await settle();
        return store;
    }

    it('builds on the stored value, writes it conditionally and applies it in memory', async () => {
        const backend = sharedUiStateBackend();
        backend.data[KEY] = {a: 1};
        const store = await connected(backend);
        // The in-memory copy is stale; the update must not build on it.
        store.set(KEY, {stale: true});
        backend.data[KEY] = {a: 1};

        const change = vi.fn((current: unknown) => ({...(current as object), b: 2}));
        await expect(store.update(KEY, change)).resolves.toBe('applied');

        expect(change).toHaveBeenCalledWith({a: 1});
        expect(backend.data[KEY]).toEqual({a: 1, b: 2});
        expect(store.get(KEY, null)).toEqual({a: 1, b: 2});
    });

    it('reapplies the change on the value another writer stored', async () => {
        const backend = sharedUiStateBackend({holdWrites: true});
        const store = await connected(backend);
        const other = await connected(backend);

        const mine = store.update(KEY, (current) => ({...(current as object), mine: 1}));
        const theirs = other.update(KEY, (current) => ({...(current as object), theirs: 1}));
        await settle();
        expect(backend.heldWrites).toHaveLength(2);
        backend.release(); // mine lands
        backend.release(); // theirs conflicts and is redone on top of mine
        await settle();
        backend.release();

        await expect(mine).resolves.toBe('applied');
        await expect(theirs).resolves.toBe('applied');
        expect(backend.data[KEY]).toEqual({mine: 1, theirs: 1});
        expect(backend.outcomes.map((o) => o.applied)).toEqual([true, false, true]);
    });

    it('gives up after three conflicts and shows the latest value', async () => {
        const backend = sharedUiStateBackend();
        const store = await connected(backend);
        let attempt = 0;
        const result = store.update(KEY, (current) => {
            // Another writer gets in before every attempt.
            backend.data[KEY] = {other: ++attempt};
            return {...(current as object), mine: 1};
        });

        await expect(result).resolves.toBe('conflict');
        expect(attempt).toBe(UI_STATE_UPDATE_ATTEMPTS);
        expect(backend.data[KEY]).toEqual({other: 3});
        expect(store.get(KEY, null)).toEqual({other: 3});
    });

    it('writes nothing when the change returns undefined', async () => {
        const backend = sharedUiStateBackend();
        const store = await connected(backend);
        await expect(store.update(KEY, () => undefined)).resolves.toBe('unchanged');
        expect(backend.outcomes).toEqual([]);
    });

    it('rejects without a backend', async () => {
        const store = new UiStateStore([UI_STATE_KEYS.filterPresets]);
        await expect(store.update(KEY, () => ({}))).rejects.toThrow('not connected');
    });

    it('keeps a late notification of an older value from replacing the update', async () => {
        const backend = sharedUiStateBackend({holdEvents: true});
        const store = await connected(backend);
        const other = await connected(backend);

        await other.update(KEY, () => ({theirs: 1}));
        await store.update(KEY, (current) => ({...(current as object), mine: 1}));
        expect(store.get(KEY, null)).toEqual({theirs: 1, mine: 1});

        // The other window's notification arrives after this window's write.
        backend.deliverEvents();
        await settle();

        expect(store.get(KEY, null)).toEqual({theirs: 1, mine: 1});
        expect(other.get(KEY, null)).toEqual({theirs: 1, mine: 1});
    });

    it('keeps the update when the older notification arrives after its own', async () => {
        const backend = sharedUiStateBackend({holdEvents: true});
        const store = await connected(backend);
        const other = await connected(backend);

        await other.update(KEY, () => ({theirs: 1}));
        await store.update(KEY, (current) => ({...(current as object), mine: 1}));
        backend.deliverEvents([1, 0]);
        await settle();

        expect(store.get(KEY, null)).toEqual({theirs: 1, mine: 1});
    });

    it('still follows newer writes after its own notification', async () => {
        const backend = sharedUiStateBackend();
        const store = await connected(backend);
        await store.update(KEY, () => ({a: 1}));
        await store.update(KEY, () => ({a: 2}));
        await settle();

        // Back to a value an update built on: a genuine newer write, not a late one.
        backend.client().call('set_ui_state', {key: KEY, value: {a: 1}});
        await settle();
        expect(store.get(KEY, null)).toEqual({a: 1});
    });

    describe('reconciles notifications with a fresh read', () => {
        it('shows a newer write whose notification came before an older write result', async () => {
            const backend = sharedUiStateBackend({holdWrites: true});
            const store = await connected(backend);

            const mine = store.update(KEY, () => ({mine: 1}));
            await vi.waitFor(() => expect(backend.heldWrites).toHaveLength(1));
            // Mine lands and is announced, then another window writes on top and
            // its notification arrives before this window sees its own result.
            backend.releaseThen(() => {
                backend.data[KEY] = {theirs: 2};
                backend.announce(KEY, {theirs: 2});
            });

            await expect(mine).resolves.toBe('applied');
            await settle();
            expect(store.get(KEY, null)).toEqual({theirs: 2});
        });

        it('shows the newest read when an older overlapping read answers first', async () => {
            const backend = sharedUiStateBackend();
            const store = await connected(backend);
            await store.update(KEY, () => ({preset: 1}));
            await settle();

            backend.holdReads(true);
            // Another window deletes the preset. Two notifications each send the
            // store back to the backend, the first one before the delete landed.
            backend.announce(KEY, null);
            await settle();
            delete backend.data[KEY];
            backend.announce(KEY, null);
            await settle();

            // Answer every read, oldest first, including any the store starts later.
            for (let i = 0; i < 10 && backend.heldReads.length > 0; i += 1) {
                backend.releaseRead();
                await settle();
            }
            expect(store.get(KEY, null)).toBeNull();
        });

        it('shows the latest value when notifications arrive out of commit order', async () => {
            const backend = sharedUiStateBackend({holdEvents: true});
            const observer = await connected(backend);
            const writer = await connected(backend);

            await writer.update(KEY, () => ({v: 1}));
            await writer.update(KEY, () => ({v: 2}));
            backend.deliverEvents([1, 0]);
            await settle();

            expect(observer.get(KEY, null)).toEqual({v: 2});
        });

        it('keeps applying notifications directly for keys without the flag', async () => {
            const store = new UiStateStore();
            const mock = mockClient();
            store.attach(mock.client);
            await settle();
            const reads = mock.call.mock.calls.length;

            mock.emit(LAST_SEEN, '9.9.9');
            expect(store.get(LAST_SEEN, null)).toBe('9.9.9');
            expect(mock.call.mock.calls.length).toBe(reads);
        });
    });
});
