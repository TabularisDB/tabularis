import {describe, it, expect} from 'vitest';
import {
    aliasReference,
    checkAliasChange,
    checkAliasFormat,
    findAliasProblems,
    findAliasUsages,
    findCellsByAlias,
    findOpenReference,
    MAX_CELL_ALIAS_LENGTH,
    referenceSuggestions,
} from '@/utils/notebookAlias';
import type {NotebookCell, NotebookParam} from '@/types/notebook';

function makeCell(overrides: Partial<NotebookCell> = {}): NotebookCell {
    return {
        id: overrides.id ?? 'cell-1',
        type: overrides.type ?? 'sql',
        content: overrides.content ?? '',
        ...overrides,
    };
}

describe('notebookAlias', () => {
    describe('checkAliasFormat', () => {
        it('accepts plain identifiers', () => {
            for (const alias of ['sales', '_tmp', 'Sales2024', 'a', 'cell', 'cell_x', 'cells_1']) {
                expect(checkAliasFormat(alias)).toBeNull();
            }
        });

        it('rejects anything that is not a plain identifier', () => {
            for (const alias of [
                '',
                ' ',
                '1sales',
                'my sales',
                'sales-2024',
                'a.b',
                'é',
                '{{x}}',
            ]) {
                expect(checkAliasFormat(alias)).toBe('invalid');
            }
        });

        it('reserves the positional cell_N names, in any case', () => {
            for (const alias of ['cell_1', 'cell_42', 'CELL_3', 'Cell_007']) {
                expect(checkAliasFormat(alias)).toBe('reserved');
            }
        });

        it('limits the length', () => {
            expect(checkAliasFormat('a'.repeat(MAX_CELL_ALIAS_LENGTH))).toBeNull();
            expect(checkAliasFormat('a'.repeat(MAX_CELL_ALIAS_LENGTH + 1))).toBe('tooLong');
        });
    });

    describe('findCellsByAlias', () => {
        it('matches the alias exactly', () => {
            const cells = [
                makeCell({id: 'a', alias: 'sales'}),
                makeCell({id: 'b', alias: 'Sales'}),
                makeCell({id: 'c'}),
            ];
            expect(findCellsByAlias(cells, 'sales')).toEqual([0]);
            expect(findCellsByAlias(cells, 'Sales')).toEqual([1]);
            expect(findCellsByAlias(cells, 'other')).toEqual([]);
        });
    });

    describe('findAliasUsages', () => {
        it('lists SQL cells and raw parameters that reference the alias', () => {
            const cells = [
                makeCell({id: 'a', alias: 'sales'}),
                makeCell({id: 'b', content: 'SELECT * FROM {{sales}}'}),
                makeCell({id: 'c', type: 'markdown', content: 'See {{sales}}'}),
                makeCell({id: 'd', content: 'SELECT * FROM {{sales_eu}}'}),
            ];
            const params: NotebookParam[] = [
                {name: 'src', value: '{{sales}}'},
                {name: 'typed', value: '{{sales}}', type: 'text'},
            ];
            expect(findAliasUsages(cells, params, 'sales')).toEqual({
                cellIndices: [1],
                params: ['src'],
            });
        });
    });

    it('reads each cell in the dialect of its own connection', () => {
        // `#` starts a comment in MySQL and is an operator in PostgreSQL.
        const content = 'SELECT 1 # 2 FROM {{sales}}';
        const cells = [
            makeCell({id: 'a', alias: 'sales'}),
            makeCell({id: 'mysql', content}),
            makeCell({id: 'postgres', content}),
        ];
        const params: NotebookParam[] = [{name: 'src', value: '1 # {{sales}}'}];
        const dialect = (cell: NotebookCell) => (cell.id === 'postgres' ? 'postgres' : 'mysql');
        expect(findAliasUsages(cells, params, 'sales', dialect)).toEqual({
            cellIndices: [2],
            params: ['src'],
        });
        expect(findAliasUsages(cells, params, 'sales', 'mysql')).toEqual({
            cellIndices: [],
            params: [],
        });
    });

    it('counts a reference that any supported dialect reads while the dialect is unknown', () => {
        const cells = [
            makeCell({id: 'a', alias: 'sales'}),
            makeCell({id: 'closed', content: 'SELECT 1 # 2 FROM {{sales}}'}),
            makeCell({id: 'open', content: 'SELECT 1 # 2 FROM {{sales}}'}),
            makeCell({id: 'closed-text', content: "SELECT '{{sales}}' -- {{sales}}"}),
        ];
        const isUnavailable = (cell: NotebookCell) => cell.id.startsWith('closed');
        expect(findAliasUsages(cells, [], 'sales', 'mysql', isUnavailable)).toEqual({
            cellIndices: [1],
            params: [],
        });
        const params: NotebookParam[] = [{name: 'src', value: '1 # {{sales}}'}];
        const used = [cells[0], makeCell({id: 'closed', content: 'SELECT @src'})];
        expect(findAliasUsages(used, params, 'sales', 'mysql', isUnavailable)).toEqual({
            cellIndices: [1],
            params: ['src'],
        });
    });

    describe('alias usage built from a parameter', () => {
        const cells = [
            makeCell({id: 'a', alias: 'sales'}),
            makeCell({id: 'b', content: 'SELECT * FROM {{@src}}'}),
            makeCell({id: 'c', content: 'SELECT * FROM {{${src}}}'}),
            makeCell({id: 'd', content: "SELECT '{{@src}}' -- {{@src}}"}),
        ];

        it('counts a cell whose parameters expand to the reference', () => {
            const params: NotebookParam[] = [{name: 'src', value: 'sales'}];
            expect(findAliasUsages(cells, params, 'sales', 'postgres')).toEqual({
                cellIndices: [1, 2],
                params: [],
            });
            expect(checkAliasChange(cells, params, 'a', 'revenue', 'postgres')).toEqual({
                ok: false,
                issue: 'inUse',
                usage: {cellIndices: [1, 2], params: []},
            });
        });

        it('does not count it when the parameter names another result', () => {
            const params: NotebookParam[] = [{name: 'src', value: 'orders'}];
            expect(checkAliasChange(cells, params, 'a', 'revenue', 'postgres')).toEqual({
                ok: true,
                alias: 'revenue',
            });
            // A typed parameter is a quoted literal, never a reference.
            const typed: NotebookParam[] = [{name: 'src', value: 'sales', type: 'text'}];
            expect(findAliasUsages(cells, typed, 'sales', 'postgres').cellIndices).toEqual([]);
        });
    });

    describe('alias usage outside SQL code', () => {
        const cells = [
            makeCell({id: 'a', alias: 'sales'}),
            makeCell({id: 'b', content: "SELECT '{{sales}}' AS label -- {{sales}}"}),
            makeCell({id: 'c', content: 'SELECT 1 /* {{sales}} */'}),
        ];
        const params: NotebookParam[] = [
            {name: 'quoted', value: "'{{sales}}'"},
            {name: 'live', value: '{{sales}}'},
        ];

        it('does not count a reference in a string literal or comment', () => {
            expect(findAliasUsages(cells, [params[0]], 'sales', 'postgres')).toEqual({
                cellIndices: [],
                params: [],
            });
            expect(checkAliasChange(cells, [params[0]], 'a', 'revenue', 'postgres')).toEqual({
                ok: true,
                alias: 'revenue',
            });
        });

        it('still blocks the rename for a real reference next to them', () => {
            const used = [...cells, makeCell({id: 'd', content: 'SELECT * FROM {{sales}}'})];
            expect(checkAliasChange(used, params, 'a', 'revenue', 'postgres')).toEqual({
                ok: false,
                issue: 'inUse',
                usage: {cellIndices: [3], params: ['live']},
            });
        });
    });

    describe('checkAliasChange', () => {
        const cells = [
            makeCell({id: 'a', alias: 'sales'}),
            makeCell({id: 'b', content: 'SELECT 1'}),
            makeCell({id: 'm', type: 'markdown', content: '# Notes'}),
        ];

        it('accepts a new unique alias, trimmed', () => {
            expect(checkAliasChange(cells, [], 'b', '  orders ')).toEqual({
                ok: true,
                alias: 'orders',
            });
        });

        it('rejects an alias another cell has, whatever its case', () => {
            expect(checkAliasChange(cells, [], 'b', 'SALES')).toEqual({
                ok: false,
                issue: 'duplicate',
                conflictIndex: 0,
            });
        });

        it('rejects malformed and reserved aliases', () => {
            expect(checkAliasChange(cells, [], 'b', 'my sales')).toMatchObject({issue: 'invalid'});
            expect(checkAliasChange(cells, [], 'b', 'cell_2')).toMatchObject({issue: 'reserved'});
            expect(checkAliasChange(cells, [], 'b', 'x'.repeat(64))).toMatchObject({
                issue: 'tooLong',
            });
        });

        it('rejects an alias on a Markdown cell', () => {
            expect(checkAliasChange(cells, [], 'm', 'notes')).toMatchObject({issue: 'notSql'});
        });

        it('keeps the same alias as a no-op', () => {
            expect(checkAliasChange(cells, [], 'a', 'sales')).toEqual({ok: true, alias: 'sales'});
        });

        it('renames or removes an alias nothing references', () => {
            expect(checkAliasChange(cells, [], 'a', 'revenue')).toEqual({
                ok: true,
                alias: 'revenue',
            });
            expect(checkAliasChange(cells, [], 'a', '')).toEqual({ok: true, alias: undefined});
        });

        it('blocks renaming or removing a referenced alias, with every place that uses it', () => {
            const used = [
                ...cells,
                makeCell({id: 'c', content: 'SELECT * FROM {{sales}}'}),
                makeCell({id: 'd', content: 'SELECT count(*) FROM {{sales}} JOIN {{sales}}'}),
            ];
            const params: NotebookParam[] = [{name: 'source', value: '{{sales}}'}];
            const expected = {
                ok: false,
                issue: 'inUse',
                usage: {cellIndices: [3, 4], params: ['source']},
            };
            expect(checkAliasChange(used, params, 'a', 'revenue')).toEqual(expected);
            expect(checkAliasChange(used, params, 'a', '')).toEqual(expected);
        });

        it('lets a new alias satisfy references that named no cell yet', () => {
            const waiting = [...cells, makeCell({id: 'c', content: 'SELECT * FROM {{orders}}'})];
            expect(checkAliasChange(waiting, [], 'b', 'orders')).toEqual({
                ok: true,
                alias: 'orders',
            });
        });

        it('rejects an unknown cell id', () => {
            expect(checkAliasChange(cells, [], 'nope', 'x')).toMatchObject({ok: false});
        });
    });

    describe('findAliasProblems', () => {
        it('accepts unique aliases on SQL cells and cells without one', () => {
            expect(
                findAliasProblems([
                    {type: 'sql', alias: 'sales'},
                    {type: 'sql'},
                    {type: 'markdown'},
                    {type: 'sql', alias: 'orders'},
                ]),
            ).toEqual([]);
        });

        it('reports duplicates, case-insensitively, with both cell numbers', () => {
            expect(
                findAliasProblems([
                    {type: 'sql', alias: 'sales'},
                    {type: 'sql'},
                    {type: 'sql', alias: 'SALES'},
                ]),
            ).toEqual(['Cells 1 and 3 both use the alias "SALES"']);
        });

        it('reports reserved, malformed, non-text and Markdown aliases', () => {
            expect(
                findAliasProblems([
                    {type: 'sql', alias: 'cell_1'},
                    {type: 'sql', alias: 'bad name'},
                    {type: 'sql', alias: 7},
                    {type: 'markdown', alias: 'notes'},
                ]),
            ).toEqual([
                'Cell 1: the alias "cell_1" is reserved for position-based references',
                'Cell 2: "bad name" is not a valid alias',
                'Cell 3 has an alias that is not text',
                'Cell 4 is not an SQL cell and cannot have the alias "notes"',
            ]);
        });
    });

    describe('findOpenReference', () => {
        it('finds the name being typed after {{', () => {
            expect(findOpenReference('SELECT * FROM {{sa', 18)).toEqual({
                prefix: 'sa',
                start: 16,
                end: 18,
            });
        });

        it('swallows the rest of the name and closing braces after the cursor', () => {
            const line = 'FROM {{}} x';
            expect(findOpenReference(line, 7)).toEqual({prefix: '', start: 7, end: 9});
            expect(findOpenReference('FROM {{sa}', 9)).toEqual({prefix: 'sa', start: 7, end: 10});
            expect(findOpenReference('FROM {{salXX}} y', 10)).toEqual({
                prefix: 'sal',
                start: 7,
                end: 14,
            });
        });

        it('ignores a cursor outside a reference', () => {
            expect(findOpenReference('SELECT {', 8)).toBeNull();
            expect(findOpenReference('FROM {{sales}} ', 15)).toBeNull();
            expect(findOpenReference('FROM {{sa les', 13)).toBeNull();
        });
    });

    describe('referenceSuggestions', () => {
        it('offers other SQL cells: aliases first, then positions', () => {
            const cells = [
                makeCell({id: 'a', alias: 'sales'}),
                makeCell({id: 'm', type: 'markdown'}),
                makeCell({id: 'b'}),
                makeCell({id: 'c', alias: 'me'}),
            ];
            expect(referenceSuggestions(cells, 'c')).toEqual([
                {label: 'sales', cellIndex: 0, kind: 'alias'},
                {label: 'cell_1', cellIndex: 0, kind: 'position'},
                {label: 'cell_3', cellIndex: 2, kind: 'position'},
            ]);
        });
    });

    describe('aliasReference', () => {
        it('writes a reference to an alias', () => {
            expect(aliasReference('sales')).toBe('{{sales}}');
        });
    });
});
