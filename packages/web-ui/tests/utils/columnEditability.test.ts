import {describe, expect, it} from 'vitest';
import type {TableColumn} from '@/types/editor';
import type {ColumnSource} from '@/types/plugins';
import {
    buildJoinEditModel,
    collectSourceTables,
    countTableInstances,
    countTableReferences,
    listsTableAs,
    findSiblingRowIdentities,
    getSourceTableKey,
    hasDerivedTable,
    hasGrouping,
    hasSetOperation,
    isJoinCellLocked,
    isSelectStatement,
    JoinUpdateConflictError,
    joinWriteCells,
    removeJoinCellCopies,
    planJoinUpdates,
    resolveJoinChange,
    uniqueColumnLabels,
    type JoinEditInput,
    type SourceTableMetadata,
} from '@/utils/columnEditability';

const col = (name: string, extra: Partial<TableColumn> = {}): TableColumn => ({
    name,
    data_type: 'varchar',
    is_pk: false,
    is_nullable: true,
    is_auto_increment: false,
    ...extra,
});

const orders: SourceTableMetadata = {
    columns: [
        col('id', {is_pk: true, data_type: 'int', is_nullable: false}),
        col('customer_id', {data_type: 'int'}),
        col('total', {data_type: 'decimal'}),
        col('total_with_tax', {is_generated: true}),
    ],
};
const customers: SourceTableMetadata = {
    columns: [col('id', {is_pk: true, data_type: 'int'}), col('name'), col('email')],
};
const audit: SourceTableMetadata = {columns: [col('note'), col('at')]};

const tables = (entries: [ColumnSource, SourceTableMetadata][]) =>
    new Map(entries.map(([source, meta]) => [getSourceTableKey(source), meta]));

const src = (table: string, column: string, extra: Partial<ColumnSource> = {}): ColumnSource => ({
    schema: 'shop',
    table,
    column,
    ...extra,
});

const base = (overrides: Partial<JoinEditInput> = {}): JoinEditInput => ({
    columns: [],
    sources: [],
    sql: 'SELECT 1',
    tables: new Map(),
    viewNames: new Set(),
    contextSchemas: ['shop'],
    ...overrides,
});

const allTables = tables([
    [src('orders', 'id'), orders],
    [src('customers', 'id'), customers],
    [src('audit', 'note'), audit],
]);

const JOIN_SQL =
    'SELECT o.id, o.total, c.id, c.name FROM orders o JOIN customers c ON c.id = o.customer_id';

const joinInput = (overrides: Partial<JoinEditInput> = {}): JoinEditInput =>
    base({
        columns: ['id', 'total', 'id', 'name'],
        sources: [
            src('orders', 'id', {table_alias: 'o'}),
            src('orders', 'total', {table_alias: 'o'}),
            src('customers', 'id', {table_alias: 'c'}),
            src('customers', 'name', {table_alias: 'c'}),
        ],
        sql: JOIN_SQL,
        tables: allTables,
        ...overrides,
    });

describe('uniqueColumnLabels', () => {
    it('suffixes repeated names and compares case-insensitively', () => {
        expect(uniqueColumnLabels(['id', 'name', 'id', 'ID', 'id (2)'])).toEqual([
            'id',
            'name',
            'id (2)',
            'ID (3)',
            'id (2) (2)',
        ]);
    });

    it('keeps unique names as they are', () => {
        expect(uniqueColumnLabels(['a', 'b'])).toEqual(['a', 'b']);
    });
});

