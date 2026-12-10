import {useCallback, useMemo} from 'react';
import {useUiState} from '@/hooks/useUiState';
import {UI_STATE_KEYS, uiStateStore, type UiStateStore} from '@/utils/uiStateStore';
import {
    getTableLayout,
    isTableLayoutEmpty,
    sanitizeTableLayouts,
    setTableLayout,
    tableLayoutScope,
    updateTableLayout,
    type TableLayout,
} from '@/utils/tableLayout';

const NO_LAYOUTS: unknown = {};

interface UseTableLayoutOptions {
    enabled?: boolean;
    store?: UiStateStore;
}

export function useTableLayout(
    connectionId: string | null | undefined,
    database: string | null | undefined,
    schema: string | null | undefined,
    table: string | null | undefined,
    {enabled = true, store = uiStateStore}: UseTableLayoutOptions = {},
) {
    const [stored] = useUiState<unknown>(UI_STATE_KEYS.tableLayouts, NO_LAYOUTS, {store});
    const all = useMemo(() => sanitizeTableLayouts(stored), [stored]);
    const scope = table ? tableLayoutScope(database, schema, table) : null;
    const available = Boolean(connectionId && scope);

    const layout = useMemo(
        () => (enabled && connectionId && scope ? getTableLayout(all, connectionId, scope) : null),
        [all, connectionId, enabled, scope],
    );

    const hasLayout = !isTableLayoutEmpty(layout);

    const savePatch = useCallback(
        (patch: Partial<Omit<TableLayout, 'updatedAt'>>, options?: {debounceMs?: number}): void => {
            if (!enabled || !connectionId || !scope) return;
            const {key} = UI_STATE_KEYS.tableLayouts;
            const current = sanitizeTableLayouts(store.get<unknown>(key, NO_LAYOUTS));
            const next = updateTableLayout(current, connectionId, scope, patch);
            store.set(key, next, options);
        },
        [connectionId, enabled, scope, store],
    );

    const resetLayout = useCallback((): void => {
        if (!connectionId || !scope) return;
        const {key} = UI_STATE_KEYS.tableLayouts;
        const current = sanitizeTableLayouts(store.get<unknown>(key, NO_LAYOUTS));
        if (!getTableLayout(current, connectionId, scope)) return;
        store.set(key, setTableLayout(current, connectionId, scope, null));
    }, [connectionId, scope, store]);

    return {layout, hasLayout, available, savePatch, resetLayout};
}
