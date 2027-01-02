import {describe, it, expect} from 'vitest';
import {
    parseTablesFromQuery,
    getCurrentStatement,
    isDestructiveWithoutWhere,
    classifyDangerousQuery,
    isDangerousQuery,
    isReadOnlyQuery,
    type SqlAnalysisDialect,
} from '@/utils/sqlAnalysis';

// Inputs that name PostgreSQL, and inputs that leave the dialect unknown.
// `Generic` is how an unrecognized plugin dialect can arrive from the backend.
const POSTGRES_INPUTS = ['postgres', 'postgresql', {sql_dialect: 'postgres'}] as const;
const UNKNOWN_INPUTS = [
    undefined,
    'generic',
    {sql_dialect: 'generic'},
    {sql_dialect: 'Generic'},
    {sql_dialect: undefined},
] as const;

describe('sqlAnalysis utils', () => {
    describe('parseTablesFromQuery', () => {
        it('should return null for empty queries or queries without table references', () => {
            expect(parseTablesFromQuery('')).toBeNull();
            expect(parseTablesFromQuery('SELECT 1')).toBeNull();
        });

        it('should extract the INSERT target table', () => {
            const result = parseTablesFromQuery('INSERT INTO orders (');
            expect(result?.get('orders')?.name).toBe('orders');
        });

        it('should extract INSERT variants: without INTO, IGNORE, REPLACE', () => {
            expect(parseTablesFromQuery('INSERT orders VALUES (1)')?.get('orders')?.name).toBe(
                'orders',
            );
            expect(parseTablesFromQuery('INSERT IGNORE INTO orders (')?.get('orders')?.name).toBe(
                'orders',
            );
            expect(parseTablesFromQuery('REPLACE INTO orders (')?.get('orders')?.name).toBe(
                'orders',
            );
        });

        it('should extract a schema-qualified INSERT target', () => {
            const ref = parseTablesFromQuery('INSERT INTO blog_demo.posts (')?.get('posts');
            expect(ref?.name).toBe('posts');
            expect(ref?.schema).toBe('blog_demo');
        });

        it('should extract a quoted INSERT target', () => {
            expect(
                parseTablesFromQuery('INSERT INTO "AccountEventLog" (')?.get('AccountEventLog')
                    ?.name,
            ).toBe('AccountEventLog');
            expect(parseTablesFromQuery('INSERT INTO `orders` (')?.get('orders')?.name).toBe(
                'orders',
            );
        });

        it('should extract the UPDATE target table, with and without alias', () => {
            expect(parseTablesFromQuery('UPDATE t SET c=1')?.get('t')?.name).toBe('t');
            expect(parseTablesFromQuery('UPDATE users SET ')?.get('users')?.name).toBe('users');
            expect(parseTablesFromQuery('UPDATE users u SET ')?.get('u')?.name).toBe('users');
        });

        it('should combine UPDATE target with FROM tables (postgres UPDATE ... FROM)', () => {
            const result = parseTablesFromQuery(
                'UPDATE users u SET name = o.name FROM orders o WHERE o.user_id = u.id',
            );
            expect(result?.get('u')?.name).toBe('users');
            expect(result?.get('o')?.name).toBe('orders');
        });

        it('leaves the target out when only the FROM list is asked for', () => {
            const sql =
                'UPDATE users u SET name = o.name FROM orders o JOIN items i ON i.id = o.id';
            expect([...(parseTablesFromQuery(sql)?.keys() ?? [])]).toEqual(['u', 'o', 'i']);
            expect([...(parseTablesFromQuery(sql, {fromListOnly: true})?.keys() ?? [])]).toEqual([
                'o',
                'i',
            ]);
            expect(
                parseTablesFromQuery('INSERT INTO users (id) ', {fromListOnly: true}),
            ).toBeNull();
        });

        it('should not treat FOR UPDATE or ON DUPLICATE KEY UPDATE as targets', () => {
            const forUpdate = parseTablesFromQuery('SELECT * FROM orders FOR UPDATE OF orders');
            expect(forUpdate?.size).toBe(1);
            expect(forUpdate?.get('orders')?.name).toBe('orders');

            const dupKey = parseTablesFromQuery(
                'INSERT INTO orders (id) VALUES (1) ON DUPLICATE KEY UPDATE total = 0',
            );
            expect(dupKey?.get('orders')?.name).toBe('orders');
            expect(dupKey?.has('total')).toBe(false);
        });

        it('should extract simple table name', () => {
            const result = parseTablesFromQuery('SELECT * FROM users');
            expect(result).not.toBeNull();
            expect(result?.get('users')?.name).toBe('users');
        });

        it('should extract table with alias', () => {
            const result = parseTablesFromQuery('SELECT * FROM users u');
            expect(result?.get('u')?.name).toBe('users');
        });

        it('should extract table with AS alias', () => {
            const result = parseTablesFromQuery('SELECT * FROM users AS u');
            expect(result?.get('u')?.name).toBe('users');
        });

        it('should extract multiple tables (JOIN)', () => {
            const sql = 'SELECT * FROM users u JOIN posts p ON u.id = p.user_id';
            const result = parseTablesFromQuery(sql);
            expect(result?.get('u')?.name).toBe('users');
            expect(result?.get('p')?.name).toBe('posts');
        });

        it('should handle backticks', () => {
            const result = parseTablesFromQuery('SELECT * FROM `my_table` `mt`');
            expect(result?.get('mt')?.name).toBe('my_table');
        });

        it('should handle complex joins', () => {
            const sql = `
            SELECT * FROM orders o
            LEFT JOIN users u ON o.user_id = u.id
            INNER JOIN products p ON o.prod_id = p.id
        `;
            const result = parseTablesFromQuery(sql);
            expect(result?.get('o')?.name).toBe('orders');
            expect(result?.get('u')?.name).toBe('users');
            expect(result?.get('p')?.name).toBe('products');
        });

        it('does not register a keyword as an alias when it follows a table name', () => {
            // Unaliased JOIN: both tables keyed by their own name, JOIN not an alias.
            const r = parseTablesFromQuery('SELECT * FROM users JOIN orders');
            expect(r?.get('users')?.name).toBe('users');
            expect(r?.get('orders')?.name).toBe('orders');
            expect(r?.has('join')).toBe(false);

            // JOIN-type keywords must not become aliases of the preceding table.
            const left = parseTablesFromQuery('SELECT * FROM a LEFT JOIN b ON a.id = b.a_id');
            expect(left?.get('a')?.name).toBe('a');
            expect(left?.get('b')?.name).toBe('b');
            expect(left?.has('left')).toBe(false);

            const natural = parseTablesFromQuery('SELECT * FROM t NATURAL JOIN u');
            expect(natural?.get('t')?.name).toBe('t');
            expect(natural?.get('u')?.name).toBe('u');
            expect(natural?.has('natural')).toBe(false);

            // Trailing clause keywords that can legally follow a table name.
            const forUpdate = parseTablesFromQuery('SELECT * FROM orders FOR UPDATE');
            expect(forUpdate?.get('orders')?.name).toBe('orders');
            expect(forUpdate?.has('for')).toBe(false);
        });

        it('keeps schema on qualified refs across a JOIN', () => {
            const r = parseTablesFromQuery('SELECT * FROM db1.users JOIN db2.orders ON 1 = 1');
            expect(r?.get('users')).toEqual({name: 'users', schema: 'db1', qualifier: 'users'});
            expect(r?.get('orders')).toEqual({name: 'orders', schema: 'db2', qualifier: 'orders'});
        });

        it('keeps how the query refers to each table, as written', () => {
            const r = parseTablesFromQuery(
                'SELECT * FROM Orders O JOIN shop."Order Details" AS "My D" ON 1 = 1 ' +
                    'JOIN `line items` ON 1 = 1 JOIN Customers ON ',
            );
            // The key and the name are normalized; the qualifier keeps case and quotes.
            expect(r?.get('o')).toEqual({name: 'orders', schema: undefined, qualifier: 'O'});
            expect(r?.get('My D')).toEqual({
                name: 'Order Details',
                schema: 'shop',
                qualifier: '"My D"',
            });
            expect(r?.get('line items')?.qualifier).toBe('`line items`');
            expect(r?.get('customers')?.qualifier).toBe('Customers');

            expect(parseTablesFromQuery('UPDATE Users U SET ')?.get('u')?.qualifier).toBe('U');
            expect(parseTablesFromQuery('INSERT INTO Users (')?.get('users')?.qualifier).toBe(
                'Users',
            );
        });

        // MySQL keeps the case of an unquoted name, and holds `Clients` and
        // `clients` as two tables where its file system tells them apart.
        it('keeps an unquoted name as written when asked to', () => {
            const r = parseTablesFromQuery('SELECT * FROM Shop.Clients C JOIN Deals ON 1 = 1', {
                keepUnquotedCase: true,
            });
            // The map is still keyed by the alias, or the table name, in lower case.
            expect(r?.get('c')).toEqual({name: 'Clients', schema: 'Shop', qualifier: 'C'});
            expect(r?.get('deals')).toEqual({name: 'Deals', qualifier: 'Deals'});
            expect(
                parseTablesFromQuery('UPDATE Clients SET ', {keepUnquotedCase: true})?.get(
                    'clients',
                ),
            ).toEqual({name: 'Clients', qualifier: 'Clients'});

            // Without the option it is lowercased, as PostgreSQL reads it.
            expect(parseTablesFromQuery('SELECT * FROM Shop.Clients C')?.get('c')).toEqual({
                name: 'clients',
                schema: 'shop',
                qualifier: 'C',
            });
        });

        it('should extract PostgreSQL double-quoted table with alias', () => {
            const result = parseTablesFromQuery('SELECT ael. FROM "AccountEventLog" ael');
            expect(result?.get('ael')?.name).toBe('AccountEventLog');
        });

        it('should extract schema-qualified table with alias', () => {
            const result = parseTablesFromQuery('SELECT u. FROM public.users u');
            expect(result?.get('u')?.name).toBe('users');
            expect(result?.get('u')?.schema).toBe('public');
        });

        it('should extract comma-separated FROM tables', () => {
            const result = parseTablesFromQuery('SELECT * FROM users u, orders o');
            expect(result?.get('u')?.name).toBe('users');
            expect(result?.get('o')?.name).toBe('orders');
        });
    });

    describe('getCurrentStatement', () => {
        // Mock monaco model
        const createMockModel = (text: string) => ({
            getValue: () => text,
            getOffsetAt: (pos: {lineNumber: number; column: number}) => {
                // Simple mock: assumes text is single line or simple multiline logic
                // For accurate testing we'd need a real text buffer, but for this logic
                // we can approximate if we only use single line tests or controlled inputs.
                // Let's implement a simple line/col to offset mapper.
                const lines = text.split('\n');
                let offset = 0;
                for (let i = 0; i < pos.lineNumber - 1; i++) {
                    offset += lines[i].length + 1; // +1 for \n
                }
                offset += pos.column - 1;
                return offset;
            },
        });

        it('should return full text for short single queries', () => {
            const text = 'SELECT * FROM users';
            const model = createMockModel(text);
            const stmt = getCurrentStatement(model, {lineNumber: 1, column: 5});
            expect(stmt).toBe(text);
        });

        it('should extract current statement between semicolons', () => {
            // We need text > 500 chars to trigger logic
            const padding = ' '.repeat(500);
            const text = `SELECT 1; SELECT * FROM users; SELECT 2 -- ${padding}`;
            const model = createMockModel(text);
            // Cursor in the middle query
            // SELECT 1; [cursor here] SELECT * FROM users; SELECT 2
            // Length of 'SELECT 1; ' is 10.
            // Cursor at char 12 roughly.
            const stmt = getCurrentStatement(model, {lineNumber: 1, column: 15});
            expect(stmt).toBe('SELECT * FROM users');
        });

        it('should handle cursor at the end of statement', () => {
            const padding = ' '.repeat(500);
            const text = `SELECT * FROM users; -- ${padding}`;
            const model = createMockModel(text);
            const stmt = getCurrentStatement(model, {lineNumber: 1, column: 20});
            expect(stmt).toBe('SELECT * FROM users');
        });

        it('should handle multiline strings', () => {
            const padding = ' '.repeat(500);
            const text = `SELECT 1;
SELECT * FROM users
WHERE id = 1;
SELECT 2; -- ${padding}`;
            const model = createMockModel(text);
            // Cursor in middle of WHERE clause (Line 3)
            const stmt = getCurrentStatement(model, {lineNumber: 3, column: 5});
            const expected = `SELECT * FROM users
WHERE id = 1`;
            expect(stmt).toBe(expected);
        });
    });

    describe('isDestructiveWithoutWhere', () => {
        it('flags DELETE with no WHERE clause', () => {
            expect(isDestructiveWithoutWhere('DELETE FROM users')).toBe(true);
            expect(isDestructiveWithoutWhere('delete from users;')).toBe(true);
        });

        it('flags UPDATE with no WHERE clause', () => {
            expect(isDestructiveWithoutWhere('UPDATE users SET active = 0')).toBe(true);
        });

        it('does not flag DELETE/UPDATE with a top-level WHERE clause', () => {
            expect(isDestructiveWithoutWhere('DELETE FROM users WHERE id = 1')).toBe(false);
            expect(isDestructiveWithoutWhere('UPDATE users SET active = 0 WHERE id = 1')).toBe(
                false,
            );
        });

        it('does not flag SELECT/INSERT/other statement types', () => {
            expect(isDestructiveWithoutWhere('SELECT * FROM users')).toBe(false);
            expect(isDestructiveWithoutWhere('INSERT INTO users (id) VALUES (1)')).toBe(false);
            expect(isDestructiveWithoutWhere('TRUNCATE TABLE users')).toBe(false);
        });

        it('ignores WHERE that only appears inside a subquery', () => {
            const sql =
                "UPDATE users SET status = (SELECT status FROM defaults WHERE key = 'default')";
            expect(isDestructiveWithoutWhere(sql)).toBe(true);
        });

        it('ignores WHERE-like text inside comments and string literals', () => {
            expect(isDestructiveWithoutWhere('DELETE FROM users -- WHERE id = 1')).toBe(true);
            expect(isDestructiveWithoutWhere('DELETE FROM users /* WHERE id = 1 */')).toBe(true);
            expect(isDestructiveWithoutWhere("UPDATE users SET note = 'no WHERE here'")).toBe(true);
        });

        it('handles leading whitespace and multi-line statements', () => {
            const sql = `\n  UPDATE users\n  SET active = 0\n`;
            expect(isDestructiveWithoutWhere(sql)).toBe(true);
        });

        it('does not let a backslash-escaped quote hide a real WHERE, or fake one out of string content', () => {
            // No real WHERE: the escaped quote must not prematurely close the string
            // and expose the literal "WHERE clause" text inside it as a top-level WHERE.
            expect(
                isDestructiveWithoutWhere(
                    "UPDATE logs SET msg = 'don\\'t forget to add a WHERE clause'",
                ),
            ).toBe(true);
            // A real WHERE after a backslash-escaped string is still detected.
            expect(
                isDestructiveWithoutWhere("UPDATE logs SET msg = 'it\\'s fine' WHERE id = 1"),
            ).toBe(false);
        });

        it('flags a data-modifying CTE with no WHERE on its final statement', () => {
            expect(
                isDestructiveWithoutWhere(
                    'WITH ids AS (SELECT id FROM stale_users) DELETE FROM users',
                ),
            ).toBe(true);
            expect(
                isDestructiveWithoutWhere(
                    'WITH ids AS (SELECT id FROM stale_users) DELETE FROM users WHERE id IN (SELECT id FROM ids)',
                ),
            ).toBe(false);
            // A CTE feeding a plain SELECT is not destructive at all.
            expect(
                isDestructiveWithoutWhere(
                    'WITH ids AS (SELECT id FROM stale_users) SELECT * FROM ids',
                ),
            ).toBe(false);
        });

        it('flags a DELETE or UPDATE with no WHERE inside a CTE body', () => {
            // PostgreSQL runs the body even though the final statement is a SELECT.
            expect(
                isDestructiveWithoutWhere(
                    'WITH gone AS (DELETE FROM users RETURNING *) SELECT count(*) FROM gone',
                ),
            ).toBe(true);
            expect(
                isDestructiveWithoutWhere(
                    'WITH reset AS MATERIALIZED (UPDATE accounts SET balance = 0 RETURNING id) SELECT * FROM reset',
                ),
            ).toBe(true);
            expect(
                isDestructiveWithoutWhere(
                    'WITH recent AS (SELECT 1), gone AS (DELETE FROM logs RETURNING id) SELECT * FROM gone',
                ),
            ).toBe(true);
            // The WHERE of a subquery does not limit the rows the body deletes.
            expect(
                isDestructiveWithoutWhere(
                    'WITH gone AS (DELETE FROM users USING (SELECT id FROM t WHERE x) s RETURNING *) SELECT 1',
                ),
            ).toBe(true);
        });

        it('allows a CTE body that filters its DELETE or only inserts', () => {
            expect(
                isDestructiveWithoutWhere(
                    'WITH gone AS (DELETE FROM users WHERE id = 1 RETURNING *) SELECT * FROM gone',
                ),
            ).toBe(false);
            expect(
                isDestructiveWithoutWhere(
                    'WITH added AS (INSERT INTO audit (msg) VALUES (1) RETURNING id) SELECT id FROM added',
                ),
            ).toBe(false);
        });

        it('flags a CTE body written without a space before its parenthesis', () => {
            // PostgreSQL accepts `AS(`, `AS MATERIALIZED(` and `x(a)AS(`.
            expect(
                isDestructiveWithoutWhere(
                    'WITH gone AS(DELETE FROM users RETURNING *) SELECT count(*) FROM gone',
                ),
            ).toBe(true);
            expect(
                isDestructiveWithoutWhere(
                    'WITH reset AS(UPDATE accounts SET balance = 0 RETURNING id) SELECT * FROM reset',
                ),
            ).toBe(true);
            expect(
                isDestructiveWithoutWhere(
                    'WITH reset AS MATERIALIZED(UPDATE accounts SET balance = 0 RETURNING id) SELECT 1',
                ),
            ).toBe(true);
            expect(
                isDestructiveWithoutWhere(
                    'with gone(id)as not materialized(delete from users returning id) select 1',
                ),
            ).toBe(true);
            expect(
                isDestructiveWithoutWhere(
                    'WITH gone AS(DELETE FROM users WHERE id = 1 RETURNING *) SELECT * FROM gone',
                ),
            ).toBe(false);
        });

        it('flags a statement wrapped in parentheses instead of silently allowing it', () => {
            // The wrapping parens make the WHERE-depth scan treat any WHERE as
            // nested, so a wrapped statement is conservatively flagged either way
            // (a false positive, not a silent bypass) — that's the safe direction
            // to err in for a "forgot the WHERE" guard.
            expect(isDestructiveWithoutWhere('(DELETE FROM users)')).toBe(true);
            expect(isDestructiveWithoutWhere('(DELETE FROM users WHERE id = 1)')).toBe(true);
        });

        it('returns false for empty or whitespace-only input', () => {
            expect(isDestructiveWithoutWhere('')).toBe(false);
            expect(isDestructiveWithoutWhere('   \n\t  ')).toBe(false);
        });
    });

    describe('classifyDangerousQuery', () => {
        it('sees a DROP behind a leading # comment (MySQL)', () => {
            expect(classifyDangerousQuery('# cleanup\nDROP TABLE users')).toBe('drop');
            expect(classifyDangerousQuery('# cleanup\nDELETE FROM users')).toBe('no-where');
            expect(classifyDangerousQuery('# note\nSELECT 1')).toBeNull();
        });

        it('classifies DELETE/UPDATE without a WHERE as no-where', () => {
            expect(classifyDangerousQuery('DELETE FROM users')).toBe('no-where');
            expect(classifyDangerousQuery('UPDATE users SET active = 0')).toBe('no-where');
        });

        it('classifies DROP statements', () => {
            expect(classifyDangerousQuery('DROP TABLE users')).toBe('drop');
            expect(classifyDangerousQuery('drop database analytics;')).toBe('drop');
            expect(classifyDangerousQuery('DROP INDEX idx_users_email')).toBe('drop');
        });

        it('classifies TRUNCATE statements', () => {
            expect(classifyDangerousQuery('TRUNCATE TABLE users')).toBe('truncate');
            expect(classifyDangerousQuery('truncate logs;')).toBe('truncate');
        });

        it('returns null for safe statements', () => {
            expect(classifyDangerousQuery('SELECT * FROM users')).toBe(null);
            expect(classifyDangerousQuery('DELETE FROM users WHERE id = 1')).toBe(null);
            expect(classifyDangerousQuery('INSERT INTO users (id) VALUES (1)')).toBe(null);
            expect(classifyDangerousQuery('')).toBe(null);
        });

        it('is not fooled by DROP/TRUNCATE inside comments or literals', () => {
            expect(classifyDangerousQuery("SELECT 'DROP TABLE users'")).toBe(null);
            expect(classifyDangerousQuery('SELECT 1 -- DROP TABLE users')).toBe(null);
        });

        it('keeps WHERE detection intact when strings contain -- or trailing backslashes', () => {
            expect(
                classifyDangerousQuery("UPDATE files SET note = 'run with --force' WHERE id = 1"),
            ).toBe(null);
            expect(
                classifyDangerousQuery(
                    "UPDATE files SET name = 'report--final.csv', note = 'ask where it went'",
                ),
            ).toBe('no-where');
            expect(
                classifyDangerousQuery(
                    "UPDATE files SET dir = 'C:\\temp\\', note = 'ask where it went'",
                ),
            ).toBe('no-where');
            expect(
                classifyDangerousQuery("UPDATE files SET dir = 'C:\\\\', note = 'ok' WHERE id = 1"),
            ).toBe(null);
            expect(
                classifyDangerousQuery(
                    "UPDATE files SET note = 'a' -- comment with 'unclosed quote\nWHERE id = 1",
                ),
            ).toBe(null);
            expect(
                classifyDangerousQuery(
                    "UPDATE files SET note = 'it\\'s ok', body = 'ask where it went'",
                ),
            ).toBe('no-where');
            // Nested PostgreSQL block comments must not close early on an inner `*/`
            // and expose a commented-out WHERE.
            expect(
                classifyDangerousQuery(
                    "UPDATE users SET active = 0 /* outer /* '--' */ WHERE id = 1 */",
                ),
            ).toBe('no-where');
            expect(
                classifyDangerousQuery(
                    'UPDATE users SET active = 0 /* outer /* nested */ still comment */ WHERE id = 1',
                ),
            ).toBe(null);
            // Quotes inside SQLite/MSSQL bracket identifiers must not open string
            // literals that consume a following block comment and expose WHERE.
            expect(
                classifyDangerousQuery("UPDATE [O'Reilly] SET active = 0 /* don't forget WHERE */"),
            ).toBe('no-where');
            expect(classifyDangerousQuery("UPDATE [O'Reilly] SET active = 0 WHERE id = 1")).toBe(
                null,
            );
            // Multiline bracket identifiers in SQLite/MSSQL follow the same rule.
            expect(
                classifyDangerousQuery(
                    "UPDATE [O'\nReilly] SET active = 0 /* don't forget WHERE */",
                ),
            ).toBe('no-where');
            expect(classifyDangerousQuery("UPDATE [O'\nReilly] SET active = 0 WHERE id = 1")).toBe(
                null,
            );
            // Unterminated nested block comment opening should not swallow a trailing WHERE.
            expect(
                classifyDangerousQuery('UPDATE t SET x = 1 /* a /* b */ WHERE id = 1'),
            ).toBeNull();
            // PostgreSQL `#` bitwise XOR operator must not comment out a trailing WHERE.
            expect(
                classifyDangerousQuery(
                    "UPDATE t SET note = 'a--b', flags = flags # 1 WHERE id = 7",
                ),
            ).toBeNull();
            expect(
                classifyDangerousQuery(
                    "UPDATE t SET note = 'a--b', flags = flags # 1 WHERE id = 7",
                    'postgres',
                ),
            ).toBeNull();
            // When the driver is explicitly MySQL/MariaDB, inline `#` comments strip to EOL.
            expect(classifyDangerousQuery('UPDATE t SET a = 1 # WHERE id = 1', 'mysql')).toBe(
                'no-where',
            );
            expect(classifyDangerousQuery('UPDATE t SET a = 1 # WHERE id = 1', 'mariadb')).toBe(
                'no-where',
            );
        });

        it('classifies the statement that EXPLAIN ANALYZE runs', () => {
            expect(classifyDangerousQuery('EXPLAIN ANALYZE DELETE FROM orders')).toBe('no-where');
            expect(classifyDangerousQuery('explain analyse delete from orders')).toBe('no-where');
            expect(classifyDangerousQuery('EXPLAIN (ANALYZE) DELETE FROM orders')).toBe('no-where');
            expect(
                classifyDangerousQuery('EXPLAIN (ANALYZE true, BUFFERS) DELETE FROM orders'),
            ).toBe('no-where');
            expect(classifyDangerousQuery("EXPLAIN ANALYZE UPDATE orders SET note = 'x'")).toBe(
                'no-where',
            );
            expect(classifyDangerousQuery('EXPLAIN ANALYZE VERBOSE DELETE FROM orders')).toBe(
                'no-where',
            );
            expect(classifyDangerousQuery('EXPLAIN ANALYZE FORMAT=TREE DELETE FROM orders')).toBe(
                'no-where',
            );
            expect(
                classifyDangerousQuery(
                    'EXPLAIN ANALYZE WITH gone AS (DELETE FROM orders RETURNING *) SELECT * FROM gone',
                ),
            ).toBe('no-where');
            expect(classifyDangerousQuery('EXPLAIN ANALYZE DELETE FROM orders WHERE id = 1')).toBe(
                null,
            );
        });

        it("classifies the statement that MariaDB's ANALYZE runs", () => {
            expect(classifyDangerousQuery('ANALYZE DELETE FROM orders')).toBe('no-where');
            expect(classifyDangerousQuery('ANALYZE FORMAT=JSON UPDATE orders SET note = 1')).toBe(
                'no-where',
            );
            expect(classifyDangerousQuery('ANALYZE orders')).toBe(null);
            expect(classifyDangerousQuery('ANALYZE TABLE orders')).toBe(null);
        });

        it('sees an executing prefix behind a leading # comment (MySQL)', () => {
            expect(classifyDangerousQuery('ANALYZE DELETE FROM orders')).toBe('no-where');
            expect(classifyDangerousQuery('# nightly\nANALYZE DELETE FROM orders')).toBe(
                'no-where',
            );
            expect(
                classifyDangerousQuery('# a\n  # b\nEXPLAIN ANALYZE UPDATE orders SET note = 1'),
            ).toBe('no-where');
            expect(classifyDangerousQuery('# plan only\nEXPLAIN DELETE FROM orders')).toBe(null);
        });

        it('leaves EXPLAIN without ANALYZE alone, since it only plans', () => {
            expect(classifyDangerousQuery('EXPLAIN DELETE FROM orders')).toBe(null);
            expect(classifyDangerousQuery('EXPLAIN (ANALYZE false) DELETE FROM orders')).toBe(null);
            expect(classifyDangerousQuery('EXPLAIN (ANALYZE off, COSTS) DELETE FROM orders')).toBe(
                null,
            );
            expect(classifyDangerousQuery('EXPLAIN (COSTS) UPDATE orders SET note = 1')).toBe(null);
        });

        it('exposes isDangerousQuery as a boolean shortcut', () => {
            expect(isDangerousQuery('DROP TABLE users')).toBe(true);
            expect(isDangerousQuery('DELETE FROM users')).toBe(true);
            expect(isDangerousQuery('SELECT * FROM users')).toBe(false);
        });

        // PostgreSQL reads `$$...$$` and `$tag$...$tag$` as string constants.
        // The dollar-aware reading runs beside the readings the check already
        // had, so it can only add a confirmation. Unless a comment says
        // otherwise, each statement was run on PostgreSQL 16.
        describe('dollar-quoted strings', () => {
            const kinds = (sql: string, dialects: readonly unknown[]) =>
                dialects.map((dialect) =>
                    classifyDangerousQuery(sql, dialect as SqlAnalysisDialect),
                );
            const everyInput = (kind: 'no-where' | null, dialects: readonly unknown[]) =>
                dialects.map(() => kind);

            it.each([
                ['an untagged string', 'UPDATE notes SET body = $$see where it went$$'],
                ['a tagged string', 'UPDATE notes SET body = $msg$see where it went$msg$'],
                ['a string tagged $_$', 'UPDATE notes SET body = $_$see where it went$_$'],
                [
                    'a string of a DELETE',
                    'DELETE FROM notes RETURNING id, $$removed where stale$$ AS reason',
                ],
                [
                    'a tagged string that holds $$',
                    'UPDATE notes SET body = $q$ x $$ where $$ y $q$',
                ],
                [
                    'a string in a writing CTE body',
                    'WITH gone AS (DELETE FROM notes RETURNING id, $$where$$ AS why) SELECT count(*) FROM gone',
                ],
                [
                    'a string behind EXPLAIN ANALYZE',
                    'EXPLAIN ANALYZE UPDATE notes SET body = $$see where it went$$',
                ],
            ])('asks on PostgreSQL when the only where is inside %s', (_what, sql) => {
                expect(kinds(sql, POSTGRES_INPUTS)).toEqual(
                    everyInput('no-where', POSTGRES_INPUTS),
                );
            });

            it('keeps its answers without the word, and with a real WHERE', () => {
                for (const [sql, kind] of [
                    ["UPDATE notes SET body = 'see where it went'", 'no-where'],
                    ['UPDATE notes SET body = $$see it went$$', 'no-where'],
                    ['UPDATE notes SET body = $$x$$ WHERE id = 1', null],
                ] as const) {
                    expect(kinds(sql, POSTGRES_INPUTS)).toEqual(everyInput(kind, POSTGRES_INPUTS));
                }
            });

            it('reads a string that is never closed to the end of the text', () => {
                // PostgreSQL rejects both: "unterminated dollar-quoted string".
                // A tag closes only on the same spelling, so `$a$` does not end `$A$`.
                for (const sql of [
                    'UPDATE notes SET body = $$ oops WHERE id = 1',
                    'UPDATE notes SET body = $A$ x $a$ WHERE id = 1',
                ]) {
                    expect(kinds(sql, POSTGRES_INPUTS)).toEqual(
                        everyInput('no-where', POSTGRES_INPUTS),
                    );
                }
            });

            it('reads E strings and dollar-quoted strings side by side', () => {
                for (const [sql, kind] of [
                    ["UPDATE notes SET body = $$E'where$$", 'no-where'],
                    ["UPDATE notes SET body = E'a\\'$$ where $$'", 'no-where'],
                    ["UPDATE notes SET body = E'it\\'s $$' WHERE id = 1", null],
                ] as const) {
                    expect(kinds(sql, POSTGRES_INPUTS)).toEqual(everyInput(kind, POSTGRES_INPUTS));
                }
            });

            it('does not open a string at a $ inside a name', () => {
                // `a$$` and `b$$` are column names in PostgreSQL, and `price$$usd`
                // is one in MySQL 8.4 too.
                expect(kinds('UPDATE totals SET a$$ = 1 WHERE b$$ = 5', POSTGRES_INPUTS)).toEqual(
                    everyInput(null, POSTGRES_INPUTS),
                );
                const names = 'UPDATE prices SET price$$usd = 5 WHERE id = 1';
                expect(kinds(names, [...POSTGRES_INPUTS, 'mysql'])).toEqual([
                    null,
                    null,
                    null,
                    null,
                ]);
            });

            it('asks on an unknown dialect too, the same for a string and for capabilities', () => {
                expect(
                    kinds('UPDATE notes SET body = $$see where it went$$', UNKNOWN_INPUTS),
                ).toEqual(everyInput('no-where', UNKNOWN_INPUTS));
            });

            it('follows the dollar quoting of a declared syntax', () => {
                const sql = 'UPDATE notes SET body = $$see where it went$$';
                expect(
                    classifyDangerousQuery(sql, {
                        sql_dialect: 'generic',
                        sql_syntax: {dollar_quoting: true},
                    }),
                ).toBe('no-where');
                expect(
                    classifyDangerousQuery(sql, {
                        sql_dialect: 'mysql',
                        sql_syntax: {extends: 'postgres'},
                    }),
                ).toBe('no-where');
                // Declared off: the dialect has no such strings, so the text is code.
                expect(
                    classifyDangerousQuery(sql, {
                        sql_dialect: 'postgres',
                        sql_syntax: {dollar_quoting: false},
                    }),
                ).toBeNull();
            });

            it('keeps the reading without dollar quotes beside the new one', () => {
                // This statement has a WHERE on PostgreSQL. Read without dollar
                // quotes, the quote in `it's` opens a string that swallows it,
                // and that reading still asks.
                const sql = "UPDATE notes SET body = $$it's$$ WHERE id = 1 AND body <> 'x'";
                expect(kinds(sql, POSTGRES_INPUTS)).toEqual(
                    everyInput('no-where', POSTGRES_INPUTS),
                );
                expect(kinds(sql, UNKNOWN_INPUTS)).toEqual(everyInput('no-where', UNKNOWN_INPUTS));
            });

            it('leaves dialects without dollar quoting as they were', () => {
                // Classifier only: these engines have no dollar-quoted strings,
                // and MySQL 8.4 rejects this statement.
                expect(
                    kinds('UPDATE notes SET body = $$see where it went$$', [
                        'mysql',
                        'sqlite',
                        'mssql',
                    ]),
                ).toEqual([null, null, null]);
            });
        });
    });
});

