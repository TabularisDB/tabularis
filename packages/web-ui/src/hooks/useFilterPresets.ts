import {useCallback, useMemo} from 'react';
import {useUiState, useUiStateLoadStatus} from '@/hooks/useUiState';
import {UI_STATE_KEYS, uiStateStore, type UiStateStore} from '@/utils/uiStateStore';
import type {FilterCombinator, StructuredFilter} from '@/utils/filterBar';
import {
    canSaveFilterPreset,
    createFilterPreset,
    deleteFilterPreset,
    filterPresetsScope,
    fitsFilterPresetStorage,
    getTableFilterPresets,
    isFilterPresetLimitReached,
    renameFilterPreset,
    sanitizeFilterPresets,
    setTableFilterPresets,
    validateFilterPresetName,
    type FilterPreset,
    type FilterPresetError,
} from '@/utils/filterPresets';

const NO_PRESETS: unknown = {};
const EMPTY: FilterPreset[] = [];

// Every table's presets share one stored value, and each change writes all of it.
// Changes made through one store therefore run one at a time, and each reads the
// stored value only once the change before it was written, so none of them
// replaces another's result. Shared by every hook using the store, whatever the table.
const changeQueues = new WeakMap<UiStateStore, Promise<unknown>>();

function enqueueChange<T>(store: UiStateStore, step: () => Promise<T>): Promise<T> {
    const result = (changeQueues.get(store) ?? Promise.resolve()).then(step);
    // A failed change is reported to its caller; the next one still runs.
    changeQueues.set(
        store,
        result.catch(() => undefined),
    );
    return result;
}

/**
 * Saved filter presets of one table (#1708). Kept in the shared UI state, so they
 * survive restarts and apply in every window and browser session. Without a
 * connection or a table there are no presets.
 */
export function useFilterPresets(
    connectionId: string | null | undefined,
    database: string | null | undefined,
    schema: string | null | undefined,
    table: string | null | undefined,
    {store = uiStateStore}: {store?: UiStateStore} = {},
) {
    const [stored] = useUiState<unknown>(UI_STATE_KEYS.filterPresets, NO_PRESETS, {store});
    const loadStatus = useUiStateLoadStatus(store);
    const all = useMemo(() => sanitizeFilterPresets(stored), [stored]);
    const scope = table ? filterPresetsScope(database, schema, table) : null;

    const presets = connectionId && scope ? getTableFilterPresets(all, connectionId, scope) : EMPTY;

    /**
     * Applies `change` to this table's presets as currently stored (other windows'
     * edits included) and writes the result to the backend first, so a failed save
     * can be reported. Queued behind the store's earlier changes (see
     * `enqueueChange`). Nothing is written until the stored presets were loaded:
     * the write replaces every table's presets, so writing over a value this window
     * never read would drop them. Returns why nothing was written, or null once saved.
     */
    const update = useCallback(
        (
            change: (current: FilterPreset[]) => FilterPreset[] | FilterPresetError,
        ): Promise<FilterPresetError | null> => {
            if (!connectionId || !scope) return Promise.resolve('notFound');
            return enqueueChange(store, async () => {
                const status = store.getLoadStatus();
                if (status !== 'loaded') return status === 'failed' ? 'loadFailed' : 'loading';
                const {key} = UI_STATE_KEYS.filterPresets;
                const current = sanitizeFilterPresets(store.get<unknown>(key, NO_PRESETS));
                const next = change(getTableFilterPresets(current, connectionId, scope));
                if (typeof next === 'string') return next;
                const updated = setTableFilterPresets(current, connectionId, scope, next);
                if (!fitsFilterPresetStorage(updated)) return 'tooLarge';
                await store.commit(key, updated);
                return null;
            });
        },
        [connectionId, scope, store],
    );

    const savePreset = useCallback(
        (name: string, filters: readonly StructuredFilter[], combinator: FilterCombinator) =>
            update((current) => {
                if (!canSaveFilterPreset(filters)) return 'noFilters';
                if (isFilterPresetLimitReached(current)) return 'limit';
                const nameError = validateFilterPresetName(current, name);
                if (nameError) return nameError;
                return [...current, createFilterPreset(name, filters, combinator)];
            }),
        [update],
    );

    const renamePreset = useCallback(
        (id: string, name: string) =>
            update((current) => {
                if (!current.some((preset) => preset.id === id)) return 'notFound';
                const nameError = validateFilterPresetName(current, name, id);
                if (nameError) return nameError;
                return renameFilterPreset(current, id, name);
            }),
        [update],
    );

    const deletePreset = useCallback(
        (id: string) =>
            update((current) =>
                current.some((preset) => preset.id === id)
                    ? deleteFilterPreset(current, id)
                    : 'notFound',
            ),
        [update],
    );

    return {
        presets,
        savePreset,
        renamePreset,
        deletePreset,
        available: Boolean(connectionId && scope),
        /** Changes are refused until this is `loaded`. */
        loadStatus,
    };
}