describe('statement checks', () => {
    it('recognises SELECT and WITH statements, also in parentheses', () => {
        expect(isSelectStatement('  select 1')).toBe(true);
        expect(isSelectStatement('(SELECT 1)')).toBe(true);
        expect(isSelectStatement('WITH x AS (SELECT 1) SELECT * FROM x')).toBe(true);
        expect(isSelectStatement('/* hi */ SELECT 1')).toBe(true);
        expect(isSelectStatement('UPDATE t SET a = 1')).toBe(false);
        expect(isSelectStatement('CALL proc()')).toBe(false);
    });

    it('finds set operations but not words inside strings or comments', () => {
        expect(hasSetOperation('SELECT a FROM t UNION ALL SELECT a FROM u')).toBe(true);
        expect(hasSetOperation('select a from t except select a from u')).toBe(true);
        expect(hasSetOperation("SELECT a FROM t WHERE b = 'UNION'")).toBe(false);
        expect(hasSetOperation('SELECT a FROM t -- UNION\nWHERE 1')).toBe(false);
        expect(hasSetOperation('SELECT a FROM t /* INTERSECT */')).toBe(false);
    });

    it('does not let a dash pair inside a string hide the rest of the line', () => {
        expect(hasSetOperation("SELECT '--' FROM t UNION SELECT 1")).toBe(true);
    });

    it('does not read a quoted name as a set operation', () => {
        expect(
            hasSetOperation('SELECT o.id, o.total AS `union` FROM orders o JOIN c ON c.id = o.cid'),
        ).toBe(false);
        expect(hasSetOperation('SELECT a AS "except" FROM t')).toBe(false);
        expect(hasSetOperation('SELECT a AS "x" FROM t UNION SELECT a FROM u')).toBe(true);
    });

    it('finds a keyword that one string-escaping convention would hide', () => {
        // Standard SQL: 'C:\' is a whole string. MySQL: it runs on to the next quote.
        expect(hasSetOperation("SELECT 'C:\\' AS p FROM t UNION SELECT 'x' FROM u")).toBe(true);
        expect(hasDerivedTable("SELECT 'C:\\' AS p FROM (SELECT 'x') d")).toBe(true);
        // MySQL: 'it\'s' is one string. Standard SQL: it ends at the backslash.
        expect(hasSetOperation("SELECT 'it\\'s' AS a FROM t UNION SELECT 'b' FROM u")).toBe(true);
    });

    it('does not let a dash pair inside a quoted name start a comment', () => {
        expect(hasSetOperation('SELECT 1 AS "a--"\nUNION SELECT 2 AS "b"')).toBe(true);
        expect(hasSetOperation('SELECT 1 AS `a--`\nUNION SELECT 2')).toBe(true);
    });

    it('finds CTEs and derived tables', () => {
        expect(hasDerivedTable('WITH x AS (SELECT * FROM orders) SELECT * FROM x')).toBe(true);
        expect(hasDerivedTable('SELECT * FROM (SELECT * FROM orders) AS o')).toBe(true);
        expect(hasDerivedTable('SELECT * FROM a JOIN (SELECT id FROM b) x ON x.id = a.id')).toBe(
            true,
        );
        expect(hasDerivedTable('SELECT * FROM a, (SELECT id FROM b) x')).toBe(true);
        expect(hasDerivedTable('SELECT * FROM a JOIN LATERAL (SELECT 1) x ON true')).toBe(true);
    });

    it('lets plain joins and WHERE subqueries through', () => {
        expect(hasDerivedTable(JOIN_SQL)).toBe(false);
        expect(
            hasDerivedTable('SELECT * FROM a WHERE a.id IN (SELECT id FROM b) ORDER BY a.id'),
        ).toBe(false);
    });

    it('tells which alias and schema a table is listed under', () => {
        const sql = 'SELECT * FROM `shop`.`orders` AS o JOIN users ON 1 LEFT JOIN v_orders v ON 1';
        const listed = (table: string, alias: string, schema?: string) =>
            listsTableAs(sql, {table, alias, schema}, 'shop');
        expect(listed('orders', 'o', 'shop')).toBe(true);
        expect(listed('orders', 'v')).toBe(false);
        expect(listed('users', 'users', 'shop')).toBe(true);
        expect(listed('v_orders', 'v')).toBe(true);
        // A same-named view elsewhere is reported with the base table's schema.
        expect(listed('orders', 'o', 'crm')).toBe(false);
        expect(listed('users', 'users', 'crm')).toBe(false);
        expect(listsTableAs('SELECT * FROM orders', {table: 'orders', alias: 'orders'})).toBe(true);
        expect(listsTableAs('SELECT * FROM orders o', {table: 'orders', alias: 'orders'})).toBe(
            false,
        );
    });

    it('reads quoted aliases and qualifiers whole', () => {
        const listed = (sql: string, alias: string, schema?: string) =>
            listsTableAs(sql, {table: 'orders', alias, schema}, 'shop');
        expect(listed('SELECT * FROM orders AS `order source`', 'order source')).toBe(true);
        expect(listed('SELECT * FROM orders AS `order source`', 'order')).toBe(false);
        expect(listed('SELECT * FROM orders `it``s`', 'it`s')).toBe(true);
        expect(listed('SELECT * FROM orders "my_alias"', 'my_alias')).toBe(true);
        // MySQL reads a double-quoted text with a space as a string.
        expect(listed('SELECT * FROM orders "my alias"', 'my alias')).toBe(false);
        expect(listed('SELECT * FROM orders [my alias]', 'my alias')).toBe(true);
        // A quoted clause word is a real alias.
        expect(listed('SELECT * FROM orders `where`', 'where')).toBe(true);
        expect(listed('SELECT * FROM `my-shop`.orders o', 'o', 'my-shop')).toBe(true);
        expect(listed('SELECT * FROM `my-shop`.orders o', 'o', 'shop')).toBe(false);
    });

    it('does not read a listing inside a string', () => {
        const listed = (sql: string) => listsTableAs(sql, {table: 'orders', alias: 'v'});
        expect(listed('SELECT v.id, "FROM orders v" FROM v_swap_d v')).toBe(false);
        expect(listed("SELECT v.id, 'FROM orders v' FROM v_swap_d v")).toBe(false);
        // Only the reading without backslash escapes ends the string early.
        expect(listed("SELECT 'a\\', orders v, \\'' FROM v_swap_d v")).toBe(false);
        expect(listed('SELECT v.id FROM "orders" v')).toBe(true);
        expect(listed('SELECT v.id FROM orders v WHERE v.note = "FROM x y"')).toBe(true);
    });

    it('does not read a listing inside a comment', () => {
        const listed = (sql: string, dialect = 'mysql') =>
            listsTableAs(sql, {table: 'orders', alias: 'v'}, null, dialect);
        const join = 'FROM v_swap_d v JOIN users u ON u.id = v.user_id';
        expect(listed(`SELECT v.user_id, u.name\n# FROM orders v\n${join}`)).toBe(false);
        expect(listed(`SELECT v.user_id, u.name ${join} # , orders v`)).toBe(false);
        expect(listed(`SELECT v.user_id, u.name\n-- FROM orders v\n${join}`)).toBe(false);
        expect(listed(`SELECT v.user_id, u.name /* FROM orders v */ ${join}`)).toBe(false);
        // PostgreSQL allows a nested comment.
        expect(listed('SELECT 1 /* /* */ FROM orders v */ FROM t', 'postgres')).toBe(false);

        // A # in a string or a quoted name doesn't start a comment.
        expect(listed("SELECT '#', v.id FROM orders v")).toBe(true);
        expect(listed('SELECT "#", v.id FROM orders v')).toBe(true);
        expect(listed('SELECT v.id AS `#` FROM orders v')).toBe(true);
        expect(listed("SELECT v.id FROM orders v WHERE v.note = '# x'")).toBe(true);
        // In PostgreSQL # is an operator.
        expect(listed('SELECT 1 # 2 FROM orders v', 'postgres')).toBe(true);
        expect(listed('SELECT 1 # 2 FROM orders v')).toBe(false);
    });

    it('reads a comma as a table separator only in a FROM list', () => {
        const listed = (sql: string, schema?: string) =>
            listsTableAs(sql, {table: 'orders', alias: 'v', schema}, 'shop');
        // MySQL: "a\", orders v, \"" is one string.
        expect(listed('SELECT "a\\", orders v, \\"" FROM v_swap_d v')).toBe(false);
        expect(listed('SELECT "a\\"", orders v FROM v_swap_d v')).toBe(false);
        expect(listed('SELECT "a"", orders v" FROM v_swap_d v')).toBe(false);
        expect(listed('SELECT "x\\"FROM", orders v FROM v_swap_d v')).toBe(false);
        expect(listed('SELECT v.id, orders v FROM v_swap_d v')).toBe(false);
        expect(listed("SELECT 'x', orders v FROM v_swap_d v")).toBe(false);
        expect(listed('SELECT (SELECT 1 FROM t), orders v FROM v_swap_d v')).toBe(false);
        expect(listed('SELECT * FROM v_swap_d v ORDER BY v.id, orders v')).toBe(false);
        expect(listed('WITH x AS (SELECT a, orders v FROM t) SELECT * FROM x')).toBe(false);
        expect(listed('SELECT * FROM t WHERE t.id IN (1, orders v)')).toBe(false);

        expect(listed('SELECT * FROM customers c, orders v')).toBe(true);
        expect(listed('SELECT * FROM customers c, rpt.orders v', 'rpt')).toBe(true);
        expect(listed('SELECT * FROM customers c, rpt.orders v', 'shop')).toBe(false);
        expect(listed('SELECT * FROM a JOIN b ON f(a.x, b.y), orders v')).toBe(true);
        expect(listed('SELECT * FROM (SELECT a, b FROM c) d, orders v')).toBe(true);
        expect(listed('SELECT (SELECT 1 FROM t) AS n FROM `a,b` x, orders v')).toBe(true);
        expect(listed('SELECT * FROM "a"",b" x, orders v')).toBe(true);
        expect(listed('SELECT * FROM [a, b] x, orders AS v')).toBe(true);
    });

    it('does not count a column named like the table', () => {
        expect(countTableReferences('SELECT id, orders FROM t', 'orders')).toBe(0);
        expect(countTableReferences('SELECT orders FROM t', 'orders')).toBe(0);
        expect(listsTableAs('SELECT id, orders FROM t', {table: 'orders', alias: 'orders'})).toBe(
            false,
        );
    });

    it('counts how often a table is listed', () => {
        expect(countTableReferences('SELECT * FROM t a JOIN t b ON a.id = b.pid', 't')).toBe(2);
        expect(countTableReferences('SELECT t.id FROM t WHERE t.x = 1', 't')).toBe(1);
        expect(countTableReferences('SELECT * FROM t, t AS b', 't')).toBe(2);
        expect(countTableReferences('SELECT * FROM "shop"."t" JOIN `t` x ON 1', 't')).toBe(2);
        expect(countTableReferences('SELECT * FROM orders o JOIN customers c ON 1', 'orders')).toBe(
            1,
        );
        expect(countTableReferences('SELECT * FROM t_archive', 't')).toBe(0);
    });
});

