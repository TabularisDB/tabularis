import {useCallback, useMemo, useSyncExternalStore} from 'react';
import {resultEntryIdPrefix} from '@/utils/multiResult';
import {getColumnSetKey} from '@/utils/hiddenColumns';

/** The integer columns shown as date/time, tied to the column list they were set in. */
interface DateTimeColumnsState {
    columnSetKey: string;
    indices: readonly number[];
}

const NO_DATE_TIME_COLUMNS: ReadonlySet<number> = new Set<number>();

// Module-level like useHiddenColumns, so the choice survives the grid
// remounting. Keyed by tab id or result entry id; not persisted, and closing
// a tab drops its states (forgetDateTimeColumns).
const states = new Map<string, DateTimeColumnsState>();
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

/** Forgets the date/time columns of closed tabs and their result entries. */
export function forgetDateTimeColumns(tabIds: readonly string[]) {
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

/** Forgets every date/time column. Exposed for tests. */
export function resetDateTimeColumns() {
    states.clear();
    notify();
}

/**
 * Integer columns of one result shown as date/time (#693), identified by
 * `key` (a tab or result entry id). They apply while the result has the same
 * columns, like useHiddenColumns. A null key shows none and ignores writes.
 */
export function useDateTimeColumns(key: string | null, columns: string[]) {
    const state = useSyncExternalStore(subscribe, () =>
        key === null ? undefined : states.get(key),
    );
    const dateTime = useMemo(
        () =>
            state && state.columnSetKey === getColumnSetKey(columns)
                ? new Set(state.indices.filter((i) => i >= 0 && i < columns.length))
                : NO_DATE_TIME_COLUMNS,
        [state, columns],
    );
    const setDateTime = useCallback(
        (next: ReadonlySet<number>) => {
            if (key === null) return;
            if (next.size === 0) states.delete(key);
            else states.set(key, {columnSetKey: getColumnSetKey(columns), indices: [...next]});
            notify();
        },
        [key, columns],
    );
    return {dateTime, setDateTime};
}
