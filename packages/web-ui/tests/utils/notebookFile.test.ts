import {describe, it, expect} from 'vitest';
import {serializeNotebook, deserializeNotebook, validateNotebookFile} from '@/utils/notebookFile';
import {buildDefaultChartConfig} from '@/utils/notebookChart';
import type {NotebookCell, NotebookParam} from '@/types/notebook';

function makeCells(): NotebookCell[] {
    return [
        {
            id: 'cell-1',
            type: 'sql',
            content: 'SELECT * FROM users',
            result: {columns: ['id'], rows: [[1]], affected_rows: 0},
            error: undefined,
            executionTime: 123,
            isLoading: false,
        },
        {
            id: 'cell-2',
            type: 'markdown',
            content: '# Report',
            result: null,
            error: undefined,
            executionTime: null,
            isLoading: false,
            isPreview: true,
        },
    ];
}

describe('notebookFile utils', () => {
    it('only restores cell identity for local saves and repairs duplicate or missing IDs', () => {
        const saved = serializeNotebook(
            'Saved',
            [
                {id: 'write', type: 'sql', content: 'SELECT 1'},
                {id: 'write', type: 'sql', content: 'SELECT 2'},
            ],
            undefined,
            undefined,
            'conn',
            {preserveCellIds: true},
        );
        const legacy = {type: 'sql' as const, content: 'SELECT 3'};
        const json = JSON.stringify({...saved, cells: [...saved.cells, legacy]});
        const restored = deserializeNotebook(json, {preserveCellIds: true});
        expect(restored.cells[0].id).toBe('write');
        expect(new Set(restored.cells.map(({id}) => id)).size).toBe(3);
        expect(restored.cells.map(({content}) => content)).toEqual([
            'SELECT 1',
            'SELECT 2',
            'SELECT 3',
        ]);
        expect(deserializeNotebook(json).cells.map(({id}) => id)).not.toContain('write');
        expect(
            serializeNotebook('Export', restored.cells).cells.every(({id}) => id === undefined),
        ).toBe(true);
    });

    describe('serializeNotebook', () => {
        it('should produce correct structure', () => {
            const result = serializeNotebook('My Notebook', makeCells());
            expect(result.version).toBe(2);
            expect(result.title).toBe('My Notebook');
            expect(result.createdAt).toBeTruthy();
            expect(result.cells).toHaveLength(2);
        });

        it('should strip runtime data from cells', () => {
            const result = serializeNotebook('Test', makeCells());
            const cell = result.cells[0];
            expect(cell).toEqual({type: 'sql', content: 'SELECT * FROM users'});
            expect(cell).not.toHaveProperty('id');
            expect(cell).not.toHaveProperty('result');
            expect(cell).not.toHaveProperty('error');
            expect(cell).not.toHaveProperty('executionTime');
            expect(cell).not.toHaveProperty('isLoading');
        });

        it('should handle empty cells array', () => {
            const result = serializeNotebook('Empty', []);
            expect(result.cells).toHaveLength(0);
        });

        it('should include stopOnError when true', () => {
            const result = serializeNotebook('Test', makeCells(), [], true);
            expect(result.stopOnError).toBe(true);
        });

        it('should omit stopOnError when false or undefined', () => {
            const result = serializeNotebook('Test', makeCells(), [], false);
            expect(result.stopOnError).toBeUndefined();

            const result2 = serializeNotebook('Test', makeCells());
            expect(result2.stopOnError).toBeUndefined();
        });

        it('should include isCollapsed when true', () => {
            const cells = makeCells();
            cells[0].isCollapsed = true;
            const result = serializeNotebook('Test', cells);
            expect(result.cells[0].isCollapsed).toBe(true);
            expect(result.cells[1].isCollapsed).toBeUndefined();
        });

        it('should include per-section collapse state when set', () => {
            const cells = makeCells();
            cells[0].isQueryCollapsed = true;
            cells[0].isResultCollapsed = true;
            cells[0].isChartVisible = false;
            const result = serializeNotebook('Test', cells);
            expect(result.cells[0].isQueryCollapsed).toBe(true);
            expect(result.cells[0].isResultCollapsed).toBe(true);
            expect(result.cells[0].isChartVisible).toBe(false);
        });

        it('should omit per-section collapse state when unset', () => {
            const result = serializeNotebook('Test', makeCells());
            expect(result.cells[0]).not.toHaveProperty('isQueryCollapsed');
            expect(result.cells[0]).not.toHaveProperty('isResultCollapsed');
            expect(result.cells[0]).not.toHaveProperty('isChartVisible');
        });

        it('should include cell name when set', () => {
            const cells = makeCells();
            cells[0].name = 'User Query';
            const result = serializeNotebook('Test', cells);
            expect(result.cells[0].name).toBe('User Query');
        });

        it('should include connectionId when provided', () => {
            const result = serializeNotebook('Test', makeCells(), undefined, undefined, 'conn_42');
            expect(result.connectionId).toBe('conn_42');
        });

        it('should omit connectionId when not provided', () => {
            const result = serializeNotebook('Test', makeCells());
            expect(result.connectionId).toBeUndefined();
        });
    });

    describe('validateNotebookFile', () => {
        it('should return true for valid notebook file', () => {
            const data = {
                version: 1,
                title: 'Test',
                createdAt: '2026-01-01',
                cells: [
                    {type: 'sql', content: 'SELECT 1'},
                    {type: 'markdown', content: '# Title'},
                ],
            };
            expect(validateNotebookFile(data)).toBe(true);
        });

        it('should return true for version 2 with new fields', () => {
            const data = {
                version: 2,
                title: 'Test',
                createdAt: '2026-01-01',
                cells: [{type: 'sql', content: 'SELECT 1', isCollapsed: true}],
                stopOnError: true,
            };
            expect(validateNotebookFile(data)).toBe(true);
        });

        it('should return false for null', () => {
            expect(validateNotebookFile(null)).toBe(false);
        });

        it('should return false for non-object', () => {
            expect(validateNotebookFile('string')).toBe(false);
            expect(validateNotebookFile(42)).toBe(false);
        });

        it('should return false for missing version', () => {
            expect(validateNotebookFile({title: 'T', cells: []})).toBe(false);
        });

        it('should return false for missing title', () => {
            expect(validateNotebookFile({version: 1, cells: []})).toBe(false);
        });

        it('should return false for missing cells', () => {
            expect(validateNotebookFile({version: 1, title: 'T'})).toBe(false);
        });

        it('should return false for invalid cell type', () => {
            const data = {
                version: 1,
                title: 'T',
                createdAt: '',
                cells: [{type: 'invalid', content: ''}],
            };
            expect(validateNotebookFile(data)).toBe(false);
        });

        it('should return false for cell without content', () => {
            const data = {
                version: 1,
                title: 'T',
                createdAt: '',
                cells: [{type: 'sql'}],
            };
            expect(validateNotebookFile(data)).toBe(false);
        });
    });

    describe('deserializeNotebook', () => {
        it('should parse valid JSON and generate cell IDs', () => {
            const json = JSON.stringify({
                version: 1,
                title: 'My Notebook',
                createdAt: '2026-01-01',
                cells: [
                    {type: 'sql', content: 'SELECT 1'},
                    {type: 'markdown', content: '# Title'},
                ],
            });

            const result = deserializeNotebook(json);
            expect(result.title).toBe('My Notebook');
            expect(result.cells).toHaveLength(2);
            expect(result.cells[0].id).toMatch(/^cell_/);
            expect(result.cells[0].type).toBe('sql');
            expect(result.cells[0].content).toBe('SELECT 1');
            expect(result.cells[0].result).toBeNull();
            expect(result.cells[0].isLoading).toBe(false);
        });

        it('should set isPreview to true for markdown cells', () => {
            const json = JSON.stringify({
                version: 1,
                title: 'T',
                createdAt: '',
                cells: [{type: 'markdown', content: '# Hi'}],
            });
            const result = deserializeNotebook(json);
            expect(result.cells[0].isPreview).toBe(true);
        });

        it('should set isPreview to undefined for SQL cells', () => {
            const json = JSON.stringify({
                version: 1,
                title: 'T',
                createdAt: '',
                cells: [{type: 'sql', content: 'SELECT 1'}],
            });
            const result = deserializeNotebook(json);
            expect(result.cells[0].isPreview).toBeUndefined();
        });

        it('should throw on invalid JSON', () => {
            expect(() => deserializeNotebook('not json')).toThrow('Invalid JSON');
        });

        it('should throw on invalid notebook structure', () => {
            expect(() => deserializeNotebook('{}')).toThrow('Invalid notebook file format');
        });

        it('should throw on missing version', () => {
            const json = JSON.stringify({title: 'T', cells: []});
            expect(() => deserializeNotebook(json)).toThrow('Invalid notebook file format');
        });

        it('should deserialize stopOnError from version 2', () => {
            const json = JSON.stringify({
                version: 2,
                title: 'T',
                createdAt: '',
                cells: [{type: 'sql', content: 'SELECT 1'}],
                stopOnError: true,
            });
            const result = deserializeNotebook(json);
            expect(result.stopOnError).toBe(true);
        });

        it('should deserialize well-formed params', () => {
            const json = JSON.stringify({
                version: 2,
                title: 'T',
                createdAt: '',
                cells: [{type: 'sql', content: 'SELECT @p'}],
                params: [{name: 'p', value: "'x'"}],
            });
            const result = deserializeNotebook(json);
            expect(result.params).toEqual([{name: 'p', value: "'x'"}]);
        });

        it('should drop malformed params from untrusted files', () => {
            const json = JSON.stringify({
                version: 2,
                title: 'T',
                createdAt: '',
                cells: [{type: 'sql', content: 'SELECT 1'}],
                params: [
                    {name: 'ok', value: '1'},
                    {name: 'bad name!', value: '2'},
                    {name: 'no_value'},
                    {name: 42, value: '3'},
                    {name: 'object_value', value: {nested: true}},
                    'not-an-object',
                ],
            });
            const result = deserializeNotebook(json);
            expect(result.params).toEqual([{name: 'ok', value: '1'}]);
        });

        it('should return undefined params when none survive sanitization', () => {
            const json = JSON.stringify({
                version: 2,
                title: 'T',
                createdAt: '',
                cells: [{type: 'sql', content: 'SELECT 1'}],
                params: [{name: 'bad name!', value: '1'}],
            });
            const result = deserializeNotebook(json);
            expect(result.params).toBeUndefined();
        });

        it('should deserialize isCollapsed per cell', () => {
            const json = JSON.stringify({
                version: 2,
                title: 'T',
                createdAt: '',
                cells: [
                    {type: 'sql', content: 'SELECT 1', isCollapsed: true},
                    {type: 'sql', content: 'SELECT 2'},
                ],
            });
            const result = deserializeNotebook(json);
            expect(result.cells[0].isCollapsed).toBe(true);
            expect(result.cells[1].isCollapsed).toBeUndefined();
        });

        it('should deserialize per-section collapse state', () => {
            const json = JSON.stringify({
                version: 2,
                title: 'T',
                createdAt: '',
                cells: [
                    {
                        type: 'sql',
                        content: 'SELECT 1',
                        isQueryCollapsed: true,
                        isResultCollapsed: true,
                        isChartVisible: false,
                    },
                    {type: 'sql', content: 'SELECT 2'},
                ],
            });
            const result = deserializeNotebook(json);
            expect(result.cells[0].isQueryCollapsed).toBe(true);
            expect(result.cells[0].isResultCollapsed).toBe(true);
            expect(result.cells[0].isChartVisible).toBe(false);
            expect(result.cells[1].isQueryCollapsed).toBeUndefined();
            expect(result.cells[1].isResultCollapsed).toBeUndefined();
            expect(result.cells[1].isChartVisible).toBeUndefined();
        });

        it('should handle version 1 without new fields (backward compat)', () => {
            const json = JSON.stringify({
                version: 1,
                title: 'Old Notebook',
                createdAt: '2025-01-01',
                cells: [{type: 'sql', content: 'SELECT 1'}],
            });
            const result = deserializeNotebook(json);
            expect(result.stopOnError).toBeUndefined();
            expect(result.cells[0].isCollapsed).toBeUndefined();
        });
    });

    describe('params serialization', () => {
        it('should include params when provided', () => {
            const params = [{name: 'start', value: "'2026-01-01'"}];
            const result = serializeNotebook('Test', makeCells(), params);
            expect(result.params).toEqual(params);
        });

        it('should omit params when empty', () => {
            const result = serializeNotebook('Test', makeCells(), []);
            expect(result.params).toBeUndefined();
        });

        it('should include cell schema when set', () => {
            const cells = makeCells();
            cells[0].schema = 'my_database';
            const result = serializeNotebook('Test', cells);
            expect(result.cells[0].schema).toBe('my_database');
        });
    });

    describe('round-trip', () => {
        it.each([true, false, undefined])(
            'should preserve isQueryPlanVisible=%s without persisting runtime data',
            (isQueryPlanVisible) => {
                const cells = makeCells();
                cells[0].isQueryPlanVisible = isQueryPlanVisible;
                cells[0].error = 'previous query failed';
                cells[0].isLoading = true;
                cells[0].history = [
                    {
                        query: 'SELECT 1',
                        result: {columns: ['id'], rows: [[1]], affected_rows: 0},
                        executionTime: 12,
                        timestamp: 1,
                    },
                ];

                const serialized = serializeNotebook('Query plan', cells);
                expect(serialized.cells[0]).toEqual({
                    type: 'sql',
                    content: 'SELECT * FROM users',
                    ...(isQueryPlanVisible === undefined ? {} : {isQueryPlanVisible}),
                });
                if (isQueryPlanVisible === undefined) {
                    expect(serialized.cells[0]).not.toHaveProperty('isQueryPlanVisible');
                }
                const restored = deserializeNotebook(JSON.stringify(serialized));
                expect(restored.cells[0].isQueryPlanVisible).toBe(isQueryPlanVisible);
                expect(restored.cells[0].result).toBeNull();
                expect(restored.cells[0].error).toBeUndefined();
                expect(restored.cells[0].executionTime).toBeNull();
                expect(restored.cells[0].isLoading).toBe(false);
                expect(restored.cells[0].history).toBeUndefined();
                expect(serializeNotebook(restored.title, restored.cells).cells).toEqual(
                    serialized.cells,
                );
            },
        );

        it('should keep query plans unset when importing and re-exporting version 1', () => {
            const restored = deserializeNotebook(
                JSON.stringify({
                    version: 1,
                    title: 'Legacy notebook',
                    createdAt: '2025-01-01',
                    cells: [{type: 'sql', content: 'SELECT 1'}],
                }),
            );

            expect(restored.cells[0].isQueryPlanVisible).toBeUndefined();
            const serialized = serializeNotebook(restored.title, restored.cells);
            expect(serialized.version).toBe(2);
            expect(serialized.cells[0]).not.toHaveProperty('isQueryPlanVisible');
            expect(
                deserializeNotebook(JSON.stringify(serialized)).cells[0].isQueryPlanVisible,
            ).toBeUndefined();
        });

        it('should preserve content through serialize → deserialize', () => {
            const cells = makeCells();
            const serialized = serializeNotebook('Round Trip', cells);
            const json = JSON.stringify(serialized);
            const {title, cells: restoredCells} = deserializeNotebook(json);

            expect(title).toBe('Round Trip');
            expect(restoredCells).toHaveLength(2);
            expect(restoredCells[0].type).toBe('sql');
            expect(restoredCells[0].content).toBe('SELECT * FROM users');
            expect(restoredCells[1].type).toBe('markdown');
            expect(restoredCells[1].content).toBe('# Report');
        });

        it('should preserve params and schema through round-trip', () => {
            const cells = makeCells();
            cells[0].schema = 'production_db';
            const params = [{name: 'limit', value: '50'}];
            const serialized = serializeNotebook('Full', cells, params);
            const json = JSON.stringify(serialized);
            const result = deserializeNotebook(json);

            expect(result.params).toEqual(params);
            expect(result.cells[0].schema).toBe('production_db');
        });

        it('should persist includeInReport when false and default existing cells to included', () => {
            const cells = makeCells();
            cells[0].includeInReport = false;
            cells[1].includeInReport = true;

            const serialized = serializeNotebook('Report', cells);
            expect(serialized.cells[0].includeInReport).toBe(false);
            expect(serialized.cells[1]).not.toHaveProperty('includeInReport');

            const restored = deserializeNotebook(JSON.stringify(serialized));
            expect(restored.cells[0].includeInReport).toBe(false);
            expect(restored.cells[1].includeInReport).toBeUndefined();

            // Legacy cells without includeInReport default to included
            const legacy = deserializeNotebook(
                JSON.stringify({
                    version: 1,
                    title: 'Legacy',
                    createdAt: '2025-01-01',
                    cells: [{type: 'sql', content: 'SELECT 1'}],
                }),
            );
            expect(legacy.cells[0].includeInReport).toBeUndefined();
        });

        it('should handle notebook without params', () => {
            const serialized = serializeNotebook('Bare', makeCells());
            const json = JSON.stringify(serialized);
            const result = deserializeNotebook(json);

            expect(result.params).toBeUndefined();
        });

        it('should preserve stopOnError and isCollapsed through round-trip', () => {
            const cells = makeCells();
            cells[0].isCollapsed = true;
            const serialized = serializeNotebook('Full', cells, [], true);
            const json = JSON.stringify(serialized);
            const result = deserializeNotebook(json);

            expect(result.stopOnError).toBe(true);
            expect(result.cells[0].isCollapsed).toBe(true);
            expect(result.cells[1].isCollapsed).toBeUndefined();
        });

        it('should preserve per-section collapse state through round-trip', () => {
            const cells = makeCells();
            cells[0].isQueryCollapsed = true;
            cells[0].isResultCollapsed = true;
            cells[0].isChartVisible = false;
            const serialized = serializeNotebook('Full', cells);
            const json = JSON.stringify(serialized);
            const result = deserializeNotebook(json);

            expect(result.cells[0].isQueryCollapsed).toBe(true);
            expect(result.cells[0].isResultCollapsed).toBe(true);
            expect(result.cells[0].isChartVisible).toBe(false);
            expect(result.cells[1].isQueryCollapsed).toBeUndefined();
            expect(result.cells[1].isResultCollapsed).toBeUndefined();
            expect(result.cells[1].isChartVisible).toBeUndefined();
        });
    });

    describe('KPI configuration', () => {
        it('round-trips the KPI configuration and visibility', () => {
            const cells = makeCells();
            cells[0].kpiConfig = {
                column: 'active_users',
                label: 'Active users',
                decimals: 2,
                prefix: '$',
                suffix: ' USD',
            };
            cells[0].isKpiVisible = false;

            const serialized = serializeNotebook('KPI', cells);
            expect(serialized.cells[0]).toMatchObject({
                kpiConfig: cells[0].kpiConfig,
                isKpiVisible: false,
            });
            const restored = deserializeNotebook(JSON.stringify(serialized));
            expect(restored.cells[0].kpiConfig).toEqual(cells[0].kpiConfig);
            expect(restored.cells[0].isKpiVisible).toBe(false);
            expect(serializeNotebook(restored.title, restored.cells).cells).toEqual(
                serialized.cells,
            );
        });

        it('keeps older notebooks without a KPI unchanged', () => {
            const json = JSON.stringify({
                version: 2,
                title: 'Old',
                createdAt: '2026-01-01T00:00:00.000Z',
                cells: [
                    {
                        type: 'sql',
                        content: 'SELECT 1',
                        chartConfig: {type: 'bar', labelColumn: 'a', valueColumns: ['b']},
                    },
                ],
            });
            const restored = deserializeNotebook(json);
            expect(restored.cells[0].kpiConfig).toBeNull();
            expect(restored.cells[0].isKpiVisible).toBeUndefined();
            expect(restored.cells[0].chartConfig).toEqual({
                type: 'bar',
                labelColumn: 'a',
                valueColumns: ['b'],
            });
            const serialized = serializeNotebook('Old', restored.cells);
            expect(serialized.cells[0]).not.toHaveProperty('kpiConfig');
            expect(serialized.cells[0]).not.toHaveProperty('isKpiVisible');
        });

        it('drops an incomplete chart configuration from an imported file', () => {
            const json = JSON.stringify({
                version: 2,
                title: 'Bad',
                createdAt: '2026-01-01T00:00:00.000Z',
                cells: [
                    {
                        type: 'sql',
                        content: 'SELECT 1',
                        chartConfig: {type: 'bar', labelColumn: 'region'},
                        isChartVisible: true,
                    },
                    {
                        type: 'sql',
                        content: 'SELECT 2',
                        chartConfig: {type: 'pie', labelColumn: 'region', valueColumns: []},
                    },
                    {
                        type: 'sql',
                        content: 'SELECT 3',
                        chartConfig: {type: 'bar', labelColumn: null, valueColumns: ['b']},
                    },
                ],
            });
            const restored = deserializeNotebook(json);
            expect(restored.cells.map(({chartConfig}) => chartConfig)).toEqual([null, null, null]);
            // A dropped config leaves no leftover `true` visibility flag: the
            // section would otherwise start expanded with no chart in it.
            expect(restored.cells.map(({isChartVisible}) => isChartVisible)).toEqual([
                undefined,
                undefined,
                undefined,
            ]);
        });

        it('keeps a default chart on an empty column name through save and reopen', () => {
            // SQLite: SELECT 'West' AS "", 7 AS total
            const result = {columns: ['', 'total'], rows: [['West', 7]], affected_rows: 0};
            const chartConfig = buildDefaultChartConfig(result);
            expect(chartConfig).toEqual({type: 'bar', labelColumn: '', valueColumns: ['total']});
            const saved = serializeNotebook('Empty alias', [
                {
                    id: 'cell-1',
                    type: 'sql',
                    content: `SELECT 'West' AS "", 7 AS total`,
                    result,
                    chartConfig,
                    isChartVisible: true,
                },
            ]);
            const reopened = deserializeNotebook(JSON.stringify(saved));
            expect(reopened.cells[0].chartConfig).toEqual(chartConfig);
            expect(reopened.cells[0].isChartVisible).toBe(true);
        });

        it('keeps an unknown chart type from a later build as found', () => {
            const futureConfig = {
                type: 'treemap',
                labelColumn: 'a',
                valueColumns: ['b'],
            };
            const file = {
                version: 2,
                title: 'Future',
                createdAt: '2026-01-01T00:00:00.000Z',
                cells: [
                    {
                        type: 'sql',
                        content: 'SELECT 1',
                        chartConfig: futureConfig,
                        isChartVisible: true,
                    },
                ],
            };
            const json = JSON.stringify(file);
            const restored = deserializeNotebook(json);
            expect(restored.cells[0].chartConfig).toEqual(futureConfig);
            expect(restored.cells[0].isChartVisible).toBe(true);
            // The unknown type survives a save with this build.
            expect(serializeNotebook('Future', restored.cells).cells[0].chartConfig).toEqual(
                futureConfig,
            );
        });

        it('drops a malformed KPI configuration from an imported file', () => {
            const json = JSON.stringify({
                version: 2,
                title: 'Bad',
                createdAt: '2026-01-01T00:00:00.000Z',
                cells: [
                    {
                        type: 'sql',
                        content: 'SELECT 1',
                        kpiConfig: {label: 'x'},
                        isKpiVisible: 'yes',
                    },
                    {
                        type: 'sql',
                        content: 'SELECT 2',
                        kpiConfig: {column: 'n', decimals: -3, prefix: 5},
                    },
                ],
            });
            const restored = deserializeNotebook(json);
            expect(restored.cells[0].kpiConfig).toBeNull();
            expect(restored.cells[0].isKpiVisible).toBeUndefined();
            expect(restored.cells[1].kpiConfig).toEqual({column: 'n', decimals: 0});
        });
    });
});