describe('isReadOnlyQuery', () => {
    it('accepts plain reads', () => {
        expect(isReadOnlyQuery('SELECT * FROM users')).toBe(true);
        expect(isReadOnlyQuery('  select 1;  ')).toBe(true);
        expect(isReadOnlyQuery('SHOW TABLES')).toBe(true);
        expect(isReadOnlyQuery('DESCRIBE users')).toBe(true);
        expect(isReadOnlyQuery('PRAGMA table_info(users)')).toBe(true);
        expect(isReadOnlyQuery('SELECT 1; SELECT 2;')).toBe(true);
        expect(isReadOnlyQuery('')).toBe(true);
    });

    it('flags writes and DDL', () => {
        expect(isReadOnlyQuery('INSERT INTO t VALUES (1)')).toBe(false);
        expect(isReadOnlyQuery('UPDATE t SET a = 1 WHERE id = 2')).toBe(false);
        expect(isReadOnlyQuery('DELETE FROM t WHERE id = 2')).toBe(false);
        expect(isReadOnlyQuery('DROP TABLE t')).toBe(false);
        expect(isReadOnlyQuery('TRUNCATE t')).toBe(false);
        expect(isReadOnlyQuery('ALTER TABLE t ADD COLUMN c int')).toBe(false);
        expect(isReadOnlyQuery('CREATE TABLE t (id int)')).toBe(false);
    });

    it('flags a write hidden in a multi-statement batch', () => {
        expect(isReadOnlyQuery('SELECT 1; DELETE FROM t; SELECT 2')).toBe(false);
    });

    it('treats unknown statement types as potential writes', () => {
        expect(isReadOnlyQuery('CALL cleanup_procedure()')).toBe(false);
        expect(isReadOnlyQuery('SET search_path TO app')).toBe(false);
        expect(isReadOnlyQuery('VACUUM')).toBe(false);
    });

    it('classifies EXPLAIN by its target statement', () => {
        expect(isReadOnlyQuery('EXPLAIN SELECT * FROM t')).toBe(true);
        expect(isReadOnlyQuery('EXPLAIN ANALYZE SELECT * FROM t')).toBe(true);
        // Postgres actually executes the target of EXPLAIN ANALYZE.
        expect(isReadOnlyQuery('EXPLAIN ANALYZE UPDATE t SET a = 1')).toBe(false);
        expect(isReadOnlyQuery('EXPLAIN (ANALYZE, BUFFERS) DELETE FROM t')).toBe(false);
    });

    it('sees through data-modifying CTEs', () => {
        expect(isReadOnlyQuery('WITH x AS (SELECT 1) SELECT * FROM x')).toBe(true);
        expect(isReadOnlyQuery('WITH gone AS (SELECT id FROM t) DELETE FROM t')).toBe(false);
    });

    it('flags a CTE body that writes even when the final statement is a SELECT', () => {
        expect(
            isReadOnlyQuery('WITH d AS (DELETE FROM t WHERE id = 1 RETURNING *) SELECT * FROM d'),
        ).toBe(false);
        expect(
            isReadOnlyQuery('WITH u AS (UPDATE t SET a = 1 RETURNING id) SELECT id FROM u'),
        ).toBe(false);
        expect(
            isReadOnlyQuery(
                'WITH i AS (INSERT INTO t (a) VALUES (1) RETURNING id) SELECT id FROM i',
            ),
        ).toBe(false);
        expect(
            isReadOnlyQuery(
                'WITH s AS NOT MATERIALIZED (SELECT 1), m AS (MERGE INTO t USING s ON true WHEN MATCHED THEN DELETE) SELECT 1',
            ),
        ).toBe(false);
        expect(
            isReadOnlyQuery(
                'EXPLAIN ANALYZE WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d',
            ),
        ).toBe(false);
    });

    it('keeps read-only CTEs read-only', () => {
        expect(isReadOnlyQuery('WITH x(a) AS (SELECT 1) SELECT a FROM x')).toBe(true);
        expect(
            isReadOnlyQuery(
                'WITH x AS (SELECT CAST(a AS numeric(10, 2)) FROM t WHERE b IN (SELECT 1)) SELECT * FROM x',
            ),
        ).toBe(true);
        expect(isReadOnlyQuery("WITH x AS (SELECT 'DELETE FROM t' AS s) SELECT * FROM x")).toBe(
            true,
        );
        expect(isReadOnlyQuery('WITH RECURSIVE r AS (SELECT 1 UNION ALL SELECT 1) SELECT 1')).toBe(
            true,
        );
        expect(isReadOnlyQuery('WITH x AS(SELECT CAST(a AS integer) FROM t) SELECT * FROM x')).toBe(
            true,
        );
    });

    it('flags a writing CTE body written without a space before its parenthesis', () => {
        expect(isReadOnlyQuery('WITH gone AS(DELETE FROM t RETURNING *) SELECT * FROM gone')).toBe(
            false,
        );
        expect(isReadOnlyQuery('WITH r AS(UPDATE t SET a = 0 RETURNING id) SELECT * FROM r')).toBe(
            false,
        );
        expect(
            isReadOnlyQuery('WITH r AS NOT MATERIALIZED(DELETE FROM t RETURNING id) SELECT 1'),
        ).toBe(false);
        expect(isReadOnlyQuery('WITH x(a)AS(UPDATE t SET a = 1 RETURNING a) SELECT 1')).toBe(false);
    });

    it('ignores keywords inside comments and string literals', () => {
        expect(isReadOnlyQuery('SELECT * FROM t -- DELETE FROM t')).toBe(true);
        expect(isReadOnlyQuery("SELECT 'DROP TABLE users' AS threat")).toBe(true);
        expect(isReadOnlyQuery('/* UPDATE t */ SELECT 1')).toBe(true);
        expect(isReadOnlyQuery("SELECT ';DELETE FROM t;' FROM dual")).toBe(true);
        expect(isReadOnlyQuery("SELECT 'a--b'; DELETE FROM t")).toBe(false);
    });

    it('flags a PRAGMA that sets a value or does work', () => {
        expect(isReadOnlyQuery('PRAGMA user_version = 42')).toBe(false);
        expect(isReadOnlyQuery('PRAGMA journal_mode=DELETE')).toBe(false);
        expect(isReadOnlyQuery('pragma main.user_version = 1;')).toBe(false);
        expect(isReadOnlyQuery('PRAGMA writable_schema = 1')).toBe(false);
        expect(isReadOnlyQuery('PRAGMA\nuser_version\n=\n42')).toBe(false);
        expect(isReadOnlyQuery('PRAGMA "main".user_version = 5')).toBe(false);
        // The call form sets the value too.
        expect(isReadOnlyQuery('PRAGMA user_version(42)')).toBe(false);
        expect(isReadOnlyQuery('PRAGMA journal_mode(DELETE)')).toBe(false);
        expect(isReadOnlyQuery('PRAGMA wal_checkpoint(TRUNCATE)')).toBe(false);
        // A quoted name is not looked up, so it never passes as a read.
        expect(isReadOnlyQuery('PRAGMA "journal_mode"(WAL)')).toBe(false);
        expect(isReadOnlyQuery('PRAGMA "journal_mode" = WAL')).toBe(false);
        // Action pragmas work without an argument.
        expect(isReadOnlyQuery('PRAGMA optimize')).toBe(false);
        expect(isReadOnlyQuery('PRAGMA incremental_vacuum')).toBe(false);
        expect(isReadOnlyQuery('SELECT 1; PRAGMA user_version = 42')).toBe(false);
    });

    it('keeps a PRAGMA that only reads read-only', () => {
        expect(isReadOnlyQuery('PRAGMA user_version')).toBe(true);
        expect(isReadOnlyQuery('PRAGMA main.journal_mode;')).toBe(true);
        expect(isReadOnlyQuery("PRAGMA foreign_key_list('orders')")).toBe(true);
        expect(isReadOnlyQuery('PRAGMA main.index_list(users)')).toBe(true);
        expect(isReadOnlyQuery('pragma integrity_check(10)')).toBe(true);
        expect(isReadOnlyQuery('PRAGMA foreign_key_check')).toBe(true);
        expect(isReadOnlyQuery('PRAGMA main . table_info ( users )')).toBe(true);
    });

    it('flags SELECT ... INTO, which creates a table or writes a file', () => {
        expect(isReadOnlyQuery('SELECT * INTO backup_users FROM users')).toBe(false);
        expect(isReadOnlyQuery('select * into temp t from users')).toBe(false);
        expect(isReadOnlyQuery("SELECT * FROM users INTO OUTFILE '/tmp/users.csv'")).toBe(false);
        expect(isReadOnlyQuery('WITH a AS (SELECT 1) SELECT * INTO t2 FROM a')).toBe(false);
        expect(isReadOnlyQuery("TABLE users INTO OUTFILE '/tmp/users.csv'")).toBe(false);
        expect(isReadOnlyQuery('SELECT id INTO@latest FROM users')).toBe(false);
        expect(isReadOnlyQuery('SELECT 1; SELECT * INTO copy FROM users')).toBe(false);
        // EXPLAIN is classified by its target, with or without ANALYZE.
        expect(isReadOnlyQuery('EXPLAIN SELECT * INTO copy FROM users')).toBe(false);
        expect(isReadOnlyQuery('EXPLAIN ANALYZE SELECT * INTO copy FROM users')).toBe(false);
        // A backslash before the closing quote escapes it under MySQL rules but
        // is an ordinary character in PostgreSQL's standard strings, where the
        // INTO is real SQL. The dialect is unknown, so either reading of the
        // backslash exposing an INTO is enough to ask.
        expect(isReadOnlyQuery("SELECT 'a\\' INTO t FROM u WHERE b = '1'")).toBe(false);
    });

    it('does not mistake a name or text containing "into" for SELECT ... INTO', () => {
        expect(isReadOnlyQuery("SELECT 'INTO' AS word FROM t")).toBe(true);
        expect(isReadOnlyQuery('SELECT into_count, "into" FROM t')).toBe(true);
        expect(isReadOnlyQuery('SELECT * FROM t -- INTO backup')).toBe(true);
        // An ordinary MySQL escaped quote stays read-only: the second lexing
        // pass (standard strings) must not flag every \'.
        expect(isReadOnlyQuery("SELECT 'it\\'s' FROM t")).toBe(true);
    });

    it('asks when only the dialect could tell that an INTO is not code', () => {
        // A PostgreSQL dollar-quoted string, a SQL Server bracket identifier
        // and a MySQL `#` comment. Each is code in some other dialect.
        expect(isReadOnlyQuery('SELECT $$ insert into $$')).toBe(false);
        expect(isReadOnlyQuery('SELECT [into] FROM t')).toBe(false);
        expect(isReadOnlyQuery('SELECT 1 # into')).toBe(false);
        // Semicolons and `--` inside bracket identifiers do not split or comment out code
        // when the dialect uses bracket identifiers (or uses a `-- ` space comment).
        expect(isReadOnlyQuery('SELECT [status-- ; archived] FROM t')).toBe(true);
        expect(isReadOnlyQuery('SELECT [status--; archived] FROM t', 'sqlite')).toBe(true);
        expect(isReadOnlyQuery('SELECT [status--; archived] FROM t', 'mssql')).toBe(true);
        // Under MySQL (and thus unknown-dialect fallback), `--;` has no space after `--`
        // and does not start a comment, so `;` remains visible as a statement separator.
        expect(isReadOnlyQuery('SELECT [status--; archived] FROM t')).toBe(false);
        expect(isReadOnlyQuery('SELECT [status--; archived] FROM t', 'mysql')).toBe(false);
        expect(isReadOnlyQuery('SELECT 1 --; DELETE FROM t')).toBe(false);
        expect(isReadOnlyQuery('SELECT 1 --; DELETE FROM t', 'mysql')).toBe(false);
        expect(isReadOnlyQuery('SELECT 1 --; DELETE FROM t', 'postgres')).toBe(true);
        // Unterminated nested block comment openings run to EOF under nested dialects.
        expect(isReadOnlyQuery('SELECT 1 /* example: SELECT INTO /* note */')).toBe(true);
        expect(isReadOnlyQuery('SELECT 1 /* ; note /* */')).toBe(true);
        expect(isReadOnlyQuery('SELECT 1 /* x /* y */ ; DELETE FROM t')).toBe(false);
        // Known MySQL dialect (string or capabilities) recognizes inline `#` comments as non-code.
        expect(isReadOnlyQuery('SELECT 1 # into', 'mysql')).toBe(true);
        expect(isReadOnlyQuery('SELECT 1 # into', {sql_dialect: 'mysql'})).toBe(true);
        // MySQL keeps both backslash-escape and NO_BACKSLASH_ESCAPES modes active.
        expect(
            isReadOnlyQuery("SELECT 'a\\' INTO t FROM u WHERE b = '1'", {sql_dialect: 'mysql'}),
        ).toBe(false);
        expect(isReadOnlyQuery("SELECT 'it\\'s' FROM t", {sql_dialect: 'mysql'})).toBe(true);
        // PostgreSQL recognizes E'...' escape strings while standard strings treat \ literally.
        expect(isReadOnlyQuery("SELECT E'it\\'s INTO t'", {sql_dialect: 'postgres'})).toBe(true);
        expect(
            isReadOnlyQuery("SELECT 'a\\' INTO t FROM u WHERE b = '1'", {sql_dialect: 'postgres'}),
        ).toBe(false);
        expect(
            classifyDangerousQuery(
                "UPDATE t SET note = E'it\\'s ok', flags = flags # 1 WHERE id = 7",
                {sql_dialect: 'postgres'},
            ),
        ).toBeNull();
        expect(
            classifyDangerousQuery(
                "UPDATE t SET note = 'C:\\temp\\', flags = flags # 1 WHERE id = 7",
                {sql_dialect: 'postgres'},
            ),
        ).toBeNull();
        // Unknown or unset capability dialect falls back to conservative cross-dialect profiles.
        expect(isReadOnlyQuery('SELECT 1 # into', {sql_dialect: undefined})).toBe(false);
        expect(
            classifyDangerousQuery('UPDATE t SET flags = flags # 1 WHERE id = 7', {
                sql_dialect: undefined,
            }),
        ).toBeNull();
        // Undeclared `generic` capabilities must match passing `'generic'` as a string.
        const genericInputs = [
            'generic',
            {sql_dialect: 'generic'},
            {sql_dialect: 'Generic'},
        ] as const;
        for (const [sql, expectedReadOnly, expectedDanger] of [
            ['SELECT 1 # into', false, null],
            ['SELECT $$ insert into $$', false, null],
            ['SELECT [into] FROM t', false, null],
            ["UPDATE t SET s = 'foo\\' WHERE id = 1 AND note = 'done'", false, 'no-where'],
            ['UPDATE t SET flags = flags # 1 WHERE id = 7', false, null],
        ] as const) {
            expect(genericInputs.map((d) => isReadOnlyQuery(sql, d))).toEqual([
                expectedReadOnly,
                expectedReadOnly,
                expectedReadOnly,
            ]);
            expect(genericInputs.map((d) => classifyDangerousQuery(sql, d))).toEqual([
                expectedDanger,
                expectedDanger,
                expectedDanger,
            ]);
            expect(genericInputs.map((d) => isDestructiveWithoutWhere(sql, d))).toEqual([
                expectedDanger === 'no-where',
                expectedDanger === 'no-where',
                expectedDanger === 'no-where',
            ]);
        }
        // Closed quote across lines lets `#` comment handling be distinguished from
        // profiles without `#` comments, in both fallback and declared MySQL modes.
        const hashCommentSql = "SELECT 1 # 'unclosed quote\n; DELETE FROM t -- '";
        expect(isReadOnlyQuery(hashCommentSql)).toBe(false);
        expect(isReadOnlyQuery(hashCommentSql, {sql_dialect: 'mysql'})).toBe(false);

        // MySQL requires whitespace after `--` before treating it as a line comment,
        // so `n--1` stays arithmetic subtraction while `-- ` starts a real comment.
        expect(
            classifyDangerousQuery('UPDATE counter SET n = n--1 WHERE id = 1', {
                sql_dialect: 'mysql',
            }),
        ).toBeNull();
        expect(
            classifyDangerousQuery('UPDATE counter SET n = n--1 WHERE id = 1', 'mysql'),
        ).toBeNull();
        expect(
            classifyDangerousQuery('UPDATE counter SET n = n--1 -- comment\nWHERE id = 1', {
                sql_dialect: 'mysql',
            }),
        ).toBeNull();
        expect(
            classifyDangerousQuery('UPDATE counter SET n = n--1 -- WHERE id = 1', {
                sql_dialect: 'mysql',
            }),
        ).toBe('no-where');
        expect(
            classifyDangerousQuery('UPDATE counter SET n = n--1 WHERE id = 1', {
                sql_dialect: 'generic',
                sql_syntax: {line_comment_requires_space: true},
            }),
        ).toBeNull();
        expect(
            classifyDangerousQuery('UPDATE counter SET n = n--1 WHERE id = 1', {
                sql_dialect: 'postgres',
            }),
        ).toBe('no-where');
    });

    // The read-only check has the same dollar-aware reading beside the ones it
    // already had: every reading has to see a read, so it can only add a write.
    describe('dollar-quoted strings', () => {
        const verdicts = (sql: string, dialects: readonly unknown[]) =>
            dialects.map((dialect) => isReadOnlyQuery(sql, dialect as SqlAnalysisDialect));

        it.each([
            ['PostgreSQL', POSTGRES_INPUTS],
            ['an unknown dialect', UNKNOWN_INPUTS],
        ])('sees a SELECT ... INTO behind a quote inside one on %s', (_name, dialects) => {
            // PostgreSQL 16 creates the table: `$$'$$` is a one-character string
            // and the last quote sits in a comment.
            const sql = "SELECT $$'$$ AS q INTO backup FROM notes -- '";
            expect(verdicts(sql, dialects)).toEqual(dialects.map(() => false));
        });

        it('never drops a write verdict it already gave', () => {
            // The production guard gets the statements of a batch joined back
            // together. PostgreSQL takes `$€$` for a tag and the statement
            // splitter does not, so the DELETE is a statement of its own there.
            const batch = ['SELECT $€$ nothing to see', 'DELETE FROM notes', 'done $€$'].join(
                '\n;\n',
            );
            // Only text on PostgreSQL, and still asked about: the reading
            // without dollar quotes is kept.
            const text = 'SELECT $$ insert into $$';
            for (const sql of [batch, text]) {
                expect(verdicts(sql, POSTGRES_INPUTS)).toEqual(POSTGRES_INPUTS.map(() => false));
                expect(verdicts(sql, UNKNOWN_INPUTS)).toEqual(UNKNOWN_INPUTS.map(() => false));
            }
        });
    });
});
