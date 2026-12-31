import {describe, expect, it} from 'vitest';
import {
    endsClause,
    findFromIndex,
    isJoinWord,
    isName,
    readFromClause,
} from '@/utils/sqlActions/fromClause';
import {scanSqlStatements} from '@/utils/sqlActions/selectScopes';

function tokensOf(sql: string, dialect = 'postgres') {
    const scan = scanSqlStatements(sql, dialect, undefined);
    return {tokens: scan.statements[0].tokens, names: scan.names};
}

/** The sources of the first `FROM` of `sql`, read strictly unless `strict` is false. */
function sources(sql: string, dialect = 'postgres', strict = true) {
    const {tokens, names} = tokensOf(sql, dialect);
    const from = readFromClause(tokens, findFromIndex(tokens, 0), names, strict);
    return {
        partial: from.partial,
        sources: from.sources.map(({name, alias, table, nameTokens}) => ({
            name,
            alias: alias?.text ?? null,
            table: table ? [table.schema, table.name].filter(Boolean).join('.') : null,
            nameTokens: nameTokens.map((token) => token.text).join(''),
        })),
    };
}

describe('fromClause', () => {
    describe('readFromClause', () => {
        it('reads tables, schemas, aliases and joins', () => {
            expect(
                sources('SELECT 1 FROM shop.users AS u LEFT JOIN orders o ON o.u = u.id, logs'),
            ).toEqual({
                partial: false,
                sources: [
                    {name: 'u', alias: 'u', table: 'shop.users', nameTokens: 'shop.users'},
                    {name: 'o', alias: 'o', table: 'orders', nameTokens: 'orders'},
                    {name: 'logs', alias: null, table: 'logs', nameTokens: 'logs'},
                ],
            });
        });

        it('reads SQLite INDEXED BY and NOT INDEXED as hints, not aliases', () => {
            const read = sources(
                'SELECT 1 FROM users INDEXED BY idx JOIN orders NOT INDEXED ON true',
                'sqlite',
            );
            expect(read.partial).toBe(false);
            expect(read.sources.map(({name, alias}) => [name, alias])).toEqual([
                ['users', null],
                ['orders', null],
            ]);
        });

        it('marks the clause partial after an alias named like a clause', () => {
            for (const sql of [
                'SELECT 1 FROM users prewhere JOIN orders o ON true',
                'SELECT 1 FROM users offset, orders',
            ]) {
                expect(sources(sql, 'sqlite').partial).toBe(true);
            }
            expect(sources('SELECT 1 FROM users PREWHERE id = 1').partial).toBe(false);
        });

        it('reads a derived table after JOIN, and a table function, without a table', () => {
            expect(
                sources(
                    'SELECT 1 FROM users u JOIN (SELECT 1) d ON true CROSS JOIN generate_series(1, 2) g',
                ).sources,
            ).toEqual([
                {name: 'u', alias: 'u', table: 'users', nameTokens: 'users'},
                {name: 'd', alias: 'd', table: null, nameTokens: ''},
                {name: 'g', alias: 'g', table: null, nameTokens: 'generate_series'},
            ]);
        });

        it('marks NATURAL and USING joins as partial', () => {
            expect(sources('SELECT 1 FROM a NATURAL JOIN b').partial).toBe(true);
            expect(sources('SELECT 1 FROM a JOIN b USING (id)').partial).toBe(true);
        });

        it('reads a MySQL PARTITION list before the alias, and hints after it', () => {
            expect(sources('SELECT 1 FROM p PARTITION (p0, p1) AS o', 'mysql').sources).toEqual([
                {name: 'o', alias: 'o', table: 'p', nameTokens: 'p'},
            ]);
            expect(
                sources(
                    'SELECT 1 FROM a x USE INDEX FOR ORDER BY (i) IGNORE KEY (j) JOIN b y FORCE INDEX (k) ON true',
                    'mysql',
                ),
            ).toMatchObject({partial: false, sources: [{name: 'x'}, {name: 'y'}]});
            expect(sources('SELECT 1 FROM a x WITH (NOLOCK), b', 'mssql').partial).toBe(false);
            expect(
                sources('SELECT 1 FROM a x TABLESAMPLE SYSTEM (10) REPEATABLE (1)').partial,
            ).toBe(false);
        });

        it('marks text it does not understand after a source as partial', () => {
            const partial = [
                "SELECT 1 FROM a FOR SYSTEM_TIME AS OF '2024-01-01' x",
                'SELECT 1 FROM a AS OF TIMESTAMP now() x',
                'SELECT 1 FROM a x PIVOT (max(v) FOR k IN (1)) p',
                'SELECT 1 FROM a JOIN b JOIN c ON b.id = c.id ON a.id = b.id',
                'SELECT 1 FROM a WITH ORDINALITY',
            ];
            for (const sql of partial) expect(sources(sql).partial).toBe(true);
        });

        it('reads loosely for Expand SELECT *: only FOR and SAMPLE hints mark it partial', () => {
            const loose = (sql: string) => sources(sql, 'postgres', false).partial;
            expect(loose('SELECT 1 FROM a x OPTION (RECOMPILE)')).toBe(false);
            expect(loose('SELECT 1 FROM a JOIN b JOIN c ON c.id = b.id ON b.id = a.id')).toBe(
                false,
            );
            expect(loose('SELECT 1 FROM a x USE INDEX FOR JOIN (PRIMARY) JOIN b')).toBe(true);
            expect(loose('SELECT 1 FROM a x SAMPLE 0.1 JOIN b ON true')).toBe(true);
        });

        it('marks PIVOT after a join condition as partial', () => {
            const sql = 'SELECT 1 FROM a JOIN b ON a.id = b.id PIVOT (SUM(x) FOR m IN ([1])) p';
            expect(sources(sql, 'mssql').partial).toBe(true);
        });

        it('reads a three-part name without a table, keeping its name as qualifier', () => {
            expect(sources('SELECT 1 FROM otherdb.dbo.users', 'mssql').sources).toEqual([
                {name: 'users', alias: null, table: null, nameTokens: 'otherdb.dbo.users'},
            ]);
        });

        it('stops at ON DUPLICATE KEY UPDATE', () => {
            const {tokens, names} = tokensOf(
                'INSERT INTO t SELECT 1 FROM a ON DUPLICATE KEY UPDATE x = 1, y = 2',
                'mysql',
            );
            const select = tokens.findIndex((token) => token.upper === 'SELECT');
            const from = readFromClause(tokens, findFromIndex(tokens, select), names);
            expect(from.partial).toBe(false);
            expect(from.sources.map((source) => source.name)).toEqual(['a']);
        });

        it('stops at the next statement of a script without semicolons', () => {
            expect(sources('SELECT 1 FROM a\nSELECT 2 FROM b JOIN c ON true').sources).toHaveLength(
                1,
            );
        });
    });

    describe('helpers', () => {
        it('tells join words from the LEFT() and RIGHT() functions', () => {
            const {tokens} = tokensOf('SELECT LEFT(a, 1) FROM t JOIN (SELECT 1) x ON true');
            expect(isJoinWord(tokens, 1)).toBe(false);
            expect(
                isJoinWord(
                    tokens,
                    tokens.findIndex((t) => t.upper === 'JOIN'),
                ),
            ).toBe(true);
            expect(isName(tokens[1])).toBe(true);
            expect(isName(tokens[2])).toBe(false);
        });

        it('ends a clause at a clause word, a semicolon or a closing parenthesis', () => {
            const {tokens} = tokensOf('SELECT (SELECT 1 FROM t) WHERE x');
            expect(findFromIndex(tokens, 0)).toBe(-1);
            expect(findFromIndex(tokens, 2)).toBe(4);
            expect(endsClause(tokens, tokens.length - 2, 0)).toBe(true);
            expect(endsClause(tokens, 6, 1)).toBe(true);
        });

        it('ends a clause at FOR only before a locking or output clause', () => {
            const at = (sql: string) => {
                const {tokens} = tokensOf(sql, 'mssql');
                return endsClause(
                    tokens,
                    tokens.findIndex((t) => t.upper === 'FOR'),
                    0,
                );
            };
            expect(at('SELECT * FROM t FOR UPDATE')).toBe(true);
            expect(at('SELECT * FROM t FOR NO KEY UPDATE')).toBe(true);
            expect(at('SELECT * FROM t FOR XML PATH')).toBe(true);
            expect(at('SELECT * FROM t FOR SYSTEM_TIME ALL')).toBe(false);
        });
    });
});