describe('collectSourceTables', () => {
    it('lists each table once and skips views and other schemas', () => {
        const sources = [
            src('orders', 'id'),
            src('orders', 'total'),
            null,
            src('customers', 'name'),
            src('some_view', 'x'),
            {schema: 'other', table: 'elsewhere', column: 'y'},
        ];
        expect(
            collectSourceTables(sources, {
                viewNames: new Set(['some_view']),
                contextSchemas: ['shop'],
            }),
        ).toEqual([
            {schema: 'shop', table: 'orders'},
            {schema: 'shop', table: 'customers'},
        ]);
    });

    it('keeps every schema when the driver has no schema scope', () => {
        expect(
            collectSourceTables([{schema: 'x', table: 't', column: 'c'}], {
                viewNames: new Set(),
                contextSchemas: [],
            }),
        ).toEqual([{schema: 'x', table: 't'}]);
    });
});

describe('buildJoinEditModel', () => {
    it('returns null when the driver reports no origins', () => {
        expect(buildJoinEditModel(joinInput({sources: undefined}))).toBeNull();
        expect(buildJoinEditModel(joinInput({sources: [null, null, null, null]}))).toBeNull();
        expect(buildJoinEditModel(joinInput({sources: [src('orders', 'id')]}))).toBeNull();
    });

    it('returns null for anything but a SELECT, or without the statement', () => {
        expect(buildJoinEditModel(joinInput({sql: 'CALL proc()'}))).toBeNull();
        expect(buildJoinEditModel(joinInput({sql: null}))).toBeNull();
    });

    it('edits the columns of every table whose primary key is selected', () => {
        const model = buildJoinEditModel(joinInput())!;

        expect(model.gridColumns).toEqual(['id', 'total', 'id (2)', 'name']);
        expect(model.columnStates.map((s) => s.editable)).toEqual([false, true, false, true]);
        expect(model.columnStates[0].reason).toBe('primary-key');
        expect(model.columnStates[2].reason).toBe('primary-key');
        expect(model.columnStates[1]).toMatchObject({sourceColumn: 'total'});
        expect(model.columnStates[3]).toMatchObject({sourceColumn: 'name'});
        expect(model.hasEditable).toBe(true);
        expect(model.targets.map((t) => t.table).sort()).toEqual(['customers', 'orders']);
        expect(model.pkLabels).toEqual(['id', 'id (2)']);
    });

    it('describes the grid columns for the typed editors', () => {
        const model = buildJoinEditModel(joinInput())!;

        expect(model.columnMetadata.map((c) => c.name)).toEqual(model.gridColumns);
        expect(model.columnMetadata[1]).toMatchObject({data_type: 'decimal', is_generated: false});
        // Locked columns carry the flag the grid already refuses to write.
        expect(model.columnMetadata[0].is_generated).toBe(true);
        expect(model.columnMetadata.filter((c) => c.is_pk).map((c) => c.name)).toEqual([
            'id',
            'id (2)',
        ]);
    });

    it('locks computed columns', () => {
        const model = buildJoinEditModel(
            joinInput({
                columns: ['id', 'total', 'bumped'],
                sources: [src('orders', 'id'), src('orders', 'total'), null],
                sql: 'SELECT id, total, total + 1 AS bumped FROM orders o JOIN customers c',
            }),
        )!;

        expect(model.columnStates[2]).toEqual({editable: false, reason: 'no-origin'});
        expect(model.columnStates[1].editable).toBe(true);
    });

    it('locks a table whose primary key is not in the result', () => {
        const model = buildJoinEditModel(
            joinInput({
                columns: ['total', 'name'],
                sources: [src('orders', 'total'), src('customers', 'name')],
                sql: 'SELECT o.total, c.name FROM orders o JOIN customers c ON c.id = o.customer_id',
            }),
        )!;

        expect(model.hasEditable).toBe(false);
        expect(model.columnStates[0]).toMatchObject({
            reason: 'primary-key-not-selected',
            table: 'orders',
            primaryKey: ['id'],
        });
        expect(model.columnStates[1]).toMatchObject({reason: 'primary-key-not-selected'});
    });

    it('needs every column of a composite primary key', () => {
        const link: SourceTableMetadata = {
            columns: [col('a', {is_pk: true}), col('b', {is_pk: true}), col('note')],
        };
        const input = (columns: string[]) =>
            joinInput({
                columns,
                sources: columns.map((c) => src('link', c)),
                tables: tables([[src('link', 'a'), link]]),
                sql: 'SELECT * FROM link JOIN other ON 1',
            });

        expect(buildJoinEditModel(input(['a', 'note']))!.hasEditable).toBe(false);

        const full = buildJoinEditModel(input(['a', 'b', 'note']))!;
        expect(full.columnStates[2].editable).toBe(true);
        expect(full.targets[0].pkColumns).toEqual(['a', 'b']);
        expect(full.pkLabels).toEqual(['a', 'b']);
    });

    it('locks tables without a primary key', () => {
        const model = buildJoinEditModel(
            joinInput({
                columns: ['note', 'at'],
                sources: [src('audit', 'note'), src('audit', 'at')],
                sql: 'SELECT * FROM audit a JOIN orders o ON 1',
            }),
        )!;

        expect(model.columnStates.map((s) => s.reason)).toEqual([
            'no-primary-key',
            'no-primary-key',
        ]);
    });

    it('locks generated columns', () => {
        const model = buildJoinEditModel(
            joinInput({
                columns: ['id', 'total_with_tax'],
                sources: [src('orders', 'id'), src('orders', 'total_with_tax')],
                sql: 'SELECT o.id, o.total_with_tax FROM orders o JOIN customers c ON 1',
            }),
        )!;

        expect(model.columnStates[1].reason).toBe('generated');
    });

    it('locks columns the table does not have', () => {
        const model = buildJoinEditModel(
            joinInput({
                columns: ['id', 'ghost'],
                sources: [src('orders', 'id'), src('orders', 'ghost')],
                sql: 'SELECT o.id, o.ghost FROM orders o JOIN customers c ON 1',
            }),
        )!;

        expect(model.columnStates[1].reason).toBe('unknown-column');
    });

    it('locks a table whose structure could not be read', () => {
        const model = buildJoinEditModel(joinInput({tables: new Map()}))!;

        expect(model.hasEditable).toBe(false);
        expect(model.columnStates.every((s) => s.reason === 'metadata-unavailable')).toBe(true);
    });

    it('locks views, whatever the metadata says', () => {
        const model = buildJoinEditModel(joinInput({viewNames: new Set(['orders'])}))!;

        expect(model.columnStates.slice(0, 2).map((s) => s.reason)).toEqual(['view', 'view']);
        // The other table in the join stays editable.
        expect(model.columnStates[3].editable).toBe(true);
    });

    it('locks tables outside the query schema', () => {
        const model = buildJoinEditModel(joinInput({contextSchemas: ['elsewhere']}))!;

        expect(model.columnStates.every((s) => s.reason === 'other-schema')).toBe(true);
    });

    it('matches schemas case-insensitively and accepts any without a scope', () => {
        expect(buildJoinEditModel(joinInput({contextSchemas: ['SHOP']}))!.hasEditable).toBe(true);
        expect(buildJoinEditModel(joinInput({contextSchemas: []}))!.hasEditable).toBe(true);
    });

    it('locks everything for a set operation', () => {
        const model = buildJoinEditModel(joinInput({sql: `${JOIN_SQL} UNION ALL ${JOIN_SQL}`}))!;

        expect(model.hasEditable).toBe(false);
        expect(model.columnStates.every((s) => s.reason === 'set-operation')).toBe(true);
    });

    it('locks a CTE even though MySQL reports its base table', () => {
        const model = buildJoinEditModel(
            joinInput({
                columns: ['id', 'total'],
                sources: [
                    src('orders', 'id', {table_alias: 'x'}),
                    src('orders', 'total', {table_alias: 'x'}),
                ],
                sql: 'WITH x AS (SELECT * FROM orders WHERE total > 10) SELECT * FROM x',
            }),
        )!;

        expect(model.hasEditable).toBe(false);
        expect(model.columnStates.every((s) => s.reason === 'derived-table')).toBe(true);
    });

    it('locks a derived table in a join', () => {
        const model = buildJoinEditModel(
            joinInput({
                sql: 'SELECT o.id, o.total, c.id, c.name FROM orders o JOIN (SELECT * FROM customers) c ON 1',
            }),
        )!;

        expect(model.hasEditable).toBe(false);
    });

    describe('self-joins', () => {
        const employees: SourceTableMetadata = {
            columns: [col('id', {is_pk: true}), col('name'), col('manager_id')],
        };
        const employeeTables = tables([[src('employees', 'id'), employees]]);
        const SELF_SQL =
            'SELECT e.id, e.name, m.id, m.name FROM employees e JOIN employees m ON m.id = e.manager_id';

        it('edits each instance on its own when the driver reports aliases', () => {
            const model = buildJoinEditModel(
                joinInput({
                    columns: ['id', 'name', 'id', 'name'],
                    sources: [
                        src('employees', 'id', {table_alias: 'e'}),
                        src('employees', 'name', {table_alias: 'e'}),
                        src('employees', 'id', {table_alias: 'm'}),
                        src('employees', 'name', {table_alias: 'm'}),
                    ],
                    tables: employeeTables,
                    sql: SELF_SQL,
                }),
            )!;

            expect(model.targets).toHaveLength(2);
            expect(model.columnStates.map((s) => s.editable)).toEqual([false, true, false, true]);
            expect(model.columnStates[1].targetId).not.toBe(model.columnStates[3].targetId);
        });

        it('keeps a table that appears twice read-only without aliases', () => {
            const model = buildJoinEditModel(
                joinInput({
                    columns: ['id', 'name'],
                    sources: [src('employees', 'id'), src('employees', 'name')],
                    tables: employeeTables,
                    sql: 'SELECT e.id, m.name FROM employees e JOIN employees m ON m.id = e.manager_id',
                }),
            )!;

            expect(model.hasEditable).toBe(false);
            expect(model.columnStates.every((s) => s.reason === 'ambiguous-table')).toBe(true);
        });

        it('locks the instance that has no alias next to one that has', () => {
            const model = buildJoinEditModel(
                joinInput({
                    columns: ['id', 'name', 'id', 'name'],
                    sources: [
                        src('employees', 'id'),
                        src('employees', 'name'),
                        src('employees', 'id', {table_alias: 'm'}),
                        src('employees', 'name', {table_alias: 'm'}),
                    ],
                    tables: employeeTables,
                    sql: SELF_SQL,
                }),
            )!;

            expect(model.hasEditable).toBe(false);
        });

        it('edits a table that is listed once', () => {
            const model = buildJoinEditModel(
                joinInput({
                    columns: ['id', 'name'],
                    sources: [src('employees', 'id'), src('employees', 'name')],
                    tables: employeeTables,
                    sql: 'SELECT id, name FROM employees',
                }),
            )!;

            expect(model.hasEditable).toBe(true);
        });
    });

    it('edits the first of a column selected twice', () => {
        const model = buildJoinEditModel(
            joinInput({
                columns: ['id', 'total', 'total'],
                sources: [src('orders', 'id'), src('orders', 'total'), src('orders', 'total')],
                sql: 'SELECT id, total, total FROM orders o JOIN customers c ON 1',
            }),
        )!;

        expect(model.columnStates.map((s) => s.editable)).toEqual([false, true, false]);
        expect(model.columnStates[2].reason).toBe('duplicate-column');
    });

    it('matches column names case-insensitively', () => {
        const model = buildJoinEditModel(
            joinInput({
                columns: ['ID', 'Total'],
                sources: [src('orders', 'ID'), src('orders', 'TOTAL')],
                sql: 'SELECT ID, Total FROM orders o JOIN customers c ON 1',
            }),
        )!;

        expect(model.columnStates[1]).toMatchObject({editable: true, sourceColumn: 'total'});
    });

    it('works with a plugin driver that reports sources without schemas or aliases', () => {
        const model = buildJoinEditModel(
            joinInput({
                columns: ['id', 'total'],
                sources: [
                    {table: 'orders', column: 'id'},
                    {table: 'orders', column: 'total'},
                ],
                tables: new Map([[getSourceTableKey({table: 'orders'}), orders]]),
                contextSchemas: [],
                sql: 'SELECT id, total FROM orders JOIN customers ON 1',
            }),
        )!;

        expect(model.hasEditable).toBe(true);
        expect(model.columnStates[1].editable).toBe(true);
    });
});

