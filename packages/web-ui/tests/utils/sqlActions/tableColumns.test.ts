import {describe, expect, it, vi} from 'vitest';
import type {RelationResolver} from '@/utils/sqlDiagnostics';
import {loadTableColumns, tableColumnsKey} from '@/utils/sqlActions/tableColumns';

describe('tableColumns', () => {
    describe('tableColumnsKey', () => {
        it('prefixes the schema when there is one', () => {
            expect(tableColumnsKey({name: 'users'})).toBe('users');
            expect(tableColumnsKey({name: 'users', schema: 'public'})).toBe('public.users');
        });
    });

    describe('loadTableColumns', () => {
        it('keys found columns by table and schema.table', async () => {
            const resolve: RelationResolver = vi.fn(async ({name}) =>
                name === 'users'
                    ? {status: 'found' as const, columns: ['id', 'email']}
                    : {status: 'found' as const, columns: ['id']},
            );
            await expect(
                loadTableColumns(resolve, [{name: 'users'}, {name: 'invoices', schema: 'sales'}]),
            ).resolves.toEqual({users: ['id', 'email'], 'sales.invoices': ['id']});
            expect(resolve).toHaveBeenCalledWith({name: 'invoices', schema: 'sales'});
        });

        it('keeps a table named __proto__ as its own entry', async () => {
            const resolve: RelationResolver = async () => ({status: 'found', columns: ['id']});
            const tableColumns = await loadTableColumns(resolve, [{name: '__proto__'}]);
            expect(Object.hasOwn(tableColumns, '__proto__')).toBe(true);
            expect(Object.getPrototypeOf(tableColumns)).toBe(Object.prototype);
        });

        it('leaves out invisible columns only when asked for the columns of *', async () => {
            const resolve: RelationResolver = async () => ({
                status: 'found',
                columns: ['id', 'secret'],
                invisible: ['secret'],
            });
            await expect(loadTableColumns(resolve, [{name: 'users'}])).resolves.toEqual({
                users: ['id', 'secret'],
            });
            await expect(
                loadTableColumns(resolve, [{name: 'users'}], {starColumns: true}),
            ).resolves.toEqual({users: ['id']});
        });

        it('leaves out unknown, empty and failing tables', async () => {
            const resolve: RelationResolver = async ({name}) => {
                if (name === 'broken') throw new Error('offline');
                if (name === 'empty') return {status: 'found', columns: []};
                return {status: 'unknown'};
            };
            await expect(
                loadTableColumns(resolve, [{name: 'broken'}, {name: 'empty'}, {name: 'other'}]),
            ).resolves.toEqual({});
        });
    });
});