describe('notebookFile disabled SQL cells', () => {
    it('keeps the disabled flag through serialize and deserialize', () => {
        const cells: NotebookCell[] = [
            {id: 'a', type: 'sql', content: 'SELECT 1', isDisabled: true, isParallel: true},
            {id: 'b', type: 'sql', content: 'SELECT 2'},
        ];
        const file = serializeNotebook('Disabled', cells);
        expect(file.cells[0].isDisabled).toBe(true);
        expect(file.cells[1]).not.toHaveProperty('isDisabled');
        const restored = deserializeNotebook(JSON.stringify(file));
        expect(restored.cells[0]).toMatchObject({
            content: 'SELECT 1',
            isDisabled: true,
            isParallel: true,
        });
        expect(restored.cells[1].isDisabled).toBeUndefined();
    });

    it('does not write an enabled flag, so enabled cells stay byte-compatible', () => {
        const file = serializeNotebook('x', [
            {id: 'a', type: 'sql', content: 'SELECT 1', isDisabled: false},
        ]);
        expect(file.cells[0]).not.toHaveProperty('isDisabled');
    });

    it('loads legacy files without the flag as enabled', () => {
        const restored = deserializeNotebook(
            JSON.stringify({
                version: 1,
                title: 'Old',
                createdAt: '2024-01-01',
                cells: [{type: 'sql', content: 'SELECT 1'}],
            }),
        );
        expect(restored.cells[0].isDisabled).toBeUndefined();
    });

    it.each([['true'], [1], [null], [{}]])(
        'ignores a malformed disabled value %j from an untrusted file',
        (value) => {
            const restored = deserializeNotebook(
                JSON.stringify({
                    version: 2,
                    title: 'x',
                    createdAt: '2024-01-01',
                    cells: [{type: 'sql', content: 'SELECT 1', isDisabled: value}],
                }),
            );
            expect(restored.cells[0].isDisabled).toBeUndefined();
        },
    );

    it('never marks a Markdown cell disabled', () => {
        const file = serializeNotebook('x', [
            {id: 'a', type: 'markdown', content: '# x', isDisabled: true},
        ]);
        expect(file.cells[0]).not.toHaveProperty('isDisabled');
        const restored = deserializeNotebook(
            JSON.stringify({
                version: 2,
                title: 'x',
                createdAt: '2024-01-01',
                cells: [{type: 'markdown', content: '# x', isDisabled: true}],
            }),
        );
        expect(restored.cells[0].isDisabled).toBeUndefined();
    });
});

