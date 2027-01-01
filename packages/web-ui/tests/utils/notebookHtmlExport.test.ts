import {describe, it, expect} from 'vitest';
import {exportNotebookToHtml} from '@/utils/notebookHtmlExport';
import {serializeNotebook, deserializeNotebook} from '@/utils/notebookFile';
import type {NotebookCell} from '@/types/notebook';

function makeCell(overrides: Partial<NotebookCell> = {}): NotebookCell {
    return {
        id: 'c1',
        type: 'sql',
        content: '',
        result: null,
        error: undefined,
        executionTime: null,
        isLoading: false,
        ...overrides,
    };
}

describe('notebookHtmlExport', () => {
    it('should produce valid HTML document', () => {
        const html = exportNotebookToHtml('Test', []);
        expect(html).toContain('<!DOCTYPE html>');
        expect(html).toContain('<title>Test</title>');
        expect(html).toContain('</html>');
    });

    it('should render markdown cells', () => {
        const cells = [makeCell({type: 'markdown', content: '# Hello World'})];
        const html = exportNotebookToHtml('Test', cells);
        expect(html).toContain('<h1>Hello World</h1>');
        expect(html).toContain('class="markdown-cell"');
    });

    it('should render SQL cells with code', () => {
        const cells = [makeCell({type: 'sql', content: 'SELECT * FROM users'})];
        const html = exportNotebookToHtml('Test', cells);
        expect(html).toContain('SELECT * FROM users');
        expect(html).toContain('class="sql-code"');
    });

    it('should render SQL cell results as table', () => {
        const cells = [
            makeCell({
                type: 'sql',
                content: 'SELECT 1',
                result: {
                    columns: ['id', 'name'],
                    rows: [
                        [1, 'Alice'],
                        [2, 'Bob'],
                    ],
                    affected_rows: 0,
                },
                executionTime: 42,
            }),
        ];
        const html = exportNotebookToHtml('Test', cells);
        expect(html).toContain('<th>id</th>');
        expect(html).toContain('<th>name</th>');
        expect(html).toContain('<td>Alice</td>');
        expect(html).toContain('2 rows');
        expect(html).toContain('42ms');
    });

    it('should render SQL cell errors', () => {
        const cells = [
            makeCell({
                type: 'sql',
                content: 'BAD SQL',
                error: 'syntax error near BAD',
            }),
        ];
        const html = exportNotebookToHtml('Test', cells);
        expect(html).toContain('syntax error near BAD');
        expect(html).toContain('class="cell-error"');
    });

    it('should escape HTML in content', () => {
        const cells = [makeCell({type: 'markdown', content: 'Use <script>alert(1)</script>'})];
        const html = exportNotebookToHtml('Test', cells);
        expect(html).not.toContain('<script>');
        expect(html).toContain('&lt;script&gt;');
    });

    it('should handle null values in result table', () => {
        const cells = [
            makeCell({
                type: 'sql',
                content: 'SELECT 1',
                result: {
                    columns: ['val'],
                    rows: [[null]],
                    affected_rows: 0,
                },
            }),
        ];
        const html = exportNotebookToHtml('Test', cells);
        expect(html).toContain('<em>NULL</em>');
    });

    it('should write JSON values as JSON instead of [object Object]', () => {
        const cells = [
            makeCell({
                type: 'sql',
                content: 'SELECT data, tags FROM t',
                result: {
                    columns: ['data', 'tags', 'missing'],
                    rows: [[{a: 1, b: '<x>'}, ['red', 'blue'], undefined]],
                    affected_rows: 0,
                },
            }),
        ];
        const html = exportNotebookToHtml('Test', cells);
        expect(html).not.toContain('[object Object]');
        expect(html).toContain('<td>{&quot;a&quot;:1,&quot;b&quot;:&quot;&lt;x&gt;&quot;}</td>');
        expect(html).toContain('<td>[&quot;red&quot;,&quot;blue&quot;]</td>');
        expect(html).toContain('<td><em>NULL</em></td>');
    });

    it('should render cell schema/database in SQL cell header', () => {
        const cells = [
            makeCell({
                type: 'sql',
                content: 'SELECT 1',
                schema: 'production_db',
            }),
        ];
        const html = exportNotebookToHtml('Test', cells);
        expect(html).toContain('production_db');
        expect(html).toContain('SQL Cell #1');
    });

    it('should not render schema when not set', () => {
        const cells = [makeCell({type: 'sql', content: 'SELECT 1'})];
        const html = exportNotebookToHtml('Test', cells);
        expect(html).not.toContain('· <span');
    });

    it('should render bold and italic in markdown', () => {
        const cells = [
            makeCell({
                type: 'markdown',
                content: '**bold** and *italic*',
            }),
        ];
        const html = exportNotebookToHtml('Test', cells);
        expect(html).toContain('<strong>bold</strong>');
        expect(html).toContain('<em>italic</em>');
    });

    it('should interpolate scalar references safely in markdown cells without executing HTML or markdown', () => {
        const cells = [
            makeCell({
                id: 's1',
                type: 'sql',
                name: 'summary',
                content: 'SELECT 1',
                result: {
                    columns: ['total', 'zero', 'flag', 'null_col', 'payload'],
                    rows: [[42, 0, false, null, '**not bold** <script>alert(1)</script>']],
                    affected_rows: 0,
                },
            }),
            makeCell({
                id: 'm1',
                type: 'markdown',
                content:
                    'Total: {{value:cell_1.total}}, Alias: {{value:summary.zero}}, Flag: {{value:cell_1.flag}}, Null: {{value:cell_1.null_col}}, Payload: {{value:cell_1.payload}}, Code: `{{value:cell_1.total}}`',
            }),
        ];

        const html = exportNotebookToHtml('Test', cells);
        expect(html).toContain('Total: 42');
        expect(html).toContain('Alias: 0');
        expect(html).toContain('Flag: false');
        expect(html).toContain('Null: <em class="scalar-null">NULL</em>');
        expect(html).toContain('Payload: **not bold** &lt;script&gt;alert(1)&lt;/script&gt;');
        expect(html).not.toContain('<strong>not bold</strong>');
        expect(html).not.toContain('<script>alert(1)</script>');
        expect(html).toContain('<code>{{value:cell_1.total}}</code>');

        // Original markdown source is preserved in notebook files
        const serialized = serializeNotebook('Test', cells);
        expect(serialized.cells[1].content).toContain('{{value:cell_1.total}}');
    });

    it('should render explicit placeholders for missing/invalid/outdated scalar references', () => {
        const cells = [
            makeCell({
                id: 's1',
                type: 'sql',
                content: 'SELECT 999 AS total',
                result: {columns: ['total'], rows: [[42]], affected_rows: 0},
                history: [
                    {
                        query: 'SELECT 42 AS total',
                        result: {columns: ['total'], rows: [[42]], affected_rows: 0},
                        executionTime: 5,
                        timestamp: 1000,
                    },
                ],
            }),
            makeCell({
                id: 'm1',
                type: 'markdown',
                content:
                    'Stale: {{value:cell_1.total}} | Missing: {{value:cell_1.nope}} | Invalid: {{value:bad}}',
            }),
        ];

        const html = exportNotebookToHtml('Test', cells);
        expect(html).toContain('42 <span class="scalar-outdated">(outdated)</span>');
        expect(html).toContain(
            '<span class="scalar-placeholder">[Cell 1: missing column &quot;nope&quot;]</span>',
        );
        expect(html).toContain(
            '<span class="scalar-placeholder">[invalid reference: {{value:bad}}]</span>',
        );
    });

    it('should keep scalar references literal inside tilde and backtick fenced code blocks while interpolating prose', () => {
        const cells = [
            makeCell({
                id: 's1',
                type: 'sql',
                content: 'SELECT 42 AS total',
                result: {columns: ['total'], rows: [[42]], affected_rows: 0},
                history: [
                    {
                        query: 'SELECT 42 AS total',
                        result: {columns: ['total'], rows: [[42]], affected_rows: 0},
                        executionTime: 5,
                        timestamp: 1000,
                    },
                ],
            }),
            makeCell({
                id: 'm1',
                type: 'markdown',
                content: [
                    'Prose total: {{value:cell_1.total}}',
                    '',
                    '~~~markdown',
                    '{{value:cell_1.total}}',
                    '~~~',
                    '',
                    '```',
                    '{{value:cell_1.total}}',
                    '```',
                    '',
                    'After fence: {{value:cell_1.total}}',
                ].join('\n'),
            }),
        ];

        const html = exportNotebookToHtml('Test', cells);
        expect(html).toContain('Prose total: 42');
        expect(html).toContain('After fence: 42');
        // Two literal fenced occurrences remain untouched
        const literalMatches = html.match(/\{\{value:cell_1\.total\}\}/g) ?? [];
        expect(literalMatches).toHaveLength(2);
    });

    describe('code in markdown cells', () => {
        const render = (content: string) => {
            const html = exportNotebookToHtml('Test', [makeCell({type: 'markdown', content})]);
            return /<div class="markdown-cell">([\s\S]*?)<\/div>/.exec(html)?.[1];
        };

        it('should keep asterisks inside inline code', () => {
            expect(render('Compare `count(*)` with `count(DISTINCT id) * 2`')).toBe(
                '<p>Compare <code>count(*)</code> with <code>count(DISTINCT id) * 2</code></p>',
            );
            expect(render('**Note:** `**kwargs` and `a ** b`')).toBe(
                '<p><strong>Note:</strong> <code>**kwargs</code> and <code>a ** b</code></p>',
            );
        });

        it('should render inline code delimited by several backticks', () => {
            expect(render('MySQL quotes names: `` SELECT `id` ``')).toBe(
                '<p>MySQL quotes names: <code>SELECT `id`</code></p>',
            );
        });

        it.each([
            ['backtick', '```sql', '```'],
            ['tilde', '~~~', '~~~'],
        ])('should render a %s fenced code block as preformatted text', (_, open, close) => {
            const code = [
                '# not a heading',
                '- not a list',
                '',
                'SELECT a * b * c FROM t WHERE x < 1;',
                '---',
            ].join('\n');
            expect(render(`Before:\n${open}\n${code}\n${close}\nAfter`)).toBe(
                `<p>Before:</p><pre><code>${code.replace('<', '&lt;')}</code></pre><p>After</p>`,
            );
        });

        it('should render a fenced code block with Windows line endings', () => {
            expect(render('```sql\r\nSELECT 1;\r\nSELECT 2;\r\n```\r\n')).toBe(
                '<pre><code>SELECT 1;\nSELECT 2;</code></pre>',
            );
        });

        it('should not let a stray backtick swallow the text up to a code block', () => {
            expect(render('A stray ` here, *then*\n\n```\nSELECT 1\n```')).toBe(
                '<p>A stray ` here, <em>then</em></p><pre><code>SELECT 1</code></pre>',
            );
        });

        it('should keep text that looks like an internal placeholder', () => {
            expect(render('%%TABULARISINLINE0%%, `%%TABULARISXINLINE0%%` and `x`')).toBe(
                '<p>%%TABULARISINLINE0%%, <code>%%TABULARISXINLINE0%%</code> and <code>x</code></p>',
            );
        });

        it.each([
            [
                'list item',
                '- the ` key\n- run `ls`',
                '<li>the ` key</li>\n<li>run <code>ls</code></li>',
            ],
            ['numbered item', '4. the ` key\n5. run `ls`', '4. the ` key\n5. run <code>ls</code>'],
            [
                'numbered item after a bullet',
                '- the ` key\n2. run `ls`',
                '<li>the ` key</li>\n</ul>2. run <code>ls</code>',
            ],
            ['heading', 'the ` key\n## Run `ls`', 'the ` key\n<h2>Run <code>ls</code></h2>'],
            [
                'line after a heading',
                '# The ` key\nrun `ls`',
                '<h1>The ` key</h1>\nrun <code>ls</code>',
            ],
            [
                'quote',
                'the ` key\n> run `ls`',
                'the ` key\n<blockquote>run <code>ls</code></blockquote>',
            ],
        ])('should end inline code before a %s', (_, content, expected) => {
            expect(render(content)).toContain(expected);
        });

        it('should keep inline code whose next line starts with a number', () => {
            expect(render('Use `SELECT\n2. + 3`')).toBe('<p>Use <code>SELECT 2. + 3</code></p>');
        });

        it('should render a fenced code block inside a quote', () => {
            const html = render(
                '> Note:\n> ```sql\n> SELECT a * b -- keep\n>   FROM t * 2\n> ```\n> Done',
            );
            expect(html).toContain(
                '<blockquote><pre><code>SELECT a * b -- keep\n  FROM t * 2</code></pre></blockquote>',
            );
            expect(html).toContain('<blockquote>Done</blockquote>');
        });

        it('should end a fenced code block where its quote ends', () => {
            const html = render('> ```\n> SELECT 1\nAfter *the* quote');
            expect(html).toContain('<blockquote><pre><code>SELECT 1</code></pre></blockquote>');
            expect(html).toContain('After <em>the</em> quote');
        });

        it('should resolve a scalar reference with a backtick-quoted column', () => {
            const sqlCell: NotebookCell = {
                id: '1',
                type: 'sql',
                content: 'SELECT 42 AS total',
                result: {columns: ['total'], rows: [[42]], affected_rows: 0},
            };
            const reference = '{{value:cell_1.`total`}}';
            const html = exportNotebookToHtml('Test', [
                sqlCell,
                {
                    id: '2',
                    type: 'markdown',
                    content: `Total ${reference}, written \`\`${reference}\`\``,
                },
            ]);
            expect(html).toContain(`Total 42, written <code>${reference}</code>`);
        });

        it('should export many unmatched backticks quickly', () => {
            const content = Array.from({length: 1600}, (_, i) => '`'.repeat(i + 1)).join('x ');
            const start = performance.now();
            expect(render(content)).toBe(`<p>${content}</p>`);
            expect(performance.now() - start).toBeLessThan(1000);
        });
    });

    describe('chart cells', () => {
        const chartResult = {
            columns: ['hour', 'value', 'lower_limit', 'upper_limit'],
            rows: [
                ['00:00', 10, 8, 12],
                ['01:00', 14, 11, 17],
                ['02:00', 7, 5, 9],
            ],
            affected_rows: 0,
        };
        const chartConfig = {
            type: 'line' as const,
            labelColumn: 'hour',
            valueColumns: ['value', 'lower_limit', 'upper_limit'],
        };

        function exportBarWithValueColumn(alias: string): string {
            return exportNotebookToHtml('Test', [
                makeCell({
                    chartConfig: {type: 'bar', labelColumn: 'region', valueColumns: [alias]},
                    result: {
                        columns: ['region', alias],
                        rows: [['West', 7]],
                        affected_rows: 0,
                    },
                }),
            ]);
        }

        it('should keep the category label when a value column is also named label', () => {
            const html = exportNotebookToHtml('Test', [
                makeCell({
                    chartConfig: {type: 'bar', labelColumn: 'region', valueColumns: ['label']},
                    result: {
                        columns: ['region', 'label'],
                        rows: [['West', 7]],
                        affected_rows: 0,
                    },
                }),
            ]);

            expect(html).toContain('>West</text>');
            expect(html).toContain('height="250"');
            expect(html).toContain('<rect');
            expect(html).toContain('<td>West</td>');
            expect(html).toContain('<td>7</td>');
            expect(html.indexOf('<svg')).toBeLessThan(html.indexOf('<table class="result-table">'));
        });

        it('should keep the category label when a value column is also named __chartCategory', () => {
            const html = exportNotebookToHtml('Test', [
                makeCell({
                    chartConfig: {
                        type: 'bar',
                        labelColumn: 'region',
                        valueColumns: ['__chartCategory'],
                    },
                    result: {
                        columns: ['region', '__chartCategory'],
                        rows: [['West', 7]],
                        affected_rows: 0,
                    },
                }),
            ]);

            expect(html).toContain('>West</text>');
            expect(html).toContain('height="250"');
            expect(html).toContain('<rect');
            expect(html).toContain('<td>West</td>');
            expect(html).toContain('<td>7</td>');
            expect(html.indexOf('<svg')).toBeLessThan(html.indexOf('<table class="result-table">'));
        });

        it('should keep the category label and bar when a value column is named __proto__', () => {
            const html = exportBarWithValueColumn('__proto__');

            expect(html).toContain('>West</text>');
            expect(html).toContain('height="250"');
            expect(html).toContain('<rect');
            expect(html).toContain('<td>West</td>');
            expect(html).toContain('<td>7</td>');
            expect(html.indexOf('<svg')).toBeLessThan(html.indexOf('<table class="result-table">'));
        });

        it.each([
            ...Object.getOwnPropertyNames(Object.prototype).filter(
                (alias) => alias !== '__proto__',
            ),
            'prototype',
            'category',
            'values',
        ])('should keep the category label and bar for a value column named %s', (alias) => {
            const html = exportBarWithValueColumn(alias);

            expect(html).toContain('>West</text>');
            expect(html).toContain('<rect');
            expect(html).toContain('<td>7</td>');
        });

        it('should render a line chart above the result table with the same visibility logic as the report view', () => {
            const html = exportNotebookToHtml('Test', [
                makeCell({chartConfig, result: chartResult}),
            ]);
            expect(html).toContain('class="cell-chart"');
            expect(html).toContain(
                'aria-label="Line chart: hour by value, lower_limit, upper_limit"',
            );
            expect(html).toContain('<polyline');
            expect(html).toContain('<circle');
            expect(html).toContain('>lower_limit</text>');
            expect(html.indexOf('<svg')).toBeLessThan(html.indexOf('<table class="result-table">'));
            expect(html).toContain('<td>10</td>');
        });

        it('should render bar charts', () => {
            const html = exportNotebookToHtml('Test', [
                makeCell({chartConfig: {...chartConfig, type: 'bar'}, result: chartResult}),
            ]);
            expect(html).toContain(
                'aria-label="Bar chart: hour by value, lower_limit, upper_limit"',
            );
            expect(html).toContain('<rect');
        });

        it('should render pie charts with a legend', () => {
            const html = exportNotebookToHtml('Test', [
                makeCell({
                    chartConfig: {
                        type: 'pie',
                        labelColumn: 'hour',
                        valueColumns: ['value'],
                    },
                    result: chartResult,
                }),
            ]);
            expect(html).toContain('aria-label="Pie chart: hour by value"');
            expect(html).toContain('<path');
            expect(html).toContain('>00:00 · 32%</text>');
        });

        it('should not render a chart when isChartVisible is false', () => {
            const html = exportNotebookToHtml('Test', [
                makeCell({chartConfig, result: chartResult, isChartVisible: false}),
            ]);
            expect(html).not.toContain('<svg');
            expect(html).toContain('<table class="result-table">');
        });

        it('should not render a chart without a result or with an unrenderable result', () => {
            const withoutResult = exportNotebookToHtml('Test', [makeCell({chartConfig})]);
            const singleColumn = exportNotebookToHtml('Test', [
                makeCell({
                    chartConfig,
                    result: {columns: ['hour'], rows: [['00:00']], affected_rows: 0},
                }),
            ]);
            expect(withoutResult).not.toContain('<svg');
            expect(singleColumn).not.toContain('<svg');
        });

        it('should not render a chart with an unknown type kept by import sanitization', () => {
            const cell = makeCell({
                chartConfig: {
                    type: 'treemap',
                    labelColumn: 'region',
                    valueColumns: ['total'],
                } as NotebookCell['chartConfig'],
                result: {columns: ['region', 'total'], rows: [['West', 7]], affected_rows: 0},
            });

            const html = exportNotebookToHtml('Test', [cell]);

            expect(html).not.toContain('<svg');
            expect(html).toContain('<table class="result-table">');
            expect(html).toContain('<td>West</td>');
        });

        it('should export the result table of an imported cell whose chart config has no value columns', () => {
            // The importer accepts a chart config with a label column but no
            // value columns; exporting such a cell used to throw and abort the
            // whole notebook export.
            const file = JSON.stringify({
                version: 2,
                title: 'Imported',
                createdAt: '2026-01-01T00:00:00.000Z',
                cells: [
                    {
                        type: 'sql',
                        content: 'SELECT region, total FROM sales',
                        chartConfig: {type: 'bar', labelColumn: 'region'},
                    },
                ],
            });
            const cell = deserializeNotebook(file).cells[0];
            cell.result = {columns: ['region', 'total'], rows: [['West', 7]], affected_rows: 0};

            const html = exportNotebookToHtml('Imported', [cell]);

            expect(html).not.toContain('<svg');
            expect(html).toContain('<table class="result-table">');
            expect(html).toContain('<th>region</th>');
            expect(html).toContain('<td>West</td>');
            expect(html).toContain('<td>7</td>');
        });

        it('should export a chart when a selected value cannot be coerced', () => {
            const html = exportNotebookToHtml('Test', [
                makeCell({
                    chartConfig: {type: 'bar', labelColumn: 'region', valueColumns: ['value']},
                    result: {
                        columns: ['region', 'value'],
                        rows: [
                            ['West', {toString: 1}],
                            ['East', 5],
                        ],
                        affected_rows: 0,
                    },
                }),
            ]);

            expect(html).toContain('<svg');
            expect(html).toContain('<rect');
            expect(html).toContain('>West</text>');
            expect(html).toContain('<td>{&quot;toString&quot;:1}</td>');
            expect(html).toContain('<td>5</td>');
        });

        it('should escape chart labels and keep the file self-contained', () => {
            const html = exportNotebookToHtml('Test', [
                makeCell({
                    chartConfig: {...chartConfig, valueColumns: ['value']},
                    result: {
                        columns: ['hour', 'value', 'lower_limit', 'upper_limit'],
                        rows: [['<script>alert(1)</script>', 3, 1, 5]],
                        affected_rows: 0,
                    },
                }),
            ]);
            expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
            expect(html).not.toContain('alert(1)</script>');
            expect(html).not.toMatch(/<(script|img|iframe)\b/i);
            expect(html).not.toMatch(/\b(?:src|href)=/i);
        });
    });
});
