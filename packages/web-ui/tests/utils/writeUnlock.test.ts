import {afterEach, describe, expect, it} from 'vitest';
import {
    applyWriteUnlockStatus,
    bindWindowIdLifecycle,
    bumpWriteUnlockEpoch,
    clearWriteUnlockForTest,
    formatUnlockRemaining,
    isTemporaryWriteUnlocked,
    sessionStorageOrNull,
    shouldRecoverLockedWindowId,
    WINDOW_ID_LOCK_KEY,
    WINDOW_ID_STORAGE_KEY,
    tabularisWindowId,
    windowIdFrom,
    writeUnlockEpoch,
    writeUnlockSnapshot,
    writeUnlockStatus,
    type WindowIdStorage,
} from '@/utils/writeUnlock';

function memoryStorage(values: Map<string, string>): WindowIdStorage {
    return {
        getItem: (key) => values.get(key) ?? null,
        setItem: (key, value) => {
            values.set(key, value);
        },
        removeItem: (key) => {
            values.delete(key);
        },
    };
}

const active = {
    active: true,
    held_for_transaction: false,
    remaining_seconds: 125,
};

describe('temporary write unlock state', () => {
    afterEach(() => {
        clearWriteUnlockForTest();
    });

    it('keeps one window id and a stable snapshot', () => {
        expect(tabularisWindowId).toMatch(/^[A-Za-z0-9_-]{1,80}$/);
        const first = writeUnlockSnapshot();
        expect(writeUnlockSnapshot()).toBe(first);
        applyWriteUnlockStatus('connection', active);
        expect(writeUnlockSnapshot()).not.toBe(first);
        expect(writeUnlockSnapshot()).toBe(writeUnlockSnapshot());
    });

    it('tracks the server grant and formats the countdown', () => {
        expect(isTemporaryWriteUnlocked('connection')).toBe(false);
        expect(writeUnlockStatus('connection').active).toBe(false);
        applyWriteUnlockStatus('connection', active);
        expect(isTemporaryWriteUnlocked('connection')).toBe(true);
        expect(formatUnlockRemaining(125)).toBe('2:05');
        expect(formatUnlockRemaining(0)).toBe('0:00');
        applyWriteUnlockStatus('connection', {
            active: false,
            held_for_transaction: false,
            remaining_seconds: 0,
        });
        expect(isTemporaryWriteUnlocked('connection')).toBe(false);
    });

    it('keeps the window id across a reload of the same page session', () => {
        const values = new Map<string, string>();
        const storage = memoryStorage(values);
        const first = windowIdFrom(storage);
        expect(first).toMatch(/^[A-Za-z0-9_-]{1,80}$/);
        expect(values.get(WINDOW_ID_STORAGE_KEY)).toBe(first);
        expect(values.get(WINDOW_ID_LOCK_KEY)).toBe('1');
        values.delete(WINDOW_ID_LOCK_KEY);
        expect(windowIdFrom(storage)).toBe(first);
        expect(values.get(WINDOW_ID_LOCK_KEY)).toBe('1');
        values.set(WINDOW_ID_STORAGE_KEY, 'not a window id');
        values.delete(WINDOW_ID_LOCK_KEY);
        const replaced = windowIdFrom(storage);
        expect(replaced).not.toBe('not a window id');
        expect(replaced).toMatch(/^[A-Za-z0-9_-]{1,80}$/);
    });

    it('gives a duplicated tab its own window id', () => {
        const values = new Map<string, string>();
        const storage = memoryStorage(values);
        const first = windowIdFrom(storage);
        const duplicate = windowIdFrom(storage);
        expect(duplicate).not.toBe(first);
        expect(duplicate).toMatch(/^[A-Za-z0-9_-]{1,80}$/);
        expect(values.get(WINDOW_ID_STORAGE_KEY)).toBe(duplicate);
    });

    it('recovers the window id after a discarded-tab reload', () => {
        const values = new Map<string, string>();
        const storage = memoryStorage(values);
        const first = windowIdFrom(storage);
        expect(shouldRecoverLockedWindowId({navigationType: 'reload'})).toBe(true);
        expect(shouldRecoverLockedWindowId({wasDiscarded: true})).toBe(true);
        expect(shouldRecoverLockedWindowId({navigationType: 'navigate'})).toBe(false);
        expect(windowIdFrom(storage, {recoverLocked: true})).toBe(first);
    });

    it('clears the lock on unload so a reload can reuse the id', () => {
        const values = new Map<string, string>();
        const storage = memoryStorage(values);
        const listeners = new Map<string, Array<(event: {persisted: boolean}) => void>>();
        const target = {
            addEventListener(
                type: 'pagehide' | 'pageshow',
                listener: (event: {persisted: boolean}) => void,
            ) {
                const list = listeners.get(type) ?? [];
                list.push(listener);
                listeners.set(type, list);
            },
        };
        const id = windowIdFrom(storage);
        bindWindowIdLifecycle(storage, target, id);
        for (const listener of listeners.get('pagehide') ?? []) listener({persisted: true});
        expect(values.get(WINDOW_ID_LOCK_KEY)).toBe('1');
        for (const listener of listeners.get('pagehide') ?? []) listener({persisted: false});
        expect(values.has(WINDOW_ID_LOCK_KEY)).toBe(false);
        expect(windowIdFrom(storage)).toBe(id);
    });

    it('reclaims this document id after bfcache restoration', () => {
        const values = new Map<string, string>();
        const storage = memoryStorage(values);
        const listeners = new Map<string, Array<(event: {persisted: boolean}) => void>>();
        const target = {
            addEventListener(
                type: 'pagehide' | 'pageshow',
                listener: (event: {persisted: boolean}) => void,
            ) {
                const list = listeners.get(type) ?? [];
                list.push(listener);
                listeners.set(type, list);
            },
        };
        const id = windowIdFrom(storage);
        bindWindowIdLifecycle(storage, target, id);
        values.set(WINDOW_ID_STORAGE_KEY, 'other-document-id');
        values.set(WINDOW_ID_LOCK_KEY, '1');
        for (const listener of listeners.get('pageshow') ?? []) listener({persisted: false});
        expect(values.get(WINDOW_ID_STORAGE_KEY)).toBe('other-document-id');
        for (const listener of listeners.get('pageshow') ?? []) listener({persisted: true});
        expect(values.get(WINDOW_ID_STORAGE_KEY)).toBe(id);
        expect(values.get(WINDOW_ID_LOCK_KEY)).toBe('1');
    });

    it('creates an in-memory window id when storage is unavailable', () => {
        expect(windowIdFrom(null)).toMatch(/^[A-Za-z0-9_-]{1,80}$/);
        const storage: WindowIdStorage = {
            getItem: () => {
                throw new Error('denied');
            },
            setItem: () => {
                throw new Error('denied');
            },
            removeItem: () => {
                throw new Error('denied');
            },
        };
        expect(windowIdFrom(storage)).toMatch(/^[A-Za-z0-9_-]{1,80}$/);
    });

    it('returns null when the sessionStorage getter throws', () => {
        const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
        Object.defineProperty(globalThis, 'sessionStorage', {
            configurable: true,
            get() {
                throw new Error('denied');
            },
        });
        try {
            expect(sessionStorageOrNull()).toBeNull();
        } finally {
            if (original) {
                Object.defineProperty(globalThis, 'sessionStorage', original);
            } else {
                Object.defineProperty(globalThis, 'sessionStorage', {
                    configurable: true,
                    writable: true,
                    value: jsdom.window.sessionStorage,
                });
            }
        }
    });

    it('bumps the epoch when a grant or lock replaces a poll', () => {
        expect(writeUnlockEpoch('connection')).toBe(0);
        bumpWriteUnlockEpoch('connection');
        expect(writeUnlockEpoch('connection')).toBe(1);
        expect(tabularisWindowId.length).toBeGreaterThan(8);
    });
});
