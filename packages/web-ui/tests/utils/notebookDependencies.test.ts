import {describe, expect, it} from 'vitest';
import {
    findCellsWithOutdatedInputs,
    findCellsWithPartialInputs,
    inspectCellDependencies,
} from '@/utils/notebookDependencies';
import {reorderCells} from '@/utils/notebookDnd';
import type {NotebookCell, NotebookParam} from '@/types/notebook';

function sql(id: string, content: string, extra: Partial<NotebookCell> = {}): NotebookCell {
    return {id, type: 'sql', content, ...extra};
}

function markdown(id: string, content = '# Notes'): NotebookCell {
    return {id, type: 'markdown', content};
}

describe('inspectCellDependencies', () => {
    it('ignores a reference inside a SQLite bracketed identifier in both directions', () => {
        const cells = [sql('source', 'SELECT 1'), sql('other', 'SELECT 2 AS [{{cell_1}}]')];
        expect(inspectCellDependencies(cells, 'other', [], 'sqlite')?.uses).toEqual([]);
        expect(inspectCellDependencies(cells, 'source', [], 'sqlite')?.usedBy).toEqual([]);
    });

    it('returns null for an unknown or Markdown cell', () => {
        const cells = [markdown('m'), sql('a', 'SELECT 1')];
        expect(inspectCellDependencies(cells, 'nope')).toBeNull();
        expect(inspectCellDependencies(cells, 'm')).toBeNull();
    });

    it('lists direct uses, used-by and identities with names and positions', () => {
        const cells = [
            sql('sales', 'SELECT * FROM orders', {name: 'Sales'}),
            sql('summary', 'SELECT sum(total) FROM {{cell_1}}', {name: 'Revenue summary'}),
            sql('chart', 'SELECT * FROM {{cell_2}}'),
        ];
        const summary = inspectCellDependencies(cells, 'summary')!;
        expect(summary.cell).toEqual({cellId: 'summary', cellIndex: 1, name: 'Revenue summary'});
        expect(summary.uses).toEqual([
            {
                kind: 'cell',
                target: {cellId: 'sales', cellIndex: 0, name: 'Sales'},
                disabled: false,
                occurrences: 1,
            },
        ]);
        expect(summary.usedBy).toEqual([{cellId: 'chart', cellIndex: 2}]);
        expect(summary.cycle).toBeNull();
    });

    it('only reports direct dependencies, not transitive ones', () => {
        const cells = [
            sql('a', 'SELECT 1'),
            sql('b', 'SELECT * FROM {{cell_1}}'),
            sql('c', 'SELECT * FROM {{cell_2}}'),
        ];
        const a = inspectCellDependencies(cells, 'a')!;
        expect(a.usedBy.map((c) => c.cellId)).toEqual(['b']);
        const c = inspectCellDependencies(cells, 'c')!;
        expect(c.uses).toHaveLength(1);
    });

    it('collapses repeated references and counts them', () => {
        const cells = [
            sql('a', 'SELECT 1'),
            sql(
                'b',
                'SELECT * FROM {{cell_1}} x JOIN {{cell_1}} y ON x.id = y.id WHERE @id > 0 AND @id < 9',
            ),
        ];
        const b = inspectCellDependencies(cells, 'b', [{name: 'id', value: '1'}])!;
        expect(b.uses).toHaveLength(1);
        expect(b.uses[0].occurrences).toBe(2);
        expect(b.params).toEqual([{name: 'id', defined: true, occurrences: 2}]);
        expect(inspectCellDependencies(cells, 'a')!.usedBy).toEqual([{cellId: 'b', cellIndex: 1}]);
    });

    it('accepts forward references to later SQL cells', () => {
        const cells = [sql('a', 'SELECT * FROM {{cell_2}}'), sql('b', 'SELECT 1')];
        const a = inspectCellDependencies(cells, 'a')!;
        expect(a.uses[0]).toMatchObject({kind: 'cell', target: {cellId: 'b', cellIndex: 1}});
        expect(inspectCellDependencies(cells, 'b')!.usedBy).toEqual([{cellId: 'a', cellIndex: 0}]);
    });

    it('marks missing, Markdown and self targets instead of listing them as valid', () => {
        const cells = [markdown('m'), sql('a', 'SELECT * FROM {{cell_1}}, {{cell_2}}, {{cell_9}}')];
        const a = inspectCellDependencies(cells, 'a')!;
        expect(a.uses).toEqual([
            {
                kind: 'invalid',
                target: {cellId: 'm', cellIndex: 0},
                reason: 'markdown',
                occurrences: 1,
            },
            {kind: 'invalid', target: {cellId: 'a', cellIndex: 1}, reason: 'self', occurrences: 1},
            {kind: 'missing', position: 9, occurrences: 1},
        ]);
        // A self-reference is not reported as a cycle or as its own consumer.
        expect(a.cycle).toBeNull();
        expect(a.usedBy).toEqual([]);
    });

    it('reports a deleted target as missing', () => {
        const before = [sql('a', 'SELECT 1'), sql('b', 'SELECT * FROM {{cell_2}}')];
        const after = before
            .filter((c) => c.id !== 'b')
            .concat(sql('c', 'SELECT * FROM {{cell_3}}'));
        expect(inspectCellDependencies(after, 'c')!.uses).toEqual([
            {kind: 'missing', position: 3, occurrences: 1},
        ]);
    });

    it('follows positions after reordering', () => {
        const cells = [
            sql('a', 'SELECT 1', {name: 'A'}),
            sql('b', 'SELECT 2', {name: 'B'}),
            sql('c', 'SELECT * FROM {{cell_1}}'),
        ];
        expect(inspectCellDependencies(cells, 'c')!.uses[0]).toMatchObject({target: {cellId: 'a'}});
        const reordered = reorderCells(cells, 0, 1);
        // `{{cell_1}}` is positional, so it now points at B.
        expect(inspectCellDependencies(reordered, 'c')!.uses[0]).toMatchObject({
            target: {cellId: 'b', cellIndex: 0, name: 'B'},
        });
        expect(inspectCellDependencies(reordered, 'a')!.usedBy).toEqual([]);
    });

    it('reflects renames and disabled targets', () => {
        const cells = [
            sql('a', 'SELECT 1', {name: 'Old', isDisabled: true}),
            sql('b', 'SELECT * FROM {{cell_1}}'),
        ];
        expect(inspectCellDependencies(cells, 'b')!.uses[0]).toMatchObject({
            target: {name: 'Old'},
            disabled: true,
        });
        const renamed = [{...cells[0], name: 'New'}, cells[1]];
        expect(inspectCellDependencies(renamed, 'b')!.uses[0]).toMatchObject({
            target: {name: 'New'},
        });
    });

    it('marks parameters the notebook does not define, and follows parameter changes', () => {
        const cells = [sql('a', 'SELECT * FROM t WHERE d >= @start_date AND r = ${region}')];
        const params: NotebookParam[] = [{name: 'start_date', value: '2026-01-01'}];
        expect(inspectCellDependencies(cells, 'a', params)!.params).toEqual([
            {name: 'start_date', defined: true, occurrences: 1},
            {name: 'region', defined: false, occurrences: 1},
        ]);
        const changed = [...params, {name: 'region', value: 'EU'}];
        expect(inspectCellDependencies(cells, 'a', changed)!.params.every((p) => p.defined)).toBe(
            true,
        );
    });

    it('detects a cycle through the selected cell', () => {
        const cells = [
            sql('a', 'SELECT * FROM {{cell_2}}', {name: 'A'}),
            sql('b', 'SELECT * FROM {{cell_1}}'),
        ];
        expect(inspectCellDependencies(cells, 'a')!.cycle?.map((c) => c.cellId)).toEqual([
            'a',
            'b',
            'a',
        ]);
    });

    it('detects a cycle further up the chain', () => {
        const cells = [
            sql('a', 'SELECT * FROM {{cell_2}}'),
            sql('b', 'SELECT * FROM {{cell_3}}'),
            sql('c', 'SELECT * FROM {{cell_2}}'),
        ];
        expect(inspectCellDependencies(cells, 'a')!.cycle?.map((c) => c.cellId)).toEqual([
            'b',
            'c',
            'b',
        ]);
        // A consumer outside the cycle does not see one in an unrelated cell.
        expect(inspectCellDependencies([sql('x', 'SELECT 1'), ...cells], 'x')!.cycle).toBeNull();
    });

    it('does not report a diamond as a cycle', () => {
        const cells = [
            sql('a', 'SELECT 1'),
            sql('b', 'SELECT * FROM {{cell_1}}'),
            sql('c', 'SELECT * FROM {{cell_1}}'),
            sql('d', 'SELECT * FROM {{cell_2}}, {{cell_3}}'),
        ];
        expect(inspectCellDependencies(cells, 'd')!.cycle).toBeNull();
    });
    describe('named references', () => {
        const cells = [
            sql('sales', 'SELECT * FROM orders', {alias: 'sales', name: 'Sales'}),
            sql('summary', 'SELECT * FROM {{sales}} JOIN {{sales}} USING (id) -- {{nope}}'),
            sql('chart', "SELECT '{{sales}}', * FROM {{summary_x}}"),
        ];

        it('resolves an alias to its cell in uses and used-by', () => {
            const summary = inspectCellDependencies(cells, 'summary', [], 'sqlite')!;
            expect(summary.uses).toEqual([
                {
                    kind: 'cell',
                    target: {cellId: 'sales', cellIndex: 0, name: 'Sales'},
                    disabled: false,
                    occurrences: 2,
                },
            ]);
            // The quoted '{{sales}}' in the chart is text, not a use.
            expect(inspectCellDependencies(cells, 'sales', [], 'sqlite')!.usedBy).toEqual([
                {cellId: 'summary', cellIndex: 1},
            ]);
        });

        it('reports an alias no single cell has, without a position', () => {
            expect(inspectCellDependencies(cells, 'chart', [], 'sqlite')!.uses).toEqual([
                {kind: 'unknownAlias', reference: '{{summary_x}}', occurrences: 1},
            ]);
            const shared = [
                sql('a', 'SELECT 1', {alias: 'dup'}),
                sql('b', 'SELECT 2', {alias: 'dup'}),
                sql('c', 'SELECT * FROM {{dup}}'),
            ];
            expect(inspectCellDependencies(shared, 'c')!.uses).toEqual([
                {kind: 'unknownAlias', reference: '{{dup}}', occurrences: 1},
            ]);
        });

        it('follows the aliased cell when it moves, and finds cycles through aliases', () => {
            const moved = reorderCells(cells, 0, 2);
            expect(inspectCellDependencies(moved, 'summary', [], 'sqlite')!.uses).toMatchObject([
                {kind: 'cell', target: {cellId: 'sales', cellIndex: 2}},
            ]);
            const loop = [
                sql('a', 'SELECT * FROM {{b}}', {alias: 'a'}),
                sql('b', 'SELECT * FROM {{a}}', {alias: 'b'}),
            ];
            expect(inspectCellDependencies(loop, 'a')!.cycle?.map((c) => c.cellId)).toEqual([
                'a',
                'b',
                'a',
            ]);
        });
    });
});