describe('grouped results', () => {
    it('recognises GROUP BY, HAVING, DISTINCT and aggregates, but not words in strings', () => {
        expect(hasGrouping('SELECT a FROM t GROUP BY a')).toBe(true);
        expect(hasGrouping('SELECT a FROM t\nGROUP  BY a HAVING 1')).toBe(true);
        expect(hasGrouping('SELECT DISTINCT a FROM t')).toBe(true);
        expect(hasGrouping('SELECT a, COUNT(*) FROM t')).toBe(true);
        expect(hasGrouping('SELECT max (a) FROM t')).toBe(true);
        expect(hasGrouping('SELECT GROUP_CONCAT(a) FROM t')).toBe(true);
        expect(hasGrouping("SELECT 'group by', a FROM t")).toBe(false);
        expect(hasGrouping('SELECT a AS "count" FROM t -- group by')).toBe(false);
        expect(hasGrouping('SELECT a, b FROM t JOIN u ON 1')).toBe(false);
    });

    it('locks every column of a GROUP BY result, even a plain one with its primary key', () => {
        const model = buildJoinEditModel(
            joinInput({
                columns: ['id', 'total', 'name'],
                sources: [
                    src('orders', 'id', {table_alias: 'o'}),
                    src('orders', 'total', {table_alias: 'o'}),
                    src('customers', 'name', {table_alias: 'c'}),
                ],
                sql: 'SELECT o.id, o.total, c.name FROM orders o JOIN customers c ON 1 GROUP BY c.name',
            }),
        )!;

        expect(model.hasEditable).toBe(false);
        expect(model.columnStates.map((s) => s.reason)).toEqual(['grouped', 'grouped', 'grouped']);
    });

    it('counts the table instances of a result', () => {
        expect(countTableInstances(undefined)).toBe(0);
        expect(countTableInstances([null, src('orders', 'id'), src('orders', 'total')])).toBe(1);
        expect(
            countTableInstances([
                src('orders', 'id', {table_alias: 'a'}),
                src('orders', 'id', {table_alias: 'b'}),
            ]),
        ).toBe(2);
        expect(countTableInstances([src('orders', 'id'), src('customers', 'id')])).toBe(2);
    });
});

