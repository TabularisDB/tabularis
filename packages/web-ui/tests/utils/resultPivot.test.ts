import {describe, it, expect} from 'vitest';
import type {QueryResult, TableColumn} from '@/types/editor';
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
    getPivotScope,
    getPivotUnavailableReason,
    inferFieldTypeFromSqlColumn,
    mapLocaleToVbi,
    prepareVbiDataset,
    reconcileVbiSnapshot,
    resolveSqlColumnMetadata,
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

        it('coerces PG/MySQL string-encoded DECIMAL/BIGINT across sparse leading nulls while preserving leading-zero codes', async () => {
            // 30 leading NULLs (>25) followed by PG/MySQL string-encoded DECIMAL & BIGINT
            const rows: unknown[][] = [];
            for (let i = 0; i < 30; i++) {
                rows.push(['00123', null, null]);
            }
            rows.push(['00456', '42.50', '1000']);
            rows.push(['00456', '-0.25', '2500']);

            const result: QueryResult = {
                columns: ['zip_code', 'pg_decimal', 'pg_bigint_sum'],
                rows,
                affected_rows: 0,
            };

            const prepared = prepareVbiDataset(result);
            expect(prepared.columns.map((c) => c.fieldType)).toEqual([
                'string',
                'number',
                'number',
            ]);
            // Leading-zero ZIP codes remain exact strings, never mangled to 123 / 456
            expect(prepared.rows[0].zip_code).toBe('00123');
            expect(prepared.rows[30].zip_code).toBe('00456');
            // String-encoded decimals/ints coerced cleanly after 30 leading NULLs
            expect(prepared.rows[30].pg_decimal).toBe(42.5);
            expect(prepared.rows[31].pg_decimal).toBe(-0.25);
            expect(prepared.rows[30].pg_bigint_sum).toBe(1000);

            const session = createQueryResultVbiSession(result);
            try {
                const builder = session.createChartBuilder({
                    connectorId: session.connectorId,
                    chartType: 'table',
                    dimensions: [
                        {id: 'd_zip', field: 'zip_code', alias: 'ZIP', encoding: 'column'},
                    ],
                    measures: [
                        {
                            id: 'm_dec',
                            field: 'pg_decimal',
                            alias: 'Decimal Sum',
                            encoding: 'column',
                            aggregate: {func: 'sum'},
                        },
                        {
                            id: 'm_big',
                            field: 'pg_bigint_sum',
                            alias: 'BigInt Sum',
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
                const vseed = (await builder.buildVSeed()) as VSeed;
                const dataset = vseed.dataset as Record<string, unknown>[];
                const z456 = dataset.find((r) => r.d_zip === '00456');
                expect(z456?.m_dec).toBeCloseTo(42.25);
                expect(z456?.m_big).toBe(3500);
                builder.undoManager.destroy();
                builder.doc.destroy();
            } finally {
                await session.dispose();
            }
        });

        it('reuses Tabularis TableColumn metadata and column_sources for SQL types (all-NULL DECIMAL, VARCHAR codes, POINT geometry, TIMESTAMPTZ, JOINs)', () => {
            const makeCol = (name: string, data_type: string, full_type?: string): TableColumn => ({
                name,
                data_type,
                full_type,
                is_pk: false,
                is_nullable: true,
                is_auto_increment: false,
            });

            expect(inferFieldTypeFromSqlColumn(makeCol('amount', 'decimal', 'decimal(12,2)'))).toBe(
                'number',
            );
            expect(inferFieldTypeFromSqlColumn(makeCol('code', 'varchar', 'varchar(16)'))).toBe(
                'string',
            );
            // Geometric POINT contains "int" substring — must stay string, never numeric
            expect(inferFieldTypeFromSqlColumn(makeCol('loc', 'point'))).toBe('string');
            expect(inferFieldTypeFromSqlColumn(makeCol('path', 'linestring'))).toBe('string');
            expect(inferFieldTypeFromSqlColumn(makeCol('flag', 'boolean'))).toBe('string');
            expect(inferFieldTypeFromSqlColumn(makeCol('day', 'date'))).toBe('date');
            expect(inferFieldTypeFromSqlColumn(makeCol('ts', 'timestamp with time zone'))).toBe(
                'datetime',
            );

            const joinResult: QueryResult = {
                columns: ['id', 'id', 'amount', 'code', 'loc', 'created_at'],
                rows: [[1, '007', null, '42', 'POINT(1 2)', '2026-01-15 10:00:00']],
                affected_rows: 0,
                column_sources: [
                    {table: 'orders', column: 'id'},
                    {table: 'users', column: 'id'},
                    {table: 'orders', column: 'amount'},
                    {table: 'orders', column: 'code'},
                    {table: 'orders', column: 'loc'},
                    {table: 'orders', column: 'created_at'},
                ],
            };

            const joinColumnMeta: TableColumn[] = [
                makeCol('id', 'bigint'),
                makeCol('id (2)', 'varchar'),
                makeCol('amount', 'decimal(12,2)'),
                makeCol('code', 'varchar(10)'),
                makeCol('loc', 'point'),
                makeCol('created_at', 'timestamp'),
            ];

            expect(resolveSqlColumnMetadata(joinResult, 1, joinColumnMeta)?.data_type).toBe(
                'varchar',
            );

            const prepared = prepareVbiDataset(joinResult, new Set(), 'Row count', joinColumnMeta);
            expect(prepared.columns.map((c) => c.fieldType)).toEqual([
                'number', // id (bigint)
                'string', // id (2) (varchar)
                'number', // all-NULL decimal(12,2) typed as number from SQL schema!
                'string', // varchar(10) holding '42' stays string!
                'string', // point geometry stays string!
                'datetime', // timestamp typed as datetime!
            ]);
            expect(prepared.rows[0].code).toBe('42');
            expect(prepared.rows[0]['id (2)']).toBe('007');
        });
    });

    describe('NULL vs empty string, missing combinations, calculations, non-numeric MIN/MAX, and Detail mode', () => {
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
                builder.undoManager.destroy();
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
            expect(formatDimensionKeyValue(null, '(NULL) [null #2]', VBI_EMPTY_DISPLAY)).toBe(
                '(NULL) [null #2]',
            );
            expect(formatDimensionKeyValue('', VBI_NULL_DISPLAY, '(empty) ["" #2]')).toBe(
                '(empty) ["" #2]',
            );
        });

        it('keeps NULL and empty groups distinct even when literal "(NULL) [null]" and "(empty) [\\"\\"]" exist', async () => {
            const result: QueryResult = {
                columns: ['tag', 'amount'],
                rows: [
                    [null, 1],
                    [VBI_NULL_DISPLAY, 2],
                    [`${VBI_NULL_DISPLAY} [null]`, 3],
                    ['', 4],
                    [VBI_EMPTY_DISPLAY, 5],
                    [`${VBI_EMPTY_DISPLAY} [""]`, 6],
                ],
                affected_rows: 0,
            };

            const session = createQueryResultVbiSession(result);
            try {
                expect(session.prepared.nullDisplayTokenByField.get('tag')).toBe(
                    '(NULL) [null #2]',
                );
                expect(session.prepared.emptyDisplayTokenByField.get('tag')).toBe(
                    '(empty) ["" #2]',
                );

                const builder = session.createChartBuilder(
                    buildDefaultVbiDsl(session.prepared, session.connectorId),
                );
                const vseed = (await builder.buildVSeed()) as VSeed;
                const dataset = vseed.dataset as Record<string, unknown>[];
                expect(dataset).toHaveLength(6);

                const dimId = builder.dimensions.toJSON()[0].id;
                const meaId = builder.measures.toJSON()[0].id;
                const byTag = new Map(dataset.map((row) => [row[dimId], row[meaId]]));

                expect(byTag.get('(NULL) [null #2]')).toBe(1);
                expect(byTag.get(VBI_NULL_DISPLAY)).toBe(2);
                expect(byTag.get(`${VBI_NULL_DISPLAY} [null]`)).toBe(3);
                expect(byTag.get('(empty) ["" #2]')).toBe(4);
                expect(byTag.get(VBI_EMPTY_DISPLAY)).toBe(5);
                expect(byTag.get(`${VBI_EMPTY_DISPLAY} [""]`)).toBe(6);

                builder.undoManager.destroy();
                builder.doc.destroy();
            } finally {
                await session.dispose();
            }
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

                expect(lookup.has('South|2026-01-15')).toBe(true);
                expect(lookup.get('South|2026-01-15')).toBe(0);
                expect(lookup.has('South|2026-02-20')).toBe(false);
                expect(lookup.has('West|2026-01-15')).toBe(false);

                builder.undoManager.destroy();
                builder.doc.destroy();
            } finally {
                await session.dispose();
            }
        });

        it('preserves base columns and computed values when VBI calculations are present', async () => {
            const session = createQueryResultVbiSession(makeSalesResult());
            try {
                const builder = session.createChartBuilder({
                    connectorId: session.connectorId,
                    chartType: 'table',
                    dimensions: [
                        {id: 'd_region', field: 'region', alias: 'Region', encoding: 'column'},
                    ],
                    measures: [
                        {
                            id: 'm_orders',
                            field: 'orders',
                            alias: 'Orders',
                            encoding: 'column',
                            aggregate: {func: 'sum'},
                        },
                        {
                            id: 'm_revenue',
                            field: 'revenue',
                            alias: 'Revenue',
                            encoding: 'column',
                            aggregate: {func: 'sum'},
                        },
                    ],
                    calculations: [
                        {
                            id: 'c_aov',
                            alias: 'Avg Order Value',
                            expr: 'm_revenue / m_orders',
                            encoding: 'column',
                        },
                    ],
                    whereFilter: {id: 'root', op: 'and', conditions: []},
                    havingFilter: {id: 'root', op: 'and', conditions: []},
                    theme: 'dark',
                    locale: 'en-US',
                    version: 1,
                });

                const vseed = (await builder.buildVSeed()) as VSeed;
                const dataset = vseed.dataset as Record<string, unknown>[];
                expect(dataset).toHaveLength(3);

                const north = dataset.find((r) => r.d_region === 'North');
                expect(north).toBeDefined();
                expect(north?.m_orders).toBe(25);
                expect(north?.m_revenue).toBeCloseTo(3000.75);
                expect(north?.c_aov).toBeCloseTo(3000.75 / 25);

                builder.undoManager.destroy();
                builder.doc.destroy();
            } finally {
                await session.dispose();
            }
        });

        it('preserves string and date MIN/MAX measures including empty strings without Number() coercion', async () => {
            const result: QueryResult = {
                columns: ['grp', 'note', 'dt'],
                rows: [
                    ['A', 'alpha', '2026-01-10'],
                    ['A', 'zeta', '2026-03-15'],
                    ['B', '', '2026-02-01'],
                    ['B', 'beta', '2026-02-20'],
                ],
                affected_rows: 0,
            };

            const session = createQueryResultVbiSession(result);
            try {
                const builder = session.createChartBuilder({
                    connectorId: session.connectorId,
                    chartType: 'table',
                    dimensions: [{id: 'd_grp', field: 'grp', alias: 'Group', encoding: 'column'}],
                    measures: [
                        {
                            id: 'm_min_note',
                            field: 'note',
                            alias: 'Min Note',
                            encoding: 'column',
                            aggregate: {func: 'min'},
                        },
                        {
                            id: 'm_max_note',
                            field: 'note',
                            alias: 'Max Note',
                            encoding: 'column',
                            aggregate: {func: 'max'},
                        },
                        {
                            id: 'm_max_dt',
                            field: 'dt',
                            alias: 'Latest Date',
                            encoding: 'column',
                            aggregate: {func: 'max'},
                        },
                    ],
                    whereFilter: {id: 'root', op: 'and', conditions: []},
                    havingFilter: {id: 'root', op: 'and', conditions: []},
                    theme: 'dark',
                    locale: 'en-US',
                    version: 1,
                });

                const vseed = (await builder.buildVSeed()) as VSeed;
                const dataset = vseed.dataset as Record<string, unknown>[];
                const grpA = dataset.find((r) => r.d_grp === 'A');
                const grpB = dataset.find((r) => r.d_grp === 'B');

                expect(grpA?.m_min_note).toBe('alpha');
                expect(grpA?.m_max_note).toBe('zeta');
                expect(grpA?.m_max_dt).toBe('2026-03-15');
                // Empty string stays "" rather than being coerced to 0
                expect(grpB?.m_min_note).toBe('');
                expect(grpB?.m_max_note).toBe('beta');
                expect(grpB?.m_max_dt).toBe('2026-02-20');

                builder.undoManager.destroy();
                builder.doc.destroy();
            } finally {
                await session.dispose();
            }
        });

        it('keeps numeric NULLs as null (not "(NULL)") in Detail queryMode', async () => {
            const result: QueryResult = {
                columns: ['region', 'revenue'],
                rows: [
                    ['North', 100],
                    ['South', null],
                    [null, 50],
                ],
                affected_rows: 0,
            };

            const session = createQueryResultVbiSession(result);
            try {
                const builder = session.createChartBuilder({
                    connectorId: session.connectorId,
                    chartType: 'table',
                    queryMode: 'detail',
                    dimensions: [
                        {id: 'd_region', field: 'region', alias: 'Region', encoding: 'column'},
                    ],
                    measures: [
                        {
                            id: 'm_rev',
                            field: 'revenue',
                            alias: 'Revenue',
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

                const vseed = (await builder.buildVSeed()) as VSeed;
                const dataset = vseed.dataset as Record<string, unknown>[];
                expect(dataset).toHaveLength(3);

                const southRow = dataset.find((r) => r.d_region === 'South');
                const nullRegionRow = dataset.find((r) => r.d_region === VBI_NULL_DISPLAY);
                expect(southRow?.m_rev).toBeNull();
                expect(nullRegionRow?.m_rev).toBe(50);

                builder.undoManager.destroy();
                builder.doc.destroy();
            } finally {
                await session.dispose();
            }
        });
    });

    describe('text-only row counts, nested AND/OR tree filters, chart transitions, and undo/redo', () => {
        it('defaults to Row count (COUNT) on text-only results', async () => {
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

                builder.undoManager.destroy();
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

                expect(builder.undoManager.undo()).toBe(true);
                expect(builder.chartType.getChartType()).toBe('column');
                expect(builder.undoManager.undo()).toBe(true);
                expect(builder.chartType.getChartType()).toBe('pivotTable');
                expect(builder.undoManager.canRedo()).toBe(true);
                expect(builder.undoManager.redo()).toBe(true);
                expect(builder.chartType.getChartType()).toBe('column');

                builder.undoManager.destroy();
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

                builder.havingFilter.add('orders', (node) => {
                    node.setAggregate({func: 'sum'});
                    node.setOperator('>=');
                    node.setValue(10);
                });
                const havingSeed = (await builder.buildVSeed()) as VSeed;
                expect((havingSeed.dataset as unknown[]).length).toBe(2);

                builder.undoManager.destroy();
                builder.doc.destroy();
            } finally {
                await session.dispose();
            }
        });
    });

    describe('concurrency, AbortSignal cancellation, teardown, cardinality, large datasets, and snapshot pruning', () => {
        it('handles concurrent Promise.all queries on a fresh session, AbortSignal, and mid-load dispose', async () => {
            const session = createQueryResultVbiSession(makeSalesResult());
            try {
                const builder = session.createChartBuilder(
                    buildDefaultVbiDsl(session.prepared, session.connectorId),
                );

                // Concurrent initial queries share dataset connection cleanly
                const [r1, r2, r3] = await Promise.all([
                    builder.buildVSeed(),
                    builder.buildVSeed(),
                    builder.query(),
                ]);
                expect(((r1 as VSeed).dataset as unknown[]).length).toBe(4);
                expect(((r2 as VSeed).dataset as unknown[]).length).toBe(4);
                expect(r3.dataset).toHaveLength(4);

                // Pre-aborted AbortSignal rejects immediately
                const aborted = new AbortController();
                aborted.abort(new Error('cancelled'));
                await expect(builder.buildVSeed({signal: aborted.signal})).rejects.toThrow();

                builder.undoManager.destroy();
                builder.doc.destroy();
            } finally {
                await session.dispose();
            }

            // dispose() racing with an in-flight initial query resolves cleanly without throwing
            const racingSession = createQueryResultVbiSession(makeSalesResult());
            const racingBuilder = racingSession.createChartBuilder(
                buildDefaultVbiDsl(racingSession.prepared, racingSession.connectorId),
            );
            const inFlight = racingBuilder.buildVSeed().catch(() => null);
            await racingSession.dispose();
            await inFlight;
            racingBuilder.undoManager.destroy();
            racingBuilder.doc.destroy();
        });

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

                builder.undoManager.destroy();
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

                builder.chartType.changeChartType('column');
                const colSeed = (await builder.buildVSeed()) as VSeed;
                expect((colSeed.dataset as unknown[]).length).toBe(MAX_PIVOT_COL_GROUPS + 5);

                builder.undoManager.destroy();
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

        it('prunes newly-masked columns from whereFilter, havingFilter, and calculations during snapshot reconciliation', () => {
            const result: QueryResult = {
                columns: ['region', 'secret_email', 'orders', 'secret_salary'],
                rows: [['North', 'a@b.com', 10, 90000]],
                affected_rows: 0,
            };
            const unmaskedPrepared = prepareVbiDataset(result);
            const savedDsl = {
                ...buildDefaultVbiDsl(unmaskedPrepared, 'conn-1'),
                chartType: 'line',
                dimensions: [
                    {id: 'd_region', field: 'region', alias: 'region', encoding: 'xAxis' as const},
                    {
                        id: 'd_secret',
                        field: 'secret_email',
                        alias: 'secret_email',
                        encoding: 'color' as const,
                    },
                ],
                measures: [
                    {
                        id: 'm_orders',
                        field: 'orders',
                        alias: 'orders',
                        encoding: 'yAxis' as const,
                        aggregate: {func: 'sum' as const},
                    },
                    {
                        id: 'm_salary',
                        field: 'secret_salary',
                        alias: 'secret_salary',
                        encoding: 'yAxis' as const,
                        aggregate: {func: 'sum' as const},
                    },
                ],
                calculations: [
                    {
                        id: 'c_ok',
                        alias: 'Double Orders',
                        expr: 'm_orders * 2',
                        encoding: 'yAxis' as const,
                    },
                    {
                        id: 'c_masked',
                        alias: 'Leaked Ratio',
                        expr: 'm_salary / m_orders',
                        encoding: 'yAxis' as const,
                    },
                ],
                whereFilter: {
                    id: 'root',
                    op: 'and' as const,
                    conditions: [
                        {id: 'w1', field: 'region', op: '=', value: 'North'},
                        {id: 'w2', field: 'secret_email', op: '=', value: 'a@b.com'},
                        {
                            id: 'g1',
                            op: 'or' as const,
                            conditions: [{id: 'w3', field: 'secret_salary', op: '>', value: 50000}],
                        },
                    ],
                },
                havingFilter: {
                    id: 'root',
                    op: 'and' as const,
                    conditions: [
                        {
                            id: 'h1',
                            field: 'orders',
                            op: '>',
                            value: 5,
                            aggregate: {func: 'sum' as const},
                        },
                        {
                            id: 'h2',
                            field: 'secret_salary',
                            op: '>',
                            value: 1000,
                            aggregate: {func: 'sum' as const},
                        },
                    ],
                },
            };

            // Mask columns 1 (`secret_email`) and 3 (`secret_salary`) while SQL headers stay identical
            const maskedPrepared = prepareVbiDataset(result, new Set([1, 3]));
            const reconciled = reconcileVbiSnapshot(
                {dsl: savedDsl, columns: result.columns},
                result,
                maskedPrepared,
                'conn-2',
            );

            expect(reconciled.chartType).toBe('line');
            expect(reconciled.dimensions?.map((d) => ('field' in d ? d.field : ''))).toEqual([
                'region',
            ]);
            expect(reconciled.measures?.map((m) => ('field' in m ? m.field : ''))).toEqual([
                'orders',
            ]);
            expect(reconciled.calculations?.map((c) => c.id)).toEqual(['c_ok']);
            expect(reconciled.whereFilter?.conditions).toEqual([
                {id: 'w1', field: 'region', op: '=', value: 'North'},
            ]);
            expect(reconciled.havingFilter?.conditions).toEqual([
                {id: 'h1', field: 'orders', op: '>', value: 5, aggregate: {func: 'sum'}},
            ]);
        });
    });

    describe('precision and cardinality error clarity', () => {
        it('flags unsafe JavaScript integers returned as number values', () => {
            const result: QueryResult = {
                columns: ['label', 'snowflake_id'],
                rows: [['a', Number.MAX_SAFE_INTEGER + 100]],
                affected_rows: 0,
            };
            const prepared = prepareVbiDataset(result);
            expect(prepared.precisionWarningColumns).toEqual(['snowflake_id']);
        });

        it('includes the cell cap in PivotCardinalityError messages', () => {
            const error = new PivotCardinalityError({
                rowGroups: 400,
                colGroups: 80,
                cells: 32_000,
                maxRowGroups: MAX_PIVOT_ROW_GROUPS,
                maxColGroups: MAX_PIVOT_COL_GROUPS,
                maxCells: 25_000,
            });
            expect(error.message).toContain('32000 cells');
            expect(error.message).toContain('max 25000 cells');
        });
    });

    describe('CodeRabbit regression guards', () => {
        it('allocates stable field identities across all columns before excluding masked columns', () => {
            const result: QueryResult = {
                columns: ['id', 'id', 'id (2)'],
                rows: [['a', 'b', 'c']],
                affected_rows: 0,
            };

            const unmasked = prepareVbiDataset(result);
            expect(unmasked.columns.map((c) => c.field)).toEqual(['id', 'id (2)', 'id (2) (2)']);

            // Masking both `id` columns must NOT shift the 3rd column into `id (2)`
            const masked = prepareVbiDataset(result, new Set([0, 1]));
            expect(masked.columns.map((c) => c.field)).toEqual(['id (2) (2)']);

            // A saved snapshot referencing the 2nd column (`id (2)`) must be pruned rather than
            // silently rebinding to the 3rd column.
            const savedDsl = {
                ...buildDefaultVbiDsl(unmasked, 'conn-1'),
                dimensions: [
                    {id: 'd_second', field: 'id (2)', alias: 'id (2)', encoding: 'row' as const},
                ],
                measures: [
                    {
                        id: 'm_count',
                        field: unmasked.rowCountField!,
                        alias: unmasked.rowCountField!,
                        encoding: 'column' as const,
                        aggregate: {func: 'count' as const},
                    },
                ],
            };

            const reconciled = reconcileVbiSnapshot(
                {dsl: savedDsl, columns: result.columns},
                result,
                masked,
                'conn-2',
            );
            expect(reconciled.dimensions?.map((d) => ('field' in d ? d.field : ''))).toEqual([]);

            // Masking a column literally named "Row count" reserves its name for the synthetic count
            const maskedRowCount = prepareVbiDataset(
                {columns: ['Row count', 'region'], rows: [['x', 'North']], affected_rows: 0},
                new Set([0]),
                'Row count',
            );
            expect(maskedRowCount.rowCountField).toBe('Row count (2)');
        });

        it('safely retains arbitrary SQL column names such as __proto__ as own properties', async () => {
            const result: QueryResult = {
                columns: ['__proto__', 'amount'],
                rows: [
                    ['North', 10],
                    ['North', 15],
                    ['South', 20],
                ],
                affected_rows: 0,
            };

            const prepared = prepareVbiDataset(result);
            expect(Object.prototype.hasOwnProperty.call(prepared.rows[0], '__proto__')).toBe(true);
            expect(Object.keys(prepared.rows[0])).toEqual(['__proto__', 'amount']);
            expect(prepared.rows[0]['__proto__']).toBe('North');
            expect(prepared.rows[0].amount).toBe(10);

            const session = createQueryResultVbiSession(result);
            try {
                const builder = session.createChartBuilder(
                    buildDefaultVbiDsl(session.prepared, session.connectorId),
                );
                const vseed = (await builder.buildVSeed()) as VSeed;
                const dataset = vseed.dataset as Record<string, unknown>[];
                const dimId = builder.dimensions.toJSON()[0].id;
                const meaId = builder.measures.toJSON()[0].id;
                const byProto = new Map(dataset.map((row) => [row[dimId], row[meaId]]));

                expect(byProto.get('North')).toBe(25);
                expect(byProto.get('South')).toBe(20);

                builder.undoManager.destroy();
                builder.doc.destroy();
            } finally {
                await session.dispose();
            }
        });

        it('keeps the partial-scope notice on later pages even when has_more and truncated are false', () => {
            const finalPageResult: QueryResult = {
                columns: ['region', 'amount'],
                rows: [['West', 50]],
                affected_rows: 0,
                truncated: false,
                pagination: {
                    page: 2,
                    page_size: 100,
                    total_rows: 101,
                    has_more: false,
                },
            };

            expect(getPivotScope(finalPageResult)).toEqual({
                loaded: 1,
                hasMore: true,
                maskedColumns: 0,
            });
        });

        it('never coerces text values to null if numeric metadata is stale or mismatched, and skips unsourced expressions', () => {
            const intMeta: TableColumn[] = [
                {
                    name: 'x',
                    data_type: 'integer',
                    is_pk: false,
                    is_nullable: true,
                    is_auto_increment: false,
                },
            ];

            // Unsourced expression (`SELECT 'hello' AS x FROM nums`) with aligned column_sources
            const exprResult: QueryResult = {
                columns: ['x'],
                rows: [['hello']],
                affected_rows: 0,
                column_sources: [null],
            };
            expect(resolveSqlColumnMetadata(exprResult, 0, intMeta)).toBeUndefined();

            // Even without column_sources, non-numeric values fall back to string instead of null
            const textAliasedAsInt: QueryResult = {
                columns: ['x'],
                rows: [['hello'], ['world']],
                affected_rows: 0,
            };
            const prepared = prepareVbiDataset(textAliasedAsInt, new Set(), 'Row count', intMeta);
            expect(prepared.columns[0].fieldType).toBe('string');
            expect(prepared.rows[0].x).toBe('hello');
            expect(prepared.rows[1].x).toBe('world');
        });

        it('resets snapshot reconciliation when queryKey changes even if headers match', () => {
            const result: QueryResult = {
                columns: ['region', 'amount'],
                rows: [['North', 100]],
                affected_rows: 0,
            };
            const prepared = prepareVbiDataset(result);
            const savedDsl = {
                ...buildDefaultVbiDsl(prepared, 'conn-1'),
                chartType: 'column',
                whereFilter: {
                    id: 'root',
                    op: 'and' as const,
                    conditions: [{id: 'w1', field: 'region', op: '=', value: 'North'}],
                },
            };

            const sameQuery = reconcileVbiSnapshot(
                {dsl: savedDsl, columns: result.columns, queryKey: 'SELECT region, amount FROM a'},
                result,
                prepared,
                'conn-2',
                'SELECT region, amount FROM a',
            );
            expect(sameQuery.chartType).toBe('column');
            expect(sameQuery.whereFilter?.conditions).toHaveLength(1);

            const differentQuery = reconcileVbiSnapshot(
                {dsl: savedDsl, columns: result.columns, queryKey: 'SELECT region, amount FROM a'},
                result,
                prepared,
                'conn-2',
                'SELECT region, amount FROM b',
            );
            expect(differentQuery.chartType).toBe('pivotTable');
            expect(differentQuery.whereFilter?.conditions).toEqual([]);
        });

        it('does not silently truncate valid pivots above 1,000 aggregated tuples', async () => {
            const rows: unknown[][] = [];
            for (let r = 0; r < 120; r++) {
                for (let c = 0; c < 10; c++) {
                    rows.push([`R-${r}`, `C-${c}`, 1]);
                }
            }
            const result: QueryResult = {
                columns: ['row_key', 'col_key', 'val'],
                rows,
                affected_rows: 0,
            };
            const session = createQueryResultVbiSession(result);
            try {
                const builder = session.createChartBuilder(
                    buildDefaultVbiDsl(session.prepared, session.connectorId),
                );
                const vseed = (await builder.buildVSeed()) as VSeed;
                expect((vseed.dataset as unknown[]).length).toBe(1_200);
                builder.undoManager.destroy();
                builder.doc.destroy();
            } finally {
                await session.dispose();
            }
        });
    });
});
