import {describe, expect, it} from 'vitest';
import {
    maskBeforeLastFromComma,
    maskNestedSqlBodies,
    maskOutsideLastQueryBlock,
    parseDerivedTables,
} from '@/utils/derivedTables';

const names = (sql: string, cursor = sql.length) =>
    parseDerivedTables(sql, cursor).map((t) => [t.name, t.columns.map((c) => c.name)]);

describe('derived table and CTE autocomplete scope', () => {
    it("derives a CTE's selected and aliased columns", () => {
        expect(
            names(
                'WITH recent AS (SELECT id, occurred_at AS ts FROM events) SELECT recent. FROM recent',
            ),
        ).toEqual([['recent', ['id', 'ts']]]);
    });

    it('handles multiple and recursive CTEs in declaration order', () => {
        const sql =
            'WITH RECURSIVE a AS (SELECT id FROM t), b AS (SELECT id, id AS renamed FROM a) SELECT b. FROM b';
        expect(names(sql)).toEqual([
            ['a', ['id']],
            ['b', ['id', 'renamed']],
        ]);
        const insideB = sql.indexOf('SELECT id, id AS renamed') + 12;
        expect(names(sql, insideB)).toEqual([['a', ['id']]]);
    });

    it('prefers explicit CTE/derived alias column lists', () => {
        expect(names('WITH x(first, second) AS (SELECT id, name FROM t) SELECT x. FROM x')).toEqual(
            [['x', ['first', 'second']]],
        );
        expect(names('SELECT d. FROM (SELECT a, b FROM t) AS d(x, y)')).toEqual([
            ['d', ['x', 'y']],
        ]);
    });

    it('resolves a derived alias even when its FROM clause follows the cursor', () => {
        const sql = 'SELECT x. FROM (SELECT a, b FROM t) x';
        expect(names(sql, sql.indexOf('x.') + 2)).toEqual([['x', ['a', 'b']]]);
    });

    it('resolves LATERAL derived aliases in FROM and JOIN', () => {
        const from = 'SELECT d. FROM LATERAL (SELECT id, name AS label FROM users) AS d';
        expect(names(from, from.indexOf('d.') + 2)).toEqual([['d', ['id', 'label']]]);
        const join = 'SELECT x. FROM base b JOIN LATERAL (SELECT b.id AS match_id) x ON true';
        expect(names(join, join.indexOf('x.') + 2)).toEqual([['x', ['match_id']]]);
        expect(maskNestedSqlBodies(join)).not.toContain('b.id');
    });

    it('handles bare aliases and quoted identifiers (double, backtick, bracket)', () => {
        expect(names('WITH "My CTE" AS (SELECT "Column", `field` AS [Other]) SELECT 1')).toEqual([
            ['My CTE', ['Column', 'Other']],
        ]);
        expect(names('SELECT d. FROM (SELECT a, b FROM t) d')).toEqual([['d', ['a', 'b']]]);
    });

    it('supports doubled single quotes inside SQL string literals', () => {
        // A comma and SQL keywords inside an escaped string are not delimiters.
        expect(
            names("WITH x AS (SELECT 'it''s FROM a,b' AS label, id FROM t) SELECT x. FROM x"),
        ).toEqual([['x', ['label', 'id']]]);
    });

    it('does not treat parts of an invalid qualified CTE column name as columns', () => {
        // When an explicit alias list is malformed, recover the SELECT output
        // rather than incorrectly exposing both a and b from (a.b).
        expect(names('WITH x(a.b) AS (SELECT id FROM t) SELECT x. FROM x')).toEqual([
            ['x', ['id']],
        ]);
    });

    it('does not split on commas in strings, functions or nested expressions', () => {
        const sql =
            "WITH x AS (SELECT concat('a,b', coalesce(v, 1)) AS combined, id, (a+b) sum FROM t) SELECT x. FROM x";
        expect(names(sql)).toEqual([['x', ['combined', 'id', 'sum']]]);
    });

    it('skips expressions with no name and star expansion', () => {
        expect(names('WITH x AS (SELECT count(*), *, a+b, id FROM t) SELECT x. FROM x')).toEqual([
            ['x', ['id']],
        ]);
    });

    it('keeps nested CTEs private to their containing query', () => {
        const sql =
            'WITH outer_t AS (WITH inner_t AS (SELECT id FROM t) SELECT id FROM inner_t) SELECT outer_t. FROM outer_t';
        expect(names(sql)).toEqual([['outer_t', ['id']]]);
    });

    it('does not reveal declarations in another statement', () => {
        expect(names('WITH old AS (SELECT id FROM t) SELECT * FROM old; SELECT next.')).toEqual([]);
    });

    it('masks nested SELECTs to prevent inner physical tables leaking out', () => {
        const sql = 'SELECT * FROM (SELECT id FROM inner_t) x WHERE ';
        const masked = maskNestedSqlBodies(sql);
        expect(masked).not.toContain('inner_t');
        expect(masked).toContain('FROM (');
        expect(masked).toContain(') x WHERE');
        expect(names(sql)).toEqual([['x', ['id']]]);
    });

    it('leaves comments, literals and ordinary predicates intact', () => {
        const sql = "SELECT * FROM outer_t WHERE msg = 'FROM inner_t' AND x IN (1, 2)";
        expect(maskNestedSqlBodies(sql)).toBe(sql);
        expect(names(sql)).toEqual([]);
    });

    it('keeps only the query block the text ends in', () => {
        const insert = 'INSERT INTO target_t (id) SELECT a.id FROM a JOIN ';
        expect(maskOutsideLastQueryBlock(insert)).toHaveLength(insert.length);
        expect(maskOutsideLastQueryBlock(insert).trim()).toBe('SELECT a.id FROM a JOIN');

        const union = 'SELECT 1 FROM first_t UNION ALL SELECT 2 FROM second_t JOIN ';
        expect(maskOutsideLastQueryBlock(union).trim()).toBe('SELECT 2 FROM second_t JOIN');

        // A branch written without SELECT (FROM-first) starts at its set operator.
        expect(maskOutsideLastQueryBlock('FROM first_t EXCEPT FROM second_t').trim()).toBe(
            'EXCEPT FROM second_t',
        );
    });

    it('does not start a query block at a nested SELECT', () => {
        const sql = 'SELECT * FROM outer_t WHERE id IN (SELECT id FROM inner_t) AND ';
        expect(maskOutsideLastQueryBlock(sql)).toBe(sql);
    });

    it('blanks comments and string contents in the query block, keeping positions', () => {
        const sql = 'SELECT \'FROM a\' AS "FROM b" -- FROM c\nFROM outer_t /* FROM d */ o';
        const masked = maskOutsideLastQueryBlock(sql);
        expect(masked).toBe('SELECT \'      \' AS "FROM b"          \nFROM outer_t              o');
        expect(masked).toHaveLength(sql.length);
    });
});

