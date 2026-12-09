import {act, renderHook} from '@testing-library/react';
import {describe, expect, it} from 'vitest';
import {useTableLayout} from '@/hooks/useTableLayout';
import {UI_STATE_KEYS, UiStateStore} from '@/utils/uiStateStore';

describe('useTableLayout', () => {
    it('saves, restores, isolates by table scope, and resets layout', () => {
        const store = new UiStateStore([UI_STATE_KEYS.tableLayouts]);

        const {result: usersHook} = renderHook(() =>
            useTableLayout('conn-1', 'app', 'public', 'users', {store}),
        );
        const {result: ordersHook} = renderHook(() =>
            useTableLayout('conn-1', 'app', 'public', 'orders', {store}),
        );

        expect(usersHook.current.layout).toBeNull();
        expect(usersHook.current.hasLayout).toBe(false);

        act(() => {
            usersHook.current.savePatch({
                hiddenColumns: ['secret'],
                columnWidths: {id: 90},
                sortClause: 'id DESC',
            });
        });

        expect(usersHook.current.hasLayout).toBe(true);
        expect(usersHook.current.layout?.hiddenColumns).toEqual(['secret']);
        expect(usersHook.current.layout?.columnWidths).toEqual({id: 90});
        expect(usersHook.current.layout?.sortClause).toBe('id DESC');
        // Never leaks to another table on the same connection/database/schema.
        expect(ordersHook.current.layout).toBeNull();

        act(() => {
            ordersHook.current.savePatch({sortClause: 'total DESC'});
        });
        expect(ordersHook.current.layout?.sortClause).toBe('total DESC');

        act(() => {
            usersHook.current.resetLayout();
        });
        expect(usersHook.current.layout).toBeNull();
        expect(usersHook.current.hasLayout).toBe(false);
        // Resetting one table leaves other tables intact.
        expect(ordersHook.current.layout?.sortClause).toBe('total DESC');
    });

    it('ignores reads and writes when the global setting is disabled', () => {
        const store = new UiStateStore([UI_STATE_KEYS.tableLayouts]);

        const {result, rerender} = renderHook(
            ({enabled}: {enabled: boolean}) =>
                useTableLayout('conn-1', 'app', 'public', 'users', {enabled, store}),
            {initialProps: {enabled: true}},
        );

        act(() => {
            result.current.savePatch({sortClause: 'id ASC'});
        });
        expect(result.current.layout?.sortClause).toBe('id ASC');

        rerender({enabled: false});
        expect(result.current.layout).toBeNull();
        expect(result.current.hasLayout).toBe(false);

        act(() => {
            result.current.savePatch({sortClause: 'name DESC'});
        });

        // Re-enabling restores the previously saved layout; the disabled write was ignored.
        rerender({enabled: true});
        expect(result.current.layout?.sortClause).toBe('id ASC');
    });
});