describe('notebookFile cell connections', () => {
    it('keeps a SQL cell connection through serialize and deserialize, without a version bump', () => {
        const file = serializeNotebook(
            'Cross',
            [
                {id: 'a', type: 'sql', content: 'SELECT 1', connectionId: 'warehouse'},
                {id: 'b', type: 'sql', content: 'SELECT 2'},
            ],
            undefined,
            undefined,
            'home',
        );
        expect(file.version).toBe(2);
        expect(file.connectionId).toBe('home');
        expect(file.cells[0].connectionId).toBe('warehouse');
        expect(file.cells[1]).not.toHaveProperty('connectionId');
        const restored = deserializeNotebook(JSON.stringify(file));
        expect(restored.cells[0].connectionId).toBe('warehouse');
        expect(restored.cells[1].connectionId).toBeUndefined();
    });

    it('loads files without the field on the notebook connection', () => {
        const restored = deserializeNotebook(
            JSON.stringify({
                version: 2,
                title: 'Old',
                createdAt: '2024-01-01',
                connectionId: 'home',
                cells: [{type: 'sql', content: 'SELECT 1', schema: 'sales'}],
            }),
        );
        expect(restored.cells[0]).toMatchObject({content: 'SELECT 1', schema: 'sales'});
        expect(restored.cells[0].connectionId).toBeUndefined();
    });

    it.each([[''], ['  '], [1], [null], [{}]])(
        'ignores a malformed connection %j from an untrusted file',
        (value) => {
            const restored = deserializeNotebook(
                JSON.stringify({
                    version: 2,
                    title: 'x',
                    createdAt: '2024-01-01',
                    cells: [{type: 'sql', content: 'SELECT 1', connectionId: value}],
                }),
            );
            expect(restored.cells[0].connectionId).toBeUndefined();
        },
    );

    it('never gives a Markdown cell a connection', () => {
        const file = serializeNotebook('x', [
            {id: 'a', type: 'markdown', content: '# x', connectionId: 'warehouse'},
        ]);
        expect(file.cells[0]).not.toHaveProperty('connectionId');
        const restored = deserializeNotebook(
            JSON.stringify({
                version: 2,
                title: 'x',
                createdAt: '2024-01-01',
                cells: [{type: 'markdown', content: '# x', connectionId: 'warehouse'}],
            }),
        );
        expect(restored.cells[0].connectionId).toBeUndefined();
    });
});

