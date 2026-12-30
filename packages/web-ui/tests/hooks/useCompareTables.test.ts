import {useCallback, useState} from 'react';
import {act, renderHook, waitFor} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {useCompareTables} from '@/hooks/useCompareTables';
import {emptySide} from '@/utils/dataCompare';

const client = vi.hoisted(() => ({call: vi.fn()}));
vi.mock('@/hooks/useTabularisClient', () => ({useTabularisClient: () => client}));

function answer(schemas: string[], tables: string[]) {
    client.call.mockImplementation((command: string) =>
        Promise.resolve(command === 'get_schemas' ? schemas : tables.map((name) => ({name}))),
    );
}

const shown = {active: true, needsDatabase: false};

describe('useCompareTables', () => {
    beforeEach(() => {
        client.call.mockReset();
    });

    it('fills in the usual schema and the table of the same name', async () => {
        answer(['audit', 'public'], ['Customers', 'orders']);
        const onDefaults = vi.fn();
        const side = emptySide('b');
        renderHook(() => useCompareTables(side, shown, 'customers', onDefaults));
        await waitFor(() =>
            expect(onDefaults).toHaveBeenCalledWith({schema: 'public', table: 'Customers'}),
        );
        expect(client.call).toHaveBeenCalledWith('get_tables', {
            connectionId: 'b',
            schema: 'public',
        });
    });

    it('leaves what was chosen alone and does not ask twice', async () => {
        answer(['audit', 'public'], ['orders']);
        const onDefaults = vi.fn();
        const side = {...emptySide('b'), schema: 'audit', table: 'orders', database: 'shop'};
        const {result, rerender} = renderHook(
            ({table}) => useCompareTables({...side, table}, shown, 'customers', onDefaults),
            {initialProps: {table: 'orders'}},
        );
        await waitFor(() => expect(result.current.tables).toEqual(['orders']));
        rerender({table: ''});
        expect(onDefaults).not.toHaveBeenCalled();
        expect(client.call).toHaveBeenCalledTimes(2);
        expect(client.call).toHaveBeenCalledWith('get_tables', {
            connectionId: 'b',
            database: 'shop',
            schema: 'audit',
        });
    });

    it('works for a driver without schemas', async () => {
        answer([], ['orders']);
        const onDefaults = vi.fn();
        const side = {...emptySide('b'), table: 'orders'};
        const {result} = renderHook(() => useCompareTables(side, shown, '', onDefaults));
        await waitFor(() => expect(result.current.tables).toEqual(['orders']));
        expect(client.call).toHaveBeenCalledWith('get_tables', {connectionId: 'b'});
    });

    it('waits for the tab to be shown and reports a failed connection', async () => {
        client.call.mockRejectedValue(new Error('refused'));
        const side = emptySide('b');
        const onDefaults = vi.fn();
        const {result, rerender} = renderHook(
            ({active}) => useCompareTables(side, {...shown, active}, '', onDefaults),
            {initialProps: {active: false}},
        );
        expect(client.call).not.toHaveBeenCalled();
        rerender({active: true});
        expect(result.current.loading).toBe(true);
        await waitFor(() => expect(result.current.error).toBe('refused'));
        expect(result.current.loading).toBe(false);

        answer([], ['orders']);
        act(() => result.current.reload());
        await waitFor(() => expect(result.current.tables).toEqual(['orders']));
        expect(result.current.error).toBeNull();
    });

    it('keeps the schemas when only the tables cannot be listed', async () => {
        client.call.mockImplementation((command: string) =>
            command === 'get_schemas'
                ? Promise.resolve(['audit', 'public'])
                : Promise.reject(new Error('permission denied')),
        );
        const {result} = renderHook(() => {
            const [side, setSide] = useState(emptySide('b'));
            const change = useCallback(
                (next: Partial<typeof side>) => setSide((before) => ({...before, ...next})),
                [],
            );
            return {side, change, ...useCompareTables(side, shown, 'customers', change)};
        });
        await waitFor(() => expect(result.current.error).toBe('permission denied'));
        expect(result.current.side.schema).toBe('public');
        expect(result.current.schemas).toEqual(['audit', 'public']);
        expect(client.call).toHaveBeenCalledTimes(2);

        answer(['audit', 'public'], ['orders']);
        act(() => result.current.change({schema: 'audit'}));
        await waitFor(() => expect(result.current.tables).toEqual(['orders']));
        expect(result.current.error).toBeNull();
    });

    it('waits for the database where there are several', async () => {
        answer([], ['orders']);
        const onDefaults = vi.fn();
        const {result, rerender} = renderHook(
            ({database}) =>
                useCompareTables(
                    {...emptySide('b'), database},
                    {active: true, needsDatabase: true},
                    '',
                    onDefaults,
                ),
            {initialProps: {database: ''}},
        );
        expect(result.current.loading).toBe(false);
        expect(client.call).not.toHaveBeenCalled();
        rerender({database: 'shop'});
        await waitFor(() => expect(result.current.tables).toEqual(['orders']));
        expect(client.call).toHaveBeenCalledWith('get_tables', {
            connectionId: 'b',
            database: 'shop',
        });
    });
});
