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
// Across windows and processes, `UiStateStore.update` keeps changes from replacing
// each other (a conditional write, redone on conflict). Within one store, changes
// also run one at a time, so they do not spend those retries on each other.
// Shared by every hook using the store, whatever the table.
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
    const loadStatus = useUiStateLoadStatus(store, UI_STATE_KEYS.filterPresets.key);
    const all = useMemo(() => sanitizeFilterPresets(stored), [stored]);
    const scope = table ? filterPresetsScope(database, schema, table) : null;

    const presets = connectionId && scope ? getTableFilterPresets(all, connectionId, scope) : EMPTY;

    /**
     * Applies `change` to this table's presets as the backend stores them (not the
     * in-memory copy, which a late notification can leave behind) and writes the
     * result only if nobody changed them meanwhile; otherwise `change` runs again on
     * the newer presets (see `UiStateStore.update`). Queued behind the store's
     * earlier changes (see `enqueueChange`). Nothing is written until the stored
     * presets were loaded once, so the menu never offers changes to presets it has
     * not shown. Returns why nothing was written (`conflict` when other windows kept
     * changing the presets), or null once saved.
     */
    const update = useCallback(
        (
            change: (current: FilterPreset[]) => FilterPreset[] | FilterPresetError,
        ): Promise<FilterPresetError | null> => {
            if (!connectionId || !scope) return Promise.resolve('notFound');
            return enqueueChange(store, async () => {
                const status = store.getLoadStatus(UI_STATE_KEYS.filterPresets.key);
                if (status !== 'loaded') return status === 'failed' ? 'loadFailed' : 'loading';
                // Why the last attempt wrote nothing; each attempt starts afresh.
                const refused: {error: FilterPresetError | null} = {error: null};
                const result = await store.update(UI_STATE_KEYS.filterPresets.key, (stored) => {
                    refused.error = null;
                    const current = sanitizeFilterPresets(stored ?? NO_PRESETS);
                    const next = change(getTableFilterPresets(current, connectionId, scope));
                    if (typeof next === 'string') {
                        refused.error = next;
                        return undefined;
                    }
                    const updated = setTableFilterPresets(current, connectionId, scope, next);
                    if (!fitsFilterPresetStorage(updated)) {
                        refused.error = 'tooLarge';
                        return undefined;
                    }
                    return updated;
                });
                if (refused.error) return refused.error;
                return result === 'conflict' ? 'conflict' : null;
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
