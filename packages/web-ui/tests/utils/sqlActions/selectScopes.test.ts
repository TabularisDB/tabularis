import {describe, expect, it} from 'vitest';
import {
    aliasName,
    dialectName,
    findSelectScopes,
    findTokenOwners,
    formatQualifier,
    labelScopeRegions,
    scanSqlStatements,
    scopesAt,
    splitSelectItems,
} from '@/utils/sqlActions/selectScopes';

/** The tokens and scopes of the first statement of `sql`. */
function parse(sql: string, dialect = 'postgres') {
    const scan = scanSqlStatements(sql, dialect, undefined);
    const {tokens} = scan.statements[0];
    return {scan, tokens, scopes: findSelectScopes(tokens, scan.names)};
}

describe('selectScopes', () => {
    describe('scanSqlStatements', () => {
        it('tokenizes each statement with the dialect quote rules', () => {
            const sql = 'SELECT `a` FROM t;\nSELECT 2';
            const scan = scanSqlStatements(sql, 'mysql', undefined);
            expect(scan.statements.map(({range}) => sql.slice(range.start, range.end))).toEqual([
                'SELECT `a` FROM t',
                'SELECT 2',
            ]);
            expect(scan.statements[0].tokens[1]).toMatchObject({kind: 'ident', text: '`a`'});
        });

        it('knows which names are CTEs in their statement', () => {
            const scan = scanSqlStatements(
                'WITH c AS (SELECT 1) SELECT * FROM c; SELECT * FROM c',
                'postgres',
                undefined,
            );
            expect(scan.isLocalTable({name: 'c'}, 30)).toBe(true);
            expect(scan.isLocalTable({name: 'c'}, 50)).toBe(false);
        });
    });

    describe('splitSelectItems', () => {
        it('splits at top-level commas and drops DISTINCT and DISTINCT ON (...)', () => {
            const {tokens} = parse('SELECT DISTINCT ON (a, b) a, f(b, c) x FROM t');
            const items = splitSelectItems(
                tokens,
                0,
                tokens.findIndex((t) => t.upper === 'FROM'),
            );
            expect(items.map((item) => item.map((t) => t.text).join(' '))).toEqual([
                'a',
                'f ( b , c ) x',
            ]);
        });
    });

    describe('findSelectScopes', () => {
        it('finds each block with its sources, output aliases and end', () => {
            const {tokens, scopes} = parse(
                'SELECT a AS x, b y, c.d, count(*) n FROM t JOIN (SELECT 1 AS one) s ON true UNION SELECT 1',
            );
            expect(scopes).toHaveLength(3);
            const [outer, inner, union] = scopes;
            expect(outer.outputAliases.map((t) => t.text)).toEqual(['x', 'y', 'n']);
            expect(outer.sources.map((s) => s.name)).toEqual(['t', 's']);
            expect(tokens[outer.end].upper).toBe('UNION');
            expect(inner.depth).toBe(1);
            expect(inner.outputAliases.map((t) => t.text)).toEqual(['one']);
            expect(union.from).toBe(-1);
        });

        it('does not read keywords as aliases, and ends a block at ON DUPLICATE KEY', () => {
            const {tokens, scopes} = parse(
                'INSERT INTO t SELECT NOT a, b IS NULL, CASE WHEN c THEN 1 END d FROM s ON DUPLICATE KEY UPDATE a = 1',
                'mysql',
            );
            expect(scopes[0].outputAliases.map((t) => t.text)).toEqual(['d']);
            expect(tokens[scopes[0].end].upper).toBe('ON');
            expect(scopes[0].sources.map((s) => s.name)).toEqual(['s']);
        });

        it('reads string aliases, and tells AS aliases from implicit ones (MySQL)', () => {
            const {scan, scopes} = parse(
                `SELECT sum(a) AS 'it''s', b "t", 'x' 'y', c AS d FROM t`,
                'mysql',
            );
            const items = scopes[0].items.map((item) => ({
                body: item.body.map((t) => t.text).join(' '),
                alias: item.alias ? aliasName(item.alias, scan.rules) : null,
                explicit: item.explicit,
            }));
            expect(items).toEqual([
                {body: 'sum ( a )', alias: "it's", explicit: true},
                {body: 'b', alias: 't', explicit: false},
                // Two strings in a row are one string in MySQL.
                {body: "'x' 'y'", alias: null, explicit: false},
                {body: 'c', alias: 'd', explicit: true},
            ]);
        });
    });

    describe('dialectName', () => {
        it('prefers the driver sql_dialect, then the preset, then generic', () => {
            expect(dialectName('mysql')).toBe('mysql');
            expect(dialectName('nope')).toBe('generic');
            expect(dialectName(undefined)).toBe('generic');
            expect(dialectName('generic', {sql_dialect: 'postgres'} as never)).toBe('postgres');
            expect(dialectName('mssql', 'mysql')).toBe('mssql');
        });
    });

    describe('scopesAt / findTokenOwners', () => {
        it('lists the scopes around a token, innermost first', () => {
            const {tokens, scopes} = parse('SELECT a FROM t WHERE b IN (SELECT c FROM u)');
            const c = tokens.findIndex((t) => t.text === 'c');
            expect(scopesAt(scopes, c)).toEqual([scopes[1], scopes[0]]);
            const owners = findTokenOwners(scopes, tokens.length);
            expect(owners[c]).toBe(scopes[1]);
            expect(owners[tokens.findIndex((t) => t.text === 'b')]).toBe(scopes[0]);
        });
    });

    describe('labelScopeRegions', () => {
        it('labels the select list, sources, join conditions and clauses', () => {
            const {tokens, scopes} = parse(
                'SELECT a FROM t JOIN u ON u.x = a JOIN (SELECT 1) v ON true WHERE b GROUP BY c HAVING d ORDER BY e LIMIT 1',
            );
            const owners = findTokenOwners(scopes, tokens.length);
            const regions = labelScopeRegions(tokens, scopes[0], owners);
            const regionOf = (text: string) =>
                regions.get(tokens.findIndex((token) => token.text === text));
            expect(regionOf('a')).toBe('list');
            expect(regionOf('t')).toBe('source');
            expect(regionOf('x')).toBe('condition');
            expect(regionOf('v')).toBe('source');
            expect(regionOf('b')).toBe('where');
            expect(regionOf('c')).toBe('group');
            expect(regionOf('d')).toBe('having');
            expect(regionOf('e')).toBe('order');
            expect(regionOf('true')).toBe('condition');
            // The derived table's own tokens belong to its block.
            expect(regionOf('1')).toBeUndefined();
            expect(regions.get(tokens.length - 1)).toBe('other');
        });
    });

    describe('formatQualifier', () => {
        it('keeps a bare name and re-quotes a quoted one only when needed', () => {
            const {tokens, scan} = parse('SELECT 1 FROM t "x", t "My X", t y');
            const names = ['"x"', '"My X"', 'y'].map((text) =>
                tokens.find((t) => t.text === text)!,
            );
            expect(names.map((token) => formatQualifier(token, scan.rules, 'postgres'))).toEqual([
                'x',
                '"My X"',
                'y',
            ]);
        });
    });
});
