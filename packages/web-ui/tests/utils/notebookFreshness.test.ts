import {describe, expect, it} from 'vitest';
import type {QueryResult} from '@/types/editor';
import type {NotebookCell, NotebookParam} from '@/types/notebook';
import {
    findOutdatedNotebookResults,
    notebookRunContext,
    recordNotebookRunInputs,
    type NotebookRunContext,
} from '@/utils/notebookFreshness';
import {resolveParams} from '@/utils/notebookParams';
import {extractCellReferences} from '@/utils/notebookVariables';
import {restoreFromHistory} from '@/utils/notebookHistory';

const context: NotebookRunContext = {connectionId: 'db', dialectFingerprint: '[]', limit: 100};

function sql(id: string, content: string, extra?: Partial<NotebookCell>): NotebookCell {
    return {id, type: 'sql', content, ...extra};
}

interface Notebook {
    cells: NotebookCell[];
    params: NotebookParam[];
    schema?: string;
}

/** Run one cell the way the execution plan does, with an empty result. */
function run(notebook: Notebook, index: number, runContext = context): QueryResult {
    const cell = notebook.cells[index];
    const {sql: prepared} = resolveParams(cell.content.trim(), notebook.params);
    const result: QueryResult = {columns: ['id'], rows: [], affected_rows: 0};
    const node = {
        cell,
        sql: prepared,
        schema: cell.schema || notebook.schema || undefined,
        prerequisites: [
            ...new Set(
                extractCellReferences(prepared, undefined, notebook.cells).map(
                    (ref) => ref.cellIndex,
                ),
            ),
        ],
    };
    recordNotebookRunInputs(result, node, notebook.cells, runContext);
    notebook.cells[index] = {...cell, result};
    return result;
}

function outdated(notebook: Notebook, runContext = context) {
    return findOutdatedNotebookResults({
        cells: notebook.cells,
        params: notebook.params,
        fallbackSchema: notebook.schema,
        context: runContext,
    });
}

