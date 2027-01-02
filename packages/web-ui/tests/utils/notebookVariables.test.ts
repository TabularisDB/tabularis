import {describe, it, expect} from 'vitest';
import {
    extractCellReferences,
    hasCellReferences,
    resolveQueryVariables,
    findUnresolvedDependencies,
    variableOptionsForDriver,
    supportsNamedResultReferences,
} from '@/utils/notebookVariables';
import {removeCellFromCells} from '@/utils/notebook';
import {reorderCells} from '@/utils/notebookDnd';
import {resolveSqlSyntax} from '@/utils/sqlSyntax';
import type {NotebookCell} from '@/types/notebook';
import type {DriverCapabilities, PluginManifest} from '@/types/plugins';
import {GOOGLESQL_CAPS} from '../../../../tests/fixtures/sql-syntax/googlesql';

function makeCell(overrides: Partial<NotebookCell> = {}): NotebookCell {
    return {
        id: overrides.id ?? 'cell-1',
        type: overrides.type ?? 'sql',
        content: overrides.content ?? '',
        result: null,
        error: undefined,
        executionTime: null,
        isLoading: false,
        ...overrides,
    };
}

describe('notebookVariables', () => {
    describe('extractCellReferences', () => {
        it('should extract single cell reference', () => {
            const refs = extractCellReferences('SELECT * FROM {{cell_1}}');
            expect(refs).toHaveLength(1);
            expect(refs[0]).toEqual({match: '{{cell_1}}', cellIndex: 0, start: 14, end: 24});
        });

        it.each([
            [
                'postgres',
                String.raw`SELECT E'a\'{{cell_8}}', '{{cell_7}}''s', "{{cell_6}}", $$ {{cell_5}} $$, $tag$
{{cell_4}}$tag$ /* outer /* inner */ {{cell_9}} */ FROM {{cell_2}}`,
            ],
            ['mysql', "SELECT '\\'{{cell_8}}', `{{cell_9}}` # {{cell_6}}\n FROM {{cell_2}}"],
            ['sqlite', 'SELECT [{{cell_8}}], `{{cell_9}}`, "{{cell_7}}" FROM {{cell_2}}'],
        ])('extracts only executable references at exact offsets for %s', (dialect, sql) => {
            const start = sql.indexOf('{{cell_2}}');
            expect(extractCellReferences(sql, dialect)).toEqual([
                {match: '{{cell_2}}', cellIndex: 1, start, end: start + 10},
            ]);
            const target = makeCell({result: {columns: ['id'], rows: [[42]], affected_rows: 0}});
            expect(resolveQueryVariables(sql, [makeCell(), target], {dialect}).sql).toBe(
                `WITH cell_2 AS (\n  SELECT 42 AS "id"\n)\n${sql.replace('{{cell_2}}', 'cell_2')}`,
            );
        });

        it('should extract multiple cell references', () => {
            const refs = extractCellReferences('SELECT * FROM {{cell_1}} JOIN {{cell_3}}');
            expect(refs).toHaveLength(2);
            expect(refs[0].cellIndex).toBe(0);
            expect(refs[1].cellIndex).toBe(2);
        });

        it('should return empty array for no references', () => {
            expect(extractCellReferences('SELECT 1')).toEqual([]);
        });

        it('should handle double-digit cell numbers', () => {
            const refs = extractCellReferences('SELECT * FROM {{cell_12}}');
            expect(refs[0].cellIndex).toBe(11);
        });
    });

    describe('hasCellReferences', () => {
        it('should return true when references exist', () => {
            expect(hasCellReferences('SELECT * FROM {{cell_1}}')).toBe(true);
        });

        it('should return false when no references', () => {
            expect(hasCellReferences('SELECT 1')).toBe(false);
        });

        it('should stay consistent across repeated and interleaved calls', () => {
            for (let i = 0; i < 3; i++) {
                expect(hasCellReferences('SELECT * FROM {{cell_1}}')).toBe(true);
                expect(hasCellReferences('SELECT * FROM {{cell_1}}')).toBe(true);
                expect(hasCellReferences('SELECT 1')).toBe(false);
                expect(hasCellReferences('SELECT * FROM {{cell_02}}')).toBe(true);
                expect(hasCellReferences('')).toBe(false);
                expect(hasCellReferences('SELECT * FROM {{cell_1}}')).toBe(true);
            }
        });
    });

    describe('resolveQueryVariables', () => {
        it('should return original SQL when no references', () => {
            const cells = [makeCell()];
            const result = resolveQueryVariables('SELECT 1', cells);
            expect(result.sql).toBe('SELECT 1');
            expect(result.unresolvedRefs).toEqual([]);
        });

        it('should resolve a reference to a cell with results', () => {
            const cells = [
                makeCell({
                    id: 'c1',
                    type: 'sql',
                    content: 'SELECT 1',
                    result: {columns: ['id', 'name'], rows: [[1, 'Alice']], affected_rows: 0},
                }),
            ];
            const result = resolveQueryVariables('SELECT * FROM {{cell_1}}', cells);
            expect(result.sql).toContain('WITH cell_1 AS');
            expect(result.sql).toContain('SELECT * FROM cell_1');
            expect(result.unresolvedRefs).toEqual([]);
        });

        it.each([
            ['mysql', String.raw`{"q":"it''s \\"x\\"\\n"}`],
            ['postgres', String.raw`{"q":"it''s \"x\"\n"}`],
        ])('should write JSON values as JSON text for %s', (dialect, json) => {
            const cells = [
                makeCell({
                    result: {
                        columns: ['o', 'a', 'n'],
                        rows: [[{q: 'it\'s "x"\n'}, ['a', 'b'], null]],
                        affected_rows: 0,
                    },
                }),
            ];
            const {sql} = resolveQueryVariables('SELECT * FROM {{cell_1}}', cells, {
                escapeBackslashes: dialect === 'mysql',
            });
            expect(sql).toContain(`SELECT '${json}' AS "o", '["a","b"]' AS "a", NULL AS "n"`);
        });

        it('should mark unresolved refs when cell has no result', () => {
            const cells = [makeCell({id: 'c1', type: 'sql'})];
            const result = resolveQueryVariables('SELECT * FROM {{cell_1}}', cells);
            expect(result.unresolvedRefs).toHaveLength(1);
        });

        it('should mark unresolved refs when cell index is out of bounds', () => {
            const result = resolveQueryVariables('SELECT * FROM {{cell_5}}', []);
            expect(result.unresolvedRefs).toHaveLength(1);
        });

        it('should mark unresolved refs when target is a markdown cell', () => {
            const cells = [makeCell({type: 'markdown'})];
            const result = resolveQueryVariables('SELECT * FROM {{cell_1}}', cells);
            expect(result.unresolvedRefs).toHaveLength(1);
        });

        it('should mark unresolved refs when target has error', () => {
            const cells = [
                makeCell({
                    type: 'sql',
                    error: 'syntax error',
                    result: {columns: ['a'], rows: [[1]], affected_rows: 0},
                }),
            ];
            const result = resolveQueryVariables('SELECT * FROM {{cell_1}}', cells);
            expect(result.unresolvedRefs).toHaveLength(1);
        });

        it('should handle multiple references', () => {
            const cells = [
                makeCell({
                    id: 'c1',
                    type: 'sql',
                    result: {columns: ['a'], rows: [[1]], affected_rows: 0},
                }),
                makeCell({
                    id: 'c2',
                    type: 'sql',
                    result: {columns: ['b'], rows: [[2]], affected_rows: 0},
                }),
            ];
            const result = resolveQueryVariables('SELECT * FROM {{cell_1}} JOIN {{cell_2}}', cells);
            expect(result.sql).toContain('cell_1 AS');
            expect(result.sql).toContain('cell_2 AS');
            expect(result.unresolvedRefs).toEqual([]);
        });

        it.each([
            ['WITH x AS (SELECT * FROM {{cell_1}}) SELECT * FROM x', 'WITH '],
            [
                '-- totals\nwith recursive x AS (SELECT * FROM {{cell_1}}) SELECT * FROM x',
                '-- totals\nwith recursive ',
            ],
        ])('should add the cell CTE to a query that has its own WITH: %j', (sql, head) => {
            const cells = [
                makeCell({
                    result: {columns: ['id'], rows: [[1]], affected_rows: 0},
                }),
            ];
            const result = resolveQueryVariables(sql, cells);

            expect(result.sql).toBe(
                `${head}cell_1 AS (\n  SELECT 1 AS "id"\n),\n` +
                    'x AS (SELECT * FROM cell_1) SELECT * FROM x',
            );
        });

        it('should replace every identical reference with a single CTE', () => {
            const cells = [
                makeCell({
                    result: {columns: ['id'], rows: [[1]], affected_rows: 0},
                }),
            ];
            const result = resolveQueryVariables(
                'SELECT * FROM {{cell_1}} a JOIN {{cell_1}} b ON a.id = b.id ' +
                    'JOIN {{cell_1}} c ON b.id = c.id',
                cells,
            );

            expect(result.sql).toBe(
                'WITH cell_1 AS (\n  SELECT 1 AS "id"\n)\n' +
                    'SELECT * FROM cell_1 a JOIN cell_1 b ON a.id = b.id ' +
                    'JOIN cell_1 c ON b.id = c.id',
            );
            expect(result.unresolvedRefs).toEqual([]);
        });

        it.each([
            'SELECT * FROM {{cell_01}} a JOIN {{cell_2}} b ON a.id = b.id ' +
                'JOIN {{cell_1}} c ON b.id = c.id JOIN {{cell_002}} d ON c.id = d.id',
            'SELECT * FROM {{cell_1}} a JOIN {{cell_02}} b ON a.id = b.id ' +
                'JOIN {{cell_001}} c ON b.id = c.id JOIN {{cell_2}} d ON c.id = d.id',
        ])('should replace mixed leading-zero references with one CTE per cell: %s', (sql) => {
            const cells = [1, 2].map((id) =>
                makeCell({
                    id: `c${id}`,
                    result: {columns: ['id'], rows: [[id]], affected_rows: 0},
                }),
            );
            const result = resolveQueryVariables(sql, cells);

            expect(result.sql).toBe(
                'WITH cell_1 AS (\n  SELECT 1 AS "id"\n),\n' +
                    'cell_2 AS (\n  SELECT 2 AS "id"\n)\n' +
                    'SELECT * FROM cell_1 a JOIN cell_2 b ON a.id = b.id ' +
                    'JOIN cell_1 c ON b.id = c.id JOIN cell_2 d ON c.id = d.id',
            );
            expect(result.unresolvedRefs).toEqual([]);
        });

        it.each([
            {reason: 'missing result', cells: [makeCell()]},
            {reason: 'missing cell', cells: []},
            {reason: 'markdown cell', cells: [makeCell({type: 'markdown'})]},
            {
                reason: 'errored cell',
                cells: [
                    makeCell({
                        error: 'query failed',
                        result: {columns: ['id'], rows: [[1]], affected_rows: 0},
                    }),
                ],
            },
        ])('should preserve each unresolved occurrence for $reason', ({cells}) => {
            const sql =
                'SELECT * FROM {{cell_1}} UNION SELECT * FROM {{cell_01}} ' +
                'UNION SELECT * FROM {{cell_3}} UNION SELECT * FROM {{cell_1}}';
            const result = resolveQueryVariables(sql, cells);

            expect(result.sql).toBe(sql);
            expect(result.unresolvedRefs).toEqual([
                {match: '{{cell_1}}', cellIndex: 0},
                {match: '{{cell_01}}', cellIndex: 0},
                {match: '{{cell_3}}', cellIndex: 2},
                {match: '{{cell_1}}', cellIndex: 0},
            ]);
        });

        it('should replace resolved refs while preserving interleaved unresolved occurrences', () => {
            const cells = [
                makeCell({
                    result: {columns: ['id'], rows: [[1]], affected_rows: 0},
                }),
                makeCell({id: 'c2'}),
            ];
            const result = resolveQueryVariables(
                'SELECT * FROM {{cell_2}} UNION SELECT * FROM {{cell_01}} ' +
                    'UNION SELECT * FROM {{cell_02}} UNION SELECT * FROM {{cell_1}} ' +
                    'UNION SELECT * FROM {{cell_2}}',
                cells,
            );

            expect(result.sql).toBe(
                'WITH cell_1 AS (\n  SELECT 1 AS "id"\n)\n' +
                    'SELECT * FROM {{cell_2}} UNION SELECT * FROM cell_1 ' +
                    'UNION SELECT * FROM {{cell_02}} UNION SELECT * FROM cell_1 ' +
                    'UNION SELECT * FROM {{cell_2}}',
            );
            expect(result.unresolvedRefs).toEqual([
                {match: '{{cell_2}}', cellIndex: 1},
                {match: '{{cell_02}}', cellIndex: 1},
                {match: '{{cell_2}}', cellIndex: 1},
            ]);
        });

        it('should escape single quotes in string values', () => {
            const cells = [
                makeCell({
                    type: 'sql',
                    result: {
                        columns: ['name'],
                        rows: [["O'Brien"]],
                        affected_rows: 0,
                    },
                }),
            ];
            const result = resolveQueryVariables('SELECT * FROM {{cell_1}}', cells);
            expect(result.sql).toContain("O''Brien");
        });

        it('should handle null values in result rows', () => {
            const cells = [
                makeCell({
                    type: 'sql',
                    result: {
                        columns: ['a'],
                        rows: [[null]],
                        affected_rows: 0,
                    },
                }),
            ];
            const result = resolveQueryVariables('SELECT * FROM {{cell_1}}', cells);
            expect(result.sql).toContain('NULL AS');
        });

        it('should escape double quotes in column names', () => {
            const cells = [
                makeCell({
                    type: 'sql',
                    result: {
                        columns: ['a" FROM x; DROP TABLE y; --'],
                        rows: [['v']],
                        affected_rows: 0,
                    },
                }),
            ];
            const result = resolveQueryVariables('SELECT * FROM {{cell_1}}', cells);
            expect(result.sql).toContain('AS "a"" FROM x; DROP TABLE y; --"');
            expect(result.sql).not.toContain('AS "a" FROM x');
        });

        it('should leave backslashes untouched by default', () => {
            const cells = [
                makeCell({
                    type: 'sql',
                    result: {
                        columns: ['path'],
                        rows: [['C:\\temp\\']],
                        affected_rows: 0,
                    },
                }),
            ];
            const result = resolveQueryVariables('SELECT * FROM {{cell_1}}', cells);
            expect(result.sql).toContain("'C:\\temp\\'");
        });

        it('should double backslashes when escapeBackslashes is set', () => {
            const cells = [
                makeCell({
                    type: 'sql',
                    result: {
                        columns: ['path'],
                        rows: [['C:\\temp\\']],
                        affected_rows: 0,
                    },
                }),
            ];
            const result = resolveQueryVariables('SELECT * FROM {{cell_1}}', cells, {
                escapeBackslashes: true,
            });
            expect(result.sql).toContain("'C:\\\\temp\\\\'");
        });

        it('should backslash-escape literals for a backslash-escape syntax', () => {
            const cells = [
                makeCell({
                    type: 'sql',
                    result: {
                        columns: ['v'],
                        rows: [["it's C:\\temp\nnext"]],
                        affected_rows: 0,
                    },
                }),
            ];
            const result = resolveQueryVariables(
                'SELECT * FROM {{cell_1}}',
                cells,
                variableOptionsForDriver(GOOGLESQL_CAPS),
            );
            expect(result.sql).toContain("'it\\'s C:\\\\temp\\nnext' AS `v`");
            // The same result keeps its standard rendering for other drivers.
            const standard = resolveQueryVariables('SELECT * FROM {{cell_1}}', cells);
            expect(standard.sql).toContain("'it''s C:\\temp\nnext' AS \"v\"");
        });

        it('should write booleans in the declared boolean_literals style', () => {
            const cells = [
                makeCell({
                    type: 'sql',
                    result: {columns: ['on', 'off'], rows: [[true, false]], affected_rows: 0},
                }),
            ];
            const sql = (options?: Parameters<typeof resolveQueryVariables>[2]) =>
                resolveQueryVariables('SELECT * FROM {{cell_1}}', cells, options).sql;
            expect(sql(variableOptionsForDriver(GOOGLESQL_CAPS))).toContain(
                'SELECT TRUE AS `on`, FALSE AS `off`',
            );
            const numeric = {
                ...GOOGLESQL_CAPS,
                sql_syntax: {...GOOGLESQL_CAPS.sql_syntax, boolean_literals: 'numeric' as const},
            };
            expect(sql(variableOptionsForDriver(numeric))).toContain(
                'SELECT 1 AS `on`, 0 AS `off`',
            );
            // Without a declaration booleans stay quoted strings, as before.
            expect(sql()).toContain(`SELECT 'true' AS "on", 'false' AS "off"`);
            expect(sql(variableOptionsForDriver('postgres'))).toContain(
                `SELECT 'true' AS "on", 'false' AS "off"`,
            );
        });

        it('should escape a backslash-quote sequence safely for MySQL', () => {
            const cells = [
                makeCell({
                    type: 'sql',
                    result: {
                        columns: ['v'],
                        rows: [["\\', (SELECT 1)) --"]],
                        affected_rows: 0,
                    },
                }),
            ];
            const result = resolveQueryVariables('SELECT * FROM {{cell_1}}', cells, {
                escapeBackslashes: true,
            });
            expect(result.sql).toContain("'\\\\'', (SELECT 1)) --'");
        });

        it('should emit non-finite numbers as string literals', () => {
            const cells = [
                makeCell({
                    type: 'sql',
                    result: {
                        columns: ['n'],
                        rows: [[Number.POSITIVE_INFINITY]],
                        affected_rows: 0,
                    },
                }),
            ];
            const result = resolveQueryVariables('SELECT * FROM {{cell_1}}', cells);
            expect(result.sql).toContain("'Infinity'");
        });

        it('should keep repeated resolutions of one result identical', () => {
            const cells = [
                makeCell({
                    result: {columns: ['id'], rows: [[1], [2]], affected_rows: 0},
                }),
            ];
            const first = resolveQueryVariables('SELECT * FROM {{cell_1}}', cells);
            const second = resolveQueryVariables('SELECT * FROM {{cell_1}}', cells);
            expect(second.sql).toBe(first.sql);
        });

        it('should re-serialize once a cell holds a new result', () => {
            const cell = makeCell({
                result: {columns: ['id'], rows: [[1]], affected_rows: 0},
            });
            const before = resolveQueryVariables('SELECT * FROM {{cell_1}}', [cell]);
            const after = resolveQueryVariables('SELECT * FROM {{cell_1}}', [
                {...cell, result: {columns: ['id'], rows: [[2]], affected_rows: 0}},
            ]);
            expect(before.sql).toContain('SELECT 1 AS "id"');
            expect(after.sql).toContain('SELECT 2 AS "id"');
        });

        it('should not reuse a resolution across escaping dialects', () => {
            const cells = [
                makeCell({
                    result: {columns: ['path'], rows: [['C:\\temp']], affected_rows: 0},
                }),
            ];
            const plain = resolveQueryVariables('SELECT * FROM {{cell_1}}', cells);
            const escaped = resolveQueryVariables('SELECT * FROM {{cell_1}}', cells, {
                escapeBackslashes: true,
            });
            expect(plain.sql).toContain("'C:\\temp'");
            expect(escaped.sql).toContain("'C:\\\\temp'");
        });

        it('should handle empty result set', () => {
            const cells = [
                makeCell({
                    type: 'sql',
                    result: {
                        columns: ['a', 'b'],
                        rows: [],
                        affected_rows: 0,
                    },
                }),
            ];
            const result = resolveQueryVariables('SELECT * FROM {{cell_1}}', cells);
            expect(result.sql).toContain('WHERE 1=0');
        });
    });

    describe('identifier quoting', () => {
        const cells = [
            makeCell({
                result: {columns: ['id', 'we"ird`col'], rows: [[1, 'a']], affected_rows: 0},
            }),
        ];
        const emptyCells = [makeCell({result: {columns: ['id'], rows: [], affected_rows: 0}})];

        it('should default to double quotes', () => {
            const {sql} = resolveQueryVariables('SELECT * FROM {{cell_1}}', cells);
            expect(sql).toContain(`SELECT 1 AS "id", 'a' AS "we""ird\`col"`);
        });

        it('should use the identifierQuote option and double it inside names', () => {
            const {sql} = resolveQueryVariables('SELECT * FROM {{cell_1}}', cells, {
                identifierQuote: '`',
            });
            expect(sql).toContain("SELECT 1 AS `id`, 'a' AS `we\"ird``col`");
        });

        it('should quote empty-result columns with the identifierQuote option', () => {
            const {sql} = resolveQueryVariables('SELECT * FROM {{cell_1}}', emptyCells, {
                identifierQuote: '`',
            });
            expect(sql).toContain('SELECT NULL AS `id` WHERE 1=0');
        });

        it('should not reuse a resolution across identifier quotes', () => {
            const ansi = resolveQueryVariables('SELECT * FROM {{cell_1}}', cells);
            const backtick = resolveQueryVariables('SELECT * FROM {{cell_1}}', cells, {
                identifierQuote: '`',
            });
            expect(ansi.sql).toContain('AS "id"');
            expect(backtick.sql).toContain('AS `id`');
        });

        it('should close bracket-quoted names with ] and double ] inside them', () => {
            const bracketCells = [
                makeCell({
                    result: {
                        columns: ['id', 'a]b', 'c[d'],
                        rows: [[1, 'x', 'y']],
                        affected_rows: 0,
                    },
                }),
            ];
            const {sql} = resolveQueryVariables('SELECT * FROM {{cell_1}}', bracketCells, {
                identifierQuote: '[',
            });
            expect(sql).toContain("SELECT 1 AS [id], 'x' AS [a]]b], 'y' AS [c[d]");
            expect(sql).not.toContain('[id[');
        });

        it('should close bracket-quoted empty-result columns with ]', () => {
            const {sql} = resolveQueryVariables('SELECT * FROM {{cell_1}}', emptyCells, {
                identifierQuote: '[',
            });
            expect(sql).toContain('SELECT NULL AS [id] WHERE 1=0');
        });

        it('should bracket-quote aliases for a plugin declaring identifier_quote "["', () => {
            const caps = {identifier_quote: '[', sql_dialect: 'mssql'} as DriverCapabilities;
            const {sql} = resolveQueryVariables(
                'SELECT * FROM {{cell_1}}',
                cells,
                variableOptionsForDriver(caps),
            );
            expect(sql).toContain(`SELECT 1 AS [id], 'a' AS [we"ird\`col]`);
        });
    });

    describe('variableOptionsForDriver', () => {
        const caps = (overrides: Partial<DriverCapabilities>): DriverCapabilities =>
            ({identifier_quote: '"', ...overrides}) as DriverCapabilities;

        it('should read the identifier quote and dialect from capabilities', () => {
            expect(
                variableOptionsForDriver(caps({identifier_quote: '`', sql_dialect: 'mysql'})),
            ).toEqual({escapeBackslashes: true, identifierQuote: '`'});
            expect(
                variableOptionsForDriver(caps({identifier_quote: '"', sql_dialect: 'postgres'})),
            ).toEqual({escapeBackslashes: false, identifierQuote: '"'});
        });

        it('should read a declared backslash string_escape', () => {
            expect(variableOptionsForDriver(GOOGLESQL_CAPS)).toEqual({
                escapeBackslashes: true,
                identifierQuote: '`',
                backslashLiterals: true,
                booleanLiterals: 'keywords',
            });
        });

        it("should honour a plugin's backtick quote outside the MySQL dialect", () => {
            expect(
                variableOptionsForDriver(caps({identifier_quote: '`', sql_dialect: 'generic'})),
            ).toEqual({escapeBackslashes: false, identifierQuote: '`'});
        });

        it('should keep the driver-id escaping when capabilities name no dialect', () => {
            // A `mariadb` plugin without sql_dialect: main escaped by id, so the
            // capabilities must not make it weaker.
            expect(variableOptionsForDriver(caps({identifier_quote: '`'}), 'mariadb')).toEqual({
                escapeBackslashes: true,
                identifierQuote: '`',
            });
            expect(
                variableOptionsForDriver(
                    caps({identifier_quote: '`', sql_dialect: 'generic'}),
                    'mysql',
                ),
            ).toEqual({escapeBackslashes: true, identifierQuote: '`'});
            expect(variableOptionsForDriver(caps({}), 'informix')).toEqual({
                escapeBackslashes: false,
                identifierQuote: '"',
            });
        });

        it('should let a declared dialect decide over the driver id', () => {
            expect(variableOptionsForDriver(caps({sql_dialect: 'postgres'}), 'mariadb')).toEqual({
                escapeBackslashes: false,
                identifierQuote: '"',
            });
            expect(
                variableOptionsForDriver(
                    caps({sql_dialect: 'mysql', identifier_quote: '`'}),
                    'custom',
                ),
            ).toEqual({escapeBackslashes: true, identifierQuote: '`'});
        });

        it('should read the id from a plugin manifest', () => {
            const manifest = {
                id: 'mariadb',
                capabilities: caps({identifier_quote: '`'}),
            } as unknown as PluginManifest;
            expect(variableOptionsForDriver(manifest).escapeBackslashes).toBe(true);
        });

        it('should double backslashes in the CTE for a dialect-less mariadb plugin', () => {
            const cells = [
                makeCell({
                    id: 'c1',
                    result: {
                        columns: ['v'],
                        rows: [['a\\']],
                        affected_rows: 0,
                    } as NotebookCell['result'],
                }),
            ];
            const {sql} = resolveQueryVariables(
                'SELECT * FROM {{cell_1}}',
                cells,
                variableOptionsForDriver(caps({identifier_quote: '`'}), 'mariadb'),
            );
            expect(sql).toContain("'a\\\\' AS `v`");
        });

        it('should fall back to builtin rules for a bare driver id', () => {
            expect(variableOptionsForDriver('mysql')).toEqual({
                escapeBackslashes: true,
                identifierQuote: '`',
            });
            expect(variableOptionsForDriver('mariadb')).toEqual({
                escapeBackslashes: true,
                identifierQuote: '`',
            });
            expect(variableOptionsForDriver('postgres')).toEqual({
                escapeBackslashes: false,
                identifierQuote: '"',
            });
            expect(variableOptionsForDriver(null)).toEqual({
                escapeBackslashes: false,
                identifierQuote: '"',
            });
        });
    });

    describe('findUnresolvedDependencies', () => {
        it('returns empty array when no references', () => {
            const cells = [makeCell({content: 'SELECT 1'})];
            expect(findUnresolvedDependencies('SELECT 1', cells)).toEqual([]);
        });

        it('returns indices of cells without results', () => {
            const cells = [
                makeCell({id: 'c1', content: 'SELECT 1', result: null}),
                makeCell({id: 'c2', content: 'SELECT 2', result: null}),
            ];
            const result = findUnresolvedDependencies(
                'SELECT * FROM {{cell_1}} JOIN {{cell_2}}',
                cells,
            );
            expect(result).toEqual([0, 1]);
        });

        it('excludes cells that already have results', () => {
            const cells = [
                makeCell({
                    id: 'c1',
                    content: 'SELECT 1',
                    result: {columns: ['id'], rows: [[1]], affected_rows: 0},
                }),
                makeCell({id: 'c2', content: 'SELECT 2', result: null}),
            ];
            const result = findUnresolvedDependencies(
                'SELECT * FROM {{cell_1}} JOIN {{cell_2}}',
                cells,
            );
            expect(result).toEqual([1]);
        });

        it('excludes non-SQL cells', () => {
            const cells = [makeCell({id: 'c1', type: 'markdown', content: '# Title'})];
            const result = findUnresolvedDependencies('SELECT * FROM {{cell_1}}', cells);
            expect(result).toEqual([]);
        });

        it('includes cells with errors', () => {
            const cells = [
                makeCell({
                    id: 'c1',
                    content: 'SELECT bad',
                    result: {columns: [], rows: [], affected_rows: 0},
                    error: 'syntax error',
                }),
            ];
            const result = findUnresolvedDependencies('SELECT * FROM {{cell_1}}', cells);
            expect(result).toEqual([0]);
        });

        it('returns sorted indices', () => {
            const cells = [
                makeCell({id: 'c1', content: 'SELECT 1'}),
                makeCell({id: 'c2', content: 'SELECT 2'}),
                makeCell({id: 'c3', content: 'SELECT 3'}),
            ];
            const result = findUnresolvedDependencies(
                'SELECT * FROM {{cell_3}} JOIN {{cell_1}}',
                cells,
            );
            expect(result).toEqual([0, 2]);
        });

        it('deduplicates repeated references', () => {
            const cells = [makeCell({id: 'c1', content: 'SELECT 1'})];
            const result = findUnresolvedDependencies(
                'SELECT * FROM {{cell_1}} UNION SELECT * FROM {{cell_1}}',
                cells,
            );
            expect(result).toEqual([0]);
        });
    });
});

