import {describe, expect, it} from 'vitest';
import type {ColumnSource} from '@/types/plugins';
import type {ForeignKey} from '@/types/schema';
import {canFollowResultForeignKeys, pickResultForeignKeys} from '@/utils/resultForeignKeys';
import {getSourceTableKey} from '@/utils/columnEditability';

const userFk: ForeignKey = {
    name: 'orders_user_fk',
    column_name: 'user_id',
    ref_table: 'users',
    ref_column: 'id',
};
const orders: ColumnSource = {schema: 'shop', table: 'orders', column: 'user_id', table_alias: 'o'};
const keys = new Map([[getSourceTableKey(orders), [userFk]]]);

describe('pickResultForeignKeys', () => {
    it("gives each column its source table's foreign key, under its grid label", () => {
        const picked = pickResultForeignKeys(
            ['buyer', 'name'],
            [orders, {schema: 'shop', table: 'users', column: 'name'}],
            keys,
        );
        expect([...picked]).toEqual([['buyer', userFk]]);
    });

    it('matches the source column and schema without regard to case', () => {
        const source = {...orders, schema: 'SHOP', column: 'USER_ID'};
        expect(pickResultForeignKeys(['USER_ID'], [source], keys).get('USER_ID')).toBe(userFk);
    });

    it('skips computed columns, results without sources and unloaded tables', () => {
        expect(pickResultForeignKeys(['n'], [null], keys).size).toBe(0);
        expect(pickResultForeignKeys(['user_id'], undefined, keys).size).toBe(0);
        expect(pickResultForeignKeys(['user_id'], [orders], new Map()).size).toBe(0);
    });

    it('gives no keys when the sources and labels differ in length', () => {
        const picked = pickResultForeignKeys(['total', 'user_id'], [orders], keys);
        expect(picked.size).toBe(0);
    });

    it('skips a label that two columns share', () => {
        const picked = pickResultForeignKeys(['user_id', 'USER_ID'], [orders, orders], keys);
        expect(picked.size).toBe(0);
    });

    it('ignores composite foreign keys', () => {
        const composite = [
            {...userFk, name: 'pair_fk'},
            {...userFk, name: 'pair_fk', column_name: 'shop_id', ref_column: 'shop_id'},
        ];
        const picked = pickResultForeignKeys(
            ['user_id'],
            [orders],
            new Map([[getSourceTableKey(orders), composite]]),
        );
        expect(picked.size).toBe(0);
    });
});

describe('canFollowResultForeignKeys', () => {
    it('follows named columns of joins and grouped queries', () => {
        expect(
            canFollowResultForeignKeys(
                'SELECT o.id, o.user_id, u.name FROM orders o JOIN users u ON u.id = o.user_id',
            ),
        ).toBe(true);
        expect(
            canFollowResultForeignKeys(
                '-- per user\nselect user_id, count(*) as n from orders group by user_id;',
            ),
        ).toBe(true);
    });

    it('skips wildcards, which MySQL reports by base table for a view or subquery', () => {
        expect(
            canFollowResultForeignKeys('SELECT v.* FROM recent_orders v JOIN orders o ON 1'),
        ).toBe(false);
        expect(canFollowResultForeignKeys('SELECT * FROM orders o JOIN users u ON 1')).toBe(false);
    });

    it('skips subqueries, CTEs and set operations, even behind a comment', () => {
        // MySQL reports the outer user_id here as orders.user_id.
        for (const sql of [
            'SELECT t.user_id FROM (SELECT id AS user_id FROM orders) t',
            'SELECT t.user_id FROM(SELECT id AS user_id FROM orders)t',
            'WITH t(user_id) AS (SELECT id FROM orders) SELECT t.user_id FROM t',
            "SELECT t.user_id FROM orders o # each order's id\nJOIN (SELECT id AS user_id FROM orders) t ON 1 # don't",
            'SELECT o.total FROM orders o /*!, (SELECT 1) t */',
            'SELECT user_id FROM orders UNION SELECT id FROM users',
        ]) {
            expect(canFollowResultForeignKeys(sql), sql).toBe(false);
        }
    });

    it('skips statements that are not a SELECT', () => {
        expect(canFollowResultForeignKeys('CALL recent_orders()')).toBe(false);
        expect(canFollowResultForeignKeys('TABLE orders')).toBe(false);
        expect(canFollowResultForeignKeys('')).toBe(false);
    });
});