describe('findCellsWithPartialInputs', () => {
    const partial = new Set(['base']);
    const find = (cells: NotebookCell[]) =>
        findCellsWithPartialInputs(
            cells,
            cells.map((c) => c.id),
            (c) => partial.has(c.id),
        );

    it('finds cells built from a partial result through any number of references', () => {
        const cells = [
            sql('base', 'SELECT * FROM big'),
            sql('middle', 'SELECT * FROM {{cell_1}}'),
            sql('check', 'SELECT * FROM {{cell_2}}'),
            sql('other', 'SELECT 1'),
        ];
        // The partial cell itself is judged on its own rows.
        expect(find(cells)).toEqual(new Set(['middle', 'check']));
    });

    it('reads each cell in the syntax of its own connection', () => {
        // `#` starts a comment in MySQL and is an operator in PostgreSQL.
        const query = 'SELECT 1 # 2 FROM {{cell_1}}';
        const cells = [sql('base', 'SELECT 1'), sql('mysql', query), sql('postgres', query)];
        const found = findCellsWithPartialInputs(
            cells,
            cells.map((c) => c.id),
            (c) => partial.has(c.id),
            (c) => (c.id === 'postgres' ? 'postgres' : 'mysql'),
        );
        expect(found).toEqual(new Set(['postgres']));
    });

    it('stops at reference cycles', () => {
        const cells = [sql('a', 'SELECT * FROM {{cell_2}}'), sql('b', 'SELECT * FROM {{cell_1}}')];
        expect(find(cells)).toEqual(new Set());
    });

    it('follows a reference that a parameter fills in', () => {
        const cells = [sql('base', 'SELECT * FROM big'), sql('check', 'SELECT * FROM @source')];
        expect(find(cells)).toEqual(new Set());
        const found = findCellsWithPartialInputs(
            cells,
            ['check'],
            (c) => partial.has(c.id),
            undefined,
            (text) => text.replace('@source', '{{cell_1}}'),
        );
        expect(found).toEqual(new Set(['check']));
    });
});