describe('notebookVariables with disabled cells', () => {
    const cached = {columns: ['id'], rows: [[1]], affected_rows: 0};

    it('never substitutes the cached output of a disabled cell', () => {
        const cells = [makeCell({id: 'a', content: 'SELECT 1', result: cached, isDisabled: true})];
        const resolved = resolveQueryVariables('SELECT * FROM {{cell_1}}', cells);
        expect(resolved.sql).toBe('SELECT * FROM {{cell_1}}');
        expect(resolved.unresolvedRefs).toEqual([{match: '{{cell_1}}', cellIndex: 0}]);
    });

    it('does not schedule a disabled cell as a dependency to run', () => {
        const cells = [
            makeCell({id: 'a', content: 'SELECT 1', isDisabled: true}),
            makeCell({id: 'b', content: 'SELECT 2'}),
        ];
        expect(findUnresolvedDependencies('SELECT {{cell_1}}, {{cell_2}}', cells)).toEqual([1]);
    });
});

describe('notebookVariables named result aliases', () => {
    const salesResult = {columns: ['region', 'total'], rows: [['eu', 10]], affected_rows: 0};
    const ordersResult = {columns: ['id'], rows: [[7]], affected_rows: 0};
    const names = (
        sql: string,
        cells?: NotebookCell[],
        dialect?: Parameters<typeof extractCellReferences>[1],
    ) =>
        extractCellReferences(sql, dialect, cells).map(({match, cellIndex, alias}) =>
            alias === undefined ? {match, cellIndex} : {match, cellIndex, alias},
        );

    function notebook(): NotebookCell[] {
        return [
            makeCell({id: 'orders', alias: 'orders', result: ordersResult}),
            makeCell({id: 'sales', alias: 'sales', result: salesResult}),
            makeCell({id: 'report', content: 'SELECT * FROM {{sales}}'}),
        ];
    }

    it('extracts named references, looked up by alias', () => {
        const cells = notebook();
        expect(names('SELECT * FROM {{sales}} JOIN {{cell_1}}', cells)).toEqual([
            {match: '{{sales}}', cellIndex: 1, alias: 'sales'},
            {match: '{{cell_1}}', cellIndex: 0},
        ]);
        expect(extractCellReferences('SELECT * FROM {{sales}}', undefined, cells)[0]).toMatchObject(
            {start: 14, end: 23},
        );
        expect(names('SELECT * FROM {{nope}}', cells)).toEqual([
            {match: '{{nope}}', cellIndex: -1, alias: 'nope'},
        ]);
        // Without cells a named reference cannot be placed.
        expect(names('{{sales}}')[0].cellIndex).toBe(-1);
        expect(hasCellReferences('SELECT * FROM {{sales}}')).toBe(true);
    });

    it('does not treat other braces as references', () => {
        for (const sql of ['SELECT {{}}', 'SELECT {{1x}}', 'SELECT {{ sales }}', '{sales}']) {
            expect(hasCellReferences(sql)).toBe(false);
        }
    });

    it('resolves a named reference to a CTE of that cell', () => {
        const {sql, unresolvedRefs} = resolveQueryVariables('SELECT * FROM {{sales}}', notebook());
        expect(unresolvedRefs).toEqual([]);
        expect(sql).toBe(
            'WITH cell_2 AS (\n  SELECT \'eu\' AS "region", 10 AS "total"\n)\nSELECT * FROM cell_2',
        );
    });

    it('does not hide a real table that has the same name as the alias', () => {
        const {sql} = resolveQueryVariables(
            'SELECT * FROM sales live JOIN {{sales}} cached ON live.region = cached.region',
            notebook(),
            {dialect: resolveSqlSyntax({sql_dialect: 'sqlite'})},
        );
        expect(sql).toBe(
            'WITH cell_2 AS (\n  SELECT \'eu\' AS "region", 10 AS "total"\n)\n' +
                'SELECT * FROM sales live JOIN cell_2 cached ON live.region = cached.region',
        );
    });

    it('picks a CTE name the query does not already use', () => {
        // A real table named `cell_1` next to a reference to cell 1's result.
        const cells = [
            makeCell({
                id: 'sales',
                alias: 'sales',
                result: {columns: ['n'], rows: [[10]], affected_rows: 0},
            }),
        ];
        const sqlite = {dialect: resolveSqlSyntax({sql_dialect: 'sqlite'})};
        expect(
            resolveQueryVariables(
                'SELECT live.n, cached.n FROM cell_1 live CROSS JOIN {{sales}} cached',
                cells,
                sqlite,
            ).sql,
        ).toBe(
            'WITH cell_1_2 AS (\n  SELECT 10 AS "n"\n)\n' +
                'SELECT live.n, cached.n FROM cell_1 live CROSS JOIN cell_1_2 cached',
        );
        // The same for a positional reference, any case or quoting of the name,
        // and a name taken by the next candidate too.
        expect(
            resolveQueryVariables('SELECT * FROM "CELL_1", Cell_1_2, {{cell_1}}', cells, sqlite)
                .sql,
        ).toBe(
            'WITH cell_1_3 AS (\n  SELECT 10 AS "n"\n)\nSELECT * FROM "CELL_1", Cell_1_2, cell_1_3',
        );
        // A CTE of the query itself with that name is kept apart as well.
        expect(
            resolveQueryVariables(
                'WITH cell_1 AS (SELECT 42 AS n) SELECT * FROM cell_1, {{sales}} s',
                cells,
                sqlite,
            ).sql,
        ).toBe(
            'WITH cell_1_2 AS (\n  SELECT 10 AS "n"\n),\ncell_1 AS (SELECT 42 AS n) SELECT * FROM cell_1, cell_1_2 s',
        );
        // A column qualifier names the generated CTE: it keeps its name.
        expect(
            resolveQueryVariables('SELECT cell_1.id, "cell_1"."n" FROM {{cell_1}}', cells, sqlite)
                .sql,
        ).toBe(
            'WITH cell_1 AS (\n  SELECT 10 AS "n"\n)\nSELECT cell_1.id, "cell_1"."n" FROM cell_1',
        );
        expect(
            resolveQueryVariables('SELECT cell_1 . n FROM {{sales}}', cells, sqlite).sql,
        ).toMatch(/^WITH cell_1 AS/);
        // A table renamed to the name is a relation: the CTE gets another name.
        expect(
            resolveQueryVariables(
                'SELECT cell_1.n FROM orders AS cell_1 CROSS JOIN {{sales}}',
                cells,
                sqlite,
            ).sql,
        ).toMatch(/^WITH cell_1_2 AS/);
        expect(
            resolveQueryVariables(
                'SELECT cell_1.n FROM {{sales}} s JOIN orders AS "cell_1" ON 1 = 1',
                cells,
                sqlite,
            ).sql,
        ).toMatch(/^WITH cell_1_2 AS/);
        // ...also when an output column carries the same name.
        expect(
            resolveQueryVariables('SELECT cell_1.n AS cell_1 FROM {{cell_1}}', cells, sqlite).sql,
        ).toBe('WITH cell_1 AS (\n  SELECT 10 AS "n"\n)\nSELECT cell_1.n AS cell_1 FROM cell_1');
        expect(
            resolveQueryVariables('SELECT cell_1.n AS "CELL_1" FROM {{sales}}', cells, sqlite).sql,
        ).toMatch(/^WITH cell_1 AS/);
        expect(
            resolveQueryVariables(
                'SELECT cell_1.n FROM {{cell_1}} JOIN (SELECT 1 AS cell_1) x ON 1 = 1',
                cells,
                sqlite,
            ).sql,
        ).toMatch(/^WITH cell_1 AS/);
        // A FROM inside parentheses belongs to that subquery or function call.
        const postgres = {dialect: resolveSqlSyntax({sql_dialect: 'postgres'})};
        for (const query of [
            'SELECT cell_1.n, (SELECT max(x) FROM t) AS cell_1 FROM {{cell_1}}',
            'SELECT cell_1.n, EXTRACT(year FROM now()) AS cell_1 FROM {{cell_1}}',
            "SELECT cell_1.n, TRIM(BOTH ' ' FROM s) AS cell_1 FROM {{sales}}",
            'SELECT cell_1.n, SUBSTRING(s FROM 1) AS "cell_1" FROM {{sales}}',
        ]) {
            expect(resolveQueryVariables(query, cells, postgres).sql).toMatch(/^WITH cell_1 AS/);
        }
        expect(
            resolveQueryVariables(
                'SELECT cell_1.n FROM {{sales}} s JOIN (SELECT 1 AS n FROM t) AS cell_1 ON 1 = 1',
                cells,
                postgres,
            ).sql,
        ).toMatch(/^WITH cell_1_2 AS/);
        // Without a qualifier, an output column of that name still gets a fresh CTE name.
        expect(
            resolveQueryVariables('SELECT n AS cell_1 FROM {{sales}}', cells, sqlite).sql,
        ).toMatch(/^WITH cell_1_2 AS/);
        // The name in a string literal or a comment is text, not a table.
        expect(
            resolveQueryVariables(
                "SELECT cell_1.n, 'cell_1' AS label FROM {{cell_1}} -- cell_1\n/* cell_1 */",
                cells,
                sqlite,
            ).sql,
        ).toMatch(/^WITH cell_1 AS/);
        expect(
            resolveQueryVariables('SELECT cell_1.n FROM {{sales}} # cell_1', cells, {
                dialect: resolveSqlSyntax({sql_dialect: 'mysql'}),
            }).sql,
        ).toMatch(/^WITH cell_1 AS/);
        // In MySQL a double quote opens a string, so "cell_1" is text there too.
        expect(
            resolveQueryVariables('SELECT "cell_1" AS label, cell_1.n FROM {{cell_1}}', cells, {
                dialect: resolveSqlSyntax({sql_dialect: 'mysql'}),
            }).sql,
        ).toMatch(/^WITH cell_1 AS/);
        // A quoted identifier is a real name.
        expect(
            resolveQueryVariables('SELECT * FROM "cell_1", {{sales}}', cells, sqlite).sql,
        ).toMatch(/^WITH cell_1_2 AS/);
        for (const dialect of ['sqlite', 'postgres'] as const) {
            expect(
                resolveQueryVariables('SELECT "cell_1".n FROM "cell_1", {{sales}}', cells, {
                    dialect: resolveSqlSyntax({sql_dialect: dialect}),
                }).sql,
            ).toMatch(/^WITH cell_1_2 AS/);
        }
        expect(
            resolveQueryVariables('SELECT * FROM [cell_1], {{sales}}', cells, {
                dialect: resolveSqlSyntax({sql_dialect: 'mssql'}),
            }).sql,
        ).toMatch(/^WITH cell_1_2 AS/);
        expect(
            resolveQueryVariables('SELECT * FROM `cell_1`, {{sales}}', cells, {
                dialect: resolveSqlSyntax({sql_dialect: 'mysql'}),
            }).sql,
        ).toMatch(/^WITH cell_1_2 AS/);
        // A schema-qualified table, or a qualifier next to a real table, is still a clash.
        expect(
            resolveQueryVariables('SELECT * FROM main.cell_1, {{sales}}', cells, sqlite).sql,
        ).toMatch(/^WITH cell_1_2 AS/);
        expect(
            resolveQueryVariables('SELECT * FROM main."cell_1".x, {{sales}}', cells, sqlite).sql,
        ).toMatch(/^WITH cell_1_2 AS/);
        expect(
            resolveQueryVariables('SELECT cell_1.n FROM cell_1, {{sales}} s', cells, sqlite).sql,
        ).toBe(
            'WITH cell_1_2 AS (\n  SELECT 10 AS "n"\n)\nSELECT cell_1.n FROM cell_1, cell_1_2 s',
        );
        // Longer names that only start with it are not a conflict.
        expect(
            resolveQueryVariables('SELECT * FROM cell_10, cell_1x, {{sales}}', cells, sqlite).sql,
        ).toContain('FROM cell_10, cell_1x, cell_1');
        expect(
            resolveQueryVariables('SELECT * FROM cell_10, cell_1x, {{sales}}', cells, sqlite).sql,
        ).toMatch(/^WITH cell_1 AS/);
    });

    it('follows the cell when it is moved: same alias, same result', () => {
        const cells = notebook();
        const data = 'SELECT \'eu\' AS "region", 10 AS "total"';
        expect(resolveQueryVariables('SELECT * FROM {{sales}}', cells).sql).toContain(data);
        const moved = reorderCells(cells, 1, 2);
        expect(moved[2].id).toBe('sales');
        expect(resolveQueryVariables('SELECT * FROM {{sales}}', moved).sql).toBe(
            `WITH cell_3 AS (\n  ${data}\n)\nSELECT * FROM cell_3`,
        );
        const top = reorderCells(cells, 1, 0);
        expect(resolveQueryVariables('SELECT * FROM {{sales}}', top).sql).toBe(
            `WITH cell_1 AS (\n  ${data}\n)\nSELECT * FROM cell_1`,
        );
        // A positional reference still follows the position, as before.
        expect(resolveQueryVariables('SELECT * FROM {{cell_2}}', top).sql).toContain('7 AS "id"');
        expect(resolveQueryVariables('SELECT * FROM {{cell_2}}', moved).unresolvedRefs).toEqual([
            {match: '{{cell_2}}', cellIndex: 1},
        ]);
    });

    it('leaves a deleted or shared alias unresolved instead of using another cell', () => {
        const deleted = removeCellFromCells(notebook(), 'sales');
        expect(resolveQueryVariables('SELECT * FROM {{sales}}', deleted)).toEqual({
            sql: 'SELECT * FROM {{sales}}',
            unresolvedRefs: [{match: '{{sales}}', cellIndex: -1, alias: 'sales'}],
        });
        const shared = [
            ...notebook(),
            makeCell({id: 'copy', alias: 'sales', result: ordersResult}),
        ];
        expect(names('SELECT * FROM {{sales}}', shared)[0].cellIndex).toBe(-1);
        expect(findUnresolvedDependencies('SELECT * FROM {{sales}}', shared)).toEqual([]);
    });

    it('runs a named dependency that has no result yet, but never a disabled one', () => {
        const cells = [
            makeCell({id: 'a', alias: 'fresh', content: 'SELECT 1'}),
            makeCell({id: 'b', alias: 'off', content: 'SELECT 2', isDisabled: true}),
        ];
        expect(findUnresolvedDependencies('SELECT * FROM {{fresh}} JOIN {{off}}', cells)).toEqual([
            0,
        ]);
    });

    it('uses a plugin capabilities object for quoting the CTE and its columns', () => {
        const caps = {identifier_quote: '`', sql_dialect: 'mysql'} as unknown as DriverCapabilities;
        const {sql} = resolveQueryVariables(
            'SELECT * FROM {{sales}}',
            notebook(),
            variableOptionsForDriver(caps, 'my-plugin'),
        );
        expect(sql).toBe(
            "WITH cell_2 AS (\n  SELECT 'eu' AS `region`, 10 AS `total`\n)\nSELECT * FROM cell_2",
        );

        const brackets = {
            identifier_quote: '[',
            sql_dialect: 'mssql',
        } as unknown as DriverCapabilities;
        const bracketSql = resolveQueryVariables(
            'SELECT * FROM {{sales}} JOIN {{cell_1}} ON 1=1',
            notebook(),
            {...variableOptionsForDriver(brackets, 'mssql-plugin'), dialect: 'mssql'},
        ).sql;
        expect(bracketSql).toContain('cell_2 AS (');
        expect(bracketSql).toContain('AS [region]');
        expect(bracketSql).toContain('cell_1 AS (');
        expect(bracketSql).toContain('FROM cell_2 JOIN cell_1 ON 1=1');
    });

    it('accepts an alias that is also a keyword', () => {
        const cells = [makeCell({id: 'k', alias: 'select', result: ordersResult})];
        const {sql} = resolveQueryVariables('SELECT * FROM {{select}}', cells);
        expect(sql).toBe('WITH cell_1 AS (\n  SELECT 7 AS "id"\n)\nSELECT * FROM cell_1');
    });

    it('expands named references only for drivers that declare an SQL dialect', () => {
        expect(
            supportsNamedResultReferences({identifier_quote: '"'} as unknown as DriverCapabilities),
        ).toBe(false);
        expect(
            supportsNamedResultReferences({
                identifier_quote: '"',
                sql_syntax: {extends: 'postgres'},
            } as unknown as DriverCapabilities),
        ).toBe(true);
        expect(
            supportsNamedResultReferences({
                id: 'pg',
                capabilities: {identifier_quote: '"', sql_dialect: 'postgres'},
            } as unknown as PluginManifest),
        ).toBe(true);
        expect(
            supportsNamedResultReferences({
                id: 'mongo',
                capabilities: {identifier_quote: '"'},
            } as unknown as PluginManifest),
        ).toBe(false);
        expect(
            supportsNamedResultReferences({
                identifier_quote: '"',
                sql_dialect: 'mongodb',
            } as unknown as DriverCapabilities),
        ).toBe(false);
        expect(supportsNamedResultReferences('mysql')).toBe(true);
        expect(supportsNamedResultReferences('sqlite')).toBe(true);
        // A plugin whose manifest could not be read declares nothing.
        expect(supportsNamedResultReferences('postgres')).toBe(false);
        expect(supportsNamedResultReferences('duckdb')).toBe(false);
        expect(supportsNamedResultReferences(null)).toBe(true);
    });

    it('adds one CTE per cell when it is referenced by alias and position', () => {
        const {sql} = resolveQueryVariables(
            'SELECT * FROM {{sales}} a JOIN {{sales}} b JOIN {{cell_2}} c',
            notebook(),
        );
        expect(sql.match(/cell_2 AS \(/g)).toHaveLength(1);
        expect(sql).toContain('FROM cell_2 a JOIN cell_2 b JOIN cell_2 c');
    });

    it('merges named CTEs into a query that has its own WITH clause', () => {
        const {sql} = resolveQueryVariables(
            'WITH x AS (SELECT 1) SELECT * FROM x, {{sales}}',
            notebook(),
        );
        expect(sql.startsWith('WITH cell_2 AS (')).toBe(true);
        expect(sql).toContain('),\nx AS (SELECT 1) SELECT * FROM x, cell_2');
    });

    describe('references inside string literals and comments', () => {
        const postgres = resolveSqlSyntax({sql_dialect: 'postgres'});
        const mysql = resolveSqlSyntax({sql_dialect: 'mysql'});
        const customers = [
            makeCell({
                id: 'customer',
                alias: 'customer',
                result: {columns: ['id'], rows: [[1]], affected_rows: 0},
            }),
        ];

        it.each([
            ["SELECT '{{customer}}'", postgres],
            ['SELECT 1 -- {{customer}}', postgres],
            ['SELECT 1 /* see {{customer}} */', postgres],
            ['SELECT $$ {{customer}} $$', postgres],
            ['SELECT "{{customer}}" FROM t', postgres],
            ['SELECT 1 # {{customer}}', mysql],
            [String.raw`SELECT 'it\'s {{customer}}'`, mysql],
            ["SELECT '{{customer}}' -- {{customer}}", resolveSqlSyntax({identifier_quote: '"'})],
        ])('leaves %s as text when no cell is named customer', (sql, dialect) => {
            expect(extractCellReferences(sql, dialect, [])).toEqual([]);
            expect(resolveQueryVariables(sql, [], {dialect})).toEqual({sql, unresolvedRefs: []});
        });

        it('replaces only the reference in code, next to quoted and commented ones', () => {
            const source = "SELECT '{{customer}}' AS label, id FROM {{customer}} -- {{customer}}";
            expect(names(source, customers, postgres)).toEqual([
                {match: '{{customer}}', cellIndex: 0, alias: 'customer'},
            ]);
            const {sql, unresolvedRefs} = resolveQueryVariables(source, customers, {
                dialect: postgres,
            });
            expect(unresolvedRefs).toEqual([]);
            expect(sql).toBe(
                'WITH cell_1 AS (\n  SELECT 1 AS "id"\n)\n' +
                    "SELECT '{{customer}}' AS label, id FROM cell_1 -- {{customer}}",
            );
        });

        it('still reports a real reference with no target', () => {
            expect(
                resolveQueryVariables("SELECT '{{customer}}' FROM {{customer}}", [], {
                    dialect: postgres,
                }).unresolvedRefs,
            ).toEqual([{match: '{{customer}}', cellIndex: -1, alias: 'customer'}]);
        });
    });
});

describe('notebookVariables across connections', () => {
    // The source cell ran on a PostgreSQL connection; the consumer runs on MySQL.
    const source = makeCell({
        id: 'pg',
        content: 'SELECT id, path FROM files',
        result: {columns: ['id', 'path'], rows: [[1, String.raw`C:\tmp\a'b`]], affected_rows: 0},
    });

    it('writes the result as literal rows in the consumer dialect, not the source SQL', () => {
        const mysql = {sql_dialect: 'mysql', identifier_quote: '`'} as DriverCapabilities;
        const resolved = resolveQueryVariables(
            'SELECT * FROM {{cell_1}}',
            [source],
            variableOptionsForDriver(mysql, 'mysql'),
        );
        expect(resolved.unresolvedRefs).toEqual([]);
        expect(resolved.sql).toBe(
            `WITH cell_1 AS (\n  SELECT 1 AS \`id\`, '${String.raw`C:\\tmp\\a''b`}' AS \`path\`\n)\nSELECT * FROM cell_1`,
        );
        expect(resolved.sql).not.toContain(source.content);
    });

    it('writes the same result for a plugin connection with its own identifier quote', () => {
        const resolved = resolveQueryVariables(
            'SELECT * FROM {{cell_1}}',
            [source],
            variableOptionsForDriver(
                {sql_dialect: 'generic', identifier_quote: '['} as DriverCapabilities,
                'plugin',
            ),
        );
        expect(resolved.sql).toContain('1 AS [id]');
    });
});