describe('notebookFile typed parameters', () => {
    const typedParams: NotebookParam[] = [
        {name: 'start', value: '2026-01-01', type: 'date', required: true},
        {name: 'country', value: 'Brazil', type: 'select', options: ['Brazil', 'Ireland']},
        {name: 'limit', value: '12345678901234567890.10', type: 'number'},
        {name: 'active', value: 'false', type: 'boolean'},
        {name: 'note', value: '', type: 'text', isNull: true},
        {name: 'tbl', value: 'orders'},
    ];
    const load = (params: unknown) =>
        deserializeNotebook(
            JSON.stringify({version: 2, title: 'x', createdAt: '2026-01-01', cells: [], params}),
        ).params;

    it('keeps type, configuration and applied value through serialize and deserialize', () => {
        const file = serializeNotebook('Report', [], typedParams);
        expect(file.params).toEqual(typedParams);
        expect(deserializeNotebook(JSON.stringify(file)).params).toEqual(typedParams);
    });

    it('does not bump the file version for typed parameters', () => {
        expect(serializeNotebook('Report', [], typedParams).version).toBe(2);
    });

    it('loads a legacy parameter without a type as raw, as found', () => {
        expect(load([{name: 'start', value: "'2026-01-01'"}])).toEqual([
            {name: 'start', value: "'2026-01-01'"},
        ]);
    });

    it('stores a typed parameter in normalized form', () => {
        expect(
            load([
                {name: 'n', value: ' 42 ', type: 'number', isNull: false, required: false},
                {name: 'c', value: 'a', type: 'select', options: [' a ', '', 'b', 'a']},
                {name: 't', value: 'x', type: 'text', options: ['ignored']},
            ]),
        ).toEqual([
            {name: 'n', value: '42', type: 'number'},
            {name: 'c', value: 'a', type: 'select', options: ['a', 'b']},
            {name: 't', value: 'x', type: 'text'},
        ]);
    });

    it('drops a typed parameter that is structurally malformed', () => {
        expect(
            load([
                {name: 'a', value: '1', type: ''},
                {name: 'b', value: '1', type: null},
                {name: 'c', value: '1', type: 'number', isNull: 'yes'},
                {name: 'd', value: '1', type: 'number', required: 1},
                {name: 'e', value: 'x', type: 'select', options: 'x'},
                {name: 'f', value: 'x', type: 'select', options: ['x', 1]},
                {name: 'g', value: 1, type: 'number'},
                {name: 'ok', value: '1', type: 'number'},
            ]),
        ).toEqual([{name: 'ok', value: '1', type: 'number'}]);
    });

    // A later build can add a type. This build cannot write its value, but
    // dropping the entry would leave `@since` in the SQL for the engine to read.
    it('keeps a parameter whose type this build does not know, as found', () => {
        const since = {
            name: 'since',
            value: '2026-01-01 10:00',
            type: 'datetime',
            isNull: 'no',
            timezone: 'UTC',
        };
        expect(load([since, {name: 'limit', value: ' 10 ', type: 'number'}])).toEqual([
            since,
            {name: 'limit', value: '10', type: 'number'},
        ]);
    });

    it('reads any name other than the five it writes as a type it does not know', () => {
        const entries = ['Number', ' date ', '  ', 'raw'].map((type, index) => ({
            name: `p${index}`,
            value: '1',
            type,
        }));
        expect(load(entries)).toEqual(entries);
    });

    it('writes a parameter of an unknown type back unchanged when the notebook is saved again', () => {
        const since = {name: 'since', value: '2026-01-01 10:00', type: 'datetime', timezone: 'UTC'};
        const {title, cells, params} = deserializeNotebook(
            JSON.stringify({
                version: 2,
                title: 'x',
                createdAt: '2026-01-01',
                cells: [],
                params: [since],
            }),
        );
        expect(serializeNotebook(title, cells, params).params).toEqual([since]);
    });

    it('keeps a well-formed typed parameter whose value is invalid', () => {
        expect(
            load([
                {name: 'since', value: '2025-02-29', type: 'date'},
                {name: 'n', value: '1e3', type: 'number'},
                {name: 'c', value: 'gone', type: 'select', options: ['a']},
                {name: 'empty', value: 'x', type: 'select'},
            ]),
        ).toEqual([
            {name: 'since', value: '2025-02-29', type: 'date'},
            {name: 'n', value: '1e3', type: 'number'},
            {name: 'c', value: 'gone', type: 'select', options: ['a']},
            {name: 'empty', value: 'x', type: 'select', options: []},
        ]);
    });
});

