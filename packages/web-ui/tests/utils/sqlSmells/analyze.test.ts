import {describe, expect, it, vi} from 'vitest';
import type {DriverCapabilities} from '@/types/plugins';
import {isWord} from '@/utils/sqlActions/tokens';
import {
    analyzeSqlSmells,
    disabledSmellRules,
    toggleSmellRule,
    type SqlSmellRule,
} from '@/utils/sqlSmells/analyze';

// Counts keyword checks, so a test can measure how the work grows with the script.
vi.mock('@/utils/sqlActions/tokens', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/utils/sqlActions/tokens')>();
    return {...actual, isWord: vi.fn(actual.isWord)};
});

const DIALECTS = ['postgres', 'mysql', 'mssql', 'sqlite', 'oracle'] as const;

/** Keyword checks made while every rule reads `sql`. */
function keywordChecks(sql: string, dialect: string): number {
    vi.mocked(isWord).mockClear();
    analyzeSqlSmells(sql, dialect, {disabledRules: []});
    return vi.mocked(isWord).mock.calls.length;
}

/** The text each smell of `rule` marks. */
function marked(sql: string, rule: SqlSmellRule, dialect?: string): string[] {
    return analyzeSqlSmells(sql, dialect)
        .filter((smell) => smell.rule === rule)
        .map((smell) => sql.slice(smell.start, smell.end));
}