describe('plugins that report no alias or no schema', () => {
    const plain = (overrides: Partial<JoinEditInput>) =>
        joinInput({
            columns: ['id', 'total'],
            sources: [
                {schema: 'shop', table: 'orders', column: 'id'},
                {schema: 'shop', table: 'orders', column: 'total'},
            ],
            ...overrides,
        });

    it('finds a PostgreSQL JOIN ONLY and three-part names as self-joins', () => {
        expect(
            countTableReferences('SELECT 1 FROM orders a JOIN ONLY orders b ON 1', 'orders'),
        ).toBe(2);
        expect(countTableReferences('SELECT 1 FROM ONLY orders', 'orders')).toBe(1);
        expect(
            countTableReferences('SELECT 1 FROM db.dbo.orders a JOIN orders b ON 1', 'orders'),
        ).toBe(2);
        expect(
            countTableReferences('SELECT 1 FROM [db].[dbo].[orders] a, [orders] b', 'orders'),
        ).toBe(2);
        expect(countTableReferences('SELECT orders.id FROM orders', 'orders')).toBe(1);
    });

    it('locks a self-join through JOIN ONLY instead of editing the wrong row', () => {
        const model = buildJoinEditModel(
            plain({
                sql: 'SELECT b.id, a.total FROM orders a JOIN ONLY orders b ON b.parent_id = a.id',
            }),
        )!;

        expect(model.hasEditable).toBe(false);
        expect(model.columnStates[1].reason).toBe('ambiguous-table');
    });

    it('locks a source without a schema when the driver has a schema scope', () => {
        const model = buildJoinEditModel(
            plain({
                sources: [
                    {table: 'orders', column: 'id'},
                    {table: 'orders', column: 'total'},
                ],
                tables: new Map([[getSourceTableKey({table: 'orders'}), orders]]),
                sql: 'SELECT id, total FROM archive.orders JOIN customers ON 1',
            }),
        )!;

        expect(model.hasEditable).toBe(false);
        expect(model.columnStates[1].reason).toBe('other-schema');
        expect(
            collectSourceTables([{table: 'orders', column: 'id'}], {
                viewNames: new Set(),
                contextSchemas: ['public'],
            }),
        ).toEqual([]);
    });

    it('keeps tables that differ only in case apart', () => {
        expect(getSourceTableKey({schema: 'shop', table: 'Orders'})).not.toBe(
            getSourceTableKey({schema: 'shop', table: 'orders'}),
        );
        expect(getSourceTableKey({schema: 'SHOP', table: 'orders'})).toBe(
            getSourceTableKey({schema: 'shop', table: 'orders'}),
        );
    });

    it('sees LATERAL after a comma as a derived table', () => {
        expect(hasDerivedTable('SELECT * FROM orders o, LATERAL (SELECT 1) x')).toBe(true);
    });
});

