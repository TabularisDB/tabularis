import {act, renderHook, waitFor} from '@testing-library/react';
import {describe, expect, it, vi} from 'vitest';
import type {TabularisClient} from '@/api/client';
import {useResultForeignKeys} from '@/hooks/useResultForeignKeys';
import type {ColumnSource} from '@/types/plugins';
import type {ForeignKey} from '@/types/schema';

const userFk: ForeignKey = {
    name: 'orders_user_fk',
    column_name: 'user_id',
    ref_table: 'users',
    ref_column: 'id',
};

const SOURCES: ColumnSource[] = [
    {schema: 'shop', table: 'orders', column: 'user_id', table_alias: 'o'},
    {schema: 'shop', table: 'users', column: 'name', table_alias: 'u'},
    {schema: 'other', table: 'audit', column: 'id'},
];
const SCOPE = ['shop'];

function makeClient(failFor?: string) {
    let failing = failFor;
    const handlers: Array<(payload: {connectionId: string}) => void> = [];
    const call = vi.fn(async (_command: string, params: {tableName: string}) => {
        if (params.tableName === failing) throw new Error('boom');
        return params.tableName === 'orders' ? [userFk] : [];
    });
    const subscribe = vi.fn(
        async (_event: string, handler: (p: {connectionId: string}) => void) => {
            handlers.push(handler);
            return () => {};
        },
    );
    return {
        call,
        client: {call, subscribe} as unknown as TabularisClient,
        /** The next reads succeed. */
        recover: () => {
            failing = undefined;
        },
        emitSchemaChanged: (connectionId: string) =>
            act(() => handlers.forEach((handler) => handler({connectionId}))),
    };
}

const render = (client: TabularisClient, enabled = true) =>
    renderHook(
        ({sources, enabled}) =>
            useResultForeignKeys({
                client,
                connectionId: 'conn',
                enabled,
                sources,
                contextSchemas: SCOPE,
                schema: 'shop',
            }),
        {initialProps: {sources: SOURCES, enabled}},
    );

describe('useResultForeignKeys', () => {
    it("reads each source table's foreign keys once, inside the query's schema", async () => {
        const {call, client} = makeClient();
        const {result} = render(client);
        await waitFor(() => expect(result.current.get('shop\u0000orders')).toEqual([userFk]));
        expect(result.current.get('shop\u0000users')).toEqual([]);
        expect(call).toHaveBeenCalledTimes(2);
        expect(call).toHaveBeenCalledWith('get_foreign_keys', {
            connectionId: 'conn',
            tableName: 'orders',
            schema: 'shop',
        });
    });

    it('leaves out a table it cannot read and reads it again for the next result', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        const {call, client, recover} = makeClient('orders');
        const {result, rerender} = render(client);
        await waitFor(() => expect(result.current.has('shop\u0000users')).toBe(true));
        expect(result.current.has('shop\u0000orders')).toBe(false);

        recover();
        rerender({sources: [...SOURCES], enabled: true});
        await waitFor(() => expect(result.current.get('shop\u0000orders')).toEqual([userFk]));
        expect(call).toHaveBeenCalledTimes(3);
    });

    it('reads the tables again after being idle, when a schema change went unheard', async () => {
        const {call, client} = makeClient();
        const {result, rerender} = render(client);
        await waitFor(() => expect(result.current.size).toBe(2));
        rerender({sources: SOURCES, enabled: false});
        expect(result.current.size).toBe(0);
        rerender({sources: SOURCES, enabled: true});
        await waitFor(() => expect(result.current.size).toBe(2));
        expect(call).toHaveBeenCalledTimes(4);
    });

    it('reads nothing while disabled', async () => {
        const {call, client} = makeClient();
        const {result} = render(client, false);
        await act(async () => {});
        expect(call).not.toHaveBeenCalled();
        expect(result.current.size).toBe(0);
    });

    it('keeps loaded tables across results and reads them again after a schema change', async () => {
        const {call, client, emitSchemaChanged} = makeClient();
        const {result, rerender} = render(client);
        await waitFor(() => expect(result.current.size).toBe(2));
        rerender({sources: [SOURCES[0]], enabled: true});
        await act(async () => {});
        expect(call).toHaveBeenCalledTimes(2);

        emitSchemaChanged('other-conn');
        await act(async () => {});
        expect(call).toHaveBeenCalledTimes(2);

        emitSchemaChanged('conn');
        await waitFor(() => expect(call).toHaveBeenCalledTimes(3));
        await waitFor(() => expect(result.current.get('shop\u0000orders')).toEqual([userFk]));
    });
});
