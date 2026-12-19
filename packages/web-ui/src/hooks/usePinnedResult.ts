import {useSyncExternalStore} from 'react';
import type {PinnedResult} from '@/utils/pinnedResult';

export interface PinnedResultState {
    pinned: PinnedResult;
    /** Whether the tab shows the pinned copy instead of its live result. */
    showing: boolean;
}

// Module-level so a pin survives the result panel remounting (switching tabs
// or leaving the editor page). One copy per tab id, in memory only: closing
// the tab or its connection drops it (forgetPinnedResults*).
const states = new Map<string, PinnedResultState>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

function notify() {
    listeners.forEach((listener) => listener());
}

/** Pins `pinned` for the tab, replacing any earlier copy, and shows it. */
export function pinResult(tabId: string, pinned: PinnedResult) {
    states.set(tabId, {pinned, showing: true});
    notify();
}

export function unpinResult(tabId: string) {
    if (states.delete(tabId)) notify();
}

/** Switches the tab between its pinned copy and its live result. */
export function showPinnedResult(tabId: string, showing: boolean) {
    const state = states.get(tabId);
    if (!state || state.showing === showing) return;
    states.set(tabId, {...state, showing});
    notify();
}

/** Whether the tab shows its pinned copy, for handlers outside React's render. */
export function isPinnedResultShown(tabId: string): boolean {
    return states.get(tabId)?.showing === true;
}

/** Forgets the pins of closed tabs. */
export function forgetPinnedResults(tabIds: readonly string[]) {
    let changed = false;
    for (const tabId of tabIds) changed = states.delete(tabId) || changed;
    if (changed) notify();
}

/** Forgets the pins taken on connections that are no longer open. */
export function forgetPinnedResultsOutside(openConnectionIds: readonly string[]) {
    let changed = false;
    for (const [tabId, state] of states) {
        if (!openConnectionIds.includes(state.pinned.connectionId)) {
            states.delete(tabId);
            changed = true;
        }
    }
    if (changed) notify();
}

/** Forgets every pin. Exposed for tests. */
export function resetPinnedResults() {
    states.clear();
    notify();
}

/** The tab's pin and whether it is shown, or null when nothing is pinned. */
export function usePinnedResult(tabId: string | null | undefined): PinnedResultState | null {
    return useSyncExternalStore(subscribe, () => (tabId ? (states.get(tabId) ?? null) : null));
}