describe('isJoinCellLocked', () => {
    // A LEFT JOIN: the second row has no customer.
    const model = buildJoinEditModel(joinInput())!;
    const rows: unknown[][] = [
        [1, 10, 7, 'Ann'],
        [2, 20, null, null],
    ];

    it('locks locked columns in every row', () => {
        expect(isJoinCellLocked(model, rows[0], 0)).toBe(true);
        expect(isJoinCellLocked(model, rows[0], 2)).toBe(true);
    });

    it('opens editable columns', () => {
        expect(isJoinCellLocked(model, rows[0], 1)).toBe(false);
        expect(isJoinCellLocked(model, rows[0], 3)).toBe(false);
    });

    it('locks the cells of a table that has no row, and only those', () => {
        expect(isJoinCellLocked(model, rows[1], 3)).toBe(true);
        expect(isJoinCellLocked(model, rows[1], 1)).toBe(false);
    });
});

describe('findSiblingRowIdentities', () => {
    // Three orders of one customer, and a second customer: a 1:N join.
    const model = buildJoinEditModel(joinInput())!;
    const rows: unknown[][] = [
        [1, 10, 7, 'Ann'],
        [2, 20, 7, 'Ann'],
        [3, 30, 7, 'Ann'],
        [4, 40, 8, 'Bob'],
    ];
    const identityOf = (row: unknown[]) => ({id: row[0], 'id (2)': row[2]});

    it('finds the other rows that show the same parent row', () => {
        const siblings = findSiblingRowIdentities(model, rows, identityOf(rows[0]), 'name');

        expect(siblings).toEqual([identityOf(rows[1]), identityOf(rows[2])]);
    });

    it('finds nothing for a column of the child table', () => {
        expect(findSiblingRowIdentities(model, rows, identityOf(rows[0]), 'total')).toEqual([]);
    });

    it('finds nothing for a row that is shown once', () => {
        expect(findSiblingRowIdentities(model, rows, identityOf(rows[3]), 'name')).toEqual([]);
    });

    it('finds nothing for a locked column', () => {
        expect(findSiblingRowIdentities(model, rows, identityOf(rows[0]), 'id')).toEqual([]);
    });

    it('needs no siblings when only the parent table is editable', () => {
        const parentOnly = buildJoinEditModel(
            joinInput({
                columns: ['total', 'id', 'name'],
                sources: [
                    src('orders', 'total', {table_alias: 'o'}),
                    src('customers', 'id', {table_alias: 'c'}),
                    src('customers', 'name', {table_alias: 'c'}),
                ],
            }),
        )!;
        const parentRows: unknown[][] = [
            [10, 7, 'Ann'],
            [20, 7, 'Ann'],
        ];

        // The identity is the customer's key alone, so both rows share it.
        expect(parentOnly.pkLabels).toEqual(['id']);
        expect(findSiblingRowIdentities(parentOnly, parentRows, {id: 7}, 'name')).toEqual([]);
    });
});