describe('findCellsWithOutdatedInputs', () => {
    const ran = (at: number, content: string) => ({
        result: {columns: ['n'], rows: [[1]], affected_rows: 0},
        history: [{query: content, result: null, executionTime: 1, timestamp: at}],
    });
    const cell = (id: string, content: string, at: number, extra: Partial<NotebookCell> = {}) =>
        sql(id, content, {...ran(at, content), ...extra});
    const ownOutdated = (c: NotebookCell) => c.history?.[0]?.query !== c.content;
    const find = (cells: NotebookCell[], ids = cells.map((c) => c.id)) =>
        findCellsWithOutdatedInputs(cells, ids, ownOutdated);

    it('finds a cell whose referenced cell ran again after it', () => {
        const cells = [
            cell('source', 'SELECT 1', 30),
            cell('check', 'SELECT * FROM {{cell_1}}', 20),
            cell('other', 'SELECT 2', 10),
        ];
        expect(find(cells)).toEqual(new Set(['check']));
        cells[0] = cell('source', 'SELECT 1', 5);
        expect(find(cells)).toEqual(new Set());
    });

    it('finds a cell whose input is outdated through any number of references', () => {
        const cells = [
            cell('base', 'SELECT 1', 1),
            cell('middle', 'SELECT * FROM {{cell_1}}', 2),
            cell('check', 'SELECT * FROM {{cell_2}}', 3),
        ];
        expect(find(cells)).toEqual(new Set());
        cells[0] = {...cells[0], content: 'SELECT 2'};
        expect(find(cells)).toEqual(new Set(['middle', 'check']));
        expect(find(cells, ['check'])).toEqual(new Set(['check']));
    });

    it('ignores cells that never ran and stops at reference cycles', () => {
        const cells = [
            cell('a', 'SELECT * FROM {{cell_2}}', 1),
            cell('b', 'SELECT * FROM {{cell_1}}', 2),
            sql('fresh', 'SELECT * FROM {{cell_1}}'),
        ];
        // Returns instead of looping; a cell that never ran has no output to judge.
        expect(find(cells).has('fresh')).toBe(false);
    });

    it('follows a reference that a parameter fills in', () => {
        const cells = [cell('source', 'SELECT 1', 30), cell('check', 'SELECT * FROM @source', 20)];
        expect(find(cells)).toEqual(new Set());
        const found = findCellsWithOutdatedInputs(
            cells,
            ['check'],
            () => false,
            undefined,
            (text) => text.replace('@source', '{{cell_1}}'),
        );
        expect(found).toEqual(new Set(['check']));
    });
});
