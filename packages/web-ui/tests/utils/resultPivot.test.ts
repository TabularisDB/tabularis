import {describe, it, expect} from 'vitest';
import type {QueryResult} from '@/types/editor';
import {
    MAX_PIVOT_COL_GROUPS,
    MAX_PIVOT_ROW_GROUPS,
    PivotCardinalityError,
    VBI_EMPTY_DISPLAY,
    VBI_NULL_DISPLAY,
    buildDefaultVbiDsl,
    checkPivotCardinality,
    createQueryResultVbiSession,
    formatDimensionKeyValue,
    getAllowedMeasureAggregates,
    getPivotScope,
    getPivotUnavailableReason,
    getVbiMissingChannels,
    mapLocaleToVbi,
    prepareVbiDataset,
    reconcileVbiSnapshot,
    vseedDatasetToCsv,
} from '@/utils/resultPivot';
import type {VSeed} from '@visactor/vseed';

function makeSalesResult(): QueryResult {
    return {
        columns: ['region', 'order_date', 'orders', 'revenue'],
        rows: [
            ['North', '2026-01-15', 10, 1200.5],
            ['North', '2026-02-20', 15, 1800.25],
            ['South', '2026-01-15', 5, 0],
            ['West', '2026-02-20', 8, 950],
        ],
        affected_rows: 0,
    };
}

