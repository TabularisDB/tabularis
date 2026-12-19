import {useCallback, useMemo, useSyncExternalStore} from 'react';
import {resultEntryIdPrefix} from '@/utils/multiResult';
import {
    resolveColumnOrder,
    toColumnOrderState,
    type ColumnOrder,
    type ColumnOrderState,
} from '@/utils/columnOrder';

// Module-level so the order survives the grid remounting (sorting, filtering,
// adding a row and switching editor tabs all remount it), like the hidden
// columns (useHiddenColumns). Keyed by tab id or result entry id; not
// persisted, and closing a tab drops its states (forgetColumnOrders).
const states = new Map<string, ColumnOrderState>();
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

/** Forgets the column order of closed tabs and their result entries. */
export function forgetColumnOrders(tabIds: readonly string[]) {
    if (tabIds.length === 0 || states.size === 0) return;
    const prefixes = tabIds.map(resultEntryIdPrefix);
    let changed = false;
    for (const key of states.keys()) {
        if (tabIds.includes(key) || prefixes.some((prefix) => key.startsWith(prefix))) {
            states.delete(key);
            changed = true;
        }
    }
    if (changed) notify();
}

/** Forgets every column order. Exposed for tests. */
export function resetColumnOrders() {
    states.clear();
    notify();
}

/**
 * The column order of one result (#1709), identified by `key` (a tab or result
 * entry id). It applies while the result has the same columns: refreshing,
 * paging or re-running the query keeps it, a result with other columns shows
 * them in result order. A null key never reorders anything and ignores writes.
 */
export function useColumnOrder(key: string | null, columns: string[]) {
    const state = useSyncExternalStore(subscribe, () =>
        key === null ? undefined : states.get(key),
    );
    const order = useMemo<ColumnOrder>(
        () => resolveColumnOrder(key === null ? null : state, columns),
        [key, state, columns],
    );
    const setOrder = useCallback(
        (next: ColumnOrder) => {
            if (key === null) return;
            const nextState = toColumnOrderState(columns, next);
            if (nextState === null) states.delete(key);
            else states.set(key, nextState);
            notify();
        },
        [key, columns],
    );
    return {order, setOrder};
}
