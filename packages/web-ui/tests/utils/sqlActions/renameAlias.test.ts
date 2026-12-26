import {describe, expect, it} from 'vitest';
import type {DriverCapabilities} from '@/types/plugins';
import {findRenameEdits, findRenameTarget} from '@/utils/sqlActions/renameAlias';
import {applyTextEdits} from '@/utils/sqlActions/textEdits';

/** Renames at the `|` in `marked` and returns the new text, or the rejection. */
function rename(
    marked: string,
    newName: string,
    dialect = 'postgres',
    capabilities?: DriverCapabilities,
): string {
    const offset = marked.indexOf('|');
    const sql = marked.replace('|', '');
    const result = findRenameEdits(sql, offset, newName, dialect, {capabilities});
    return 'edits' in result ? applyTextEdits(sql, result.edits) : `rejected: ${result.rejection}`;
}

describe('renameAlias', () => {
    describe('findRenameEdits', () => {
        it('renames a table alias and its references in the current statement only', () => {
            expect(
                rename(
                    "SELECT 1;\nSELECT o|.id, o.total FROM orders o JOIN users u ON u.id = o.user_id WHERE o.note = 'o.id' -- o.id\n;\nSELECT o.id FROM orders o",
                    'ord',
                ),
            ).toBe(
                "SELECT 1;\nSELECT ord.id, ord.total FROM orders ord JOIN users u ON u.id = ord.user_id WHERE ord.note = 'o.id' -- o.id\n;\nSELECT o.id FROM orders o",
            );
        });

        it('works from the declaration, with AS, and renames o.* too (MySQL)', () => {
            expect(
                rename('SELECT o.*, x.o FROM orders AS o| JOIN x ON x.id = o.id', 'ord', 'mysql'),
            ).toBe('SELECT ord.*, x.o FROM orders AS ord JOIN x ON x.id = ord.id');
        });

        it('follows correlated references into subqueries', () => {
            expect(
                rename(
                    'SELECT o.id FROM orders o| WHERE EXISTS (SELECT 1 FROM users u WHERE u.id = o.user_id)',
                    'ord',
                ),
            ).toBe(
                'SELECT ord.id FROM orders ord WHERE EXISTS (SELECT 1 FROM users u WHERE u.id = ord.user_id)',
            );
        });

        it('never renames a table or schema used as a qualifier of something else', () => {
            expect(
                rename(
                    'SELECT customers.id, shop.c.id FROM orders customers| JOIN shop.c c ON c.id = customers.id',
                    'o',
                ),
            ).toBe('SELECT o.id, shop.c.id FROM orders o JOIN shop.c c ON c.id = o.id');
        });

        it('renames a column alias with AS and its ORDER BY uses', () => {
            expect(
                rename(
                    'SELECT sum(total) AS grand|_total FROM orders GROUP BY user_id ORDER BY grand_total DESC, user_id',
                    'grand',
                ),
            ).toBe(
                'SELECT sum(total) AS grand FROM orders GROUP BY user_id ORDER BY grand DESC, user_id',
            );
            expect(
                rename('SELECT count(*) AS n FROM orders GROUP BY user_id ORDER BY |n', 'cnt'),
            ).toBe('SELECT count(*) AS cnt FROM orders GROUP BY user_id ORDER BY cnt');
        });

        it('refuses a column alias used anywhere but alone in ORDER BY, or not in the outer query', () => {
            const refused = [
                // GROUP BY and HAVING may mean a column with the same name.
                'SELECT upper(name) AS na|me FROM users GROUP BY name',
                'SELECT count(*) AS n| FROM users HAVING n > 1',
                // In an ORDER BY expression, Postgres reads a column.
                'SELECT a AS t| FROM x ORDER BY t + 1',
                // The name is also a column of the query.
                'SELECT sum(total) AS t|otal FROM orders ORDER BY total',
                'SELECT d.n FROM (SELECT count(*) AS |n FROM users) d',
                'SELECT x AS a| FROM t UNION SELECT y FROM u ORDER BY a',
                // `*` brings names the new alias could clash with.
                'SELECT *, total AS t| FROM orders ORDER BY t',
                // Without AS, `count(*) n` cannot be told from `a DIV b` or `TOP 10 col`.
                'SELECT count(*) |n FROM orders ORDER BY n',
            ];
            for (const marked of refused) expect(rename(marked, 'z')).toBe('rejected: unsafe');
        });

        it('renames a CTE, its uses and its name.column references', () => {
            expect(
                rename(
                    'WITH rec|ent AS (SELECT * FROM orders) SELECT recent.id, r.id FROM recent JOIN recent r ON r.id = recent.id',
                    'latest',
                ),
            ).toBe(
                'WITH latest AS (SELECT * FROM orders) SELECT latest.id, r.id FROM latest JOIN latest r ON r.id = latest.id',
            );
            expect(
                rename('WITH a AS (SELECT 1), b AS (SELECT * FROM a) SELECT * FROM b, a|', 'z'),
            ).toBe('WITH z AS (SELECT 1), b AS (SELECT * FROM z) SELECT * FROM b, z');
        });

        it('refuses a name declared twice, or used outside the WITH that declares it', () => {
            const refused = [
                'WITH a| AS (SELECT 1) SELECT * FROM a WHERE x IN (WITH a AS (SELECT 2) SELECT * FROM a)',
                'SELECT * FROM recent WHERE id IN (WITH recent AS (SELECT 1 AS id) SELECT id FROM recen|t)',
                'SELECT o.id FROM orders o| WHERE o.id IN (SELECT o.user_id FROM users o)',
                // A table named like the alias.
                'SELECT o.id FROM orders o| WHERE EXISTS (SELECT 1 FROM o)',
                // A schema named like the alias.
                'SELECT o.id FROM orders o| JOIN o.items i ON i.id = o.id',
                // A whole-row reference, or a column called `o`.
                'SELECT o FROM orders o|',
                'UPDATE o SET x = (SELECT max(o.id) FROM orders o|)',
                // A schema in a table name outside the FROM clause.
                'INSERT INTO o.t (x) SELECT o.x FROM orders o|',
            ];
            for (const marked of refused) expect(rename(marked, 'z')).toBe('rejected: unsafe');
            expect(rename('SELECT o.id INTO o.archive FROM orders o|', 'z', 'mssql')).toMatch(
                /^rejected/,
            );
        });

        it('quotes the new name per dialect and strips the quotes the user typed', () => {
            expect(rename('SELECT `o`.id, o.id FROM `orders` `o|`', 'line item', 'mysql')).toBe(
                'SELECT `line item`.id, `line item`.id FROM `orders` `line item`',
            );
            expect(rename('SELECT [o].id FROM [orders] AS [o|]', 'order', 'mssql')).toBe(
                'SELECT [order].id FROM [orders] AS [order]',
            );
            expect(rename('SELECT "O".id FROM orders "O|"', 'Ord')).toBe(
                'SELECT "Ord".id FROM orders "Ord"',
            );
            expect(rename('SELECT o.id FROM orders o|', '"two words"')).toBe(
                'SELECT "two words".id FROM orders "two words"',
            );
            for (const typed of ['"x"', '`x`', '[x]', "'x'", ' x ']) {
                expect(rename('SELECT o.id FROM orders o|', typed, 'mysql')).toBe(
                    'SELECT x.id FROM orders x',
                );
            }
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
            expect(rename('SELECT o.id FROM orders o|', 'my o', 'generic', capabilities)).toBe(
                'SELECT [my o].id FROM orders [my o]',
            );
        });

        it('refuses a new name the statement already uses, and an empty name', () => {
            expect(rename('SELECT o.id FROM orders o JOIN users u| ON u.id = o.user_id', 'O')).toBe(
                'rejected: nameTaken',
            );
            // The inner `x` would capture the outer `o.user_id`.
            expect(
                rename(
                    'SELECT 1 FROM orders o| WHERE EXISTS (SELECT 1 FROM users x WHERE x.id = o.user_id)',
                    'x',
                ),
            ).toBe('rejected: nameTaken');
            // A CTE named like a table in the statement would replace that table.
            expect(rename('WITH r| AS (SELECT 1) SELECT * FROM r, orders', 'orders')).toBe(
                'rejected: nameTaken',
            );
            // `ORDER BY status` would then mean the alias, not the column.
            expect(rename('SELECT sum(total) AS t| FROM orders ORDER BY t, status', 'status')).toBe(
                'rejected: nameTaken',
            );
            expect(rename("SELECT 'a' AS 'x', b AS t| FROM o ORDER BY t", 'X', 'mysql')).toBe(
                'rejected: nameTaken',
            );
            expect(rename('SELECT o.id FROM orders o|', '  ')).toBe('rejected: invalidName');
            expect(rename('SELECT o.id FROM orders o|', '""')).toBe('rejected: invalidName');
        });
    });

    describe('review cases: refused or renamed everywhere', () => {
        it('6. refuses a column alias used in a subquery', () => {
            expect(rename('SELECT total AS t| FROM orders ORDER BY (SELECT t)', 'x', 'mysql')).toBe(
                'rejected: unsafe',
            );
        });

        it('7. refuses an alias written in another case anywhere in the statement', () => {
            const sql = 'SELECT O.id, o.name FROM orders O JOIN users o ON o.id = O.user_id';
            for (const dialect of ['mysql', 'postgres']) {
                for (const at of [sql.indexOf('O.id'), sql.lastIndexOf('o ON')]) {
                    expect(findRenameEdits(sql, at, 'x', dialect)).toEqual({rejection: 'unsafe'});
                }
            }
            // Postgres folds `O` to `o`, so `"O"` is another name.
            expect(rename('SELECT "O".id FROM orders O|', 'x')).toBe('rejected: unsafe');
            expect(rename('SELECT "o".id FROM orders o|', 'x')).toBe('SELECT x.id FROM orders x');
        });

        it('8. renames the alias in ON DUPLICATE KEY UPDATE and in FOR UPDATE OF', () => {
            expect(
                rename(
                    'INSERT INTO t (total) SELECT o.total FROM orders o| ON DUPLICATE KEY UPDATE total = o.total + 1',
                    'ord',
                    'mysql',
                ),
            ).toBe(
                'INSERT INTO t (total) SELECT ord.total FROM orders ord ON DUPLICATE KEY UPDATE total = ord.total + 1',
            );
            expect(rename('SELECT o.id FROM orders o| FOR UPDATE OF o NOWAIT', 'ord')).toBe(
                'SELECT ord.id FROM orders ord FOR UPDATE OF ord NOWAIT',
            );
        });
    });

    describe('review cases: refuse what the parser cannot see', () => {
        it('refuses an alias also written inside a parenthesized join', () => {
            expect(rename('SELECT a.id FROM t a| CROSS JOIN (a.foo f CROSS JOIN bar b)', 'z')).toBe(
                'rejected: unsafe',
            );
        });

        it('refuses a CTE whose own body or an earlier sibling uses its name without RECURSIVE', () => {
            const refused = [
                'WITH orders| AS (SELECT * FROM orders) SELECT * FROM orders',
                'WITH users| AS (SELECT * FROM users WHERE active) SELECT * FROM users',
                'WITH a AS (SELECT * FROM b), b| AS (SELECT 1) SELECT * FROM a, b',
            ];
            for (const dialect of ['postgres', 'mysql']) {
                for (const marked of refused) {
                    expect(rename(marked, 'z', dialect)).toBe('rejected: unsafe');
                }
            }
        });

        it('renames a self-reference that is recursion: WITH RECURSIVE, SQL Server and SQLite', () => {
            const recursive =
                'r| AS (SELECT 1 AS n UNION ALL SELECT n + 1 FROM r WHERE n < 3) SELECT * FROM r';
            const renamed =
                'z AS (SELECT 1 AS n UNION ALL SELECT n + 1 FROM z WHERE n < 3) SELECT * FROM z';
            expect(rename(`WITH RECURSIVE ${recursive}`, 'z')).toBe(`WITH RECURSIVE ${renamed}`);
            expect(rename(`WITH RECURSIVE ${recursive}`, 'z', 'mysql')).toBe(
                `WITH RECURSIVE ${renamed}`,
            );
            for (const dialect of ['mssql', 'sqlite']) {
                expect(rename(`WITH ${recursive}`, 'z', dialect)).toBe(`WITH ${renamed}`);
            }
        });

        it('refuses a CTE named like a table function the statement calls', () => {
            expect(
                rename(
                    'WITH generate_series| AS (SELECT 1 AS n) SELECT * FROM generate_series, generate_series(1,2) AS g',
                    'nums',
                ),
            ).toBe('rejected: unsafe');
        });

        it('never renames a ClickHouse join word read as an alias (t ASOF JOIN u)', () => {
            expect(
                rename('SELECT email FROM users ASOF| JOIN orders ON true', 'z', 'generic'),
            ).toBe('rejected: notAlias');
        });

        it('refuses an alias written right after U& (a PostgreSQL Unicode identifier)', () => {
            expect(rename('SELECT U&"o".id FROM orders "o|"', 'z')).toBe('rejected: unsafe');
        });
    });

    describe('a column named top and names right after a keyword', () => {
        it('reads top as a column outside SQL Server', () => {
            expect(rename('SELECT top AS total| FROM t ORDER BY total', 'sum_total', 'mysql')).toBe(
                'SELECT top AS sum_total FROM t ORDER BY sum_total',
            );
        });

        it('adds a space when the new name would join the word before or after it', () => {
            expect(rename('SELECT a.id FROM t AS"a|"', 'b')).toBe('SELECT b.id FROM t AS b');
            expect(rename('SELECT id AS c| FROM t ORDER BY"c"', 'd')).toBe(
                'SELECT id AS d FROM t ORDER BY d',
            );
            expect(rename('SELECT "a".id FROM t "a|"WHERE "a".id = 1', 'b')).toBe(
                'SELECT b.id FROM t b WHERE b.id = 1',
            );
        });
    });

    describe('findRenameTarget', () => {
        it('refuses table names, columns, other statements and non-SELECT statements', () => {
            const cases = [
                'SELECT * FROM orders| o',
                'SELECT o.id| FROM orders o',
                'SELECT 1 FROM t;|',
                'UPDATE orders o| SET o.total = 1',
                "SELECT 'o|' FROM orders o",
                '',
            ];
            for (const marked of cases) {
                const offset = Math.max(0, marked.indexOf('|'));
                const sql = marked.replace('|', '');
                expect(findRenameTarget(sql, offset, 'postgres')).toEqual({rejection: 'notAlias'});
            }
        });

        it('returns the name, its range and every occurrence', () => {
            const sql = 'SELECT "My O".id FROM orders "My O"';
            const lookup = findRenameTarget(sql, sql.length - 2, 'postgres');
            expect(lookup).toMatchObject({
                target: {
                    kind: 'tableAlias',
                    name: 'My O',
                    range: {start: sql.lastIndexOf('"My O"'), end: sql.length},
                },
            });
            if (!('target' in lookup)) throw new Error('expected a target');
            expect(lookup.target.occurrences.map(({start}) => start)).toEqual([
                7,
                sql.lastIndexOf('"My O"'),
            ]);
        });
    });
});
