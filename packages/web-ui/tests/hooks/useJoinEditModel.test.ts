import {act, renderHook, waitFor} from '@testing-library/react';
import {describe, expect, it, vi} from 'vitest';
import type {TabularisClient} from '@/api/client';
import {useJoinEditModel} from '@/hooks/useJoinEditModel';
import type {QueryResult, TableColumn} from '@/types/editor';

const column = (name: string, is_pk = false): TableColumn => ({
    name,
    data_type: 'varchar',
    is_pk,
    is_nullable: true,
    is_auto_increment: false,
});

const STRUCTURES: Record<string, TableColumn[]> = {
    orders: [column('id', true), column('total')],
    customers: [column('id', true), column('name')],
};

const result = (): QueryResult => ({
    columns: ['id', 'total', 'id', 'name'],
    rows: [[1, '10', 7, 'Ann']],
    affected_rows: 0,
    column_sources: [
        {schema: 'shop', table: 'orders', column: 'id', table_alias: 'o'},
        {schema: 'shop', table: 'orders', column: 'total', table_alias: 'o'},
        {schema: 'shop', table: 'customers', column: 'id', table_alias: 'c'},
        {schema: 'shop', table: 'customers', column: 'name', table_alias: 'c'},
    ],
});

const SQL =
    'SELECT o.id, o.total, c.id, c.name FROM orders o JOIN customers c ON c.id = o.customer_id';
const NO_VIEWS = new Set<string>();
const SCOPE = ['shop'];

