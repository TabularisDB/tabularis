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

function windowId(): string {
    const random =
        globalThis.crypto?.randomUUID?.() ??
        `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
    return random.replace(/-/g, '').slice(0, 80);
}

/** One id per page load. The server pairs it with the web session. */
export const tabularisWindowId = windowId();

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
