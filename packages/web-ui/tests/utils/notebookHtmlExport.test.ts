import {describe, it, expect} from 'vitest';
import {exportNotebookToHtml} from '@/utils/notebookHtmlExport';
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
