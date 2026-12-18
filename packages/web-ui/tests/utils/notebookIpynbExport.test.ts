import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import Ajv from 'ajv';
import {describe, expect, it} from 'vitest';
// Official schema from jupyter/nbformat 5.11.1 (BSD-3-Clause, see nbformat.LICENSE).
import nbformatSchema from '../fixtures/notebook/nbformat.v4.5.schema.json';
import type {NotebookCell} from '@/types/notebook';
import {exportNotebookToIpynb} from '@/utils/notebookIpynbExport';

const sql = (id: string, content: string, extra: Partial<NotebookCell> = {}): NotebookCell => ({
    id,
    type: 'sql',
    content,
    ...extra,
});
const md = (id: string, content: string): NotebookCell => ({id, type: 'markdown', content});

// The schema is draft-04, which Ajv 8 does not ship; it uses no keyword that
// changed meaning since then, so it validates the same without that marker.
const {$schema: _draft04, ...schema} = nbformatSchema;
const validateNotebook = new Ajv({strict: false}).compile(schema);

function expectValid(notebook: unknown) {
    const valid = validateNotebook(notebook);
    expect(validateNotebook.errors ?? []).toEqual([]);
    expect(valid).toBe(true);
}

describe('exportNotebookToIpynb', () => {
    it('produces documents that match the nbformat 4.5 schema', () => {
        const sample = readFileSync(
            resolve(__dirname, '../fixtures/notebook/sample.ipynb'),
            'utf8',
        );
        expectValid(JSON.parse(sample));
        expectValid(
            exportNotebookToIpynb('Edge cases', [
                md('', ''),
                sql('dup', ''),
                sql('dup', 'SELECT 1'),
                md('has space', 'Café ☕\r\n'),
            ]),
        );
        expectValid(exportNotebookToIpynb('Empty', []));
    });

    it('rejects an invalid cell id or format version', () => {
        const notebook = exportNotebookToIpynb('Broken', [sql('q', 'SELECT 1')]);
        expect(
            validateNotebook({...notebook, cells: [{...notebook.cells[0], id: 'has space'}]}),
        ).toBe(false);
        expect(validateNotebook({...notebook, nbformat_minor: 'five'})).toBe(false);
    });

    it('writes Markdown and SQL cells in notebook order with SQL as the language', () => {
        const notebook = exportNotebookToIpynb('Orders', [
            md('intro', '# Orders'),
            sql('q1', 'SELECT count(*) FROM orders'),
            sql('q2', 'SELECT * FROM {{cell_2}} WHERE total > @min_total'),
            md('end', 'Done.'),
        ]);
        expect(notebook).toEqual({
            nbformat: 4,
            nbformat_minor: 5,
            metadata: {title: 'Orders', language_info: {name: 'sql'}},
            cells: [
                {cell_type: 'markdown', id: 'intro', metadata: {}, source: '# Orders'},
                {
                    cell_type: 'code',
                    id: 'q1',
                    metadata: {},
                    source: 'SELECT count(*) FROM orders',
                    execution_count: null,
                    outputs: [],
                },
                {
                    cell_type: 'code',
                    id: 'q2',
                    // References and parameters stay literal.
                    metadata: {},
                    source: 'SELECT * FROM {{cell_2}} WHERE total > @min_total',
                    execution_count: null,
                    outputs: [],
                },
                {cell_type: 'markdown', id: 'end', metadata: {}, source: 'Done.'},
            ],
        });
    });

    it('keeps the exact source, Unicode and blank cells', () => {
        const sources = [
            '',
            '   \n',
            'Café ☕ — 東京 𝄞\r\nline two\n\n',
            "SELECT 'naïve' AS s; -- trailing spaces   ",
        ];
        const notebook = exportNotebookToIpynb('Text', [
            md('a', sources[0]),
            sql('b', sources[1]),
            md('c', sources[2]),
            sql('d', sources[3]),
        ]);
        expect(notebook.cells.map((cell) => cell.source)).toEqual(sources);
        // A JSON round trip changes nothing either.
        const parsed = JSON.parse(JSON.stringify(notebook)) as typeof notebook;
        expect(parsed.cells.map((cell) => cell.source)).toEqual(sources);
    });

    it('leaves out runtime state, results and settings', () => {
        const notebook = exportNotebookToIpynb('Secrets', [
            sql('q', 'SELECT 1', {
                name: 'Named',
                schema: 'secret_schema',
                result: {columns: ['v'], rows: [['result-value-42']], affected_rows: 0},
                error: 'error-text',
                chartConfig: {type: 'bar', labelColumn: 'v', valueColumns: ['v']},
                history: [
                    {query: 'SELECT history_query', result: null, executionTime: 1, timestamp: 1},
                ],
            }),
        ]);
        const text = JSON.stringify(notebook);
        for (const leaked of [
            'secret_schema',
            'result-value-42',
            'error-text',
            'history_query',
            'Named',
            'bar',
        ]) {
            expect(text).not.toContain(leaked);
        }
        expect(notebook.metadata).not.toHaveProperty('kernelspec');
    });

    it('gives every cell a unique id that nbformat accepts', () => {
        const notebook = exportNotebookToIpynb('Ids', [
            md('cell_abc123', 'kept'),
            md('cell-1', 'kept'),
            md('cell_abc123', 'repeated'),
            md('', 'empty'),
            md('has space', 'invalid'),
            md('x'.repeat(65), 'too long'),
        ]);
        const ids = notebook.cells.map((cell) => cell.id);
        expect(ids).toEqual(['cell_abc123', 'cell-1', 'cell-2', 'cell-3', 'cell-4', 'cell-5']);
        for (const id of ids) expect(id).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    });

    it('exports a notebook without cells', () => {
        expect(exportNotebookToIpynb('Empty', []).cells).toEqual([]);
    });
});
