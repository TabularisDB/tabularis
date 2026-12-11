export const TABULARIS_WINDOW_HEADER = 'x-tabularis-window-id';

export const WRITE_UNLOCK_MINUTES = [1, 5, 15] as const;
export type WriteUnlockMinutes = (typeof WRITE_UNLOCK_MINUTES)[number];

export interface WriteUnlockStatus {
    active: boolean;
    held_for_transaction: boolean;
    remaining_seconds: number;
}

const INACTIVE: WriteUnlockStatus = {
    active: false,
    held_for_transaction: false,
    remaining_seconds: 0,
};

type Snapshot = Record<string, WriteUnlockStatus>;

let snapshot: Snapshot = {};
const listeners = new Set<() => void>();
const epochs = new Map<string, number>();

export const WINDOW_ID_STORAGE_KEY = 'tabularis.window-id';
export const WINDOW_ID_LOCK_KEY = 'tabularis.window-id.lock';

const WINDOW_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;

function randomWindowId(): string {
    const random =
        globalThis.crypto?.randomUUID?.() ??
        `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
    return random.replace(/-/g, '').slice(0, 80);
}

export type WindowIdStorage = {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
};

/** Read sessionStorage without throwing when the browser denies access. */
export function sessionStorageOrNull(): WindowIdStorage | null {
    try {
        return typeof sessionStorage === 'undefined' ? null : sessionStorage;
    } catch {
        return null;
    }
}

function claimWindowId(storage: WindowIdStorage | null, id: string): void {
    try {
        storage?.setItem(WINDOW_ID_STORAGE_KEY, id);
        storage?.setItem(WINDOW_ID_LOCK_KEY, '1');
    } catch {
        // Private mode can reject storage. The id still identifies this page.
    }
}

type WindowIdRecoverySource = {
    wasDiscarded?: boolean;
    navigationType?: string;
};

function readWindowIdRecoverySource(): WindowIdRecoverySource {
    try {
        const entry = performance.getEntriesByType?.('navigation')?.[0] as
            PerformanceNavigationTiming | undefined;
        return {
            wasDiscarded:
                typeof document !== 'undefined' &&
                Boolean((document as Document & {wasDiscarded?: boolean}).wasDiscarded),
            navigationType: entry?.type,
        };
    } catch {
        return {};
    }
}

/** Chrome discard restore and a reload whose `pagehide` never ran. */
export function shouldRecoverLockedWindowId(
    source: WindowIdRecoverySource = readWindowIdRecoverySource(),
): boolean {
    return source.wasDiscarded === true || source.navigationType === 'reload';
}

/**
 * Reuse the id after a reload of this page. A duplicated tab copies
 * sessionStorage, including the lock, so it receives a new id unless this
 * load is a discarded-tab restore.
 */
export function windowIdFrom(
    storage: WindowIdStorage | null,
    options?: {recoverLocked?: boolean},
): string {
    try {
        const existing = storage?.getItem(WINDOW_ID_STORAGE_KEY);
        const locked = Boolean(storage?.getItem(WINDOW_ID_LOCK_KEY));
        if (existing && WINDOW_ID_PATTERN.test(existing) && (!locked || options?.recoverLocked)) {
            claimWindowId(storage, existing);
            return existing;
        }
    } catch {
        return randomWindowId();
    }
    const created = randomWindowId();
    claimWindowId(storage, created);
    return created;
}

type WindowIdEventTarget = {
    addEventListener(
        type: 'pagehide' | 'pageshow',
        listener: (event: {persisted: boolean}) => void,
    ): void;
};

/** Drop the lock on a real unload so the next load of this page can reuse the id. */
export function bindWindowIdLifecycle(
    storage: WindowIdStorage | null,
    target: WindowIdEventTarget | null,
    windowId: string,
): void {
    if (!storage || !target) return;
    target.addEventListener('pagehide', (event) => {
        if (event.persisted) return;
        try {
            storage.removeItem(WINDOW_ID_LOCK_KEY);
        } catch {
            // Storage can be denied after load.
        }
    });
    target.addEventListener('pageshow', (event) => {
        if (!event.persisted) return;
        claimWindowId(storage, windowId);
    });
}

/** One id per page session. The server pairs it with the web session. */
const windowIdStorage = sessionStorageOrNull();
export const tabularisWindowId = windowIdFrom(windowIdStorage, {
    recoverLocked: shouldRecoverLockedWindowId(),
});
bindWindowIdLifecycle(
    windowIdStorage,
    typeof window === 'undefined' ? null : window,
    tabularisWindowId,
);

export function subscribeWriteUnlock(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function writeUnlockSnapshot(): Snapshot {
    return snapshot;
}

export function writeUnlockStatus(connectionId: string): WriteUnlockStatus {
    return snapshot[connectionId] ?? INACTIVE;
}

export function isTemporaryWriteUnlocked(connectionId: string): boolean {
    return snapshot[connectionId]?.active === true;
}

export function writeUnlockEpoch(connectionId: string): number {
    return epochs.get(connectionId) ?? 0;
}

/** Call after a grant or lock so an older status poll cannot overwrite it. */
export function bumpWriteUnlockEpoch(connectionId: string): void {
    epochs.set(connectionId, writeUnlockEpoch(connectionId) + 1);
}

export function applyWriteUnlockStatus(connectionId: string, status: WriteUnlockStatus): void {
    const next = {...snapshot};
    if (status.active) next[connectionId] = status;
    else delete next[connectionId];
    snapshot = next;
    for (const listener of listeners) listener();
}

export function clearWriteUnlockForTest(): void {
    snapshot = {};
    epochs.clear();
    for (const listener of listeners) listener();
}

export function formatUnlockRemaining(seconds: number): string {
    const whole = Math.max(0, Math.floor(seconds));
    const minutes = Math.floor(whole / 60);
    const rest = whole % 60;
    return `${minutes}:${rest.toString().padStart(2, '0')}`;
}