function makeClient(failFor?: string) {
    let failing = failFor;
    const handlers: Array<(payload: {connectionId: string}) => void> = [];
    const call = vi.fn(async (_command: string, params: {tableName: string}) => {
        if (params.tableName === failing) throw new Error('boom');
        return STRUCTURES[params.tableName];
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

describe('useJoinEditModel', () => {
    it('loads each source table once and resolves the editable columns', async () => {
        const {call, client} = makeClient();
        const res = result();
        const {result: hook} = renderHook(() =>
            useJoinEditModel({
                client,
                connectionId: 'c1',
                enabled: true,
                result: res,
                sql: SQL,
                viewNames: NO_VIEWS,
                contextSchemas: SCOPE,
                schema: 'shop',
            }),
        );

        expect(hook.current).toBeNull();
        await waitFor(() => expect(hook.current).not.toBeNull());

        expect(call).toHaveBeenCalledTimes(2);
        expect(call).toHaveBeenCalledWith('get_columns', {
            connectionId: 'c1',
            tableName: 'orders',
            schema: 'shop',
        });
        expect(hook.current!.columnStates.map((s) => s.editable)).toEqual([
            false,
            true,
            false,
            true,
        ]);
    });

    it('reads each table in the schema its origin names', async () => {
        const {call, client} = makeClient();
        const res = result();
        const {result: hook} = renderHook(() =>
            useJoinEditModel({
                client,
                connectionId: 'c1',
                enabled: true,
                result: res,
                sql: SQL,
                viewNames: NO_VIEWS,
                contextSchemas: SCOPE,
                // No tab schema: the connection's default database is `shop`.
                schema: undefined,
            }),
        );

        await waitFor(() => expect(hook.current).not.toBeNull());
        expect(call).toHaveBeenCalledWith('get_columns', {
            connectionId: 'c1',
            tableName: 'orders',
            schema: 'shop',
        });
        expect(call).toHaveBeenCalledWith('get_columns', {
            connectionId: 'c1',
            tableName: 'customers',
            schema: 'shop',
        });
    });

    it('does not use the tables of the previous scope while the new one loads', async () => {
        const {client} = makeClient();
        // A plugin that reports no schema: both scopes key the tables by name.
        const res: QueryResult = {
            ...result(),
            column_sources: result().column_sources!.map((source) => ({
                table: source!.table,
                column: source!.column,
                table_alias: source!.table_alias,
            })),
        };
        const pending = {
            call: vi.fn(() => new Promise(() => {})),
            subscribe: client.subscribe,
        } as unknown as TabularisClient;
        const {result: hook, rerender} = renderHook(
            ({scope, api}: {scope: string; api: TabularisClient}) =>
                useJoinEditModel({
                    client: api,
                    connectionId: 'c1',
                    enabled: true,
                    result: res,
                    sql: SQL,
                    viewNames: NO_VIEWS,
                    contextSchemas: [],
                    schema: scope,
                }),
            {initialProps: {scope: 'shop', api: client}},
        );
        await waitFor(() => expect(hook.current).not.toBeNull());

        rerender({scope: 'archive', api: pending});
        expect(hook.current).toBeNull();
    });

    it('does nothing while disabled', () => {
        const {call, client} = makeClient();
        const res = result();
        const {result: hook} = renderHook(() =>
            useJoinEditModel({
                client,
                connectionId: 'c1',
                enabled: false,
                result: res,
                sql: SQL,
                viewNames: NO_VIEWS,
                contextSchemas: SCOPE,
            }),
        );

        expect(hook.current).toBeNull();
        expect(call).not.toHaveBeenCalled();
    });

    it('does nothing for a result without origins (a plugin that does not report them)', () => {
        const {call, client} = makeClient();
        const res = {...result(), column_sources: undefined};
        const {result: hook} = renderHook(() =>
            useJoinEditModel({
                client,
                connectionId: 'c1',
                enabled: true,
                result: res,
                sql: SQL,
                viewNames: NO_VIEWS,
                contextSchemas: SCOPE,
            }),
        );

        expect(hook.current).toBeNull();
        expect(call).not.toHaveBeenCalled();
    });

    it('does not read the structure of views', async () => {
        const {call, client} = makeClient();
        const res = result();
        const views = new Set(['orders']);
        const {result: hook} = renderHook(() =>
            useJoinEditModel({
                client,
                connectionId: 'c1',
                enabled: true,
                result: res,
                sql: SQL,
                viewNames: views,
                contextSchemas: SCOPE,
            }),
        );

        await waitFor(() => expect(hook.current).not.toBeNull());

        expect(call).toHaveBeenCalledTimes(1);
        expect(hook.current!.columnStates[1].reason).toBe('view');
    });

    it('keeps a table read-only when its structure cannot be read', async () => {
        const {client} = makeClient('customers');
        const res = result();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const {result: hook} = renderHook(() =>
            useJoinEditModel({
                client,
                connectionId: 'c1',
                enabled: true,
                result: res,
                sql: SQL,
                viewNames: NO_VIEWS,
                contextSchemas: SCOPE,
            }),
        );

        await waitFor(() => expect(hook.current).not.toBeNull());

        expect(hook.current!.columnStates[1].editable).toBe(true);
        expect(hook.current!.columnStates[3].reason).toBe('metadata-unavailable');
        warn.mockRestore();
    });

    it('keeps the loaded tables when the result is copied with new pagination', async () => {
        const {call, client} = makeClient();
        const first = result();
        const {result: hook, rerender} = renderHook(
            ({res}: {res: QueryResult}) =>
                useJoinEditModel({
                    client,
                    connectionId: 'c1',
                    enabled: true,
                    result: res,
                    sql: SQL,
                    viewNames: NO_VIEWS,
                    contextSchemas: SCOPE,
                }),
            {initialProps: {res: first}},
        );
        await waitFor(() => expect(hook.current).not.toBeNull());

        rerender({res: {...first, truncated: true}});

        expect(hook.current).not.toBeNull();
        expect(call).toHaveBeenCalledTimes(2);
    });

    it('does not read the tables again for a new response of the same query', async () => {
        const {call, client} = makeClient();
        const {result: hook, rerender} = renderHook(
            ({res}: {res: QueryResult}) =>
                useJoinEditModel({
                    client,
                    connectionId: 'c1',
                    enabled: true,
                    result: res,
                    sql: SQL,
                    viewNames: NO_VIEWS,
                    contextSchemas: SCOPE,
                }),
            {initialProps: {res: result()}},
        );
        await waitFor(() => expect(hook.current).not.toBeNull());
        expect(call).toHaveBeenCalledTimes(2);

        // A page change or re-run: a new object with new origin arrays. The
        // lock icons must not disappear while it renders.
        rerender({res: result()});

        expect(hook.current).not.toBeNull();
        expect(hook.current!.columnStates[1].editable).toBe(true);
        expect(call).toHaveBeenCalledTimes(2);
    });

    it('reads only the table that is new to a following query', async () => {
        const {call, client} = makeClient();
        const {result: hook, rerender} = renderHook(
            ({res}: {res: QueryResult}) =>
                useJoinEditModel({
                    client,
                    connectionId: 'c1',
                    enabled: true,
                    result: res,
                    sql: SQL,
                    viewNames: NO_VIEWS,
                    contextSchemas: SCOPE,
                }),
            {
                initialProps: {
                    res: {
                        ...result(),
                        columns: ['id', 'total'],
                        column_sources: result().column_sources!.slice(0, 2),
                    } as QueryResult,
                },
            },
        );
        await waitFor(() => expect(hook.current).not.toBeNull());
        expect(call).toHaveBeenCalledTimes(1);

        rerender({res: result()});
        await waitFor(() => expect(call).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(hook.current!.columnStates[3].editable).toBe(true));
    });

    it('reads a table again on the next response after a failed read', async () => {
        const {call, client, recover} = makeClient('customers');
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const {result: hook, rerender} = renderHook(
            ({res}: {res: QueryResult}) =>
                useJoinEditModel({
                    client,
                    connectionId: 'c1',
                    enabled: true,
                    result: res,
                    sql: SQL,
                    viewNames: NO_VIEWS,
                    contextSchemas: SCOPE,
                }),
            {initialProps: {res: result()}},
        );
        await waitFor(() => expect(hook.current).not.toBeNull());
        expect(hook.current!.columnStates[3].reason).toBe('metadata-unavailable');
        // The same response is not retried in a loop.
        expect(call).toHaveBeenCalledTimes(2);

        recover();
        rerender({res: result()});

        await waitFor(() => expect(hook.current!.columnStates[3].editable).toBe(true));
        // Only the failed table was read again.
        expect(call).toHaveBeenCalledTimes(3);
        warn.mockRestore();
    });

    it('drops the structures when the connection reports a schema change', async () => {
        const {call, client, emitSchemaChanged} = makeClient();
        const res = result();
        const {result: hook} = renderHook(() =>
            useJoinEditModel({
                client,
                connectionId: 'c1',
                enabled: true,
                result: res,
                sql: SQL,
                viewNames: NO_VIEWS,
                contextSchemas: SCOPE,
            }),
        );
        await waitFor(() => expect(hook.current).not.toBeNull());
        expect(call).toHaveBeenCalledTimes(2);

        // Another connection's DDL changes nothing here.
        emitSchemaChanged('other');
        expect(hook.current).not.toBeNull();
        expect(call).toHaveBeenCalledTimes(2);

        emitSchemaChanged('c1');
        await waitFor(() => expect(call).toHaveBeenCalledTimes(4));
        await waitFor(() => expect(hook.current).not.toBeNull());
    });

    it('reads the structures again when editing resumes after a disabled interval', async () => {
        // While disabled (another tab is active) no schema-changed event is
        // heard, so what was read before could be stale on return.
        const {call, client} = makeClient();
        const res = result();
        const {result: hook, rerender} = renderHook(
            ({enabled}) =>
                useJoinEditModel({
                    client,
                    connectionId: 'c1',
                    enabled,
                    result: res,
                    sql: SQL,
                    viewNames: NO_VIEWS,
                    contextSchemas: SCOPE,
                }),
            {initialProps: {enabled: true}},
        );
        await waitFor(() => expect(hook.current).not.toBeNull());
        expect(call).toHaveBeenCalledTimes(2);

        rerender({enabled: false});
        expect(hook.current).toBeNull();
        rerender({enabled: true});

        await waitFor(() => expect(call).toHaveBeenCalledTimes(4));
        await waitFor(() => expect(hook.current).not.toBeNull());
    });
});
