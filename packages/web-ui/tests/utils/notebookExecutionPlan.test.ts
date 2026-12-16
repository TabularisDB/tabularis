import {describe, expect, it} from 'vitest';
import type {NotebookCell, NotebookParam} from '@/types/notebook';
import {
    buildNotebookExecutionPlan,
    hasNotebookRangeTargets,
    type NotebookRunRequest,
} from '@/utils/notebookExecutionPlan';
import {resolveParams} from '@/utils/notebookParams';

const result = {columns: ['n'], rows: [[1]], affected_rows: 0};
const sql = (id: string, content = 'SELECT 1', extra?: Partial<NotebookCell>): NotebookCell => ({
    id,
    type: 'sql',
    content,
    ...extra,
});

function build(
    cells: NotebookCell[],
    request: NotebookRunRequest = {mode: 'all'},
    params: NotebookParam[] = [],
) {
    return buildNotebookExecutionPlan({
        cells,
        request,
        prepare: (text) => resolveParams(text, params),
        canReuse: () => true,
    });
}

describe('buildNotebookExecutionPlan', () => {
    it('deduplicates a diamond (including repeated references) for a single cell', () => {
        const planned = build(
            [
                sql('a'),
                sql('b', 'SELECT * FROM {{cell_1}}'),
                sql('c', 'SELECT * FROM {{cell_1}}'),
                sql('d', 'SELECT * FROM {{cell_2}} JOIN {{cell_3}} ON 1=1 JOIN {{cell_2}} ON 1=1'),
            ],
            {mode: 'cell', cellId: 'd'},
        );
        expect(planned.kind).toBe('ready');
        if (planned.kind !== 'ready') return;
        expect(planned.plan.steps.map(({cell}) => cell.id)).toEqual(['a', 'b', 'c', 'd']);
        expect(planned.plan.steps[3].prerequisites).toEqual([1, 2]);
    });

    it('runs the selected source, its downstream branch and only missing, failed or outdated inputs', () => {
        const cells = [
            sql('source', 'SELECT 1', {result}),
            sql('branch', 'SELECT * FROM @source JOIN {{cell_4}} ON 1=1', {result}),
            sql('end', 'SELECT * FROM {{cell_2}} JOIN {{cell_5}} ON 1=1 JOIN {{cell_7}} ON 1=1'),
            sql('failed', 'SELECT 4', {result, error: 'failed'}),
            sql('cached', 'SELECT 5', {result}),
            sql('unrelated'),
            sql('outdated', 'SELECT 7', {result}),
        ];
        const planned = buildNotebookExecutionPlan({
            cells,
            request: {mode: 'affected', cellId: 'source'},
            prepare: (text) => resolveParams(text, [{name: 'source', value: '{{cell_1}}'}]),
            canReuse: ({cell}) => cell.id !== 'outdated',
        });
        expect(planned.kind === 'ready' && planned.plan.steps.map(({cell}) => cell.id)).toEqual([
            'source',
            'failed',
            'branch',
            'outdated',
            'end',
        ]);
    });

    it('refreshes a cached intermediate when its own prerequisite must run', () => {
        const planned = build(
            [
                sql('source'),
                sql('cached', 'SELECT * FROM {{cell_1}}', {result}),
                sql('target', 'SELECT * FROM {{cell_2}}'),
            ],
            {mode: 'cell', cellId: 'target'},
        );
        expect(planned.kind === 'ready' && planned.plan.steps.map(({cell}) => cell.id)).toEqual([
            'source',
            'cached',
            'target',
        ]);
    });

    it('handles a forward reference and preserves order among ready independent cells', () => {
        const planned = build([
            sql('use', 'SELECT * FROM {{cell_3}}'),
            sql('independent'),
            sql('source'),
            sql('last'),
        ]);
        expect(planned.kind === 'ready' && planned.plan.steps.map(({cell}) => cell.id)).toEqual([
            'independent',
            'source',
            'use',
            'last',
        ]);
    });

    it.each([
        ['self', ['{{cell_1}}'], {kind: 'self', index: 0}],
        ['2-cell cycle', ['{{cell_2}}', '{{cell_1}}'], {kind: 'cycle', path: [0, 1, 0]}],
        [
            '3-cell cycle',
            ['{{cell_2}}', '{{cell_3}}', '{{cell_1}}'],
            {kind: 'cycle', path: [0, 1, 2, 0]},
        ],
        ['out of bounds', ['{{cell_12}}'], {kind: 'missing', index: 0, reference: '{{cell_12}}'}],
        ['index zero', ['{{cell_0}}'], {kind: 'missing', index: 0, reference: '{{cell_0}}'}],
    ])('reports %s before scheduling, even if prerequisites have results', (_name, refs, issue) => {
        const cells = refs.map((ref, i) => sql(String(i), `SELECT * FROM ${ref}`, {result}));
        expect(build(cells, {mode: 'cell', cellId: '0'})).toEqual({
            kind: 'invalid',
            targetCount: 1,
            issues: [issue],
        });
    });

    it('caps cycle paths while continuing to diagnose other invalid references', () => {
        const cells = Array.from({length: 200}, (_, i) =>
            sql(String(i), `SELECT * FROM {{cell_${i + 2}}}`),
        );
        cells[cells.length - 1].content = `SELECT * FROM ${cells
            .slice(0, -1)
            .map((_, i) => `{{cell_${i + 1}}}`)
            .join(' JOIN ')} JOIN {{cell_999}}`;
        const planned = build(cells, {mode: 'cell', cellId: '0'});

        expect(planned.kind).toBe('invalid');
        if (planned.kind !== 'invalid') return;
        const cycles = planned.issues.filter(({kind}) => kind === 'cycle');
        expect(cycles).toHaveLength(20);
        expect(cycles[0].path).toEqual([...cells.map((_, i) => i), 0]);
        expect(planned.issues.at(-1)).toEqual({
            kind: 'missing',
            index: 199,
            reference: '{{cell_999}}',
        });
    });

    it('reports a Markdown target, an empty SQL target and a disabled prerequisite together', () => {
        const cells = [
            sql('use', 'SELECT * FROM {{cell_2}} JOIN {{cell_3}} JOIN {{cell_4}}'),
            {id: 'notes', type: 'markdown' as const, content: '# Notes'},
            sql('blank', ' \n '),
            sql('off', 'SELECT 4', {isDisabled: true, result}),
        ];
        expect(build(cells)).toEqual({
            kind: 'invalid',
            targetCount: 2,
            issues: [
                {kind: 'missing', index: 0, reference: '{{cell_2}}'},
                {kind: 'missing', index: 0, reference: '{{cell_3}}'},
                {kind: 'disabled', index: 0, reference: '{{cell_4}}'},
            ],
        });
    });

    it('does not preflight a malformed unrelated branch for an affected run', () => {
        const planned = build(
            [
                sql('selected'),
                sql('unrelated', '{{cell_9}}'),
                sql('off', 'SELECT 3', {isDisabled: true}),
            ],
            {mode: 'affected', cellId: 'selected'},
        );
        expect(planned.kind === 'ready' && planned.plan.steps.map(({cell}) => cell.id)).toEqual([
            'selected',
        ]);
    });

    it('checks downstream consumers behind a disabled intermediate', () => {
        const cells = [
            sql('source'),
            sql('off', 'SELECT * FROM {{cell_1}}', {isDisabled: true}),
            sql('use', 'SELECT * FROM {{cell_2}}'),
        ];
        expect(build(cells, {mode: 'affected', cellId: 'source'})).toMatchObject({
            kind: 'invalid',
            issues: [{kind: 'disabled', index: 2, reference: '{{cell_2}}'}],
        });
    });

    it('does not schedule disabled, blank or Markdown cells individually', () => {
        const cells = [
            sql('off', 'SELECT 1', {isDisabled: true}),
            sql('blank', ''),
            {id: 'notes', type: 'markdown' as const, content: '# Notes'},
        ];
        for (const cellId of ['off', 'blank', 'notes', 'missing']) {
            expect(build(cells, {mode: 'cell', cellId})).toMatchObject({
                kind: 'ready',
                plan: {steps: [], skipped: 0},
            });
        }
        expect(build(cells)).toMatchObject({kind: 'ready', plan: {steps: [], skipped: 1}});
    });
});

