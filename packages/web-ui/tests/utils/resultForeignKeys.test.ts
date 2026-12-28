import {describe, expect, it} from 'vitest';
import type {ColumnSource} from '@/types/plugins';
import type {ForeignKey} from '@/types/schema';
import {followableSources, pickResultForeignKeys} from '@/utils/resultForeignKeys';
import {getSourceTableKey} from '@/utils/columnEditability';
import {resolveSqlSyntax} from '@/utils/sqlSyntax';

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

    it('matches the schema without regard to case and the column exactly', () => {
        const source = {...orders, schema: 'SHOP'};
        expect(pickResultForeignKeys(['user_id'], [source], keys).get('user_id')).toBe(userFk);
        // "UserId" and userid are two columns on a case-sensitive engine.
        const other = {...orders, column: 'USER_ID'};
        expect(pickResultForeignKeys(['USER_ID'], [other], keys).size).toBe(0);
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

describe('followableSources', () => {
    const users: ColumnSource = {schema: 'shop', table: 'users', column: 'name', table_alias: 'u'};
    const follow = (sql: string, sources = [orders, users]) => followableSources(sql, sources);

    it('keeps sources whose table the statement lists under the reported alias', () => {
        const join = 'FROM orders o JOIN users u ON u.id = o.user_id';
        expect(follow(`SELECT o.user_id, u.name ${join}`)).toEqual([orders, users]);
        expect(follow(`SELECT * ${join}`)).toEqual([orders, users]);
        expect(follow('select * from `shop`.`orders` as o, users u group by 1;')).toEqual([
            orders,
            users,
        ]);
        const unaliased = {...orders, table_alias: 'orders'};
        expect(follow('SELECT user_id FROM orders WHERE id > 1', [unaliased])).toEqual([unaliased]);
    });

    it('drops a view column that MySQL reports by its base table', () => {
        // MySQL 5.7 reports v.user_id as orders.user_id, though it holds orders.id.
        const viewColumn = {...orders, table_alias: 'v'};
        const sql = 'SELECT v.user_id, u.name FROM v_swap_d v JOIN users u ON u.id = v.user_id';
        expect(follow(sql, [viewColumn, users])).toEqual([null, users]);
        const unaliased = {...orders, table_alias: 'v_swap_d'};
        expect(follow('SELECT * FROM v_swap_d', [unaliased])).toEqual([null]);
    });

    it('drops a source listed in another schema than the one reported', () => {
        // MySQL 5.7 reports rpt.orders, a view, as shop.orders under alias o.
        const sql = 'SELECT o.user_id, u.name FROM rpt.orders o JOIN users u ON 1';
        expect(followableSources(sql, [orders, users], 'shop')).toEqual([null, users]);
        expect(followableSources('SELECT o.user_id FROM orders o', [orders], 'rpt')).toEqual([
            null,
        ]);
        expect(followableSources('SELECT o.user_id FROM orders o', [orders], 'shop')).toEqual([
            orders,
        ]);
    });

    it('drops a source listed only in a MySQL # comment', () => {
        const viewColumn = {...orders, table_alias: 'v'};
        const join = 'FROM v_swap_d v JOIN users u ON u.id = v.user_id';
        const mysql = (sql: string) => followableSources(sql, [viewColumn, users], 'shop', 'mysql');
        expect(mysql(`SELECT v.user_id, u.name\n# FROM orders v\n${join}`)).toEqual([null, users]);
        expect(mysql(`SELECT v.user_id, u.name ${join} # , orders v`)).toEqual([null, users]);
        const real = 'SELECT v.user_id, u.name FROM orders v JOIN users u ON u.id = v.user_id # x';
        expect(mysql(real)).toEqual([viewColumn, users]);
    });

    it("follows a statement that starts with a comment of the connection's dialect", () => {
        const sql = "# it's a note\nSELECT o.user_id FROM orders o";
        const mysql = resolveSqlSyntax({sql_dialect: 'mysql'});
        expect(followableSources(sql, [orders], 'shop', mysql)).toEqual([orders]);
        const plugin = resolveSqlSyntax({sql_syntax: {hash_comments: true}});
        expect(followableSources(sql, [orders], 'shop', plugin)).toEqual([orders]);
        const postgres = resolveSqlSyntax({sql_dialect: 'postgres'});
        expect(followableSources(sql, [orders], 'shop', postgres)).toBeUndefined();

        const viewColumn = {...orders, table_alias: 'v'};
        const commented = '# FROM orders v\nSELECT v.user_id FROM v_swap_d v';
        expect(followableSources(commented, [viewColumn], 'shop', mysql)).toEqual([null]);
        const subquery = '# note\nSELECT * FROM (SELECT user_id FROM orders o) x';
        expect(followableSources(subquery, [orders], 'shop', mysql)).toBeUndefined();
    });

    it.each(["# it's a note", '# 5" wide', '# a /* b', '# a ` b'])(
        'keeps a link when a quote or comment mark in %j is matched later',
        (comment) => {
            const mysql = resolveSqlSyntax({sql_dialect: 'mysql'});
            const follow = (sql: string, source: ColumnSource) =>
                followableSources(sql, [source], 'shop', mysql);
            const rest = 'WHERE o.a = \'x\' AND o.b = "y" AND o.`c` = 1 /* z */';
            const real = `${comment}\nSELECT o.user_id FROM orders o ${rest}`;
            expect(follow(real, orders)).toEqual([orders]);
            const noAlias = {...orders, table_alias: undefined};
            expect(follow(real, noAlias)).toEqual([noAlias]);
            const view = `${comment}\nSELECT o.user_id\n# FROM orders o\nFROM v_swap_d o ${rest}`;
            expect(follow(view, orders)).toEqual([null]);
        },
    );

    it('drops a source without an alias that only a # comment lists', () => {
        const noAlias = {...orders, table_alias: undefined};
        const plugin = resolveSqlSyntax({sql_syntax: {hash_comments: true}});
        const follow = (sql: string) => followableSources(sql, [noAlias], 'shop', plugin);
        expect(follow('# FROM orders\nSELECT user_id FROM v_swap_d')).toEqual([null]);
        expect(follow('SELECT user_id FROM v_swap_d # , orders')).toEqual([null]);
        expect(follow('SELECT user_id FROM orders # note')).toEqual([noAlias]);
    });

    it('drops a source without an alias that only a string lists', () => {
        const noAlias = {...orders, table_alias: undefined};
        const mysql = resolveSqlSyntax({sql_dialect: 'mysql'});
        const follow = (sql: string) => followableSources(sql, [noAlias], 'shop', mysql);
        const inString = 'SELECT user_id FROM v_swap_d WHERE "FROM orders" IS NOT NULL';
        expect(follow(inString)).toEqual([null]);
        expect(follow(`# note\n${inString}`)).toEqual([null]);
        expect(follow('SELECT user_id FROM rpt.orders')).toEqual([null]);
        expect(follow('SELECT o.user_id FROM orders o')).toEqual([noAlias]);
        expect(follow('SELECT user_id FROM `orders`')).toEqual([noAlias]);
        expect(follow('SELECT user_id FROM "orders"')).toEqual([noAlias]);
    });

    it('drops a source listed only by a comma outside the FROM list', () => {
        const viewColumn = {...orders, table_alias: 'v'};
        const sql = 'SELECT v.user_id, "a\\", orders v, \\"" AS s FROM v_swap_d v';
        expect(follow(sql, [viewColumn])).toEqual([null]);
        const commaJoin = 'SELECT v.user_id FROM users u, orders v WHERE v.user_id = u.id';
        expect(follow(commaJoin, [viewColumn])).toEqual([viewColumn]);
    });

    it('falls back to the table name when the driver reports no alias', () => {
        const noAlias = {...orders, table_alias: undefined};
        expect(follow('SELECT user_id FROM orders', [noAlias])).toEqual([noAlias]);
        expect(follow('SELECT user_id FROM recent_orders', [noAlias])).toEqual([null]);
    });

    it('gives none for subqueries, CTEs and set operations, even behind a comment', () => {
        for (const sql of [
            'SELECT t.user_id FROM (SELECT id AS user_id FROM orders) t',
            'SELECT t.user_id FROM(SELECT id AS user_id FROM orders)t',
            'WITH t(user_id) AS (SELECT id FROM orders) SELECT t.user_id FROM t',
            "SELECT t.user_id FROM orders o # each order's id\nJOIN (SELECT id AS user_id FROM orders) t ON 1 # don't",
            'SELECT o.total FROM orders o /*!, (SELECT 1) t */',
            'SELECT user_id FROM orders UNION SELECT id FROM users',
        ]) {
            expect(follow(sql), sql).toBeUndefined();
        }
    });

    it('gives none for statements that are not a SELECT', () => {
        expect(follow('CALL recent_orders()')).toBeUndefined();
        expect(follow('TABLE orders')).toBeUndefined();
        expect(followableSources('SELECT * FROM orders o', undefined)).toBeUndefined();
    });
});
