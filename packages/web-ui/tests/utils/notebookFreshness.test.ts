import {describe, expect, it} from 'vitest';
import type {NotebookCell, NotebookState} from '@/types/notebook';
import {restoreFromHistory} from '@/utils/notebookHistory';
import {captureNotebookExecution, findOutdatedNotebookResults} from '@/utils/notebookFreshness';

const context = {connectionId: 'db', schema: 'public', dialect: undefined, pageSize: 100};
const emptyResult = {columns: ['id'], rows: [], affected_rows: 0};

function sql(id: string, content: string): NotebookCell {
    return {id, content, type: 'sql'};
}

function run(state: NotebookState, index: number): void {
    const cell = state.cells[index];
    state.cells[index] = {
        ...cell,
        result: emptyResult,
        executionSnapshot: captureNotebookExecution(cell, state, context),
    };
}

describe('notebook result freshness', () => {
    it('tracks referenced parameters and propagates changes through empty results', () => {
        const state: NotebookState = {
            params: [
                {name: 'limit', value: '1'},
                {name: 'unused', value: '1'},
            ],
            cells: [
                sql('source', 'select @limit'),
                sql('summary', 'select * from {{cell_1}}'),
                sql('report', 'select * from {{cell_2}}'),
                sql('independent', 'select 1'),
            ],
        };
        state.cells.forEach((_, i) => run(state, i));
        state.params![1].value = '2';
        state.cells[0] = {...state.cells[0], name: 'New name', isCollapsed: true};
        expect(findOutdatedNotebookResults(state, context)).toEqual(new Set());

        state.params![0].value = '2';
        expect(findOutdatedNotebookResults(state, context)).toEqual(
            new Set(['source', 'summary', 'report']),
        );
        run(state, 0);
        expect(findOutdatedNotebookResults(state, context)).toEqual(new Set(['summary', 'report']));
    });

    it('checks execution context and the identity of positional dependencies', () => {
        const state = {
            cells: [
                sql('source', 'select 1'),
                sql('other', 'select 1'),
                sql('consumer', 'select * from {{cell_1}}'),
            ],
        };
        state.cells.forEach((_, i) => run(state, i));
        expect(findOutdatedNotebookResults(state, {...context, schema: 'archive'})).toEqual(
            new Set(['source', 'other', 'consumer']),
        );
        expect(findOutdatedNotebookResults(state, {...context, connectionId: 'other'})).toEqual(
            new Set(['source', 'other', 'consumer']),
        );
        [state.cells[0], state.cells[1]] = [state.cells[1], state.cells[0]];
        expect(findOutdatedNotebookResults(state, context)).toEqual(new Set(['consumer']));
        state.cells.splice(0, 1);
        expect(findOutdatedNotebookResults(state, context)).toEqual(new Set());
        state.cells.splice(0, 1);
        expect(findOutdatedNotebookResults(state, context)).toEqual(new Set(['consumer']));
    });

    it('marks restored history as outdated even when the recorded SQL matches', () => {
        const state = {
            cells: [sql('source', 'select 1'), sql('consumer', 'select * from {{cell_1}}')],
        };
        state.cells.forEach((_, i) => run(state, i));
        const source = state.cells[0];
        const history = [
            {
                query: source.content,
                result: emptyResult,
                executionTime: 1,
                timestamp: 0,
            },
        ];
        const restored = restoreFromHistory({...source, history}, 0);
        state.cells[0] = {...source, ...restored};
        expect(findOutdatedNotebookResults(state, context)).toEqual(
            new Set(['source', 'consumer']),
        );
    });
});