describe('notebookFile result aliases', () => {
    const cells: NotebookCell[] = [
        {id: 'a', type: 'sql', content: 'SELECT 1', alias: 'sales'},
        {id: 'b', type: 'sql', content: 'SELECT * FROM {{sales}}'},
        {id: 'c', type: 'markdown', content: '# x'},
    ];

    function fileWith(fileCells: Array<Record<string, unknown>>): string {
        return JSON.stringify({version: 2, title: 'T', createdAt: '', cells: fileCells});
    }

    it('writes the alias of SQL cells only', () => {
        const file = serializeNotebook('T', [
            ...cells,
            {id: 'd', type: 'markdown', content: 'x', alias: 'stray'},
        ]);
        expect(file.cells[0].alias).toBe('sales');
        expect('alias' in file.cells[1]).toBe(false);
        expect('alias' in file.cells[3]).toBe(false);
    });

    it('round-trips aliases, so named references still bind to the same cell', () => {
        const json = JSON.stringify(serializeNotebook('T', cells));
        const loaded = deserializeNotebook(json).cells;
        expect(loaded.map((c) => c.alias)).toEqual(['sales', undefined, undefined]);
        // Ids are new on import; the alias is what ties the reference to its cell.
        expect(loaded[0].id).not.toBe('a');
        expect(loaded[1].content).toBe('SELECT * FROM {{sales}}');
    });

    it('loads legacy files without aliases and keeps their {{cell_N}} references', () => {
        const loaded = deserializeNotebook(
            fileWith([
                {type: 'sql', content: 'SELECT 1'},
                {type: 'sql', content: 'SELECT * FROM {{cell_1}}'},
            ]),
        ).cells;
        expect(loaded.map((c) => c.alias)).toEqual([undefined, undefined]);
        expect(loaded[1].content).toBe('SELECT * FROM {{cell_1}}');
    });

    it('rejects a file whose aliases are ambiguous instead of picking a cell', () => {
        expect(() =>
            deserializeNotebook(
                fileWith([
                    {type: 'sql', content: 'SELECT 1', alias: 'sales'},
                    {type: 'sql', content: 'SELECT 2', alias: 'Sales'},
                    {type: 'sql', content: 'SELECT * FROM {{sales}}'},
                ]),
            ),
        ).toThrow('Invalid cell aliases: Cells 1 and 2 both use the alias "Sales"');
    });

    it.each([
        [{type: 'sql', content: 'x', alias: 'cell_2'}, 'reserved for position-based references'],
        [{type: 'sql', content: 'x', alias: 'two words'}, 'is not a valid alias'],
        [{type: 'sql', content: 'x', alias: ''}, 'is not a valid alias'],
        [{type: 'sql', content: 'x', alias: ['a']}, 'has an alias that is not text'],
        [{type: 'markdown', content: 'x', alias: 'notes'}, 'is not an SQL cell'],
    ])('rejects an invalid alias: %j', (cell, message) => {
        expect(() => deserializeNotebook(fileWith([cell]))).toThrow(message);
    });
});