describe('analyzeSqlSmells', () => {
    it('returns nothing for empty text', () => {
        expect(analyzeSqlSmells('  \n ')).toEqual([]);
    });

    describe('selectStar', () => {
        it.each(DIALECTS)('marks * and q.* in the select list (%s)', (dialect) => {
            expect(marked('SELECT * FROM users', 'selectStar', dialect)).toEqual(['*']);
            expect(
                marked('SELECT u.*, o.id FROM users u, orders o', 'selectStar', dialect),
            ).toEqual(['u.*']);
            expect(marked('SELECT DISTINCT * FROM users', 'selectStar', dialect)).toEqual(['*']);
        });

        it('marks each branch of a UNION', () => {
            expect(marked('SELECT * FROM a UNION ALL SELECT * FROM b', 'selectStar')).toEqual([
                '*',
                '*',
            ]);
        });

        it('leaves COUNT(*), multiplication and subqueries alone', () => {
            expect(marked('SELECT COUNT(*) FROM users', 'selectStar')).toEqual([]);
            expect(marked('SELECT price * qty FROM items', 'selectStar')).toEqual([]);
            expect(
                marked(
                    'SELECT id FROM users u WHERE EXISTS (SELECT * FROM orders o WHERE o.u = u.id)',
                    'selectStar',
                ),
            ).toEqual([]);
            expect(marked('SELECT a FROM t WHERE b = 2 * 3', 'selectStar')).toEqual([]);
        });

        it('leaves an EXISTS test that starts with a WITH list alone', () => {
            const sql = 'SELECT 1 WHERE EXISTS (WITH c AS (SELECT 1) SELECT * FROM orders)';
            expect(marked(sql, 'selectStar', 'sqlite')).toEqual([]);
            const body = 'SELECT 1 WHERE EXISTS (WITH c AS (SELECT * FROM t) SELECT * FROM c)';
            expect(marked(body, 'selectStar', 'postgres')).toEqual(['*']);
        });

        it('marks queries that start with WITH or a parenthesis', () => {
            expect(
                marked('WITH c AS (SELECT 1 AS n) SELECT * FROM users', 'selectStar', 'postgres'),
            ).toEqual(['*']);
            expect(marked('(SELECT * FROM a) UNION (SELECT * FROM b)', 'selectStar')).toEqual([
                '*',
                '*',
            ]);
            expect(marked('(SELECT * FROM t)', 'selectStar')).toEqual(['*']);
        });

        it('marks * after a WITH list whose CTE ends in a parenthesis', () => {
            const sql = 'WITH m AS (SELECT max(id) FROM a) SELECT * FROM users';
            expect(marked(sql, 'selectStar', 'postgres')).toEqual(['*']);
        });

        it('reads a table or alias named top as a qualifier, not TOP', () => {
            const sql = 'WITH top AS (SELECT 1 AS n) SELECT top.* FROM top JOIN users u ON true';
            expect(marked(sql, 'selectStar', 'postgres')).toEqual([]);
            expect(marked('SELECT top.* FROM users top', 'selectStar', 'postgres')).toEqual([
                'top.*',
            ]);
        });

        it('reads quoted names with the connection quote rules', () => {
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
            const sql = 'SELECT [*] FROM t; SELECT [u].* FROM users [u]';
            const smells = analyzeSqlSmells(sql, 'generic', {
                capabilities,
                disabledRules: ['missingSemicolon'],
            });
            expect(smells.map((smell) => sql.slice(smell.start, smell.end))).toEqual(['[u].*']);
        });

        it('marks * after TOP (mssql)', () => {
            expect(marked('SELECT TOP 10 * FROM t', 'selectStar', 'mssql')).toEqual(['*']);
            expect(
                marked('SELECT DISTINCT TOP (5) PERCENT WITH TIES * FROM t', 'selectStar', 'mssql'),
            ).toEqual(['*']);
        });

        it('marks * where a table is read, not over CTEs or derived tables', () => {
            const cte = 'WITH c AS (SELECT * FROM t) SELECT * FROM c';
            const stars = analyzeSqlSmells(cte, 'postgres', {disabledRules: ['missingSemicolon']});
            expect(stars.map((smell) => smell.start)).toEqual([cte.indexOf('*')]);
            expect(marked('SELECT * FROM (SELECT a FROM t) d', 'selectStar')).toEqual([]);
            expect(
                marked('SELECT d.*, u.* FROM (SELECT a FROM t) d, users u', 'selectStar'),
            ).toEqual(['u.*']);
            expect(marked('SELECT * FROM t WHERE id IN (SELECT * FROM u)', 'selectStar')).toEqual([
                '*',
                '*',
            ]);
        });

        it('marks only the * items that Expand SELECT * can rewrite', () => {
            const derived = 'SELECT * FROM users JOIN (SELECT 1 AS n) d ON true';
            expect(marked(derived, 'selectStar', 'postgres')).toEqual([]);
            const qualified = 'SELECT u.* FROM users u JOIN (SELECT 1 AS n) d ON true';
            expect(marked(qualified, 'selectStar', 'postgres')).toEqual(['u.*']);
            const cte = 'WITH c AS (SELECT 1 AS n) SELECT * FROM users, c';
            expect(marked(cte, 'selectStar', 'postgres')).toEqual([]);
        });

        it('leaves tables the script creates alone', () => {
            const sql = 'CREATE TEMPORARY TABLE tmp (id INT);\nSELECT * FROM tmp;';
            expect(marked(sql, 'selectStar', 'mysql')).toEqual([]);
        });

        it('leaves SELECT * INTO alone: it copies every column on purpose', () => {
            expect(marked('SELECT * INTO newt FROM t', 'selectStar', 'postgres')).toEqual([]);
            expect(marked("SELECT * INTO OUTFILE '/tmp/x' FROM t", 'selectStar', 'mysql')).toEqual(
                [],
            );
        });

        it('only looks at queries', () => {
            expect(marked('INSERT INTO t SELECT * FROM s', 'selectStar')).toEqual([]);
            expect(marked('CREATE VIEW v AS SELECT * FROM t', 'selectStar')).toEqual([]);
            expect(marked('DELETE FROM t RETURNING *', 'selectStar')).toEqual([]);
        });

        it('marks a query in parentheses after a WITH list', () => {
            const sql = '(WITH c AS (SELECT 1) SELECT * FROM users)';
            expect(marked(sql, 'selectStar', 'postgres')).toEqual(['*']);
        });

        it('marks a query after leading SET statements of a T-SQL batch', () => {
            const sql = 'SET NOCOUNT ON\nSET XACT_ABORT ON\nSELECT * FROM t';
            expect(marked(sql, 'selectStar', 'mssql')).toEqual(['*']);
            const insert = 'SET NOCOUNT ON\nINSERT INTO t SELECT * FROM s';
            expect(marked(insert, 'selectStar', 'mssql')).toEqual([]);
        });

        it('reads each statement of a T-SQL batch without ;', () => {
            const afterDelete = 'DELETE FROM Orders\nSELECT * FROM Customers WHERE Id = 1';
            expect(marked(afterDelete, 'selectStar', 'mssql')).toEqual(['*']);
            const afterInsert = 'SET NOCOUNT ON INSERT INTO b SELECT id FROM c SELECT * FROM a';
            expect(marked(afterInsert, 'selectStar', 'mssql')).toEqual(['*']);
            const insertLast = 'SET NOCOUNT ON SELECT id FROM a INSERT INTO b SELECT * FROM c';
            expect(marked(insertLast, 'selectStar', 'mssql')).toEqual([]);
            const union = 'INSERT INTO b SELECT 1 UNION ALL SELECT * FROM c';
            expect(marked(union, 'selectStar', 'mssql')).toEqual([]);
        });

        it('reads a semicolonless T-SQL batch in work that grows linearly with it', () => {
            const sets = (n: number) => 'SET NOCOUNT ON\n'.repeat(n) + 'SELECT * FROM t';
            const inserts = (n: number) =>
                Array.from({length: n}, (_, i) => `INSERT INTO t (a) VALUES (${i})\n`).join('');
            for (const batch of [sets, inserts]) {
                // Twice the statements take about twice the checks, not four times.
                const checks = keywordChecks(batch(200), 'mssql');
                expect(keywordChecks(batch(400), 'mssql')).toBeLessThan(2.2 * checks);
            }
            expect(marked(sets(400), 'selectStar', 'mssql')).toEqual(['*']);
        });

        it('ignores * inside strings, comments and quoted identifiers', () => {
            expect(marked("SELECT '*' FROM t -- SELECT * FROM t", 'selectStar')).toEqual([]);
            expect(marked('SELECT id /* SELECT * */ FROM t', 'selectStar')).toEqual([]);
            expect(marked('SELECT "*" FROM t', 'selectStar', 'postgres')).toEqual([]);
            expect(marked('SELECT `*` FROM t', 'selectStar', 'mysql')).toEqual([]);
            expect(marked('SELECT [*] FROM t', 'selectStar', 'mssql')).toEqual([]);
        });

        it('marks a quoted qualifier with its quotes', () => {
            expect(marked('SELECT "u".* FROM users "u"', 'selectStar', 'postgres')).toEqual([
                '"u".*',
            ]);
        });
    });

    describe('missingSemicolon', () => {
        it.each(DIALECTS)('marks the last token of an unterminated statement (%s)', (dialect) => {
            expect(marked('SELECT 1;\nSELECT name FROM t', 'missingSemicolon', dialect)).toEqual([
                't',
            ]);
            expect(marked('SELECT 1;\nSELECT 2;', 'missingSemicolon', dialect)).toEqual([]);
        });

        it('marks a statement before a GO batch separator (mssql)', () => {
            expect(marked('SELECT 1\nGO\nSELECT 2;', 'missingSemicolon', 'mssql')).toEqual(['1']);
        });

        it('marks a string literal or the token before a trailing comment', () => {
            expect(marked("SELECT 'a'", 'missingSemicolon', 'mysql')).toEqual(["'a'"]);
            expect(marked('SELECT 1 -- done;', 'missingSemicolon', 'postgres')).toEqual(['1']);
        });

        it('ignores semicolons inside strings, comments and quoted identifiers', () => {
            expect(marked("SELECT ';' AS s /* ; */", 'missingSemicolon', 'postgres')).toEqual([
                's',
            ]);
            expect(marked('SELECT 1 AS "x;"', 'missingSemicolon', 'postgres')).toEqual(['"x;"']);
        });

        it('accepts a custom MySQL delimiter', () => {
            const sql = 'DELIMITER $$\nCREATE PROCEDURE p() BEGIN SELECT 1; END$$\nDELIMITER ;';
            expect(marked(sql, 'missingSemicolon', 'mysql')).toEqual([]);
        });
    });

    describe('deleteUpdateWithoutWhere', () => {
        it.each(DIALECTS)('marks DELETE and UPDATE without WHERE (%s)', (dialect) => {
            expect(marked('DELETE FROM t', 'deleteUpdateWithoutWhere', dialect)).toEqual([
                'DELETE',
            ]);
            expect(marked('update t set a = 1', 'deleteUpdateWithoutWhere', dialect)).toEqual([
                'update',
            ]);
        });

        it('accepts a top-level WHERE', () => {
            expect(marked('DELETE FROM t WHERE id = 1', 'deleteUpdateWithoutWhere')).toEqual([]);
            expect(marked('UPDATE t SET a = 1 WHERE id = 2', 'deleteUpdateWithoutWhere')).toEqual(
                [],
            );
        });

        it('still marks a WHERE that only a subquery has', () => {
            expect(
                marked(
                    'UPDATE t SET a = (SELECT max(b) FROM s WHERE s.id = 1)',
                    'deleteUpdateWithoutWhere',
                ),
            ).toEqual(['UPDATE']);
        });

        it('ignores WHERE in a string or comment', () => {
            expect(marked('DELETE FROM t -- WHERE id = 1\n', 'deleteUpdateWithoutWhere')).toEqual([
                'DELETE',
            ]);
            expect(
                marked("UPDATE t SET note = 'WHERE'", 'deleteUpdateWithoutWhere', 'mysql'),
            ).toEqual(['UPDATE']);
        });

        it('leaves other statements with DELETE or UPDATE words alone', () => {
            const ddl =
                'CREATE TABLE c (p INT REFERENCES p(id) ON DELETE CASCADE ON UPDATE CASCADE)';
            expect(marked(ddl, 'deleteUpdateWithoutWhere')).toEqual([]);
            expect(marked('GRANT DELETE, UPDATE ON t TO bob', 'deleteUpdateWithoutWhere')).toEqual(
                [],
            );
            expect(marked('SELECT * FROM t FOR UPDATE', 'deleteUpdateWithoutWhere')).toEqual([]);
            expect(
                marked(
                    'INSERT INTO t (id) VALUES (1) ON DUPLICATE KEY UPDATE id = 1',
                    'deleteUpdateWithoutWhere',
                    'mysql',
                ),
            ).toEqual([]);
            expect(marked('UPDATE STATISTICS t', 'deleteUpdateWithoutWhere', 'mssql')).toEqual([]);
        });

        it('leaves upserts, MERGE actions and foreign-key actions alone', () => {
            const cases = [
                ['INSERT INTO t (id) VALUES (1) ON CONFLICT (id) DO UPDATE SET n = 2', 'postgres'],
                ['INSERT INTO t SET a = 1 ON DUPLICATE KEY UPDATE a = 2', 'mysql'],
                [
                    'MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN UPDATE SET n = s.n ' +
                        'WHEN NOT MATCHED BY SOURCE THEN DELETE',
                    'mssql',
                ],
                ['CREATE TABLE c (p INT REFERENCES p(id) ON DELETE SET NULL)', 'postgres'],
            ];
            for (const [sql, dialect] of cases) {
                expect(marked(sql, 'deleteUpdateWithoutWhere', dialect)).toEqual([]);
            }
        });

        it('leaves writes filtered by a join condition alone', () => {
            const joined = [
                ['UPDATE orders o JOIN tmp t ON t.id = o.id SET o.status = t.status', 'mysql'],
                ['DELETE o FROM orders o INNER JOIN tmp t ON t.id = o.id', 'mysql'],
                ['DELETE o FROM orders o JOIN tmp t USING (id)', 'mysql'],
                [
                    'UPDATE o SET o.x = s.x FROM orders o INNER JOIN staging s ON s.id = o.id',
                    'mssql',
                ],
            ];
            for (const [sql, dialect] of joined) {
                expect(marked(sql, 'deleteUpdateWithoutWhere', dialect)).toEqual([]);
            }
        });

        it('marks writes whose outer join keeps every target row', () => {
            const kept = [
                ['UPDATE a LEFT JOIN b ON b.id = a.id SET a.x = 1', 'mysql'],
                ['DELETE a FROM a LEFT OUTER JOIN b ON b.id = a.id', 'mysql'],
                ['UPDATE a SET x = 1 FROM a LEFT JOIN b ON b.id = a.id', 'mssql'],
            ];
            for (const [sql, dialect] of kept) {
                expect(marked(sql, 'deleteUpdateWithoutWhere', dialect)).toHaveLength(1);
            }
            const filtered =
                'UPDATE a LEFT JOIN b ON b.id = a.id JOIN c ON c.id = a.id SET a.x = 1';
            expect(marked(filtered, 'deleteUpdateWithoutWhere', 'mysql')).toEqual([]);
        });

        it('reads merge as a column outside T-SQL', () => {
            for (const dialect of ['mysql', 'postgres', 'sqlite']) {
                for (const filtered of [
                    'UPDATE t SET merge = 1 WHERE id = 1',
                    'UPDATE t SET a = 1, merge = 2 WHERE id = 1',
                    'DELETE FROM merge WHERE id = 1',
                ]) {
                    expect(marked(filtered, 'deleteUpdateWithoutWhere', dialect)).toEqual([]);
                }
                const sql = 'UPDATE t SET merge = 1';
                const [smell] = analyzeSqlSmells(sql, dialect, {
                    disabledRules: ['missingSemicolon'],
                });
                expect(sql.slice(0, smell.insertAt)).toBe(sql);
            }
        });

        it('marks a write in a CTE body by its own WHERE, not the outer one (postgres)', () => {
            const sql = 'WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d WHERE id = 1';
            const smells = analyzeSqlSmells(sql, 'postgres', {
                disabledRules: ['missingSemicolon'],
            }).filter((smell) => smell.rule === 'deleteUpdateWithoutWhere');
            expect(smells.map((smell) => sql.slice(smell.start, smell.end))).toEqual(['DELETE']);
            expect(sql.slice(0, smells[0].insertAt)).toBe('WITH d AS (DELETE FROM t');
            const update = 'WITH u AS (UPDATE t SET a = 1 RETURNING id) SELECT id FROM u';
            expect(marked(update, 'deleteUpdateWithoutWhere', 'postgres')).toEqual(['UPDATE']);
            const filtered = 'WITH d AS (DELETE FROM t WHERE a = 1 RETURNING *) SELECT * FROM d';
            expect(marked(filtered, 'deleteUpdateWithoutWhere', 'postgres')).toEqual([]);
        });

        it('marks writes whose join leaves the target out: it still changes every row', () => {
            const crossed = [
                ['UPDATE t SET a = 1 FROM u JOIN v ON u.id = v.id', 'postgres'],
                ['UPDATE t AS x SET a = 1 FROM u AS w JOIN v ON w.id = v.id', 'postgres'],
                ['UPDATE t SET a = 1 FROM u JOIN v ON u.id = v.id', 'mssql'],
                ['DELETE FROM t USING u JOIN v ON u.id = v.id', 'postgres'],
                ['DELETE FROM t USING u JOIN v USING (id)', 'postgres'],
                // The schema and a column named like the target are not the target.
                [
                    'UPDATE public.t SET a = 1 FROM public.u JOIN public.v ON u.id = v.id',
                    'postgres',
                ],
                ['UPDATE t SET a = 1 FROM u JOIN v ON u.t = v.t', 'postgres'],
                // Same table name in another schema.
                [
                    'UPDATE public.t AS target SET a = 1 FROM archive.t AS other ' +
                        'JOIN public.v AS v ON other.id = v.id',
                    'postgres',
                ],
            ];
            for (const [sql, dialect] of crossed) {
                expect(marked(sql, 'deleteUpdateWithoutWhere', dialect)).toHaveLength(1);
            }
            const joined = [
                ['DELETE FROM t USING t JOIN u ON u.id = t.id', 'mysql'],
                ['DELETE FROM t FROM t JOIN u ON u.id = t.id', 'mssql'],
                ['UPDATE "T" SET a = 1 FROM "T" JOIN u ON u.id = "T".id', 'mssql'],
                ['UPDATE dbo.t SET a = 1 FROM dbo.t JOIN u ON u.id = t.id', 'mssql'],
                ['UPDATE dbo.t SET a = 1 FROM shop.dbo.t JOIN u ON u.id = t.id', 'mssql'],
                ['UPDATE t SET a = 1 FROM dbo.t JOIN u ON u.id = t.id', 'mssql'],
            ];
            for (const [sql, dialect] of joined) {
                expect(marked(sql, 'deleteUpdateWithoutWhere', dialect)).toEqual([]);
            }
        });

        it('marks multi-table writes with no condition: they change every row', () => {
            const crossed = [
                ['DELETE t1 FROM t1, t2', 'mysql'],
                ['DELETE FROM orders USING tmp', 'postgres'],
                ['UPDATE a, b SET a.x = b.x', 'mysql'],
                ['UPDATE t SET a = u.a FROM u', 'postgres'],
            ];
            for (const [sql, dialect] of crossed) {
                expect(marked(sql, 'deleteUpdateWithoutWhere', dialect)).toHaveLength(1);
            }
        });

        it('marks writes where the target sits in a CROSS JOIN, comma item, or outer-preserved side', () => {
            const unfiltered = [
                ['UPDATE a CROSS JOIN b LEFT JOIN c ON c.id = b.id SET a.x = 1', 'mysql'],
                ['UPDATE a JOIN b LEFT JOIN c ON c.id = b.id SET a.x = 1', 'mysql'],
                ['UPDATE a SET x = 1 FROM a CROSS JOIN b LEFT JOIN c ON c.id = b.id', 'postgres'],
                ['DELETE FROM a USING a CROSS JOIN b LEFT JOIN c ON c.id = b.id', 'postgres'],
                ['UPDATE a SET x = 1 FROM a CROSS JOIN b JOIN c ON c.id = b.id', 'postgres'],
                ['UPDATE t SET a = u.a FROM t, u JOIN v ON u.id = v.id', 'postgres'],
                ['DELETE FROM t USING t, u JOIN v ON u.id = v.id', 'postgres'],
                ['DELETE t FROM t, u JOIN v ON u.id = v.id', 'mysql'],
                ['DELETE a, b FROM a JOIN c ON a.id = c.id, b', 'mysql'],
                ['UPDATE t, u JOIN v ON u.id = v.id SET t.a = 1', 'mysql'],
                ['UPDATE t, u JOIN v ON u.id = v.id SET a = 1', 'mysql'],
                [
                    'UPDATE a SET x = 1 FROM u JOIN v ON u.id = v.id RIGHT JOIN a ON a.id = u.id',
                    'postgres',
                ],
                ['UPDATE u JOIN v ON u.id = v.id RIGHT JOIN a ON a.id = u.id SET a.x = 1', 'mysql'],
            ];
            for (const [sql, dialect] of unfiltered) {
                expect(marked(sql, 'deleteUpdateWithoutWhere', dialect)).toHaveLength(1);
            }

            const filtered = [
                ['UPDATE t SET a = u.a FROM t JOIN u ON u.id = t.id, config', 'postgres'],
                ['UPDATE t, u JOIN v ON u.id = v.id SET u.a = 1', 'mysql'],
                ['UPDATE a JOIN c ON c.id = a.id LEFT JOIN b ON b.id = a.id SET a.x = 1', 'mysql'],
                ['UPDATE orders o STRAIGHT_JOIN tmp t ON t.id = o.id SET o.x = t.x', 'mysql'],
                ['DELETE t FROM t NATURAL JOIN archived_ids', 'mysql'],
            ];
            for (const [sql, dialect] of filtered) {
                expect(marked(sql, 'deleteUpdateWithoutWhere', dialect)).toEqual([]);
            }
        });

        it('marks writes after a WITH list', () => {
            const del = 'WITH x AS (SELECT id FROM s WHERE ok) DELETE FROM t';
            expect(marked(del, 'deleteUpdateWithoutWhere', 'postgres')).toEqual(['DELETE']);
            const parens = "WITH x AS (SELECT id FROM s WHERE st IN ('a', 'b')) DELETE FROM t";
            expect(marked(parens, 'deleteUpdateWithoutWhere', 'postgres')).toEqual(['DELETE']);
            const upd = 'WITH x (id) AS (SELECT 1) UPDATE t SET a = 1';
            expect(marked(upd, 'deleteUpdateWithoutWhere', 'postgres')).toEqual(['UPDATE']);
        });

        it('marks writes with modifiers before the table', () => {
            const cases = [
                ['UPDATE OR REPLACE t SET a = 1', 'sqlite'],
                ['UPDATE LOW_PRIORITY IGNORE t SET a = 1', 'mysql'],
                ['UPDATE ONLY t SET a = 1', 'postgres'],
                ['DELETE t', 'oracle'],
            ];
            for (const [sql, dialect] of cases) {
                expect(marked(sql, 'deleteUpdateWithoutWhere', dialect)).toHaveLength(1);
            }
        });

        it('marks a DELETE whose USING source is a subquery', () => {
            const sql = 'DELETE FROM orders USING (SELECT id FROM banned) b';
            expect(marked(sql, 'deleteUpdateWithoutWhere', 'postgres')).toEqual(['DELETE']);
        });

        it('stops a write at the next statement of a T-SQL batch without ;', () => {
            const hidden = 'DELETE FROM Orders\nSELECT * FROM Customers WHERE Id = 1';
            expect(marked(hidden, 'deleteUpdateWithoutWhere', 'mssql')).toEqual(['DELETE']);
            const sql = 'DELETE FROM Orders\nSELECT 1';
            const [smell] = analyzeSqlSmells(sql, 'mssql', {disabledRules: ['missingSemicolon']});
            expect(sql.slice(0, smell.insertAt)).toBe('DELETE FROM Orders');
        });

        it('reads a standalone SET as the next statement of a T-SQL batch', () => {
            const sql = 'DELETE FROM t\nSET NOCOUNT ON';
            expect(marked(sql, 'deleteUpdateWithoutWhere', 'mssql')).toEqual(['DELETE']);
            const update = 'UPDATE t SET a = 1\nSET NOCOUNT ON';
            expect(marked(update, 'deleteUpdateWithoutWhere', 'mssql')).toEqual(['UPDATE']);
            const between = 'SET NOCOUNT ON\nDELETE FROM a\nSET NOCOUNT OFF\nDELETE FROM b';
            expect(marked(between, 'deleteUpdateWithoutWhere', 'mssql')).toEqual([
                'DELETE',
                'DELETE',
            ]);
        });

        it('reads each statement after a leading non-DML statement of a T-SQL batch', () => {
            const cases = [
                'DECLARE @id int\nDELETE FROM t',
                'EXEC sp_refresh\nDELETE FROM t',
                'PRINT 1\nUPDATE t SET a = 1',
                'TRUNCATE TABLE s\nDELETE FROM t',
            ];
            for (const sql of cases) {
                expect(marked(sql, 'deleteUpdateWithoutWhere', 'mssql')).toHaveLength(1);
            }
            expect(marked('DECLARE @n int\nSELECT * FROM t', 'selectStar', 'mssql')).toEqual(['*']);
            const like = "DECLARE @n int\nSELECT id FROM t WHERE a LIKE '%x'";
            expect(marked(like, 'leadingWildcard', 'mssql')).toEqual(["'%x'"]);
        });

        it('ends a write before the next non-DML statement of a T-SQL batch', () => {
            const insertAt = (sql: string) => {
                const [smell] = analyzeSqlSmells(sql, 'mssql', {
                    disabledRules: ['missingSemicolon'],
                });
                return sql.slice(0, smell?.insertAt);
            };
            expect(insertAt('DELETE FROM t\nDECLARE @x int')).toBe('DELETE FROM t');
            expect(insertAt('DELETE FROM t\nCOMMIT')).toBe('DELETE FROM t');
            expect(insertAt('DELETE FROM t\nIF @@ROWCOUNT > 0 PRINT 1')).toBe('DELETE FROM t');
        });

        it('ends table DDL at the next statement of a T-SQL batch', () => {
            const cases = [
                'CREATE TABLE t (id int)\nDELETE FROM t',
                'ALTER TABLE c ADD FOREIGN KEY (p) REFERENCES p(id) ON DELETE CASCADE\nDELETE FROM t',
                'ALTER TABLE c ADD FOREIGN KEY (p) REFERENCES p ON UPDATE SET NULL\nDELETE FROM t',
                'CREATE INDEX ix ON t (a)\nUPDATE t SET a = 1',
            ];
            for (const sql of cases) {
                expect(marked(sql, 'deleteUpdateWithoutWhere', 'mssql')).toHaveLength(1);
            }
            const star = 'CREATE TABLE t (id int)\nSELECT * FROM u';
            expect(marked(star, 'selectStar', 'mssql')).toEqual(['*']);
        });

        it('keeps DDL, permissions and blocks of a T-SQL batch whole', () => {
            const cases = [
                'DECLARE @n int\nALTER TABLE c ADD FOREIGN KEY (p) REFERENCES p ON DELETE SET NULL',
                'SET NOCOUNT ON\nALTER TABLE c ADD FOREIGN KEY (p) REFERENCES p ON UPDATE SET NULL',
                'ALTER TABLE c ADD FOREIGN KEY (p) REFERENCES p(id) ON DELETE NO ACTION ON UPDATE CASCADE',
                'SET NOCOUNT ON\nGRANT SELECT, DELETE ON t TO bob',
                'CREATE TRIGGER tr ON a AFTER DELETE AS UPDATE b SET n = 0',
                'CREATE PROCEDURE p AS SET NOCOUNT ON DELETE FROM t',
                'ALTER PROC p AS DELETE FROM t',
                'CREATE OR ALTER VIEW v AS SELECT * FROM t',
                'CREATE FUNCTION f() RETURNS TABLE AS RETURN SELECT * FROM t',
                'IF @x = 1 BEGIN DELETE FROM t END',
                'WHILE @i < 3 DELETE FROM t',
                'DECLARE c CURSOR FOR SELECT * FROM t FOR UPDATE',
            ];
            for (const sql of cases) {
                expect(marked(sql, 'deleteUpdateWithoutWhere', 'mssql')).toEqual([]);
                expect(marked(sql, 'selectStar', 'mssql')).toEqual([]);
            }
        });

        it('checks every write of a T-SQL batch without ;', () => {
            const sql = 'SELECT 1\nDELETE FROM a\nDELETE FROM b\nUPDATE c SET n = 1 WHERE id = 2';
            const smells = analyzeSqlSmells(sql, 'mssql', {disabledRules: ['missingSemicolon']});
            expect(smells.map((smell) => sql.slice(smell.start, smell.insertAt))).toEqual([
                'DELETE FROM a',
                'DELETE FROM b',
            ]);
        });

        it('marks writes bounded by LIMIT or TOP: they still pick rows unfiltered', () => {
            expect(
                marked('DELETE FROM t LIMIT 10', 'deleteUpdateWithoutWhere', 'mysql'),
            ).toHaveLength(1);
            expect(
                marked('DELETE TOP (10) FROM t', 'deleteUpdateWithoutWhere', 'mssql'),
            ).toHaveLength(1);
            expect(
                marked('UPDATE TOP (10) t SET a = 1', 'deleteUpdateWithoutWhere', 'mssql'),
            ).toHaveLength(1);
        });

        it('places the WHERE before RETURNING, ORDER BY and LIMIT', () => {
            const insertAt = (sql: string, dialect: string) => {
                const smell = analyzeSqlSmells(sql, dialect).find(
                    (found) => found.rule === 'deleteUpdateWithoutWhere',
                );
                return sql.slice(0, smell?.insertAt);
            };
            expect(insertAt('DELETE FROM t;', 'postgres')).toBe('DELETE FROM t');
            expect(insertAt('DELETE FROM t RETURNING id', 'postgres')).toBe('DELETE FROM t');
            expect(insertAt('UPDATE t SET a = 1 ORDER BY id LIMIT 5', 'mysql')).toBe(
                'UPDATE t SET a = 1',
            );
            expect(insertAt('DELETE FROM t -- note\n;', 'mysql')).toBe('DELETE FROM t');
            expect(insertAt('UPDATE t SET a = 1 OPTION (MAXDOP 1)', 'mssql')).toBe(
                'UPDATE t SET a = 1',
            );
        });

        it.each(['postgres', 'sqlite'])('reads a table named option as a table (%s)', (dialect) => {
            const insertAt = (sql: string) => {
                const [smell] = analyzeSqlSmells(sql, dialect, {
                    disabledRules: ['missingSemicolon'],
                });
                return sql.slice(0, smell?.insertAt);
            };
            expect(insertAt('UPDATE option SET x = 1')).toBe('UPDATE option SET x = 1');
            expect(insertAt('DELETE FROM option')).toBe('DELETE FROM option');
            expect(insertAt('UPDATE t SET option = 1')).toBe('UPDATE t SET option = 1');
        });

        it('marks qualified and aliased single-table writes', () => {
            expect(
                marked('UPDATE shop.orders AS o SET o.n = 1', 'deleteUpdateWithoutWhere', 'mysql'),
            ).toEqual(['UPDATE']);
            expect(
                marked('DELETE FROM "Orders" RETURNING id', 'deleteUpdateWithoutWhere', 'postgres'),
            ).toEqual(['DELETE']);
        });

        it('does not read a later T-SQL statement as the UPDATE target', () => {
            const sql = 'UPDATE STATISTICS dbo.t\nSET NOCOUNT ON';
            expect(marked(sql, 'deleteUpdateWithoutWhere', 'mssql')).toEqual([]);
        });

        it('leaves writes inside routine and trigger bodies alone', () => {
            const sqlite = 'CREATE TRIGGER tr AFTER INSERT ON a BEGIN UPDATE b SET n = n + 1; END;';
            expect(marked(sqlite, 'deleteUpdateWithoutWhere', 'sqlite')).toEqual([]);
            const postgres = 'DO $$ BEGIN DELETE FROM t; END $$;';
            expect(marked(postgres, 'deleteUpdateWithoutWhere', 'postgres')).toEqual([]);
            const mysql =
                'DELIMITER //\nCREATE PROCEDURE p() BEGIN DELETE FROM t; END//\nDELIMITER ;';
            expect(marked(mysql, 'deleteUpdateWithoutWhere', 'mysql')).toEqual([]);
        });

        it('marks each unfiltered write of a script', () => {
            const sql = 'BEGIN;\nDELETE FROM a;\nDELETE FROM b WHERE id = 1;\nCOMMIT;';
            expect(marked(sql, 'deleteUpdateWithoutWhere', 'postgres')).toEqual(['DELETE']);
        });
    });

    describe('leadingWildcard', () => {
        it.each(DIALECTS)('marks a LIKE pattern that starts with %% (%s)', (dialect) => {
            expect(
                marked("SELECT id FROM t WHERE name LIKE '%son'", 'leadingWildcard', dialect),
            ).toEqual(["'%son'"]);
            expect(
                marked("SELECT id FROM t WHERE name NOT LIKE '%x%'", 'leadingWildcard', dialect),
            ).toEqual(["'%x%'"]);
        });

        it('marks ILIKE and a double-quoted MySQL string', () => {
            expect(marked("SELECT 1 FROM t WHERE a ILIKE '%x'", 'leadingWildcard')).toEqual([
                "'%x'",
            ]);
            expect(marked('SELECT 1 FROM t WHERE a LIKE "%x"', 'leadingWildcard', 'mysql')).toEqual(
                ['"%x"'],
            );
        });

        it('leaves SHOW ... LIKE alone (mysql)', () => {
            expect(marked("SHOW VARIABLES LIKE '%timeout%'", 'leadingWildcard', 'mysql')).toEqual(
                [],
            );
            expect(marked("SHOW TABLES LIKE '%log'", 'leadingWildcard', 'mysql')).toEqual([]);
        });

        it('marks DELETE, UPDATE and INSERT ... SELECT filters too', () => {
            expect(marked("DELETE FROM t WHERE a LIKE '%x'", 'leadingWildcard')).toEqual(["'%x'"]);
            expect(
                marked("INSERT INTO t SELECT a FROM u WHERE a LIKE '%x'", 'leadingWildcard'),
            ).toEqual(["'%x'"]);
        });

        it('marks queries after a WITH list', () => {
            const sql = "WITH c AS (SELECT 1) SELECT a FROM t WHERE a LIKE '%x'";
            expect(marked(sql, 'leadingWildcard', 'postgres')).toEqual(["'%x'"]);
        });

        it('marks a query in parentheses after a WITH list', () => {
            const sql = "(WITH c AS (SELECT 1) SELECT a FROM t WHERE a LIKE '%x')";
            expect(marked(sql, 'leadingWildcard', 'postgres')).toEqual(["'%x'"]);
        });

        it('marks a query after a leading SET statement of a T-SQL batch', () => {
            const sql = "SET NOCOUNT ON\nSELECT a FROM t WHERE a LIKE '%x'";
            expect(marked(sql, 'leadingWildcard', 'mssql')).toEqual(["'%x'"]);
            expect(marked("SET @a = 1\nSHOW TABLES LIKE '%x'", 'leadingWildcard', 'mysql')).toEqual(
                [],
            );
        });

        it('marks dollar-quoted strings (postgres)', () => {
            const plain = 'SELECT a FROM t WHERE a LIKE $$%x$$';
            expect(marked(plain, 'leadingWildcard', 'postgres')).toEqual(['$$%x$$']);
            const tagged = 'SELECT a FROM t WHERE a LIKE $tag$%x$tag$';
            expect(marked(tagged, 'leadingWildcard', 'postgres')).toEqual(['$tag$%x$tag$']);
            const unicode = 'SELECT a FROM t WHERE a LIKE $función$%x$función$';
            expect(marked(unicode, 'leadingWildcard', 'postgres')).toEqual([
                '$función$%x$función$',
            ]);
            expect(
                marked('SELECT a FROM t WHERE a LIKE $$x%$$', 'leadingWildcard', 'postgres'),
            ).toEqual([]);
        });

        it("marks N'...' and E'...' strings", () => {
            expect(
                marked("SELECT a FROM t WHERE a LIKE N'%x'", 'leadingWildcard', 'mssql'),
            ).toEqual(["N'%x'"]);
            expect(
                marked("SELECT a FROM t WHERE a LIKE E'%x'", 'leadingWildcard', 'postgres'),
            ).toEqual(["E'%x'"]);
            expect(
                marked("SELECT a FROM t WHERE a LIKE N 'x%'", 'leadingWildcard', 'mssql'),
            ).toEqual([]);
        });

        it('leaves prefix patterns, quoted identifiers and comments alone', () => {
            expect(marked("SELECT 1 FROM t WHERE a LIKE 'x%'", 'leadingWildcard')).toEqual([]);
            expect(
                marked('SELECT 1 FROM t WHERE a LIKE "%x"', 'leadingWildcard', 'postgres'),
            ).toEqual([]);
            expect(
                marked("SELECT 1 FROM t WHERE a = 'LIKE ''%x''' -- LIKE '%y'", 'leadingWildcard'),
            ).toEqual([]);
            expect(
                marked("SELECT 1 FROM t WHERE a LIKE '\\%x'", 'leadingWildcard', 'mysql'),
            ).toEqual([]);
        });
    });

    it('skips disabled rules and sorts by position', () => {
        const sql = "DELETE FROM t;\nSELECT * FROM t WHERE a LIKE '%x'";
        expect(analyzeSqlSmells(sql, 'postgres').map((smell) => smell.rule)).toEqual([
            'deleteUpdateWithoutWhere',
            'selectStar',
            'missingSemicolon',
            'leadingWildcard',
        ]);
        expect(
            analyzeSqlSmells(sql, 'postgres', {
                disabledRules: ['selectStar', 'missingSemicolon'],
            }).map((smell) => smell.rule),
        ).toEqual(['deleteUpdateWithoutWhere', 'leadingWildcard']);
    });
});

describe('disabledSmellRules', () => {
    it('falls back to the default for a missing or null setting', () => {
        expect(disabledSmellRules(undefined)).toEqual(['missingSemicolon']);
        expect(disabledSmellRules(null)).toEqual(['missingSemicolon']);
        expect(disabledSmellRules([])).toEqual([]);
    });
});

describe('toggleSmellRule', () => {
    it('adds and removes a rule, keeping settings order', () => {
        expect(toggleSmellRule([], 'leadingWildcard', false)).toEqual(['leadingWildcard']);
        expect(toggleSmellRule(['leadingWildcard'], 'selectStar', false)).toEqual([
            'selectStar',
            'leadingWildcard',
        ]);
        expect(toggleSmellRule(['selectStar', 'leadingWildcard'], 'selectStar', true)).toEqual([
            'leadingWildcard',
        ]);
    });
});