describe('resultPivot', () => {
    describe('positional column identification, types, and masking', () => {
        it('assigns unambiguous positional field names to duplicate SQL column labels', () => {
            const result: QueryResult = {
                columns: ['id', 'id', 'amount', 'amount'],
                rows: [
                    ['A', 'X', 10, 100],
                    ['A', 'Y', 20, 200],
                ],
                affected_rows: 0,
            };

            const prepared = prepareVbiDataset(result);
            expect(prepared.columns.map((c) => c.index)).toEqual([0, 1, 2, 3]);
            expect(prepared.columns.map((c) => c.field)).toEqual([
                'id',
                'id (2)',
                'amount',
                'amount (2)',
            ]);
            expect(prepared.rows[0]).toEqual({
                id: 'A',
                'id (2)': 'X',
                amount: 10,
                'amount (2)': 100,
            });
        });

        it('infers date and datetime column types so VBI date granularities work', () => {
            const result: QueryResult = {
                columns: ['day', 'created_at', 'sales'],
                rows: [
                    ['2026-01-15', '2026-01-15 10:30:00', 100],
                    ['2026-02-20', '2026-02-20 14:45:00', 250],
                ],
                affected_rows: 0,
            };

            const prepared = prepareVbiDataset(result);
            expect(prepared.schema).toEqual([
                {name: 'day', type: 'date'},
                {name: 'created_at', type: 'datetime'},
                {name: 'sales', type: 'number'},
            ]);
        });

        it('excludes masked columns completely from schema, rows, and availability', () => {
            const result: QueryResult = {
                columns: ['email', 'region', 'amount'],
                rows: [
                    ['secret@example.com', 'North', 42],
                    ['other@example.com', 'South', 58],
                ],
                affected_rows: 0,
            };

            const masked = new Set([0]);
            const prepared = prepareVbiDataset(result, masked);
            expect(prepared.maskedCount).toBe(1);
            expect(prepared.columns.map((c) => c.field)).toEqual(['region', 'amount']);
            expect(prepared.rows[0]).not.toHaveProperty('email');
            expect(getPivotScope(result, masked)).toEqual({
                loaded: 2,
                hasMore: false,
                maskedColumns: 1,
            });

            expect(getPivotUnavailableReason(result, new Set([0, 1, 2]))).toBe('allMasked');
            expect(getPivotUnavailableReason({columns: [], rows: [], affected_rows: 0})).toBe(
                'noRows',
            );
        });

        it('flags high-precision numeric strings without losing decimal precision', () => {
            const result: QueryResult = {
                columns: ['label', 'precise_id', 'small_decimal'],
                rows: [
                    ['a', '12345678901234567890', '12.345'],
                    ['b', '12345678901234567891', '67.655'],
                ],
                affected_rows: 0,
            };

            const prepared = prepareVbiDataset(result);
            expect(prepared.precisionWarningColumns).toEqual(['precise_id']);
            expect(prepared.columns[1].hasPrecisionWarning).toBe(true);
            expect(prepared.columns[2].hasPrecisionWarning).toBe(false);
            expect(prepared.rows[0].small_decimal).toBe(12.345);
        });
    });

    describe('NULL vs empty string and missing combinations vs zero', () => {
        it('keeps NULL keys distinct from empty strings in grouping and output labels', async () => {
            const result: QueryResult = {
                columns: ['category', 'amount'],
                rows: [
                    [null, 10],
                    [null, 20],
                    ['', 5],
                    ['', 7],
                    ['Books', 100],
                ],
                affected_rows: 0,
            };

            const session = createQueryResultVbiSession(result);
            try {
                const builder = session.createChartBuilder(
                    buildDefaultVbiDsl(session.prepared, session.connectorId),
                );
                const vseed = (await builder.buildVSeed()) as VSeed;
                const dataset = vseed.dataset as Record<string, unknown>[];
                expect(dataset).toHaveLength(3);

                const dimId = builder.dimensions.toJSON()[0].id;
                const meaId = builder.measures.toJSON()[0].id;
                const byCategory = new Map(dataset.map((row) => [row[dimId], row[meaId]]));

                expect(byCategory.get(VBI_NULL_DISPLAY)).toBe(30);
                expect(byCategory.get(VBI_EMPTY_DISPLAY)).toBe(12);
                expect(byCategory.get('Books')).toBe(100);
                builder.doc.destroy();
            } finally {
                await session.dispose();
            }
        });

        it('disambiguates display tokens when literal "(NULL)" or "(empty)" strings exist', () => {
            expect(formatDimensionKeyValue(null, false, false)).toBe(VBI_NULL_DISPLAY);
            expect(formatDimensionKeyValue(null, true, false)).toBe(`${VBI_NULL_DISPLAY} [null]`);
            expect(formatDimensionKeyValue('', false, false)).toBe(VBI_EMPTY_DISPLAY);
            expect(formatDimensionKeyValue('', false, true)).toBe(`${VBI_EMPTY_DISPLAY} [""]`);
        });

        it('distinguishes missing sparse combinations from measured zeros', async () => {
            const session = createQueryResultVbiSession(makeSalesResult());
            try {
                const builder = session.createChartBuilder(
                    buildDefaultVbiDsl(session.prepared, session.connectorId),
                );
                const existingMea = builder.measures.findAll()[0];
                builder.measures.remove(existingMea.getId());
                builder.measures.add('revenue', (node) => {
                    node.setAlias('revenue');
                    node.setAggregate({func: 'sum'});
                });

                const vseed = (await builder.buildVSeed()) as VSeed;
                const dataset = vseed.dataset as Record<string, unknown>[];
                const [rowDim, colDim] = builder.dimensions.toJSON();
                const [mea] = builder.measures.toJSON();

                const lookup = new Map(
                    dataset.map((row) => [`${row[rowDim.id]}|${row[colDim.id]}`, row[mea.id]]),
                );

                // South + 2026-01-15 is an actual measured 0
                expect(lookup.has('South|2026-01-15')).toBe(true);
                expect(lookup.get('South|2026-01-15')).toBe(0);

                // Missing sparse combinations are not fabricated as 0
                expect(lookup.has('South|2026-02-20')).toBe(false);
                expect(lookup.has('West|2026-01-15')).toBe(false);

                builder.doc.destroy();
            } finally {
                await session.dispose();
            }
        });
    });

    describe('non-numeric measures, nested AND/OR tree filters, chart transitions, and undo/redo', () => {
        it('defaults to Row count (COUNT) on text-only results and restricts non-numeric aggregates', async () => {
            const textOnly: QueryResult = {
                columns: ['country', 'tier'],
                rows: [
                    ['US', 'Pro'],
                    ['US', 'Pro'],
                    ['DE', 'Free'],
                ],
                affected_rows: 0,
            };

            const session = createQueryResultVbiSession(textOnly, new Set(), 'Row count');
            try {
                expect(getAllowedMeasureAggregates(session.prepared.columns[0])).toEqual([
                    'count',
                    'countDistinct',
                    'min',
                    'max',
                ]);
                expect(getAllowedMeasureAggregates(null)).toEqual(['count']);

                const dsl = buildDefaultVbiDsl(session.prepared, session.connectorId);
                expect(dsl.chartType).toBe('pivotTable');
                expect(dsl.measures).toHaveLength(1);
                expect('field' in dsl.measures![0] && dsl.measures![0].field).toBe('Row count');

                const builder = session.createChartBuilder(dsl);
                const vseed = (await builder.buildVSeed()) as VSeed;
                const dataset = vseed.dataset as Record<string, unknown>[];
                expect(dataset).toHaveLength(2);
                const meaId = builder.measures.toJSON()[0].id;
                const counts = dataset.map((row) => row[meaId]).sort();
                expect(counts).toEqual([1, 2]);

                builder.doc.destroy();
            } finally {
                await session.dispose();
            }
        });

        it('switches chart types cleanly with encoding transitions and supports Yjs undo/redo', async () => {
            const session = createQueryResultVbiSession(makeSalesResult());
            try {
                const builder = session.createChartBuilder(
                    buildDefaultVbiDsl(session.prepared, session.connectorId),
                );
                builder.undoManager.clear();

                expect(builder.chartType.getChartType()).toBe('pivotTable');
                expect(builder.undoManager.canUndo()).toBe(false);

                builder.chartType.changeChartType('column');
                expect(builder.chartType.getChartType()).toBe('column');
                expect(builder.undoManager.canUndo()).toBe(true);
                expect(builder.dimensions.toJSON().map((d) => d.encoding)).toContain('xAxis');

                const colVSeed = (await builder.buildVSeed()) as VSeed;
                expect(colVSeed.chartType).toBe('column');
                expect((colVSeed.dataset as unknown[]).length).toBe(4);

                builder.chartType.changeChartType('pie');
                expect(builder.measures.toJSON()[0].encoding).toBe('angle');

                builder.chartType.changeChartType('scatter');
                expect(getVbiMissingChannels(builder.build()).measures.length).toBeGreaterThan(0);

                // Undo back through pie -> column -> pivotTable
                expect(builder.undoManager.undo()).toBe(true);
                expect(builder.chartType.getChartType()).toBe('pie');
                expect(builder.undoManager.undo()).toBe(true);
                expect(builder.chartType.getChartType()).toBe('column');
                expect(builder.undoManager.undo()).toBe(true);
                expect(builder.chartType.getChartType()).toBe('pivotTable');

                // Redo forward to column
                expect(builder.undoManager.canRedo()).toBe(true);
                expect(builder.undoManager.redo()).toBe(true);
                expect(builder.chartType.getChartType()).toBe('column');

                builder.doc.destroy();
            } finally {
                await session.dispose();
            }
        });

        it('executes nested AND/OR tree WHERE filters and HAVING filters via VBIChartBuilder', async () => {
            const session = createQueryResultVbiSession(makeSalesResult());
            try {
                const builder = session.createChartBuilder(
                    buildDefaultVbiDsl(session.prepared, session.connectorId),
                );
                // Nested OR group: (region = 'North' OR region = 'West')
                builder.whereFilter.addGroup('or', (group) => {
                    group.add('region', (node) => {
                        node.setOperator('=');
                        node.setValue('North');
                    });
                    group.add('region', (node) => {
                        node.setOperator('=');
                        node.setValue('West');
                    });
                });
                const whereSeed = (await builder.buildVSeed()) as VSeed;
                expect((whereSeed.dataset as unknown[]).length).toBe(3);

                // Add HAVING SUM(orders) >= 10 -> leaves North (10 & 15) and excludes West (8)
                builder.havingFilter.add('orders', (node) => {
                    node.setAggregate({func: 'sum'});
                    node.setOperator('>=');
                    node.setValue(10);
                });
                const havingSeed = (await builder.buildVSeed()) as VSeed;
                expect((havingSeed.dataset as unknown[]).length).toBe(2);

                builder.doc.destroy();
            } finally {
                await session.dispose();
            }
        });
    });

    describe('cardinality guard, large datasets (>1,000 rows), locales, snapshot, and CSV', () => {
        it('analyzes >1,000 rows completely without truncating at MAX_CHART_POINTS', async () => {
            const regions = ['North', 'South', 'East', 'West'];
            const quarters = ['Q1', 'Q2', 'Q3', 'Q4'];
            const rows: unknown[][] = [];
            for (let i = 0; i < 2_500; i++) {
                rows.push([regions[i % 4], quarters[Math.floor(i / 4) % 4], 10]);
            }
            const largeResult: QueryResult = {
                columns: ['region', 'quarter', 'sales'],
                rows,
                affected_rows: 0,
            };

            expect(getPivotScope(largeResult).loaded).toBe(2_500);

            const session = createQueryResultVbiSession(largeResult);
            try {
                const builder = session.createChartBuilder(
                    buildDefaultVbiDsl(session.prepared, session.connectorId),
                );
                const vseed = (await builder.buildVSeed()) as VSeed;
                const dataset = vseed.dataset as Record<string, unknown>[];
                const meaId = builder.measures.toJSON()[0].id;
                const total = dataset.reduce((sum, row) => sum + Number(row[meaId] ?? 0), 0);
                expect(total).toBe(25_000);
                expect(dataset).toHaveLength(16);

                builder.doc.destroy();
            } finally {
                await session.dispose();
            }
        });

        it('throws PivotCardinalityError in buildVSeed instead of silently dropping pivot groups', async () => {
            const rows = Array.from({length: MAX_PIVOT_COL_GROUPS + 5}, (_, i) => [
                'North',
                `Col-${i}`,
                1,
            ]);
            const highCardResult: QueryResult = {
                columns: ['region', 'bucket', 'val'],
                rows,
                affected_rows: 0,
            };

            const session = createQueryResultVbiSession(highCardResult);
            try {
                const builder = session.createChartBuilder({
                    connectorId: session.connectorId,
                    chartType: 'pivotTable',
                    dimensions: [
                        {id: 'd-row', field: 'region', alias: 'region', encoding: 'row'},
                        {id: 'd-col', field: 'bucket', alias: 'bucket', encoding: 'column'},
                    ],
                    measures: [
                        {
                            id: 'm-val',
                            field: 'val',
                            alias: 'val',
                            encoding: 'column',
                            aggregate: {func: 'sum'},
                        },
                    ],
                    whereFilter: {id: 'root', op: 'and', conditions: []},
                    havingFilter: {id: 'root', op: 'and', conditions: []},
                    theme: 'dark',
                    locale: 'en-US',
                    version: 1,
                });

                await expect(builder.buildVSeed()).rejects.toBeInstanceOf(PivotCardinalityError);

                // Switching to a Column chart is allowed without pivot cross-tab limit
                builder.chartType.changeChartType('column');
                const colSeed = (await builder.buildVSeed()) as VSeed;
                expect((colSeed.dataset as unknown[]).length).toBe(MAX_PIVOT_COL_GROUPS + 5);

                builder.doc.destroy();
            } finally {
                await session.dispose();
            }

            const rowViolation = checkPivotCardinality(
                {
                    chartType: 'pivotTable',
                    dimensions: [{id: 'd-row', field: 'r', alias: 'r', encoding: 'row'}],
                },
                Array.from({length: MAX_PIVOT_ROW_GROUPS + 1}, (_, i) => ({'d-row': `R-${i}`})),
            );
            expect(rowViolation?.rowGroups).toBe(MAX_PIVOT_ROW_GROUPS + 1);
        });

        it('maps Tabularis language codes cleanly to supported VBI locales', () => {
            expect(mapLocaleToVbi('en')).toBe('en-US');
            expect(mapLocaleToVbi('zh')).toBe('zh-CN');
            expect(mapLocaleToVbi('zh-TW')).toBe('zh-CN');
            expect(mapLocaleToVbi('ja')).toBe('ja-JP');
            expect(mapLocaleToVbi('de')).toBe('de-DE');
            expect(mapLocaleToVbi('fr')).toBe('fr-FR');
            expect(mapLocaleToVbi('ko')).toBe('ko-KR');
            expect(mapLocaleToVbi('id')).toBe('id-ID');
            expect(mapLocaleToVbi('vi')).toBe('vi-VN');
            expect(mapLocaleToVbi('it')).toBe('en-US');
        });

        it('reconciles saved snapshots when headers match and resets cleanly when columns change', () => {
            const result = makeSalesResult();
            const prepared = prepareVbiDataset(result);
            const defaults = buildDefaultVbiDsl(prepared, 'conn-1');
            const customized = {...defaults, chartType: 'line'};

            const preserved = reconcileVbiSnapshot(
                {dsl: customized, columns: result.columns},
                result,
                prepared,
                'conn-2',
            );
            expect(preserved.chartType).toBe('line');
            expect(preserved.connectorId).toBe('conn-2');

            const changedResult: QueryResult = {
                columns: ['product', 'qty'],
                rows: [['Widget', 4]],
                affected_rows: 0,
            };
            const reset = reconcileVbiSnapshot(
                {dsl: customized, columns: result.columns},
                changedResult,
                prepareVbiDataset(changedResult),
                'conn-3',
            );
            expect(reset.chartType).toBe('pivotTable');
        });

        it('serializes aggregated VSeed dataset to RFC-compliant CSV', () => {
            const vseed: VSeed = {
                chartType: 'pivotTable',
                dimensions: [
                    {id: 'd1', alias: 'Region'},
                    {id: 'd2', alias: 'Month'},
                ],
                measures: [{id: 'm1', alias: 'Total, "Net"'}],
                dataset: [
                    {d1: 'North', d2: '2026-01', m1: 1200},
                    {d1: 'South, West', d2: '2026-02', m1: 0},
                ],
            };

            const csv = vseedDatasetToCsv(vseed, ',', true);
            expect(csv).toBe(
                'Region,Month,"Total, ""Net"""\nNorth,2026-01,1200\n"South, West",2026-02,0',
            );
        });
    });
});
