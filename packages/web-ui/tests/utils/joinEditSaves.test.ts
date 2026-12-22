import {describe, expect, it} from 'vitest';
import type {TableColumn} from '@/types/editor';
import type {ColumnSource} from '@/types/plugins';
import {
    buildJoinEditModel,
    getSourceTableKey,
    JoinUpdateConflictError,
    removeJoinCellCopies,
    type JoinEditModel,
} from '@/utils/columnEditability';
import {planOptimisticRowUpdates} from '@/utils/gridConflicts';
import {getJoinRowCells, planJoinTableSaves} from '@/utils/joinEditSaves';
import {extractTableName} from '@/utils/sql';

const col = (name: string, extra: Partial<TableColumn> = {}): TableColumn => ({
    name,
    data_type: 'varchar',
    is_pk: false,
    is_nullable: true,
    is_auto_increment: false,
    ...extra,
});
const STRUCTURES: Record<string, TableColumn[]> = {
    orders: [col('id', {is_pk: true}), col('total')],
    customers: [col('id', {is_pk: true}), col('name'), col('score', {data_type: 'float'})],
};

/** A model for `[label, table, column, alias]` columns. */
function modelOf(sql: string, columns: [string, string, string, string?][]): JoinEditModel {
    const sources: ColumnSource[] = columns.map(([, table, column, alias]) => ({
        schema: 'shop',
        table,
        column,
        ...(alias ? {table_alias: alias} : {}),
    }));
    return buildJoinEditModel({
        columns: columns.map(([label]) => label),
        sources,
        sql,
        tables: new Map(sources.map((s) => [getSourceTableKey(s), {columns: STRUCTURES[s.table]}])),
        viewNames: new Set(),
        contextSchemas: ['shop'],
    })!;
}

const ordersAndCustomers = modelOf(
    'SELECT o.id, o.total, c.id, c.name, c.score AS rating FROM orders o JOIN customers c ON c.id = o.customer_id',
    [
        ['id', 'orders', 'id'],
        ['total', 'orders', 'total'],
        ['id', 'customers', 'id'],
        ['name', 'customers', 'name'],
        ['rating', 'customers', 'score'],
    ],
);

describe('planJoinTableSaves', () => {
    it('names rows and columns the way their table does, once per table row', () => {
        const edit = (order: number, colName: string, newVal: unknown, originalValue: unknown) => ({
            pkVal: {id: order, 'id (2)': 7},
            colName,
            newVal,
            originalValue,
        });
        const saves = planJoinTableSaves(ordersAndCustomers, [
            edit(1, 'name', 'Anna', 'Ann'),
            edit(1, 'total', '99', '10'),
            edit(2, 'name', 'Anna', 'Ann'),
            edit(1, 'rating', 2.5, 1.1),
        ]);

        expect(saves.map(({table, rows}) => [table, rows.length])).toEqual([
            ['customers', 1],
            ['orders', 1],
        ]);
        expect(saves[0].rows[0]).toMatchObject({
            pkVal: {id: 7},
            changes: {name: 'Anna', score: 2.5},
            originalValues: {name: 'Ann', score: 1.1},
        });
        expect(saves[1].rows[0]).toMatchObject({
            pkVal: {id: 1},
            changes: {total: '99'},
            originalValues: {total: '10'},
        });
    });

    it('describes an aliased column by its type, so a float is not compared', () => {
        const [{columnsMeta, rows}] = planJoinTableSaves(ordersAndCustomers, [
            {pkVal: {id: 1, 'id (2)': 7}, colName: 'rating', newVal: 2.5, originalValue: 1.1},
        ]);

        expect(columnsMeta?.find((c) => c.name === 'score')?.data_type).toBe('float');
        const [step] = planOptimisticRowUpdates(
            rows[0].pkVal,
            rows[0].originalValues,
            rows[0].changes,
            columnsMeta,
        );
        expect(step).toEqual({colName: 'score', newVal: 2.5, expectedValues: undefined});
    });

    it('leaves an unknown original out instead of expecting undefined', () => {
        const [{rows}] = planJoinTableSaves(ordersAndCustomers, [
            {
                pkVal: {id: 1, 'id (2)': 7},
                colName: 'name',
                newVal: 'Anna',
                originalValue: undefined,
            },
        ]);
        expect(rows[0].originalValues).toEqual({});
    });

    it('merges a row shown under two aliases and refuses two values for one cell', () => {
        const selfJoin = modelOf('SELECT * FROM customers e JOIN customers m ON m.id = e.boss', [
            ['id', 'customers', 'id', 'e'],
            ['name', 'customers', 'name', 'e'],
            ['id', 'customers', 'id', 'm'],
            ['name', 'customers', 'name', 'm'],
        ]);
        const edits = (first: string, second: string) =>
            [
                ['name', first],
                ['name (2)', second],
            ].map(([colName, newVal]) => ({
                pkVal: {id: 1, 'id (2)': 1},
                colName,
                newVal,
                originalValue: 'Ann',
            }));

        const saves = planJoinTableSaves(selfJoin, edits('Anna', 'Anna'));
        expect(saves).toHaveLength(1);
        expect(saves[0].rows).toHaveLength(1);
        expect(saves[0].rows[0].changes).toEqual({name: 'Anna'});
        expect(() => planJoinTableSaves(selfJoin, edits('Anna', 'Anne'))).toThrow(
            JoinUpdateConflictError,
        );
    });

    it('covers a comma join, which has no single table to edit', () => {
        const sql = 'SELECT o.id, o.total, c.id, c.name FROM orders o, customers c';
        expect(extractTableName(sql)).toBeNull();
        const commaJoin = modelOf(sql, [
            ['id', 'orders', 'id'],
            ['total', 'orders', 'total'],
            ['id', 'customers', 'id'],
            ['name', 'customers', 'name'],
        ]);
        const saves = planJoinTableSaves(commaJoin, [
            {pkVal: {id: 1, 'id (2)': 7}, colName: 'name', newVal: 'Anna', originalValue: 'Ann'},
        ]);
        expect(saves.map(({table}) => table)).toEqual(['customers']);
    });
});

describe('getJoinRowCells', () => {
    it('clears a saved table row from every result row that shows it', () => {
        const entry = (order: number, changes: Record<string, unknown>) => ({
            pkOriginalValue: {id: order, 'id (2)': 7},
            changes,
        });
        const [{rows}] = planJoinTableSaves(ordersAndCustomers, [
            {pkVal: {id: 1, 'id (2)': 7}, colName: 'name', newVal: 'Anna', originalValue: 'Ann'},
        ]);

        const pending = {a: entry(1, {name: 'Anna', total: '99'}), b: entry(2, {name: 'Anna'})};
        expect(removeJoinCellCopies(ordersAndCustomers, pending, getJoinRowCells(rows))).toEqual({
            a: entry(1, {total: '99'}),
        });
    });
});