describe('planJoinUpdates', () => {
    const model = buildJoinEditModel(joinInput())!;

    it('writes each change to the table it came from', () => {
        const updates = planJoinUpdates(model, [
            {pkVal: {id: 1, 'id (2)': 7}, colName: 'total', newVal: 99},
            {pkVal: {id: 1, 'id (2)': 7}, colName: 'name', newVal: 'Anna'},
        ]);

        expect(updates.map((u) => [u.target.table, u.pkMap, u.column, u.newVal])).toEqual([
            ['orders', {id: 1}, 'total', 99],
            ['customers', {id: 7}, 'name', 'Anna'],
        ]);
    });

    it('writes a parent row once, however many result rows show it', () => {
        const updates = planJoinUpdates(model, [
            {pkVal: {id: 1, 'id (2)': 7}, colName: 'name', newVal: 'Anna'},
            {pkVal: {id: 2, 'id (2)': 7}, colName: 'name', newVal: 'Anna'},
            {pkVal: {id: 3, 'id (2)': 7}, colName: 'name', newVal: 'Anna'},
        ]);

        expect(updates).toHaveLength(1);
        expect(updates[0]).toMatchObject({column: 'name', pkMap: {id: 7}, newVal: 'Anna'});
    });

    it('skips locked columns, unknown labels and rows without a key', () => {
        expect(
            planJoinUpdates(model, [
                {pkVal: {id: 1, 'id (2)': 7}, colName: 'id', newVal: 5},
                {pkVal: {id: 1, 'id (2)': 7}, colName: 'nope', newVal: 5},
                {pkVal: {id: 1, 'id (2)': null}, colName: 'name', newVal: 'x'},
            ]),
        ).toEqual([]);
    });

    it('keeps a change to NULL', () => {
        const updates = planJoinUpdates(model, [
            {pkVal: {id: 1, 'id (2)': 7}, colName: 'total', newVal: null},
        ]);

        expect(updates[0].newVal).toBeNull();
    });

    it('keeps a primary key column called __proto__ as an own field', () => {
        const odd: SourceTableMetadata = {
            columns: [col('__proto__', {is_pk: true}), col('name')],
        };
        const oddModel = buildJoinEditModel(
            joinInput({
                columns: ['id', 'total', '__proto__', 'name'],
                sources: [
                    src('orders', 'id', {table_alias: 'o'}),
                    src('orders', 'total', {table_alias: 'o'}),
                    src('odd', '__proto__', {table_alias: 'x'}),
                    src('odd', 'name', {table_alias: 'x'}),
                ],
                tables: tables([
                    [src('orders', 'id'), orders],
                    [src('odd', 'id'), odd],
                ]),
            }),
        )!;

        const [update] = planJoinUpdates(oddModel, [
            {
                pkVal: Object.fromEntries([
                    ['id', 1],
                    ['__proto__', 5],
                ]),
                colName: 'name',
                newVal: 'x',
            },
        ]);

        expect(Object.keys(update.pkMap)).toEqual(['__proto__']);
        expect(Object.getOwnPropertyDescriptor(update.pkMap, '__proto__')?.value).toBe(5);
    });

    describe('a table that appears twice (self-join)', () => {
        const employees: SourceTableMetadata = {
            columns: [col('id', {is_pk: true}), col('name'), col('manager_id')],
        };
        const selfModel = buildJoinEditModel(
            joinInput({
                columns: ['id', 'name', 'id', 'name'],
                sources: [
                    src('employees', 'id', {table_alias: 'e'}),
                    src('employees', 'name', {table_alias: 'e'}),
                    src('employees', 'id', {table_alias: 'm'}),
                    src('employees', 'name', {table_alias: 'm'}),
                ],
                tables: tables([[src('employees', 'id'), employees]]),
                sql: 'SELECT e.id, e.name, m.id, m.name FROM employees e JOIN employees m ON m.id = e.manager_id',
            }),
        )!;
        // Employee 1 is `e` in the first row and the manager `m` in the second.
        const asEmployee = {pkVal: {id: 1, 'id (2)': 2}, colName: 'name'};
        const asManager = {pkVal: {id: 3, 'id (2)': 1}, colName: 'name (2)'};

        it('writes a row shown under both aliases once when the values agree', () => {
            const updates = planJoinUpdates(selfModel, [
                {...asEmployee, newVal: 'Ann'},
                {...asManager, newVal: 'Ann'},
            ]);

            expect(updates).toHaveLength(1);
            expect(updates[0]).toMatchObject({pkMap: {id: 1}, column: 'name', newVal: 'Ann'});
        });

        it('refuses two different values for the same row and column', () => {
            expect(() =>
                planJoinUpdates(selfModel, [
                    {...asEmployee, newVal: 'Ann'},
                    {...asManager, newVal: 'Anna'},
                ]),
            ).toThrow(JoinUpdateConflictError);
        });

        it('names the table and column it refuses', () => {
            const conflict = (() => {
                try {
                    planJoinUpdates(selfModel, [
                        {...asEmployee, newVal: 'Ann'},
                        {...asManager, newVal: 'Anna'},
                    ]);
                } catch (e) {
                    return e;
                }
            })();

            expect(conflict).toMatchObject({table: 'employees', column: 'name'});
        });

        it('keeps different rows apart', () => {
            const updates = planJoinUpdates(selfModel, [
                {...asEmployee, newVal: 'Ann'},
                {pkVal: {id: 3, 'id (2)': 2}, colName: 'name (2)', newVal: 'Bo'},
            ]);

            expect(updates.map((u) => u.pkMap)).toEqual([{id: 1}, {id: 2}]);
        });
    });
});