describe('findOutdatedNotebookResults', () => {
    it('invalidates only cells that use a changed parameter, and their consumers', () => {
        const notebook: Notebook = {
            params: [
                {name: 'limit', value: '1'},
                {name: 'unused', value: '1'},
            ],
            cells: [
                sql('source', 'SELECT * FROM t LIMIT @limit'),
                sql('summary', 'SELECT count(*) FROM {{cell_1}}'),
                sql('report', 'SELECT * FROM {{cell_2}}'),
                sql('independent', 'SELECT 1'),
            ],
        };
        notebook.cells.forEach((_, i) => run(notebook, i));
        expect(outdated(notebook)).toEqual(new Set());

        // Cosmetic edits and unused parameters do not change the data.
        notebook.params = [notebook.params[0], {name: 'unused', value: '2'}];
        notebook.cells[0] = {...notebook.cells[0], name: 'Orders', isCollapsed: true};
        expect(outdated(notebook)).toEqual(new Set());

        // Empty results still propagate the change transitively.
        notebook.params = [{name: 'limit', value: '2'}, notebook.params[1]];
        expect(outdated(notebook)).toEqual(new Set(['source', 'summary', 'report']));

        run(notebook, 0);
        expect(outdated(notebook)).toEqual(new Set(['summary', 'report']));
        run(notebook, 1);
        run(notebook, 2);
        expect(outdated(notebook)).toEqual(new Set());
    });

    it('invalidates on source, database, connection, dialect and row limit changes', () => {
        const notebook: Notebook = {
            params: [],
            schema: 'public',
            cells: [sql('source', 'SELECT 1'), sql('consumer', 'SELECT * FROM {{cell_1}}')],
        };
        run(notebook, 0);
        run(notebook, 1);
        expect(outdated(notebook)).toEqual(new Set());

        const all = new Set(['source', 'consumer']);
        expect(outdated({...notebook, schema: 'archive'})).toEqual(all);
        expect(outdated(notebook, {...context, connectionId: 'other'})).toEqual(all);
        expect(outdated(notebook, {...context, dialectFingerprint: '["mysql"]'})).toEqual(all);
        expect(outdated(notebook, {...context, limit: 10})).toEqual(all);

        notebook.cells[0] = {...notebook.cells[0], content: 'SELECT 2'};
        expect(outdated(notebook)).toEqual(all);
    });

    it('invalidates a consumer when its input is rerun, moved or deleted', () => {
        const notebook: Notebook = {
            params: [],
            cells: [
                sql('source', 'SELECT 1'),
                sql('other', 'SELECT 1'),
                sql('consumer', 'SELECT * FROM {{cell_1}}'),
            ],
        };
        notebook.cells.forEach((_, i) => run(notebook, i));

        run(notebook, 0);
        expect(outdated(notebook)).toEqual(new Set(['consumer']));
        run(notebook, 2);
        expect(outdated(notebook)).toEqual(new Set());

        const [source, other, consumer] = notebook.cells;
        expect(outdated({...notebook, cells: [other, source, consumer]})).toEqual(
            new Set(['consumer']),
        );
        expect(outdated({...notebook, cells: [other, consumer]})).toEqual(new Set(['consumer']));
    });

    it('invalidates a consumer whose input failed or lost its result', () => {
        const notebook: Notebook = {
            params: [],
            cells: [sql('source', 'SELECT 1'), sql('consumer', 'SELECT * FROM {{cell_1}}')],
        };
        run(notebook, 0);
        run(notebook, 1);
        const [source, consumer] = notebook.cells;

        expect(
            outdated({...notebook, cells: [{...source, result: null, error: 'boom'}, consumer]}),
        ).toEqual(new Set(['consumer']));
        expect(outdated({...notebook, cells: [{...source, result: null}, consumer]})).toEqual(
            new Set(['consumer']),
        );
    });

    it('marks results without recorded inputs, and reference cycles, as outdated', () => {
        const result: QueryResult = {columns: ['id'], rows: [], affected_rows: 0};
        expect(
            outdated({
                params: [],
                cells: [
                    sql('unknown', 'SELECT 1', {result}),
                    sql('a', 'SELECT * FROM {{cell_3}}', {result}),
                    sql('b', 'SELECT * FROM {{cell_2}}', {result}),
                ],
            }),
        ).toEqual(new Set(['unknown', 'a', 'b']));
    });

    it('checks a very long chain of forward references without a stack overflow', () => {
        const length = 50_000;
        const notebook: Notebook = {
            params: [],
            // Each cell reads the next one, so cell 1 depends on the whole chain.
            cells: Array.from({length}, (_, i) =>
                sql(`c${i}`, i === length - 1 ? 'SELECT 1' : `SELECT * FROM {{cell_${i + 2}}}`),
            ),
        };
        for (let i = length - 1; i >= 0; i--) run(notebook, i);
        expect(outdated(notebook)).toEqual(new Set());

        notebook.cells[length - 1] = {...notebook.cells[length - 1], content: 'SELECT 2'};
        expect(outdated(notebook).size).toBe(length);
    });

    it('follows named references like positional ones', () => {
        const notebook: Notebook = {
            params: [],
            cells: [
                sql('source', 'SELECT 1', {alias: 'source'}),
                sql('consumer', 'SELECT * FROM {{source}}'),
                sql('report', 'SELECT * FROM {{cell_2}}'),
            ],
        };
        notebook.cells.forEach((_, i) => run(notebook, i));
        expect(outdated(notebook)).toEqual(new Set());

        // The name follows the cell when it moves. The position does not.
        const [source, consumer, report] = notebook.cells;
        expect(outdated({...notebook, cells: [consumer, source, report]})).toEqual(
            new Set(['report']),
        );

        run(notebook, 0);
        expect(outdated(notebook)).toEqual(new Set(['consumer', 'report']));
    });

    it('marks a failed run when its inputs change', () => {
        const entry = {
            query: 'SELECT * FROM {{cell_1}} WHERE id = @id',
            result: null,
            error: 'boom',
            timestamp: 1,
            executionTime: 1,
        };
        const notebook: Notebook = {
            params: [{name: 'id', value: '1'}],
            cells: [
                sql('source', 'SELECT 1'),
                sql('failed', entry.query, {result: null, error: 'boom', history: [entry]}),
            ],
        };
        run(notebook, 0);
        recordNotebookRunInputs(
            entry,
            {
                cell: notebook.cells[1],
                sql: 'SELECT * FROM {{cell_1}} WHERE id = 1',
                schema: undefined,
                prerequisites: [0],
            },
            notebook.cells,
            context,
        );
        expect(outdated(notebook)).toEqual(new Set());

        expect(outdated({...notebook, params: [{name: 'id', value: '2'}]})).toEqual(
            new Set(['failed']),
        );
        run(notebook, 0);
        expect(outdated(notebook)).toEqual(new Set(['failed']));
    });

    it('does not mark running or never-run cells, or errors without a recorded run', () => {
        const result: QueryResult = {columns: ['id'], rows: [], affected_rows: 0};
        expect(
            outdated({
                params: [],
                cells: [
                    sql('never', 'SELECT 1'),
                    sql('failed', 'SELECT 1', {error: 'boom'}),
                    sql('running', 'SELECT 1', {result, isLoading: true}),
                ],
            }),
        ).toEqual(new Set());
    });

    it('treats a result restored from cell history as produced by its own inputs', () => {
        const notebook: Notebook = {params: [], cells: [sql('source', 'SELECT 1')]};
        const first = run(notebook, 0);
        notebook.cells[0] = {
            ...notebook.cells[0],
            content: 'SELECT 2',
            history: [{query: 'SELECT 1', result: first, timestamp: 1, executionTime: 1}],
        };
        run(notebook, 0);
        expect(outdated(notebook)).toEqual(new Set());

        const restored = restoreFromHistory(notebook.cells[0], 0);
        notebook.cells[0] = {...notebook.cells[0], ...restored};
        expect(outdated(notebook)).toEqual(new Set());
    });
});

describe('notebookRunContext', () => {
    it('uses the configured row limit, or 100 when it is not a positive number', () => {
        const base = {
            connectionId: 'db',
            syntax: {dialect: 'postgres'} as Parameters<typeof notebookRunContext>[0]['syntax'],
            variableOptions: {},
        };
        expect(notebookRunContext({...base, resultPageSize: 25.7}).limit).toBe(25);
        expect(notebookRunContext({...base, resultPageSize: 0}).limit).toBe(100);
        expect(notebookRunContext({...base, resultPageSize: NaN}).limit).toBe(100);
    });
});