describe('buildNotebookExecutionPlan with result aliases', () => {
    it('runs an aliased source before its consumer, wherever each sits', () => {
        const planned = build([
            sql('report', 'SELECT * FROM {{sales}} JOIN {{cell_4}} ON 1=1'),
            sql('other', 'SELECT 2'),
            sql('sales', 'SELECT * FROM {{base}}', {alias: 'sales', result}),
            sql('base', 'SELECT 1', {alias: 'base'}),
        ]);
        expect(planned.kind === 'ready' && planned.plan.steps.map(({cell}) => cell.id)).toEqual([
            'other',
            'base',
            'sales',
            'report',
        ]);
    });

    it('follows an alias that a notebook parameter puts in the query', () => {
        const planned = build(
            [sql('report', 'SELECT * FROM @src'), sql('sales', 'SELECT 1', {alias: 'sales'})],
            {mode: 'cell', cellId: 'report'},
            [{name: 'src', value: '{{sales}}'}],
        );
        expect(planned.kind === 'ready' && planned.plan.steps.map(({cell}) => cell.id)).toEqual([
            'sales',
            'report',
        ]);
    });

    it('reports a shared alias even after a positional reference to one of its cells', () => {
        const planned = build([
            sql('a', 'SELECT 1', {alias: 'twin'}),
            sql('b', 'SELECT 2', {alias: 'twin'}),
            sql('use', 'SELECT * FROM {{cell_1}}, {{twin}}'),
        ]);
        expect(planned.kind === 'invalid' && planned.issues).toEqual([
            {kind: 'duplicate', index: 2, reference: '{{twin}}'},
        ]);
    });

    it('reports each missing alias, a shared one, and a disabled source', () => {
        const planned = build([
            sql('a', 'SELECT 1', {alias: 'twin'}),
            sql('b', 'SELECT 2', {alias: 'twin'}),
            sql('off', 'SELECT 3', {alias: 'off', isDisabled: true}),
            sql('use', 'SELECT * FROM {{nope}}, {{gone}}, {{twin}}, {{off}}, {{nope}}'),
        ]);
        expect(planned.kind === 'invalid' && planned.issues).toEqual([
            {kind: 'missing', index: 3, reference: '{{nope}}'},
            {kind: 'missing', index: 3, reference: '{{gone}}'},
            {kind: 'duplicate', index: 3, reference: '{{twin}}'},
            {kind: 'disabled', index: 3, reference: '{{off}}'},
        ]);
    });

    it('reports a loop and a self-reference through aliases', () => {
        const loop = build([
            sql('a', 'SELECT * FROM {{b}}', {alias: 'a'}),
            sql('b', 'SELECT * FROM {{a}}', {alias: 'b'}),
        ]);
        expect(loop.kind === 'invalid' && loop.issues).toEqual([{kind: 'cycle', path: [0, 1, 0]}]);
        const self = build([sql('me', 'SELECT * FROM {{me}}', {alias: 'me'})]);
        expect(self.kind === 'invalid' && self.issues).toEqual([{kind: 'self', index: 0}]);
    });

    it('explains named references for a driver that cannot take them, but keeps {{cell_N}}', () => {
        const cells = [
            sql('source', 'SELECT 1', {alias: 'source'}),
            sql('named', 'SELECT * FROM {{source}}'),
            sql('positional', 'SELECT * FROM {{cell_1}}'),
        ];
        const options = {
            cells,
            prepare: (text: string) => ({sql: text, errors: []}),
            namedReferences: false,
        };
        const named = buildNotebookExecutionPlan({
            ...options,
            request: {mode: 'cell', cellId: 'named'},
        });
        expect(named.kind === 'invalid' && named.issues).toEqual([
            {kind: 'unsupported', index: 1, reference: '{{source}}'},
        ]);
        // Also when the same cell is named by position too, in either order.
        for (const content of [
            'SELECT * FROM {{cell_1}} CROSS JOIN {{source}}',
            'SELECT * FROM {{source}} CROSS JOIN {{cell_1}} CROSS JOIN {{source}}',
        ]) {
            const both = buildNotebookExecutionPlan({
                ...options,
                cells: [cells[0], sql('both', content)],
                request: {mode: 'cell', cellId: 'both'},
            });
            expect(both.kind === 'invalid' && both.issues).toEqual([
                {kind: 'unsupported', index: 1, reference: '{{source}}'},
            ]);
        }
        const positional = buildNotebookExecutionPlan({
            ...options,
            request: {mode: 'cell', cellId: 'positional'},
        });
        expect(
            positional.kind === 'ready' && positional.plan.steps.map(({cell}) => cell.id),
        ).toEqual(['source', 'positional']);
    });
});