// In PostgreSQL and MySQL a join after a comma can only name the tables
// that follow that comma.
describe('the FROM list after its last comma', () => {
    it('keeps what follows the comma, read as a FROM list of the same length', () => {
        const sql = 'SELECT * FROM a, b JOIN c ON ';
        const masked = maskBeforeLastFromComma(sql);
        expect(masked).toBe('           from  b JOIN c ON ');
        expect(masked).toHaveLength(sql.length);
    });

    it.each([
        ['the last of several', 'SELECT * FROM a, b, c JOIN d ON ', 'from  c JOIN d ON '],
        [
            'one that follows a condition',
            'SELECT * FROM a JOIN b ON b.id = a.id, c JOIN d ON ',
            'from  c JOIN d ON ',
        ],
        ['one with no space after it', 'SELECT * FROM a,b JOIN c ON ', 'from b JOIN c ON '],
        [
            'one before a condition with IS DISTINCT FROM',
            'SELECT * FROM a, b JOIN c ON c.id IS DISTINCT FROM b.id JOIN d ON ',
            'from  b JOIN c ON c.id IS DISTINCT FROM b.id JOIN d ON ',
        ],
        [
            'one before a condition with IS NOT DISTINCT FROM',
            'SELECT * FROM a, b JOIN c ON c.id IS NOT DISTINCT FROM b.id JOIN d ON ',
            'from  b JOIN c ON c.id IS NOT DISTINCT FROM b.id JOIN d ON ',
        ],
        [
            'one before a ROWS FROM item',
            'SELECT * FROM a, ROWS FROM (f(1), g(2)) AS r JOIN c ON ',
            'from  ROWS FROM (f(1), g(2)) AS r JOIN c ON ',
        ],
    ])('cuts at %s', (_which, sql, rest) => {
        expect(maskBeforeLastFromComma(sql).trimStart()).toBe(rest);
    });

    it.each([
        ['no comma', 'SELECT * FROM a JOIN b ON '],
        ['the commas of a select list', 'SELECT a.id, b.id FROM a JOIN b ON '],
        ['a comma inside parentheses', 'SELECT * FROM a JOIN b ON b.id IN (1, 2) JOIN c ON '],
        ['the arguments of a call', 'SELECT * FROM unnest(x, y) u JOIN b ON '],
        [
            'a select list after IS DISTINCT FROM',
            'SELECT a.x IS DISTINCT FROM a.y, a.z FROM a JOIN b ON ',
        ],
        ['a statement with no FROM', 'SELECT 1, 2'],
    ])('leaves %s alone', (_which, sql) => {
        expect(maskBeforeLastFromComma(sql)).toBe(sql);
    });
});
