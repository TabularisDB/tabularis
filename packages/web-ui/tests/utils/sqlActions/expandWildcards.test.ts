import {describe, expect, it} from 'vitest';
import type {DriverCapabilities} from '@/types/plugins';
import {
    expandWildcards,
    findWildcardEdits,
    findTableWildcards,
    findWildcardTables,
} from '@/utils/sqlActions/expandWildcards';
import {tokenizeScript} from '@/utils/sqlActions/tokens';

const COLUMNS = {
    users: ['id', 'email'],
    orders: ['id', 'user_id', 'total'],
    'sales.invoices': ['id', 'amount'],
};

describe('expandWildcards', () => {
    describe('expandWildcards', () => {
        it('expands a bare * over one table without qualifiers', () => {
            expect(
                expandWildcards('SELECT * FROM users WHERE id = 1', {tableColumns: COLUMNS}),
            ).toBe('SELECT id, email FROM users WHERE id = 1');
        });

        it('qualifies a bare * over joined tables with their aliases (Postgres)', () => {
            const sql = 'SELECT * FROM users u JOIN orders AS o ON o.user_id = u.id';
            expect(expandWildcards(sql, {tableColumns: COLUMNS}, 'postgres')).toBe(
                'SELECT u.id, u.email, o.id, o.user_id, o.total FROM users u JOIN orders AS o ON o.user_id = u.id',
            );
        });

        it('expands t.* with only that table and keeps the other items (MySQL)', () => {
            const sql = 'SELECT o.*, u.email FROM `users` u LEFT JOIN orders o ON o.user_id = u.id';
            expect(expandWildcards(sql, {tableColumns: COLUMNS}, 'mysql')).toBe(
                'SELECT o.id, o.user_id, o.total, u.email FROM `users` u LEFT JOIN orders o ON o.user_id = u.id',
            );
        });

        it('qualifies by table name when a joined table has no alias (SQLite)', () => {
            const sql = 'SELECT * FROM users, orders WHERE orders.user_id = users.id';
            expect(expandWildcards(sql, {tableColumns: COLUMNS}, 'sqlite')).toBe(
                'SELECT users.id, users.email, orders.id, orders.user_id, orders.total FROM users, orders WHERE orders.user_id = users.id',
            );
        });

        it('quotes columns per dialect and plugin identifier_quote', () => {
            const tableColumns = {users: ['id', 'First Name', 'order']};
            expect(expandWildcards('SELECT * FROM users', {tableColumns}, 'postgres')).toBe(
                'SELECT id, "First Name", "order" FROM users',
            );
            expect(expandWildcards('SELECT * FROM users', {tableColumns}, 'mysql')).toBe(
                'SELECT id, `First Name`, `order` FROM users',
            );
            const capabilities: DriverCapabilities = {
                schemas: false,
                views: true,
                routines: false,
                file_based: false,
                folder_based: false,
                identifier_quote: '[',
                alter_primary_key: false,
                sql_dialect: 'generic',
            };
            expect(
                expandWildcards('SELECT * FROM users', {tableColumns, capabilities}, 'generic'),
            ).toBe('SELECT id, [First Name], [order] FROM users');
        });

        it('expands each statement and subquery on its own', () => {
            const sql =
                'SELECT * FROM users;\nSELECT id FROM orders WHERE user_id IN (SELECT u.* FROM users u)';
            expect(expandWildcards(sql, {tableColumns: COLUMNS}, 'postgres')).toBe(
                'SELECT id, email FROM users;\nSELECT id FROM orders WHERE user_id IN (SELECT u.id, u.email FROM users u)',
            );
        });

        it('parses statements written without a semicolon between them on their own', () => {
            const sql =
                'SELECT * FROM orders o JOIN users u ON u.id = o.user_id\nSELECT u.* FROM users u';
            expect(expandWildcards(sql, {tableColumns: COLUMNS}, 'mysql')).toBe(
                'SELECT o.id, o.user_id, o.total, u.id, u.email FROM orders o JOIN users u ON u.id = o.user_id\nSELECT u.id, u.email FROM users u',
            );
        });

        it('uses the schema.table key for schema-qualified tables', () => {
            expect(
                expandWildcards('SELECT DISTINCT * FROM sales.invoices', {tableColumns: COLUMNS}),
            ).toBe('SELECT DISTINCT id, amount FROM sales.invoices');
        });

        it('never rewrites a * inside strings or comments', () => {
            const sql =
                "SELECT 'SELECT * FROM users' AS q FROM users -- SELECT * FROM users\n/* SELECT * FROM orders */";
            expect(expandWildcards(sql, {tableColumns: COLUMNS}, 'postgres')).toBe(sql);
            const mysql = 'SELECT "SELECT * FROM users" FROM users # SELECT * FROM users';
            expect(expandWildcards(mysql, {tableColumns: COLUMNS}, 'mysql')).toBe(mysql);
        });

        it('leaves * alone when a table has no metadata', () => {
            expect(expandWildcards('SELECT * FROM users')).toBe('SELECT * FROM users');
            expect(expandWildcards('SELECT * FROM users', {tableColumns: {}})).toBe(
                'SELECT * FROM users',
            );
            const joined = 'SELECT * FROM users u JOIN audit a ON a.user_id = u.id';
            expect(expandWildcards(joined, {tableColumns: COLUMNS})).toBe(joined);
            // `u.*` still expands: only its own table needs metadata.
            expect(
                expandWildcards('SELECT u.*, a.* FROM users u JOIN audit a ON a.user_id = u.id', {
                    tableColumns: COLUMNS,
                }),
            ).toBe('SELECT u.id, u.email, a.* FROM users u JOIN audit a ON a.user_id = u.id');
        });

        it('leaves * alone over CTEs, derived tables, NATURAL and USING joins', () => {
            const unchanged = [
                'WITH users AS (SELECT 1 AS n) SELECT * FROM users',
                'SELECT * FROM (SELECT id FROM users) t',
                'SELECT * FROM users u JOIN (SELECT id FROM orders) o ON o.id = u.id',
                'SELECT * FROM users u LEFT JOIN (SELECT id FROM orders) o ON o.id = u.id',
                'SELECT * FROM users NATURAL JOIN orders',
                'SELECT * FROM users JOIN orders USING (id)',
                'SELECT x.* FROM users u',
                'SELECT count(*) FROM users',
                'SELECT 2 * 3 FROM users',
            ];
            for (const sql of unchanged) {
                expect(expandWildcards(sql, {tableColumns: COLUMNS}, 'postgres')).toBe(sql);
            }
        });
        it('leaves * alone over a three-part name, whose database it cannot load', () => {
            const sql = 'SELECT * FROM otherdb.dbo.users';
            const tableColumns = {'dbo.users': ['id', 'email']};
            expect(expandWildcards(sql, {tableColumns}, 'mssql')).toBe(sql);
            expect(findWildcardTables(sql, 'mssql')).toEqual([]);
        });

        it('leaves a bare * alone when two joined tables share a qualifier', () => {
            const tableColumns = {'a.users': ['id'], 'b.users': ['id', 'email']};
            const sql = 'SELECT * FROM a.users JOIN b.users ON a.users.id = b.users.id';
            expect(expandWildcards(sql, {tableColumns}, 'mysql')).toBe(sql);
            expect(
                expandWildcards('SELECT * FROM a.users x JOIN b.users y ON x.id = y.id', {
                    tableColumns,
                }),
            ).toBe('SELECT x.id, y.id, y.email FROM a.users x JOIN b.users y ON x.id = y.id');
        });

        it('leaves a bare * alone over PIVOT and UNPIVOT', () => {
            const tableColumns = {sales: ['month', 'amount']};
            const unchanged = [
                'SELECT * FROM sales PIVOT (SUM(amount) FOR month IN ([1], [2])) AS p',
                'SELECT * FROM sales UNPIVOT (amount FOR month IN ([1], [2])) AS u',
            ];
            for (const sql of unchanged) {
                expect(expandWildcards(sql, {tableColumns}, 'mssql')).toBe(sql);
            }
        });

        it('never drops a table joined after a FOR hint (MySQL index hints)', () => {
            const unchanged = [
                'SELECT * FROM users u USE INDEX FOR JOIN (PRIMARY) JOIN orders o ON o.user_id = u.id',
                'SELECT * FROM users u FORCE INDEX FOR ORDER BY (PRIMARY) JOIN orders o ON o.user_id = u.id',
                'SELECT * FROM users u IGNORE INDEX FOR GROUP BY (PRIMARY) JOIN orders o ON o.user_id = u.id',
            ];
            for (const sql of unchanged) {
                expect(expandWildcards(sql, {tableColumns: COLUMNS}, 'mysql')).toBe(sql);
            }
            // `o.*` still expands: the table after the hint is still read.
            const qualified =
                'SELECT o.* FROM users u USE INDEX FOR JOIN (PRIMARY) JOIN orders o ON o.user_id = u.id';
            expect(expandWildcards(qualified, {tableColumns: COLUMNS}, 'mysql')).toBe(
                'SELECT o.id, o.user_id, o.total FROM users u USE INDEX FOR JOIN (PRIMARY) JOIN orders o ON o.user_id = u.id',
            );
        });

        it('never drops a table joined after FOR SYSTEM_TIME (SQL Server)', () => {
            const tableColumns = {a: ['y'], b: ['x']};
            const unchanged = [
                'SELECT * FROM a FOR SYSTEM_TIME ALL JOIN b ON a.y = b.x',
                "SELECT * FROM a FOR SYSTEM_TIME AS OF '2024-01-01' JOIN b ON a.y = b.x",
                "SELECT * FROM a FOR SYSTEM_TIME AS OF '2024-01-01' AS t JOIN b ON t.y = b.x",
                "SELECT * FROM a FOR SYSTEM_TIME BETWEEN '2024-01-01' AND '2025-01-01' JOIN b ON a.y = b.x",
            ];
            for (const sql of unchanged) {
                expect(expandWildcards(sql, {tableColumns}, 'mssql')).toBe(sql);
            }
            expect(
                expandWildcards('SELECT b.* FROM a FOR SYSTEM_TIME ALL JOIN b ON a.y = b.x', {
                    tableColumns,
                }),
            ).toBe('SELECT b.x FROM a FOR SYSTEM_TIME ALL JOIN b ON a.y = b.x');
        });

        it('still expands * before a FOR locking or output clause', () => {
            const clauses = [
                'FOR UPDATE',
                'FOR UPDATE OF users',
                'FOR SHARE',
                'FOR NO KEY UPDATE',
                'FOR KEY SHARE',
                'FOR READ ONLY',
                'FOR XML PATH',
                'FOR JSON AUTO',
                'FOR BROWSE',
            ];
            for (const clause of clauses) {
                expect(
                    expandWildcards(`SELECT * FROM users ${clause}`, {tableColumns: COLUMNS}),
                ).toBe(`SELECT id, email FROM users ${clause}`);
            }
        });

        it('reads ClickHouse FINAL, SAMPLE and PREWHERE as keywords, not aliases', () => {
            const expand = (sql: string) => expandWildcards(sql, {tableColumns: COLUMNS});
            expect(expand('SELECT * FROM users FINAL')).toBe('SELECT id, email FROM users FINAL');
            expect(expand('SELECT * FROM users PREWHERE id = 1')).toBe(
                'SELECT id, email FROM users PREWHERE id = 1',
            );
            // `final` is also a valid alias elsewhere, so no qualifier is guessed.
            const joined = 'SELECT * FROM users FINAL JOIN orders ON 1 = 1';
            expect(expand(joined)).toBe(joined);
            expect(expand('SELECT users.* FROM users FINAL JOIN orders ON 1 = 1')).toBe(
                'SELECT users.id, users.email FROM users FINAL JOIN orders ON 1 = 1',
            );
            const sampled = 'SELECT * FROM users SAMPLE 1/10 OFFSET 1/2 JOIN orders ON 1 = 1';
            expect(expand(sampled)).toBe(sampled);
        });

        it('reads SQLite INDEXED BY and NOT INDEXED as hints, not aliases', () => {
            const expand = (sql: string) => expandWildcards(sql, {tableColumns: COLUMNS}, 'sqlite');
            expect(
                expand(
                    'SELECT * FROM users INDEXED BY idx_users JOIN orders o ON o.user_id = users.id',
                ),
            ).toBe(
                'SELECT users.id, users.email, o.id, o.user_id, o.total FROM users INDEXED BY idx_users JOIN orders o ON o.user_id = users.id',
            );
            expect(expand('SELECT * FROM users NOT INDEXED JOIN orders o ON 1 = 1')).toBe(
                'SELECT users.id, users.email, o.id, o.user_id, o.total FROM users NOT INDEXED JOIN orders o ON 1 = 1',
            );
            // `indexed` without `BY` is still an alias.
            expect(expand('SELECT indexed.* FROM users indexed')).toBe(
                'SELECT indexed.id, indexed.email FROM users indexed',
            );
        });

        it('never drops the tables joined after an alias named like a clause', () => {
            for (const alias of ['prewhere', 'offset', 'qualify', 'start']) {
                const sql = `SELECT * FROM users ${alias} JOIN orders o ON o.user_id = ${alias}.id`;
                expect(expandWildcards(sql, {tableColumns: COLUMNS}, 'sqlite')).toBe(sql);
                const listed = `SELECT * FROM users ${alias}, orders o`;
                expect(expandWildcards(listed, {tableColumns: COLUMNS}, 'sqlite')).toBe(listed);
            }
        });

        it('keeps a comment between the qualifier and *', () => {
            const sqls = [
                'SELECT u./* keep */* FROM users u',
                'SELECT u -- keep\n.* FROM users u',
                'SELECT u.-- keep\n* FROM users u',
            ];
            for (const sql of sqls) {
                expect(expandWildcards(sql, {tableColumns: COLUMNS}, 'sqlite')).toBe(sql);
            }
            expect(expandWildcards('SELECT u . * FROM users u', {tableColumns: COLUMNS})).toBe(
                'SELECT u.id, u.email FROM users u',
            );
        });

        it('reads the CTEs after a SEARCH or CYCLE clause (Postgres)', () => {
            const sqls = [
                'WITH RECURSIVE walk(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM walk WHERE n < 2) SEARCH DEPTH FIRST BY n SET ord,\nusers AS (SELECT 1 AS n)\nSELECT * FROM users',
                'WITH RECURSIVE walk(n) AS (SELECT 1) CYCLE n, m SET is_cycle TO true DEFAULT false USING path, users AS (SELECT 1 AS n) SELECT * FROM users',
                'WITH RECURSIVE walk(n) AS (SELECT 1) SEARCH BREADTH FIRST BY n, m SET ord CYCLE n SET c USING p, users AS (SELECT 1 AS n) SELECT * FROM users',
            ];
            for (const sql of sqls) {
                expect(expandWildcards(sql, {tableColumns: COLUMNS}, 'postgres')).toBe(sql);
                expect(findWildcardTables(sql, 'postgres')).toEqual([]);
            }
        });

        it('reads a table in another schema than the one the script creates', () => {
            const tableColumns = {'public.users': ['id'], users: ['id']};
            const sql = 'CREATE TABLE scratch.users (n INT);\nSELECT * FROM public.users';
            expect(expandWildcards(sql, {tableColumns}, 'postgres')).toBe(
                'CREATE TABLE scratch.users (n INT);\nSELECT id FROM public.users',
            );
            for (const ref of ['users', 'scratch.users', 'SCRATCH.users']) {
                const local = `CREATE TABLE scratch.users (n INT);\nSELECT * FROM ${ref}`;
                expect(expandWildcards(local, {tableColumns}, 'postgres')).toBe(local);
            }
            // A CREATE without a schema may be in any schema.
            const unqualified = 'CREATE TABLE users (n INT);\nSELECT * FROM public.users';
            expect(expandWildcards(unqualified, {tableColumns}, 'postgres')).toBe(unqualified);
        });

        it('leaves * alone over MATERIALIZED CTEs and CTEs with a comment before the body', () => {
            const unchanged = [
                'WITH users AS MATERIALIZED (SELECT 1 AS n) SELECT * FROM users',
                'WITH x AS (SELECT 1), users AS NOT MATERIALIZED (SELECT 1 AS n) SELECT * FROM users',
                'WITH users AS /* cached */ (SELECT 1 AS n) SELECT * FROM users',
                'WITH users (n) AS -- one row\n(SELECT 1) SELECT * FROM users',
            ];
            for (const sql of unchanged) {
                expect(expandWildcards(sql, {tableColumns: COLUMNS}, 'postgres')).toBe(sql);
                expect(findWildcardTables(sql, 'postgres')).toEqual([]);
            }
        });

        it('leaves * alone over a table the script creates before the statement', () => {
            const sql = 'CREATE TEMPORARY TABLE users (n INT);\nSELECT * FROM users';
            expect(expandWildcards(sql, {tableColumns: COLUMNS}, 'mysql')).toBe(sql);
            expect(findWildcardTables(sql, 'mysql')).toEqual([]);
            // Before the CREATE, and inside its own AS SELECT, the existing table is read.
            const before =
                'SELECT * FROM users;\nCREATE TEMPORARY TABLE IF NOT EXISTS users AS SELECT * FROM users';
            expect(expandWildcards(before, {tableColumns: COLUMNS}, 'mysql')).toBe(
                'SELECT id, email FROM users;\nCREATE TEMPORARY TABLE IF NOT EXISTS users AS SELECT id, email FROM users',
            );
        });

        it('only reads own entries of tableColumns', () => {
            for (const name of ['constructor', 'hasOwnProperty', 'toString', '__proto__']) {
                const sql = `SELECT * FROM ${name}`;
                expect(expandWildcards(sql, {tableColumns: COLUMNS}, 'mysql')).toBe(sql);
            }
            expect(
                expandWildcards('SELECT * FROM constructor', {tableColumns: {constructor: ['id']}}),
            ).toBe('SELECT id FROM constructor');
        });

        it('keeps a quoted name apart from the same name in another case (Postgres)', () => {
            const tableColumns = {Users: ['Id']};
            expect(expandWildcards('SELECT * FROM users', {tableColumns}, 'postgres')).toBe(
                'SELECT * FROM users',
            );
            expect(expandWildcards('SELECT * FROM "Users"', {tableColumns}, 'postgres')).toBe(
                'SELECT "Id" FROM "Users"',
            );
        });

        it('folds unquoted table names as the dialect stores them', () => {
            const tableColumns = {
                users: ['id'],
                Users: ['Id'],
                USERS: ['ID'],
                'sales.invoices': ['amount'],
            };
            // PostgreSQL folds unquoted names to lower case, Oracle to upper case.
            expect(expandWildcards('SELECT * FROM Users', {tableColumns}, 'postgres')).toBe(
                'SELECT id FROM Users',
            );
            expect(
                expandWildcards('SELECT * FROM Sales.Invoices', {tableColumns}, 'postgres'),
            ).toBe('SELECT amount FROM Sales.Invoices');
            expect(expandWildcards('SELECT * FROM users', {tableColumns}, 'oracle')).toBe(
                'SELECT ID FROM users',
            );
            // MySQL keeps the name as written.
            expect(expandWildcards('SELECT * FROM Users', {tableColumns}, 'mysql')).toBe(
                'SELECT Id FROM Users',
            );
        });
    });

    describe('TOP', () => {
        it('expands * after TOP n, TOP (n) PERCENT and WITH TIES (mssql)', () => {
            const ctx = {tableColumns: COLUMNS};
            expect(expandWildcards('SELECT TOP 5 * FROM users', ctx, 'mssql')).toBe(
                'SELECT TOP 5 id, email FROM users',
            );
            expect(
                expandWildcards('SELECT TOP (10) PERCENT WITH TIES * FROM users', ctx, 'mssql'),
            ).toBe('SELECT TOP (10) PERCENT WITH TIES id, email FROM users');
        });

        it('reads top.* as the columns of a table or alias named top', () => {
            expect(
                expandWildcards('SELECT top.* FROM users top', {tableColumns: COLUMNS}, 'postgres'),
            ).toBe('SELECT top.id, top.email FROM users top');
        });
    });

    describe('same output as before the FROM parser was shared', () => {
        const TABLES = {...COLUMNS, t: ['id', 'x']};

        it.each([
            [
                'mssql',
                'SELECT * FROM users u OPTION (RECOMPILE)',
                'SELECT id, email FROM users u OPTION (RECOMPILE)',
            ],
            [
                'mssql',
                'SELECT * FROM users u JOIN orders o ON o.user_id = u.id OPTION (RECOMPILE)',
                'SELECT u.id, u.email, o.id, o.user_id, o.total FROM users u JOIN orders o ON o.user_id = u.id OPTION (RECOMPILE)',
            ],
            [
                'generic',
                'SELECT * FROM users u GLOBAL JOIN orders o ON o.user_id = u.id',
                'SELECT u.id, u.email, o.id, o.user_id, o.total FROM users u GLOBAL JOIN orders o ON o.user_id = u.id',
            ],
            [
                'generic',
                'SELECT * FROM users u ASOF JOIN orders o ON o.user_id = u.id',
                'SELECT u.id, u.email, o.id, o.user_id, o.total FROM users u ASOF JOIN orders o ON o.user_id = u.id',
            ],
            [
                'generic',
                'SELECT * FROM users u LEFT SEMI JOIN orders o ON o.user_id = u.id',
                'SELECT * FROM users u LEFT SEMI JOIN orders o ON o.user_id = u.id',
            ],
            [
                'postgres',
                'SELECT * FROM users u, unnest(u.tags) WITH ORDINALITY',
                'SELECT * FROM users u, unnest(u.tags) WITH ORDINALITY',
            ],
            [
                'postgres',
                'SELECT u.* FROM users u, unnest(u.tags) WITH ORDINALITY AS a(v, n)',
                'SELECT u.id, u.email FROM users u, unnest(u.tags) WITH ORDINALITY AS a(v, n)',
            ],
            [
                'postgres',
                'SELECT * FROM users u JOIN orders o JOIN t ON t.id = o.id ON o.user_id = u.id',
                'SELECT u.id, u.email, o.id, o.user_id, o.total, t.id, t.x FROM users u JOIN orders o JOIN t ON t.id = o.id ON o.user_id = u.id',
            ],
            [
                'postgres',
                'SELECT DISTINCT ON (id) * FROM users',
                'SELECT DISTINCT ON (id) * FROM users',
            ],
            [
                'mysql',
                'SELECT * FROM users u USE INDEX FOR JOIN (PRIMARY) JOIN orders o ON o.user_id = u.id',
                'SELECT * FROM users u USE INDEX FOR JOIN (PRIMARY) JOIN orders o ON o.user_id = u.id',
            ],
            [
                'mysql',
                'SELECT * FROM users u FORCE INDEX FOR ORDER BY (PRIMARY)',
                'SELECT * FROM users u FORCE INDEX FOR ORDER BY (PRIMARY)',
            ],
            ['mssql', 'SELECT TOP 5 * FROM users', 'SELECT TOP 5 id, email FROM users'],
        ])('%s: %s', (dialect, sql, expected) => {
            expect(expandWildcards(sql, {tableColumns: TABLES}, dialect)).toBe(expected);
        });

        it('qualifies with the alias after a MySQL PARTITION list, not the table name', () => {
            const sql = 'SELECT * FROM users PARTITION (p0) u JOIN orders o ON o.user_id = u.id';
            expect(expandWildcards(sql, {tableColumns: TABLES}, 'mysql')).toBe(
                'SELECT u.id, u.email, o.id, o.user_id, o.total FROM users PARTITION (p0) u JOIN orders o ON o.user_id = u.id',
            );
            expect(
                expandWildcards(
                    'SELECT u.* FROM users PARTITION (p0) u',
                    {tableColumns: TABLES},
                    'mysql',
                ),
            ).toBe('SELECT u.id, u.email FROM users PARTITION (p0) u');
        });

        it('keeps reading the FROM clause after a column called start, lock or connect', () => {
            const sql =
                'SELECT * FROM users u JOIN t ON t.lock = u.id JOIN orders o ON o.id = t.id';
            expect(expandWildcards(sql, {tableColumns: TABLES}, 'postgres')).toBe(
                'SELECT u.id, u.email, t.id, t.x, o.id, o.user_id, o.total FROM users u JOIN t ON t.lock = u.id JOIN orders o ON o.id = t.id',
            );
        });

        it('reads IS [NOT] DISTINCT FROM in the select list as an operator, not the FROM clause', () => {
            const sql = 'SELECT *, id IS NOT DISTINCT FROM user_id AS same FROM orders';
            expect(expandWildcards(sql, {tableColumns: TABLES}, 'postgres')).toBe(
                'SELECT id, user_id, total, id IS NOT DISTINCT FROM user_id AS same FROM orders',
            );
        });
    });

    describe('findWildcardEdits', () => {
        it('returns edits only for items inside the range', () => {
            const sql = 'SELECT * FROM users;\nSELECT * FROM orders';
            const second = sql.indexOf('SELECT * FROM orders');
            expect(
                findWildcardEdits(sql, {tableColumns: COLUMNS}, 'postgres', {
                    range: {start: second, end: sql.length},
                }),
            ).toEqual([{start: second + 7, end: second + 8, text: 'id, user_id, total'}]);
        });

        it('returns no edits without metadata', () => {
            expect(findWildcardEdits('SELECT * FROM users', undefined)).toEqual([]);
        });
    });

    describe('findWildcardTables', () => {
        it('lists the tables of selects with * items, without CTEs', () => {
            const sql =
                'WITH recent AS (SELECT 1) SELECT u.*, i.*, r.* FROM users u JOIN sales.invoices i ON true JOIN recent r ON true;\nSELECT id FROM orders';
            expect(findWildcardTables(sql, 'postgres')).toEqual([
                {name: 'users'},
                {name: 'invoices', schema: 'sales'},
            ]);
        });

        it('lists no table for a * that Expand leaves alone', () => {
            const sql = 'SELECT * FROM users JOIN (SELECT 1 AS n) d ON true';
            expect(findWildcardTables(sql, 'postgres')).toEqual([]);
        });

        it('limits the tables to the * items inside the range', () => {
            const sql = 'SELECT * FROM users;\nSELECT * FROM orders';
            expect(findWildcardTables(sql, 'mysql', null, {start: 0, end: 20})).toEqual([
                {name: 'users'},
            ]);
        });

        it('lists only the table a qualified * names', () => {
            const sql =
                'SELECT o.*, u.email FROM users u JOIN orders o ON true JOIN sales.invoices i ON true';
            expect(findWildcardTables(sql, 'postgres')).toEqual([{name: 'orders'}]);
            const mixed = 'SELECT o.*, * FROM users u JOIN orders o ON true';
            expect(findWildcardTables(mixed, 'postgres')).toEqual([
                {name: 'orders'},
                {name: 'users'},
            ]);
        });

        it('lists names that differ only in case once each', () => {
            const sql = 'SELECT * FROM "Users" a JOIN users b ON true';
            expect(findWildcardTables(sql, 'postgres')).toEqual([{name: 'Users'}, {name: 'users'}]);
        });

        it('folds unquoted names per dialect, so one table is listed once', () => {
            const sql = 'SELECT * FROM Users a JOIN users b ON true JOIN "Users" c ON true';
            expect(findWildcardTables(sql, 'postgres')).toEqual([{name: 'users'}, {name: 'Users'}]);
            expect(findWildcardTables('SELECT * FROM Sales.Invoices', 'postgres')).toEqual([
                {name: 'invoices', schema: 'sales'},
            ]);
            expect(findWildcardTables('SELECT * FROM users', 'oracle')).toEqual([{name: 'USERS'}]);
            expect(findWildcardTables('SELECT * FROM Users', 'mysql')).toEqual([{name: 'Users'}]);
        });

        it('unquotes quoted table names', () => {
            expect(findWildcardTables('SELECT * FROM `user list`', 'mysql')).toEqual([
                {name: 'user list'},
            ]);
        });
    });

    describe('findTableWildcards', () => {
        const find = (sql: string, dialect = 'postgres') =>
            findTableWildcards(sql, dialect, tokenizeScript(sql, dialect)).map(({start, end}) =>
                sql.slice(start, end),
            );

        it('lists only the * items Expand SELECT * can rewrite', () => {
            expect(find('SELECT *, u.* FROM users u JOIN (SELECT 1 AS n) d ON true')).toEqual([
                'u.*',
            ]);
        });

        it('leaves out items over CTEs, derived tables, script tables and EXISTS tests', () => {
            expect(find('WITH c AS (SELECT 1) SELECT * FROM c')).toEqual([]);
            expect(find('SELECT d.* FROM (SELECT 1 AS n) d')).toEqual([]);
            expect(find('CREATE TABLE t (n INT);\nSELECT * FROM t')).toEqual([]);
            expect(find('SELECT id FROM users WHERE NOT EXISTS (SELECT * FROM orders)')).toEqual(
                [],
            );
        });

        it('only reads the statements the filter accepts', () => {
            const sql = 'INSERT INTO t SELECT * FROM users;\nSELECT * FROM orders';
            const script = tokenizeScript(sql, 'postgres');
            const ranges = findTableWildcards(
                sql,
                'postgres',
                script,
                (tokens) => tokens[0]?.upper === 'SELECT',
            );
            expect(ranges).toEqual([{start: sql.lastIndexOf('*'), end: sql.lastIndexOf('*') + 1}]);
        });
    });
});