describe('buildNotebookExecutionPlan for Run above and Run below', () => {
    const notes = {id: 'notes', type: 'markdown' as const, content: '# Notes'};
    const ids = (planned: ReturnType<typeof build>) =>
        planned.kind === 'ready' ? planned.plan.steps.map(({cell}) => cell.id) : planned.issues;

    it('runs only the enabled SQL cells on the chosen side, never the chosen cell', () => {
        const cells = [
            sql('setup'),
            notes,
            sql('off', 'SELECT 3', {isDisabled: true}),
            sql('blank', '  '),
            sql('prep', 'SELECT 5'),
            sql('chosen', 'SELECT 6'),
            sql('chart', 'SELECT 7'),
            notes,
            sql('table', 'SELECT 9'),
        ];
        const above = build(cells, {mode: 'above', cellId: 'chosen'});
        expect(ids(above)).toEqual(['setup', 'prep']);
        expect(above).toMatchObject({kind: 'ready', plan: {mode: 'above', skipped: 1}});
        const below = build(cells, {mode: 'below', cellId: 'chosen'});
        expect(ids(below)).toEqual(['chart', 'table']);
        expect(below).toMatchObject({kind: 'ready', plan: {mode: 'below', skipped: 0}});
    });

    it('has nothing to run above the first cell or below the last one', () => {
        const cells = [sql('first'), notes, sql('last', 'SELECT 3')];
        expect(build(cells, {mode: 'above', cellId: 'first'})).toMatchObject({
            kind: 'ready',
            plan: {steps: [], skipped: 0},
        });
        expect(build(cells, {mode: 'below', cellId: 'last'})).toMatchObject({
            kind: 'ready',
            plan: {steps: [], skipped: 0},
        });
        expect(hasNotebookRangeTargets(cells, 0, 'above')).toBe(false);
        expect(hasNotebookRangeTargets(cells, 0, 'below')).toBe(true);
        expect(hasNotebookRangeTargets(cells, 2, 'above')).toBe(true);
        expect(hasNotebookRangeTargets(cells, 2, 'below')).toBe(false);
        // Markdown in the range, and disabled or blank SQL, leave nothing to run.
        const idle = [notes, sql('off', 'SELECT 2', {isDisabled: true}), sql('blank', ''), notes];
        expect(hasNotebookRangeTargets(idle, 3, 'above')).toBe(false);
        expect(hasNotebookRangeTargets(idle, 0, 'below')).toBe(false);
    });

    it('reuses a usable input outside the range without running it', () => {
        const cells = [
            sql('source', 'SELECT 1', {result}),
            sql('chosen', 'SELECT * FROM {{cell_1}}', {result}),
            sql('chart', 'SELECT * FROM {{cell_2}} JOIN {{cell_1}} ON 1=1'),
        ];
        expect(ids(build(cells, {mode: 'below', cellId: 'chosen'}))).toEqual(['chart']);
    });

    it.each([
        {name: 'has no result', extra: {}, canReuse: true},
        {name: 'failed', extra: {result, error: 'boom'}, canReuse: true},
        {name: 'is stale', extra: {result}, canReuse: false},
    ])('names an input outside the range that $name instead of running it', (input) => {
        const cells = [
            sql('setup', 'SELECT 1', input.extra),
            sql('chosen', 'SELECT 2', {result}),
            sql('report', 'SELECT * FROM {{cell_1}} JOIN {{cell_2}} ON 1=1'),
            sql('free', 'SELECT 4'),
        ];
        const planned = buildNotebookExecutionPlan({
            cells,
            request: {mode: 'below', cellId: 'chosen'},
            prepare: (text) => ({sql: text, errors: []}),
            canReuse: ({cell}) => input.canReuse || cell.id !== 'setup',
        });
        expect(planned).toEqual({
            kind: 'invalid',
            issues: [{kind: 'outsideRange', index: 2, prerequisite: 0}],
            targetCount: 2,
        });
    });

    it('names the outside input a target reads, even when that input waits on another', () => {
        const cells = [
            sql('raw', 'SELECT 1'),
            sql('clean', 'SELECT * FROM {{cell_1}}', {result}),
            sql('chosen', 'SELECT 3'),
            sql('chart', 'SELECT * FROM {{cell_2}}'),
        ];
        expect(build(cells, {mode: 'below', cellId: 'chosen'})).toMatchObject({
            kind: 'invalid',
            issues: [{kind: 'outsideRange', index: 3, prerequisite: 1}],
        });
    });

    it('lets a target read an earlier target in the same range', () => {
        const cells = [
            sql('chosen'),
            sql('base', 'SELECT 2'),
            sql('top', 'SELECT * FROM {{cell_2}}'),
        ];
        expect(ids(build(cells, {mode: 'below', cellId: 'chosen'}))).toEqual(['base', 'top']);
    });

    it('keeps the existing checks, such as a disabled input', () => {
        const cells = [
            sql('off', 'SELECT 1', {isDisabled: true, result}),
            sql('chosen', 'SELECT 2'),
            sql('chart', 'SELECT * FROM {{cell_1}}'),
        ];
        expect(build(cells, {mode: 'below', cellId: 'chosen'})).toMatchObject({
            kind: 'invalid',
            issues: [{kind: 'disabled', index: 2, reference: '{{cell_1}}'}],
        });
    });

    it('plans every target again on a repeated run, even with fresh results', () => {
        const cells = [sql('a', 'SELECT 1', {result}), sql('b', 'SELECT 2', {result}), sql('c')];
        const first = build(cells, {mode: 'above', cellId: 'c'});
        const second = build(cells, {mode: 'above', cellId: 'c'});
        expect(ids(first)).toEqual(['a', 'b']);
        expect(ids(second)).toEqual(['a', 'b']);
    });
});