describe('resolveJoinChange', () => {
    const model = buildJoinEditModel(joinInput())!;

    it('resolves a change the save writes', () => {
        expect(
            resolveJoinChange(model, {
                pkVal: {id: 1, 'id (2)': 7},
                colName: 'name',
                newVal: 'Anna',
            }),
        ).toMatchObject({column: 'name', pkMap: {id: 7}});
    });

    it('returns null for what the save drops, so the caller can keep it pending', () => {
        expect(
            resolveJoinChange(model, {pkVal: {id: 1, 'id (2)': 7}, colName: 'id', newVal: 5}),
        ).toBeNull();
        expect(
            resolveJoinChange(model, {
                pkVal: {id: 1, 'id (2)': null},
                colName: 'name',
                newVal: 'x',
            }),
        ).toBeNull();
    });
});

describe('removeJoinCellCopies', () => {
    const model = buildJoinEditModel(joinInput())!;
    const entry = (id: number, changes: Record<string, unknown>) => ({
        pkOriginalValue: {id, 'id (2)': 7},
        changes,
    });
    // Orders 1 and 2 belong to customer 7: the name edit is staged on both rows.
    const pending = {
        a: entry(1, {name: 'Anna', total: '99'}),
        b: entry(2, {name: 'Anna'}),
        c: entry(3, {name: 'Bo'}),
    };

    it('clears a table row cell on every result row that shows it', () => {
        const cells = joinWriteCells(model, [
            {pkVal: {id: 1, 'id (2)': 7}, colName: 'name', newVal: 'Anna'},
        ]);

        const next = removeJoinCellCopies(model, pending, cells);

        // The copy on order 2 goes; order 1 keeps the edit nobody wrote (`total`)
        // and order 3 keeps a different value for the same cell.
        expect(next).toEqual({a: entry(1, {total: '99'}), c: entry(3, {name: 'Bo'})});
    });

    it('leaves the input alone and ignores changes the save would drop', () => {
        const cells = joinWriteCells(model, [
            {pkVal: {id: 1, 'id (2)': 7}, colName: 'id', newVal: 5},
        ]);

        expect(cells.size).toBe(0);
        expect(removeJoinCellCopies(model, pending, cells)).toEqual(pending);
        expect(pending.a.changes).toEqual({name: 'Anna', total: '99'});
    });

    it('clears every selected value of a cell a self-join shows under two aliases', () => {
        const employees: SourceTableMetadata = {
            columns: [col('id', {is_pk: true}), col('name')],
        };
        const selfModel = buildJoinEditModel(
            joinInput({
                columns: ['id', 'name', 'id', 'name'],
                sources: [
                    src('employees', 'id', {table_alias: 'e'}),
                    src('employees', 'name', {table_alias: 'e'}),
                    src('employees', 'id', {table_alias: 'm'}),
                    src('employees', 'name', {table_alias: 'm'}),
                ],
                tables: tables([[src('employees', 'id'), employees]]),
                sql: 'SELECT e.id, e.name, m.id, m.name FROM employees e CROSS JOIN employees m',
            }),
        )!;
        const at = (e: number, m: number, changes: Record<string, unknown>) => ({
            pkOriginalValue: {id: e, 'id (2)': m},
            changes,
        });
        // Employee 1 is `e` on rows (1,1) and (1,2) and `m` on (1,1) and (2,1).
        const pendingSelf = {
            r11: at(1, 1, {name: 'Ann', 'name (2)': 'Bo'}),
            r12: at(1, 2, {name: 'Ann'}),
            r21: at(2, 1, {'name (2)': 'Bo'}),
        };
        const cells = joinWriteCells(selfModel, [
            {pkVal: pendingSelf.r11.pkOriginalValue, colName: 'name', newVal: 'Ann'},
            {pkVal: pendingSelf.r11.pkOriginalValue, colName: 'name (2)', newVal: 'Bo'},
        ]);

        expect(removeJoinCellCopies(selfModel, pendingSelf, cells)).toEqual({});
    });
});