describe('notebookFile row count checks', () => {
    const file = (cell: Record<string, unknown>) =>
        JSON.stringify({version: 2, title: 'x', createdAt: '2024-01-01', cells: [cell]});

    it('keeps the expectation of an SQL cell through serialize and deserialize', () => {
        const cells: NotebookCell[] = [
            {id: 'a', type: 'sql', content: 'SELECT 1', rowCountCheck: {kind: 'exactly', count: 0}},
            {id: 'b', type: 'sql', content: 'SELECT 2', rowCountCheck: {kind: 'atLeastOne'}},
            {id: 'c', type: 'sql', content: 'SELECT 3'},
        ];
        const saved = serializeNotebook('Checks', cells);
        expect(saved.cells[2]).not.toHaveProperty('rowCountCheck');
        const restored = deserializeNotebook(JSON.stringify(saved));
        expect(restored.cells.map((cell) => cell.rowCountCheck)).toEqual([
            {kind: 'exactly', count: 0},
            {kind: 'atLeastOne'},
            undefined,
        ]);
    });

    it('loads a notebook written before checks existed without a check', () => {
        const restored = deserializeNotebook(file({type: 'sql', content: 'SELECT 1'}));
        expect(restored.cells[0].rowCountCheck).toBeUndefined();
        expect(restored.cells[0].result).toBeNull();
    });

    it.each([
        [{kind: 'exactly', count: -1}],
        [{kind: 'exactly', count: 1.5}],
        [{kind: 'exactly', count: '2'}],
        [{kind: 'exactly'}],
        [{kind: 'atMost'}],
        ['zero'],
        [null],
    ])('drops a malformed check %j from an untrusted file', (rowCountCheck) => {
        const restored = deserializeNotebook(
            file({type: 'sql', content: 'SELECT 1', rowCountCheck}),
        );
        expect(restored.cells[0].rowCountCheck).toBeUndefined();
    });

    it('never gives a Markdown cell a check', () => {
        const check = {kind: 'zero'} as const;
        expect(
            serializeNotebook('x', [
                {id: 'a', type: 'markdown', content: '# x', rowCountCheck: check},
            ]).cells[0],
        ).not.toHaveProperty('rowCountCheck');
        const restored = deserializeNotebook(
            file({type: 'markdown', content: '# x', rowCountCheck: check}),
        );
        expect(restored.cells[0].rowCountCheck).toBeUndefined();
    });
});
