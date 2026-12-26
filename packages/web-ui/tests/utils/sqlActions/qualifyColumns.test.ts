import {describe, expect, it} from 'vitest';
import type {DriverCapabilities} from '@/types/plugins';
import {
    findQualifyEdits,
    findQualifyTables,
    qualifyColumns,
} from '@/utils/sqlActions/qualifyColumns';

const COLUMNS = {
    users: ['id', 'email', 'name', 'user'],
    orders: ['id', 'user_id', 'total', 'created_at', 'status'],
    'shop.customers': ['id', 'name', 'year'],
    'rpt.orders': ['id', 'customer_id', 'amount'],
    'Order Items': ['id', 'Qty'],
};

const qualify = (sql: string, dialect = 'postgres', tableColumns = COLUMNS) =>
    qualifyColumns(sql, {tableColumns}, dialect);

const bracketCapabilities: DriverCapabilities = {
    schemas: false,
    views: true,
    routines: false,
    file_based: false,
    folder_based: false,
    identifier_quote: '[',
    alter_primary_key: false,
    sql_dialect: 'generic',
};

describe('qualifyColumns', () => {
    describe('qualifyColumns', () => {
        it('qualifies the select list, WHERE and JOIN ... ON with the one table that has the column (Postgres)', () => {
            expect(
                qualify(
                    "SELECT email, total FROM users u JOIN orders o ON user_id = u.id WHERE status = 'x'",
                ),
            ).toBe(
                "SELECT u.email, o.total FROM users u JOIN orders o ON o.user_id = u.id WHERE o.status = 'x'",
            );
        });

        it('qualifies across schemas and databases (MySQL)', () => {
            expect(
                qualify(
                    'SELECT name, amount FROM rpt.orders r JOIN shop.customers c ON customer_id = c.id',
                    'mysql',
                ),
            ).toBe(
                'SELECT c.name, r.amount FROM rpt.orders r JOIN shop.customers c ON r.customer_id = c.id',
            );
        });

        it('uses the table name without an alias, comma joins included (SQLite)', () => {
            expect(
                qualify(
                    'SELECT email, total FROM users, orders WHERE user_id = users.id',
                    'sqlite',
                ),
            ).toBe(
                'SELECT users.email, orders.total FROM users, orders WHERE orders.user_id = users.id',
            );
        });

        it('leaves a column found in several tables, or in none, alone', () => {
            expect(qualify('SELECT id, missing FROM users u JOIN orders o ON user_id = u.id')).toBe(
                'SELECT id, missing FROM users u JOIN orders o ON o.user_id = u.id',
            );
            // A self-join has every column twice.
            expect(qualify('SELECT total FROM orders o JOIN orders o2 ON o2.id = o.id')).toBe(
                'SELECT total FROM orders o JOIN orders o2 ON o2.id = o.id',
            );
        });

        it('never touches strings, comments, aliases or keywords', () => {
            expect(
                qualify(
                    "SELECT email -- email\n, /* total */ 'name' AS name, user, email e FROM users WHERE email LIKE '%email%'",
                ),
            ).toBe(
                "SELECT users.email -- email\n, /* total */ 'name' AS name, user, users.email e FROM users WHERE users.email LIKE '%email%'",
            );
        });

        it('never touches ORDER BY, GROUP BY, HAVING or a window', () => {
            const sql =
                'SELECT status AS s, count(*) AS n FROM orders WHERE total > 0 GROUP BY status HAVING sum(total) > 1 WINDOW w AS (ORDER BY status) ORDER BY created_at';
            expect(qualify(sql)).toBe(
                sql
                    .replace('status AS', 'orders.status AS')
                    .replace('total > 0', 'orders.total > 0'),
            );
        });

        it('keeps result column names: only lone columns and expressions with AS in the list', () => {
            expect(
                qualify(
                    'SELECT created_at, YEAR(created_at), YEAR(created_at) AS y, total + 1 t, (SELECT max(id) FROM users WHERE email = status) FROM orders',
                    'mysql',
                ),
            ).toBe(
                'SELECT orders.created_at, YEAR(created_at), YEAR(orders.created_at) AS y, total + 1 t, (SELECT max(id) FROM users WHERE email = status) FROM orders',
            );
        });

        it('skips function names, casts, typed literals, named arguments and EXTRACT fields', () => {
            expect(
                qualify(
                    "SELECT status(1) AS a, total::int AS b, CAST(total AS numeric) AS c, DATE '2024-01-01' AS d, EXTRACT(year FROM created_at) AS e, f(status => 1) AS g, f(status := 1) AS h FROM orders",
                ),
            ).toBe(
                "SELECT status(1) AS a, orders.total::int AS b, CAST(orders.total AS numeric) AS c, DATE '2024-01-01' AS d, EXTRACT(year FROM created_at) AS e, f(status => 1) AS g, f(status := 1) AS h FROM orders",
            );
        });

        it('leaves orderings inside calls and window clauses alone', () => {
            expect(
                qualify(
                    'SELECT GROUP_CONCAT(email ORDER BY name) AS e, ROW_NUMBER() OVER (PARTITION BY name ORDER BY email) AS r, count(*) OVER w AS c FROM users',
                    'mysql',
                ),
            ).toBe(
                'SELECT GROUP_CONCAT(users.email ORDER BY name) AS e, ROW_NUMBER() OVER (PARTITION BY name ORDER BY email) AS r, count(*) OVER w AS c FROM users',
            );
        });

        it('qualifies each query block with its own tables, inner names first', () => {
            expect(
                qualify(
                    "SELECT email FROM users WHERE id IN (SELECT user_id FROM orders WHERE total > 1 AND email = 'a')",
                ),
            ).toBe(
                "SELECT users.email FROM users WHERE users.id IN (SELECT orders.user_id FROM orders WHERE orders.total > 1 AND email = 'a')",
            );
        });

        it('only uses the tables a join condition can see', () => {
            // `email` is in `users`, joined after this condition or before the comma.
            const unchanged = [
                "SELECT 1 FROM orders o JOIN logs l ON email = 'x' JOIN users u ON u.id = o.user_id",
                "SELECT 1 FROM users u, orders o JOIN logs l ON email = 'x'",
                'SELECT 1 FROM users a JOIN orders b JOIN logs c ON a.id = b.id ON email = 1',
            ];
            const columns = {...COLUMNS, logs: ['id', 'note']};
            for (const sql of unchanged) {
                expect(qualifyColumns(sql, {tableColumns: columns}, 'postgres')).toBe(sql);
            }
            expect(
                qualifyColumns(
                    "SELECT 1 FROM users u JOIN logs l ON email = 'x'",
                    {tableColumns: columns},
                    'postgres',
                ),
            ).toBe("SELECT 1 FROM users u JOIN logs l ON u.email = 'x'");
        });

        it('leaves blocks over a CTE, a derived table, a NATURAL/USING join or unknown FROM text alone', () => {
            const unchanged = [
                'WITH u AS (SELECT 1 AS id) SELECT id FROM u',
                'SELECT email FROM users NATURAL JOIN orders',
                'SELECT email FROM users JOIN orders USING (id)',
                'SELECT email FROM unknown_table, users',
                "SELECT email FROM users FOR SYSTEM_TIME AS OF '2024-01-01' u",
                'SELECT email FROM users u PIVOT (max(id) FOR name IN (a)) p',
            ];
            for (const sql of unchanged) expect(qualify(sql)).toBe(sql);
            // Only the derived table's own block is known.
            expect(
                qualify(
                    'SELECT email FROM users JOIN (SELECT user_id FROM orders) x ON x.user_id = users.id',
                ),
            ).toBe(
                'SELECT email FROM users JOIN (SELECT orders.user_id FROM orders) x ON x.user_id = users.id',
            );
        });

        it('reads table hints after the alias (MySQL index hints, SQL Server WITH)', () => {
            expect(
                qualify('SELECT email FROM users u USE INDEX (PRIMARY) WHERE name = 1', 'mysql'),
            ).toBe('SELECT u.email FROM users u USE INDEX (PRIMARY) WHERE u.name = 1');
            expect(qualify('SELECT email FROM users u WITH (NOLOCK)', 'mssql')).toBe(
                'SELECT u.email FROM users u WITH (NOLOCK)',
            );
        });

        it('writes the qualifier as the alias is written: backticks, double quotes, brackets and plugin quotes', () => {
            expect(qualify('SELECT `Qty`, "Qty", qty FROM `Order Items` oi', 'mysql')).toBe(
                'SELECT oi.`Qty`, "Qty", oi.qty FROM `Order Items` oi',
            );
            expect(qualify('SELECT "Qty" FROM "Order Items" AS "Line Items"')).toBe(
                'SELECT "Line Items"."Qty" FROM "Order Items" AS "Line Items"',
            );
            expect(qualify('SELECT [Qty] FROM [Order Items] AS [oi]', 'mssql')).toBe(
                'SELECT [oi].[Qty] FROM [Order Items] AS [oi]',
            );
            expect(
                qualifyColumns(
                    'SELECT qty FROM [Order Items] [Line Items]',
                    {tableColumns: {'Order Items': ['qty']}, capabilities: bracketCapabilities},
                    'generic',
                ),
            ).toBe('SELECT [Line Items].qty FROM [Order Items] [Line Items]');
        });

        it('matches names as the dialect does: Postgres folds to lower case, MySQL ignores case', () => {
            expect(qualify('SELECT "qty", "Qty", QTY FROM "Order Items" oi')).toBe(
                'SELECT "qty", oi."Qty", QTY FROM "Order Items" oi',
            );
            expect(qualify('SELECT QTY, Email FROM `Order Items` oi, users u', 'mysql')).toBe(
                'SELECT oi.QTY, u.Email FROM `Order Items` oi, users u',
            );
            // As in the formatter, other dialects try the exact name, then any case;
            // a quoted name is folded nowhere.
            expect(qualify('SELECT Email, email FROM users', 'generic')).toBe(
                'SELECT users.Email, users.email FROM users',
            );
            expect(qualify('SELECT `EMAIL` FROM users', 'mysql')).toBe(
                'SELECT users.`EMAIL` FROM users',
            );
            expect(qualify('SELECT qty, "QTY" FROM t', 'oracle', {T: ['QTY']})).toBe(
                'SELECT t.qty, t."QTY" FROM t',
            );
            expect(qualify('SELECT "qty" FROM t', 'oracle', {T: ['QTY']})).toBe(
                'SELECT "qty" FROM t',
            );
        });

        it('parses each statement of a script on its own', () => {
            expect(qualify('SELECT email FROM users;\nSELECT total FROM orders', 'mysql')).toBe(
                'SELECT users.email FROM users;\nSELECT orders.total FROM orders',
            );
            expect(qualify('SELECT email FROM users\nSELECT total FROM orders')).toBe(
                'SELECT users.email FROM users\nSELECT orders.total FROM orders',
            );
        });

        it('stops at the INSERT parts around an INSERT ... SELECT', () => {
            expect(
                qualify(
                    'INSERT INTO t (email) SELECT email FROM users ON DUPLICATE KEY UPDATE email = VALUES(email)',
                    'mysql',
                ),
            ).toBe(
                'INSERT INTO t (email) SELECT users.email FROM users ON DUPLICATE KEY UPDATE email = VALUES(email)',
            );
        });

        it('only qualifies names inside the range', () => {
            const sql = 'SELECT email FROM users;\nSELECT email FROM users';
            const start = sql.indexOf('\n') + 1;
            expect(
                qualifyColumns(sql, {tableColumns: COLUMNS}, 'postgres', {
                    range: {start, end: sql.length},
                }),
            ).toBe('SELECT email FROM users;\nSELECT users.email FROM users');
        });
    });

    describe('review cases (MySQL 5.7): the text stays as it was where a qualifier could break it', () => {
        const REVIEW = {
            orders: ['id', 'user_id', 'total', 'created_at', 'status'],
            users: ['id', 'name', 'date'],
            porders: ['id', 'total', 'status'],
        };
        const my = (sql: string) => qualifyColumns(sql, {tableColumns: REVIEW}, 'mysql');

        it('1. keeps the global ORDER BY of a UNION', () => {
            expect(
                my('SELECT id, total FROM orders UNION SELECT id, 0 FROM users ORDER BY id'),
            ).toBe(
                'SELECT orders.id, orders.total FROM orders UNION SELECT users.id, 0 FROM users ORDER BY id',
            );
        });

        it('2. sees string aliases, with or without AS, as output names', () => {
            for (const alias of ["AS 'total'", 'AS "total"', "'total'"]) {
                const sql = `SELECT sum(total) ${alias}, user_id FROM orders GROUP BY user_id ORDER BY total`;
                expect(my(sql)).toBe(sql.replace(', user_id', ', orders.user_id'));
            }
        });

        it('3. never takes a type in CONVERT for a column', () => {
            const sql =
                'SELECT CONVERT(created_at, DATE) AS d FROM orders o JOIN users u ON u.id = o.user_id';
            expect(my(sql)).toBe(sql);
        });

        it('4. reads the alias after PARTITION (...)', () => {
            expect(my("SELECT total FROM porders PARTITION (p0, p1) o WHERE status = 'x'")).toBe(
                "SELECT o.total FROM porders PARTITION (p0, p1) o WHERE o.status = 'x'",
            );
        });

        it('5. keeps the result column name of an expression without alias', () => {
            const sql = 'SELECT YEAR(created_at), y.c FROM (SELECT YEAR(created_at) FROM orders) y';
            expect(my(sql)).toBe(sql);
            expect(my('SELECT YEAR(date) FROM users')).toBe('SELECT YEAR(date) FROM users');
        });
    });

    describe('a column named top and quoted names right after a keyword', () => {
        const TOP = {t: ['top', 'x', 'y']};
        const run = (sql: string, dialect: string) =>
            qualifyColumns(sql, {tableColumns: TOP}, dialect);

        it('reads top as a column outside SQL Server', () => {
            for (const op of ['+', '-', '*', '>', 'AND', '=']) {
                const sql = `SELECT top ${op} x FROM t`;
                expect(run(sql, 'mysql')).toBe(sql);
            }
            expect(run('SELECT top AS y FROM t WHERE y = 1', 'mysql')).toBe(
                'SELECT t.top AS y FROM t WHERE y = 1',
            );
            expect(run('SELECT top + x FROM t', 'mssql')).toBe('SELECT top + x FROM t');
        });

        it('skips a SQL Server TOP n, TOP (n) and TOP @n and qualifies the first item after it', () => {
            for (const top of ['TOP 5', 'TOP (5)', 'TOP @n']) {
                expect(run(`SELECT ${top} x FROM t WHERE x = 1`, 'mssql')).toBe(
                    `SELECT ${top} t.x FROM t WHERE t.x = 1`,
                );
            }
            expect(run('SELECT TOP 5 PERCENT WITH TIES x FROM t WHERE x = 1', 'mssql')).toBe(
                'SELECT TOP 5 PERCENT WITH TIES t.x FROM t WHERE t.x = 1',
            );
        });

        it('adds a space when the qualifier would join the word before it', () => {
            expect(run('SELECT"x" FROM t', 'postgres')).toBe('SELECT t."x" FROM t');
            expect(run('SELECT x FROM t WHERE 1 = 1 AND[x] = 1', 'mssql')).toBe(
                'SELECT t.x FROM t WHERE 1 = 1 AND t.[x] = 1',
            );
            expect(run('SELECT x FROM t WHERE 1 = 1 OR`x` = 1', 'mysql')).toBe(
                'SELECT t.x FROM t WHERE 1 = 1 OR t.`x` = 1',
            );
        });
    });

    describe('review cases: names the parser must not misread', () => {
        it('reads IS [NOT] DISTINCT FROM as an operator, not as the FROM clause', () => {
            const tableColumns = {t: ['a', 'b', 'id', 'email']};
            expect(
                qualify('SELECT a IS DISTINCT FROM b AS d FROM t', 'postgres', tableColumns),
            ).toBe('SELECT t.a IS DISTINCT FROM t.b AS d FROM t');
            expect(
                findQualifyTables('SELECT a IS NOT DISTINCT FROM b AS d FROM t', 'postgres'),
            ).toEqual([{name: 't'}]);
            expect(
                qualify(
                    'SELECT id FROM t WHERE id IS NOT DISTINCT FROM email',
                    'postgres',
                    tableColumns,
                ),
            ).toBe('SELECT t.id FROM t WHERE t.id IS NOT DISTINCT FROM t.email');
        });

        it('reads a column called start, lock or connect after a dot as a name, not a clause', () => {
            const tableColumns = {
                users: ['id', 'name'],
                orders: ['id', 'start'],
                items: ['order_id', 'name'],
            };
            const sql =
                'SELECT name FROM users u JOIN orders o ON o.start = u.id JOIN items i ON i.order_id = o.id';
            expect(qualify(sql, 'postgres', tableColumns)).toBe(sql);
        });

        it('leaves a block alone when a ClickHouse join word may be an alias (t ASOF JOIN u)', () => {
            const tableColumns = {users: ['email', 'ts'], orders: ['ts', 'total']};
            for (const words of ['ASOF', 'SEMI', 'ANY LEFT', 'GLOBAL ANY', 'ARRAY']) {
                const sql = `SELECT email FROM users ${words} JOIN orders ON users.ts >= orders.ts`;
                expect(qualify(sql, 'generic', tableColumns)).toBe(sql);
            }
            expect(
                qualify(
                    'SELECT email FROM users AS asof JOIN orders ON true',
                    'generic',
                    tableColumns,
                ),
            ).toBe('SELECT asof.email FROM users AS asof JOIN orders ON true');
        });

        it('leaves a PostgreSQL U&"name" identifier whole, and still qualifies x & 1', () => {
            const tableColumns = {t: ['x']};
            expect(
                qualify('SELECT x FROM t WHERE U&"x" = 1 AND u&"x" = 2', 'postgres', tableColumns),
            ).toBe('SELECT t.x FROM t WHERE U&"x" = 1 AND u&"x" = 2');
            expect(
                qualify('SELECT x FROM t WHERE U & x = 1 AND x&1 = 1', 'postgres', tableColumns),
            ).toBe('SELECT t.x FROM t WHERE U & t.x = 1 AND t.x&1 = 1');
        });

        it('counts only the columns the dialect matches (Postgres: email is not "Email")', () => {
            const tableColumns = {a: ['email'], b: ['Email']};
            expect(qualify('SELECT email FROM a JOIN b ON true', 'postgres', tableColumns)).toBe(
                'SELECT a.email FROM a JOIN b ON true',
            );
            expect(qualify('SELECT email FROM a JOIN b ON true', 'mysql', tableColumns)).toBe(
                'SELECT email FROM a JOIN b ON true',
            );
        });

        it('leaves a table whose name holds a dot alone: "a.b" is not a.b', () => {
            const sql = 'SELECT total FROM a.b; SELECT email FROM "a.b"';
            expect(findQualifyTables(sql, 'postgres')).toEqual([{name: 'b', schema: 'a'}]);
            expect(qualify(sql, 'postgres', {'a.b': ['email', 'total']})).toBe(
                'SELECT b.total FROM a.b; SELECT email FROM "a.b"',
            );
        });

        it('matches a column only when the names differ at most in ASCII case (SQLite)', () => {
            const tableColumns = {outer_t: ['ä'], inner_t: ['Ä', 'Id']};
            expect(
                qualify(
                    'SELECT (SELECT "ä" FROM inner_t) AS nested FROM outer_t',
                    'sqlite',
                    tableColumns,
                ),
            ).toBe('SELECT (SELECT "ä" FROM inner_t) AS nested FROM outer_t');
            expect(qualify('SELECT ID FROM inner_t', 'sqlite', tableColumns)).toBe(
                'SELECT inner_t.ID FROM inner_t',
            );
        });
    });

    describe('findQualifyEdits', () => {
        it('inserts the qualifier before the column and never rewrites it', () => {
            expect(
                findQualifyEdits('SELECT Email FROM users', {tableColumns: COLUMNS}, 'mysql'),
            ).toEqual([{start: 7, end: 7, text: 'users.'}]);
        });

        it('does nothing without metadata or text', () => {
            expect(findQualifyEdits('SELECT email FROM users', undefined)).toEqual([]);
            expect(findQualifyEdits('SELECT email FROM users', {})).toEqual([]);
            expect(findQualifyEdits('  ', {tableColumns: COLUMNS})).toEqual([]);
        });
    });

    describe('findQualifyTables', () => {
        it('lists the tables of every block, schema-qualified, without CTEs', () => {
            expect(
                findQualifyTables(
                    'WITH c AS (SELECT 1) SELECT * FROM rpt.orders r JOIN shop.customers c2 ON 1=1, c WHERE id IN (SELECT id FROM Users)',
                    'mysql',
                ),
            ).toEqual([
                {schema: 'rpt', name: 'orders'},
                {schema: 'shop', name: 'customers'},
                {name: 'Users'},
            ]);
        });

        it('folds unquoted table names as the dialect stores them', () => {
            const sql = 'SELECT email FROM Users u JOIN users v ON true JOIN "Users" w ON true';
            expect(findQualifyTables(sql, 'postgres')).toEqual([{name: 'users'}, {name: 'Users'}]);
            expect(findQualifyTables('SELECT email FROM Rpt.Orders', 'postgres')).toEqual([
                {schema: 'rpt', name: 'orders'},
            ]);
            expect(qualify('SELECT email FROM Users WHERE Name = 1')).toBe(
                'SELECT Users.email FROM Users WHERE Users.Name = 1',
            );
        });

        it('only lists the blocks that overlap the range', () => {
            const sql = 'SELECT * FROM users;\nSELECT * FROM orders';
            expect(
                findQualifyTables(sql, 'postgres', null, {start: sql.length - 3, end: sql.length}),
            ).toEqual([{name: 'orders'}]);
            expect(findQualifyTables('', 'postgres')).toEqual([]);
        });
    });
});
