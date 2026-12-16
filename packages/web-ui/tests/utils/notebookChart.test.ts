import {describe, it, expect} from 'vitest';
import {
    canRenderChart,
    getNumericColumns,
    getLabelColumns,
    buildDefaultChartConfig,
    isKnownChartType,
    sanitizeChartConfig,
    transformResultToChartData,
} from '@/utils/notebookChart';
import type {QueryResult} from '@/types/editor';
import type {CellChartConfig} from '@/types/notebook';

function makeResult(overrides: Partial<QueryResult> = {}): QueryResult {
    return {
        columns: ['name', 'sales', 'profit'],
        rows: [
            ['Alice', 100, 40],
            ['Bob', 200, 80],
            ['Carol', 150, 60],
        ],
        affected_rows: 0,
        ...overrides,
    };
}

describe('notebookChart', () => {
    describe('canRenderChart', () => {
        it('should return true for result with >= 2 columns and rows', () => {
            expect(canRenderChart(makeResult())).toBe(true);
        });

        it('should return false for single column', () => {
            expect(canRenderChart(makeResult({columns: ['a'], rows: [[1]]}))).toBe(false);
        });

        it('should return false for empty rows', () => {
            expect(canRenderChart(makeResult({columns: ['a', 'b'], rows: []}))).toBe(false);
        });
    });

    describe('getNumericColumns', () => {
        it('should return columns that have numeric values', () => {
            const cols = getNumericColumns(makeResult());
            expect(cols).toContain('sales');
            expect(cols).toContain('profit');
            expect(cols).not.toContain('name');
        });

        it('should return empty for no rows', () => {
            expect(getNumericColumns(makeResult({rows: []}))).toEqual([]);
        });

        it('should include columns whose values are all numeric strings', () => {
            const cols = getNumericColumns(
                makeResult({
                    columns: ['region', 'total', 'code'],
                    rows: [
                        ['North', '1500.00', 'A1'],
                        ['South', '-3.5', '42'],
                    ],
                }),
            );
            expect(cols).toEqual(['total']);
        });

        it('should return empty when no numeric columns exist', () => {
            expect(
                getNumericColumns(makeResult({columns: ['a', 'b'], rows: [['x', 'y']]})),
            ).toEqual([]);
        });
    });

    describe('getLabelColumns', () => {
        it('should return columns that have string values', () => {
            const cols = getLabelColumns(makeResult());
            expect(cols).toContain('name');
            expect(cols).not.toContain('sales');
        });

        it('should return empty for no rows', () => {
            expect(getLabelColumns(makeResult({rows: []}))).toEqual([]);
        });
    });

    describe('buildDefaultChartConfig', () => {
        it('should build config with first label and first numeric column', () => {
            const config = buildDefaultChartConfig(makeResult());
            expect(config).not.toBeNull();
            expect(config!.type).toBe('bar');
            expect(config!.labelColumn).toBe('name');
            expect(config!.valueColumns).toEqual(['sales']);
        });

        it('should return null if no label columns', () => {
            const config = buildDefaultChartConfig(
                makeResult({columns: ['a', 'b'], rows: [[1, 2]]}),
            );
            expect(config).toBeNull();
        });

        it('should use a column of numeric strings (DECIMAL) as the value', () => {
            const config = buildDefaultChartConfig(
                makeResult({
                    columns: ['region', 'total'],
                    rows: [
                        ['North', '1500.00'],
                        ['South', '980.50'],
                        ['East', null],
                    ],
                }),
            );
            expect(config).toEqual({type: 'bar', labelColumn: 'region', valueColumns: ['total']});
        });

        it('should keep a text column of digits as the label when nothing else is', () => {
            const config = buildDefaultChartConfig(
                makeResult({
                    columns: ['zip', 'customers'],
                    rows: [
                        ['10115', 12],
                        ['80331', 7],
                    ],
                }),
            );
            expect(config).toEqual({type: 'bar', labelColumn: 'zip', valueColumns: ['customers']});
        });

        it('should return null if no numeric columns', () => {
            const config = buildDefaultChartConfig(
                makeResult({columns: ['a', 'b'], rows: [['x', 'y']]}),
            );
            expect(config).toBeNull();
        });
    });

    describe('sanitizeChartConfig', () => {
        it('should keep a complete config as found', () => {
            const config = {type: 'bar', labelColumn: 'a', valueColumns: ['b']};
            expect(sanitizeChartConfig(config)).toEqual(config);
        });

        it('should keep an unknown chart type written by a later build', () => {
            const config = {type: 'treemap', labelColumn: 'a', valueColumns: ['b']};
            expect(sanitizeChartConfig(config)).toEqual(config);
        });

        it('should keep empty column names, which SQL aliases allow', () => {
            const config = {type: 'bar', labelColumn: '', valueColumns: ['']};
            expect(sanitizeChartConfig(config)).toEqual(config);
        });

        it.each([
            ['missing type', {labelColumn: 'a', valueColumns: ['b']}],
            ['empty type', {type: '', labelColumn: 'a', valueColumns: ['b']}],
            ['missing label column', {type: 'bar', valueColumns: ['b']}],
            ['non-string label column', {type: 'bar', labelColumn: 1, valueColumns: ['b']}],
            ['missing value columns', {type: 'bar', labelColumn: 'a'}],
            ['empty value columns', {type: 'bar', labelColumn: 'a', valueColumns: []}],
            ['non-string value columns', {type: 'bar', labelColumn: 'a', valueColumns: [1]}],
            ['not an object', 'bar'],
            ['null', null],
        ])('should drop a config with a %s', (_name, raw) => {
            expect(sanitizeChartConfig(raw)).toBeNull();
        });
    });

    describe('isKnownChartType', () => {
        it('should accept the built-in chart types', () => {
            expect(isKnownChartType('bar')).toBe(true);
            expect(isKnownChartType('line')).toBe(true);
            expect(isKnownChartType('pie')).toBe(true);
        });

        it('should reject unknown types', () => {
            expect(isKnownChartType('treemap')).toBe(false);
            expect(isKnownChartType('')).toBe(false);
        });
    });

    describe('transformResultToChartData', () => {
        it('should transform rows into chart data points', () => {
            const config: CellChartConfig = {
                type: 'bar',
                labelColumn: 'name',
                valueColumns: ['sales'],
            };
            const data = transformResultToChartData(makeResult(), config);
            expect(data).toHaveLength(3);
            expect(data[0]).toEqual({category: 'Alice', series: {sales: 100}});
            expect(data[1]).toEqual({category: 'Bob', series: {sales: 200}});
        });

        it('should handle multiple value columns', () => {
            const config: CellChartConfig = {
                type: 'bar',
                labelColumn: 'name',
                valueColumns: ['sales', 'profit'],
            };
            const data = transformResultToChartData(makeResult(), config);
            expect(data[0]).toEqual({category: 'Alice', series: {sales: 100, profit: 40}});
        });

        it('should return empty array for invalid label column', () => {
            const config: CellChartConfig = {
                type: 'bar',
                labelColumn: 'nonexistent',
                valueColumns: ['sales'],
            };
            expect(transformResultToChartData(makeResult(), config)).toEqual([]);
        });

        it('should skip invalid value columns', () => {
            const config: CellChartConfig = {
                type: 'bar',
                labelColumn: 'name',
                valueColumns: ['nonexistent'],
            };
            expect(transformResultToChartData(makeResult(), config)).toEqual([]);
        });

        it('should return empty array when the config has no value columns', () => {
            // A config imported from an older file may lack `valueColumns`
            // entirely; it must render nothing instead of throwing.
            const config = {type: 'bar', labelColumn: 'name'} as unknown as CellChartConfig;
            expect(transformResultToChartData(makeResult(), config)).toEqual([]);
        });

        it('should coerce non-numeric values to 0', () => {
            const result = makeResult({
                columns: ['name', 'value'],
                rows: [['Alice', 'not_a_number']],
            });
            const config: CellChartConfig = {
                type: 'bar',
                labelColumn: 'name',
                valueColumns: ['value'],
            };
            const data = transformResultToChartData(result, config);
            expect(data[0].series.value).toBe(0);
        });

        it('should not throw when a selected value cannot be coerced', () => {
            const result = makeResult({
                columns: ['region', 'value'],
                rows: [
                    ['West', {toString: 1}],
                    ['East', 5],
                ],
            });
            const config: CellChartConfig = {
                type: 'bar',
                labelColumn: 'region',
                valueColumns: ['value'],
            };
            const data = transformResultToChartData(result, config);
            expect(data[0].series.value).toBe(0);
            expect(data[1].series.value).toBe(5);
        });

        it('should not throw when a category label cannot be coerced', () => {
            const result = makeResult({
                columns: ['region', 'value'],
                rows: [[{toString: 1}, 7]],
            });
            const config: CellChartConfig = {
                type: 'bar',
                labelColumn: 'region',
                valueColumns: ['value'],
            };
            expect(transformResultToChartData(result, config)[0].category).toBe('');
        });

        it('should keep the category label when a value column is also named label', () => {
            const result = makeResult({
                columns: ['region', 'label'],
                rows: [['West', 7]],
            });
            const config: CellChartConfig = {
                type: 'bar',
                labelColumn: 'region',
                valueColumns: ['label'],
            };
            const data = transformResultToChartData(result, config);
            expect(data[0]).toEqual({category: 'West', series: {label: 7}});
        });

        it('should keep the category label when a value column is also named __chartCategory', () => {
            const result = makeResult({
                columns: ['region', '__chartCategory'],
                rows: [['West', 7]],
            });
            const config: CellChartConfig = {
                type: 'bar',
                labelColumn: 'region',
                valueColumns: ['__chartCategory'],
            };
            const data = transformResultToChartData(result, config);
            expect(data[0]).toEqual({category: 'West', series: {__chartCategory: 7}});
        });

        it('should keep the category label and value when a value column is named __proto__', () => {
            const result = makeResult({
                columns: ['region', '__proto__'],
                rows: [['West', 7]],
            });
            const config: CellChartConfig = {
                type: 'bar',
                labelColumn: 'region',
                valueColumns: ['__proto__'],
            };
            const data = transformResultToChartData(result, config);
            expect(data[0].category).toBe('West');
            expect(data[0].series['__proto__']).toBe(7);
            expect(Object.keys(data[0].series)).toEqual(['__proto__']);
        });

        it.each([
            ...Object.getOwnPropertyNames(Object.prototype),
            'prototype',
            'category',
            'series',
            'values',
        ])('should keep a series value for a column named %s', (alias) => {
            const result = makeResult({
                columns: ['region', alias],
                rows: [['West', 7]],
            });
            const config: CellChartConfig = {
                type: 'bar',
                labelColumn: 'region',
                valueColumns: [alias],
            };
            const data = transformResultToChartData(result, config);
            expect(data[0].category).toBe('West');
            expect(data[0].series[alias]).toBe(7);
            expect(Object.keys(data[0].series)).toEqual([alias]);
        });

        it('should handle null label values', () => {
            const result = makeResult({
                columns: ['name', 'value'],
                rows: [[null, 10]],
            });
            const config: CellChartConfig = {
                type: 'bar',
                labelColumn: 'name',
                valueColumns: ['value'],
            };
            const data = transformResultToChartData(result, config);
            expect(data[0].category).toBe('');
        });
    });
});
