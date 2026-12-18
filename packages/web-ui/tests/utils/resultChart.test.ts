import {describe, it, expect} from 'vitest';
import {
    BAR_GAP,
    MAX_BAR_SIZE,
    getBarCategoryGap,
    MAX_CHART_POINTS,
    MAX_CHART_SERIES,
    MAX_PIE_SLICES,
    RESULT_CHART_TYPES,
    buildTemporalFormatters,
    formatChartCount,
    formatChartShare,
    formatChartTick,
    formatChartValue,
    getChartTypeUnavailableReason,
    getSeriesDash,
    getSeriesShape,
    getSeriesSlots,
    shapePieSlices,
    toScatterPoints,
    truncateChartLabel,
    ROW_NUMBER,
    buildDefaultResultChartConfig,
    buildRowNumberFormatters,
    chartSeriesKey,
    getChartColumnLabels,
    classifyResultColumns,
    getChartUnavailableReason,
    getChartValueColumns,
    getIsolatedPoints,
    getSoleValueColumn,
    getResultChartScope,
    isNumericValue,
    isTemporalValue,
    reconcileResultChartConfig,
    barValueLabelsFit,
    getBarValueLabelColor,
    getBarValueLabelGap,
    getBarValueLabelWidth,
    setChartLabelColumn,
    shapeResultChartData,
    toggleChartValueColumn,
    DEFAULT_HISTOGRAM_BINS,
    MAX_HISTOGRAM_BINS,
    MIN_HISTOGRAM_BINS,
    buildResultHistogram,
    clampHistogramBins,
    formatHistogramBin,
    formatHistogramTicks,
    type ResultChartConfig,
} from '@/utils/resultChart';
import type {QueryResult} from '@/types/editor';

function makeResult(
    columns: string[],
    rows: unknown[][],
    overrides: Partial<QueryResult> = {},
): QueryResult {
    return {columns, rows, affected_rows: 0, ...overrides};
}

const sales = makeResult(
    ['id', 'region', 'revenue', 'cost'],
    [
        [1, 'North', 100, 40],
        [2, 'South', 200, 80],
        [3, 'East', 150, 60],
    ],
);

const monthly = makeResult(
    ['month', 'orders', 'revenue'],
    [
        ['2024-01-01', 10, '1200.50'],
        ['2024-02-01', 12, '1350.00'],
        ['2024-03-01', null, '990.10'],
    ],
);

describe('resultChart', () => {
    describe('RESULT_CHART_TYPES', () => {
        it('offers bar, line, area, scatter and pie charts', () => {
            expect(RESULT_CHART_TYPES).toEqual([
                'bar',
                'line',
                'area',
                'scatter',
                'pie',
                'histogram',
            ]);
        });
    });

    describe('isNumericValue', () => {
        it('accepts finite numbers, bigints and numeric strings', () => {
            expect(isNumericValue(42)).toBe(true);
            expect(isNumericValue(-1.5)).toBe(true);
            expect(isNumericValue(BigInt(9))).toBe(true);
            expect(isNumericValue('1200.50')).toBe(true);
            expect(isNumericValue('-3')).toBe(true);
            expect(isNumericValue('1e6')).toBe(true);
            expect(isNumericValue('0')).toBe(true);
            expect(isNumericValue('0.5')).toBe(true);
            expect(isNumericValue('-0.25')).toBe(true);
            expect(isNumericValue('.5')).toBe(true);
        });

        it('rejects zero-padded codes such as ZIP or phone numbers', () => {
            expect(isNumericValue('01234')).toBe(false);
            expect(isNumericValue('007')).toBe(false);
            expect(isNumericValue('-01')).toBe(false);
            expect(isNumericValue('00.5')).toBe(false);
        });

        it('rejects text, empty strings, booleans and non-finite numbers', () => {
            expect(isNumericValue('abc')).toBe(false);
            expect(isNumericValue('')).toBe(false);
            expect(isNumericValue('12 apples')).toBe(false);
            expect(isNumericValue(true)).toBe(false);
            expect(isNumericValue(Number.NaN)).toBe(false);
            expect(isNumericValue(Number.POSITIVE_INFINITY)).toBe(false);
            expect(isNumericValue(null)).toBe(false);
        });
    });

    describe('isTemporalValue', () => {
        it('matches ISO-like dates and timestamps', () => {
            expect(isTemporalValue('2024-01')).toBe(true);
            expect(isTemporalValue('2024-01-31')).toBe(true);
            expect(isTemporalValue('2024-01-31 10:15:00')).toBe(true);
            expect(isTemporalValue('2024-01-31T10:15:00.123Z')).toBe(true);
            expect(isTemporalValue('2024-01-31 10:15:00+00')).toBe(true);
            expect(isTemporalValue('2024-01-31T10:15:00+05:30')).toBe(true);
            expect(isTemporalValue('2024-01-31 10:15:00 UTC')).toBe(true);
        });

        it('rejects values that only start like a date', () => {
            expect(isTemporalValue('2024-01-01abc')).toBe(false);
            expect(isTemporalValue('2024-01-31 10:15:00 later')).toBe(false);
            expect(isTemporalValue('2024-01-31 (Wed)')).toBe(false);
        });

        it('rejects other values', () => {
            expect(isTemporalValue('North')).toBe(false);
            expect(isTemporalValue('2024')).toBe(false);
            expect(isTemporalValue(20240131)).toBe(false);
        });
    });

    describe('classifyResultColumns', () => {
        it('classifies numeric, temporal and text columns from loaded values', () => {
            expect(classifyResultColumns(sales)).toEqual(['numeric', 'text', 'numeric', 'numeric']);
            expect(classifyResultColumns(monthly)).toEqual(['temporal', 'numeric', 'numeric']);
        });

        it('ignores nulls and marks all-null columns as empty', () => {
            const result = makeResult(
                ['a', 'b'],
                [
                    [null, 1],
                    [null, null],
                ],
            );
            expect(classifyResultColumns(result)).toEqual(['empty', 'numeric']);
        });

        it('treats zero-padded codes as text', () => {
            const result = makeResult(['zip'], [['01234'], ['10115']]);
            expect(classifyResultColumns(result)).toEqual(['text']);
        });

        it('treats a column mixing numbers and text as text', () => {
            const result = makeResult(['mixed'], [[1], ['two']]);
            expect(classifyResultColumns(result)).toEqual(['text']);
        });

        it('classifies a result once and reuses it', () => {
            const result = makeResult(['a', 'b'], [['x', 1]]);
            const kinds = classifyResultColumns(result);
            expect(classifyResultColumns(result)).toBe(kinds);
            // A new result (a re-run or another page) is classified afresh.
            expect(classifyResultColumns(makeResult(['a', 'b'], [['x', 'y']]))).toEqual([
                'text',
                'text',
            ]);
        });

        it('looks only at the rows a chart can plot', () => {
            const rows: unknown[][] = Array.from({length: MAX_CHART_POINTS}, (_, i) => [i]);
            rows.push(['not a number']);
            expect(classifyResultColumns(makeResult(['n'], rows))).toEqual(['numeric']);
        });
    });

    describe('getChartValueColumns', () => {
        it('returns the indexes of numeric columns', () => {
            expect(getChartValueColumns(sales)).toEqual([0, 2, 3]);
        });
    });

    describe('getChartColumnLabels', () => {
        it('keeps unique names and numbers repeated ones from the second copy on', () => {
            expect(getChartColumnLabels(['id', 'name', 'id', 'total', 'id'])).toEqual([
                'id',
                'name',
                'id (2)',
                'total',
                'id (3)',
            ]);
            expect(getChartColumnLabels(sales.columns)).toEqual(sales.columns);
        });
    });

    describe('chartSeriesKey', () => {
        it('gives each column index its own key, apart from the label key', () => {
            expect(chartSeriesKey(0)).not.toBe(chartSeriesKey(1));
            expect(chartSeriesKey(0)).not.toBe('label');
        });
    });

    describe('getChartUnavailableReason', () => {
        it('reports results without rows or columns', () => {
            expect(getChartUnavailableReason(makeResult(['a'], []))).toBe('noRows');
            expect(getChartUnavailableReason(makeResult([], []))).toBe('noRows');
        });

        it('reports results without numeric columns', () => {
            const result = makeResult(['name', 'email'], [['Ada', 'ada@x.dev']]);
            expect(getChartUnavailableReason(result)).toBe('noNumeric');
        });

        it('returns null for chartable results', () => {
            expect(getChartUnavailableReason(sales)).toBeNull();
        });

        it('reports a single value with nothing to plot it against', () => {
            // SELECT COUNT(*) AS n FROM t
            expect(getChartUnavailableReason(makeResult(['n'], [[42]]))).toBe('singleValue');
            // An all-NULL column can't serve as X either.
            expect(getChartUnavailableReason(makeResult(['n', 'note'], [[42, null]]))).toBe(
                'singleValue',
            );
        });

        it('charts a single row when another column can go on X', () => {
            expect(getChartUnavailableReason(makeResult(['region', 'n'], [['North', 4]]))).toBe(
                null,
            );
            expect(getChartUnavailableReason(makeResult(['a', 'b'], [[1, 2]]))).toBeNull();
        });

        it('charts a single numeric column once there are several rows', () => {
            expect(getChartUnavailableReason(makeResult(['n'], [[1], [2]]))).toBeNull();
        });
    });

    describe('getChartTypeUnavailableReason', () => {
        // sales: id 0, region 1, revenue 2, cost 3
        const byRegion: ResultChartConfig = {
            type: 'bar',
            labelIndex: 1,
            valueIndices: [2, 3],
            columns: sales.columns,
        };

        it('draws any config as bars, lines or areas', () => {
            for (const type of ['bar', 'line', 'area'] as const) {
                expect(getChartTypeUnavailableReason(type, byRegion, sales)).toBeNull();
                expect(
                    getChartTypeUnavailableReason(
                        type,
                        {...byRegion, labelIndex: ROW_NUMBER},
                        sales,
                    ),
                ).toBeNull();
            }
        });

        describe('scatter', () => {
            it('plots a numeric X column against the Y columns', () => {
                const byCost = {...byRegion, labelIndex: 3, valueIndices: [2, 0]};
                expect(getChartTypeUnavailableReason('scatter', byCost, sales)).toBeNull();
                // monthly: orders (with a NULL) on X, revenue as DECIMAL strings on Y.
                const byOrders = {
                    ...byRegion,
                    labelIndex: 1,
                    valueIndices: [2],
                    columns: monthly.columns,
                };
                expect(getChartTypeUnavailableReason('scatter', byOrders, monthly)).toBeNull();
            });

            it('needs a numeric X column', () => {
                expect(getChartTypeUnavailableReason('scatter', byRegion, sales)).toBe(
                    'scatterNoNumericX',
                );
                const byMonth = {...byRegion, labelIndex: 0, valueIndices: [1]};
                expect(getChartTypeUnavailableReason('scatter', byMonth, monthly)).toBe(
                    'scatterNoNumericX',
                );
            });

            it('does not treat the row number or an all-NULL column as a numeric X', () => {
                expect(
                    getChartTypeUnavailableReason(
                        'scatter',
                        {...byRegion, labelIndex: ROW_NUMBER},
                        sales,
                    ),
                ).toBe('scatterNoNumericX');
                const result = makeResult(
                    ['note', 'a'],
                    [
                        [null, 1],
                        [null, 2],
                    ],
                );
                expect(
                    getChartTypeUnavailableReason(
                        'scatter',
                        {...byRegion, labelIndex: 0, valueIndices: [1]},
                        result,
                    ),
                ).toBe('scatterNoNumericX');
            });

            it('needs a row with a value on X and on a Y column', () => {
                const config: ResultChartConfig = {
                    type: 'scatter',
                    labelIndex: 0,
                    valueIndices: [1],
                    columns: ['x', 'y'],
                };
                const unpaired = makeResult(
                    ['x', 'y'],
                    [
                        [1, null],
                        [null, 2],
                    ],
                );
                expect(getChartTypeUnavailableReason('scatter', config, unpaired)).toBe(
                    'scatterNoPairs',
                );
                const onePair = makeResult(
                    ['x', 'y'],
                    [
                        [1, null],
                        [null, 2],
                        [3, 4],
                    ],
                );
                expect(getChartTypeUnavailableReason('scatter', config, onePair)).toBeNull();
            });

            it('draws when any one Y column has a pair', () => {
                const result = makeResult(
                    ['x', 'a', 'b'],
                    [
                        [1, null, 5],
                        [null, 2, null],
                    ],
                );
                const config: ResultChartConfig = {
                    type: 'scatter',
                    labelIndex: 0,
                    valueIndices: [1, 2],
                    columns: result.columns,
                };
                expect(getChartTypeUnavailableReason('scatter', config, result)).toBeNull();
                expect(
                    getChartTypeUnavailableReason(
                        'scatter',
                        {...config, valueIndices: [1]},
                        result,
                    ),
                ).toBe('scatterNoPairs');
            });
        });

        describe('pie', () => {
            const regions = (values: unknown[]) =>
                makeResult(
                    ['region', 'revenue'],
                    values.map((v, i) => [`r${i}`, v]),
                );
            const pie = (result: QueryResult, maxSlices?: number) =>
                getChartTypeUnavailableReason(
                    'pie',
                    {type: 'pie', labelIndex: 0, valueIndices: [1], columns: result.columns},
                    result,
                    maxSlices,
                );

            it('shows one label column and one value column', () => {
                expect(
                    getChartTypeUnavailableReason('pie', {...byRegion, valueIndices: [2]}, sales),
                ).toBeNull();
                expect(pie(regions([10, 20, 30]))).toBeNull();
            });

            it('shows a single value column', () => {
                expect(getChartTypeUnavailableReason('pie', byRegion, sales)).toBe(
                    'pieSeveralValues',
                );
                // Checked first: a negative value in another column is not the problem to fix.
                const mixed = makeResult(['region', 'a', 'b'], [['North', -1, 2]]);
                expect(
                    getChartTypeUnavailableReason(
                        'pie',
                        {type: 'pie', labelIndex: 0, valueIndices: [1, 2], columns: mixed.columns},
                        mixed,
                    ),
                ).toBe('pieSeveralValues');
            });

            it('refuses negative values', () => {
                expect(pie(regions([10, -5, 30]))).toBe('pieNotPositive');
                expect(pie(regions(['10.5', '-0.25']))).toBe('pieNotPositive');
            });

            it('needs at least one value above zero', () => {
                expect(pie(regions([0, 0, null]))).toBe('pieNotPositive');
            });

            it('gives NULLs and zeros no slice', () => {
                const values = [1, null, 0, 2, 3, 4, 5, 6, 7, 8];
                expect(values.filter((v) => typeof v === 'number' && v > 0)).toHaveLength(
                    MAX_PIE_SLICES,
                );
                expect(pie(regions(values))).toBeNull();
            });

            it('refuses more slices than it can colour apart', () => {
                const values = Array.from({length: MAX_PIE_SLICES + 1}, (_, i) => i + 1);
                expect(pie(regions(values))).toBe('pieTooManySlices');
                expect(pie(regions([1, 2, 3]), 2)).toBe('pieTooManySlices');
                expect(pie(regions([1, 2]), 2)).toBeNull();
            });

            it('looks only at the rows a chart can plot', () => {
                const values: unknown[] = Array.from({length: MAX_CHART_POINTS}, () => 0);
                values[0] = 1;
                values.push(-1);
                expect(pie(regions(values))).toBeNull();
            });
        });
    });

    describe('getSoleValueColumn', () => {
        it('returns the only numeric column, or null when there are several', () => {
            expect(getSoleValueColumn(makeResult(['region', 'n'], [['North', 4]]))).toBe(1);
            expect(getSoleValueColumn(sales)).toBeNull();
        });
    });

    describe('buildDefaultResultChartConfig', () => {
        it('uses the first text column as X with a bar chart, skipping id columns for Y', () => {
            expect(buildDefaultResultChartConfig(sales)).toEqual({
                type: 'bar',
                labelIndex: 1,
                valueIndices: [2],
                columns: sales.columns,
            });
        });

        it('prefers a date-like X column and starts as a line chart', () => {
            expect(buildDefaultResultChartConfig(monthly)).toEqual({
                type: 'line',
                labelIndex: 0,
                valueIndices: [1],
                columns: monthly.columns,
            });
        });

        it('uses the first column as X when every column is numeric', () => {
            const result = makeResult(
                ['year', 'total'],
                [
                    [2023, 10],
                    [2024, 20],
                ],
            );
            expect(buildDefaultResultChartConfig(result)).toMatchObject({
                type: 'bar',
                labelIndex: 0,
                valueIndices: [1],
            });
        });

        it('falls back to an id column when it is the only numeric column', () => {
            const result = makeResult(['user_id', 'name'], [[7, 'Ada']]);
            expect(buildDefaultResultChartConfig(result)).toMatchObject({
                labelIndex: 1,
                valueIndices: [0],
            });
        });

        it('plots a single numeric column by row number', () => {
            const result = makeResult(['amount'], [[5], [8], [3]]);
            expect(buildDefaultResultChartConfig(result)).toEqual({
                type: 'bar',
                labelIndex: ROW_NUMBER,
                valueIndices: [0],
                columns: result.columns,
            });
        });

        it('skips all-NULL columns when picking X', () => {
            const result = makeResult(
                ['note', 'a', 'b'],
                [
                    [null, 1, 2],
                    [null, 3, 4],
                ],
            );
            expect(buildDefaultResultChartConfig(result)).toMatchObject({
                labelIndex: 1,
                valueIndices: [2],
            });
        });

        it('returns null when there is nothing to plot', () => {
            expect(buildDefaultResultChartConfig(makeResult(['a'], []))).toBeNull();
            expect(buildDefaultResultChartConfig(makeResult(['n'], [[42]]))).toBeNull();
            expect(buildDefaultResultChartConfig(makeResult(['name'], [['Ada']]))).toBeNull();
        });
    });

    describe('reconcileResultChartConfig', () => {
        const stored: ResultChartConfig = {
            type: 'line',
            labelIndex: 1,
            valueIndices: [2, 3],
            columns: sales.columns,
        };

        it('builds defaults when nothing is stored', () => {
            expect(reconcileResultChartConfig(null, sales)).toEqual(
                buildDefaultResultChartConfig(sales),
            );
        });

        it('returns the same object when it still fits the result', () => {
            expect(reconcileResultChartConfig(stored, sales)).toBe(stored);
            // A re-run returns a new but equal column list.
            expect(
                reconcileResultChartConfig(stored, {...sales, columns: [...sales.columns]}),
            ).toBe(stored);
        });

        it('follows columns that moved', () => {
            const changed = makeResult(['cost', 'region', 'revenue'], [[1, 'North', 2]]);
            expect(reconcileResultChartConfig(stored, changed)).toEqual({
                type: 'line',
                labelIndex: 1,
                valueIndices: [2, 0],
                columns: changed.columns,
            });
        });

        it('keeps the bar value labels setting when columns move', () => {
            const changed = makeResult(['cost', 'region', 'revenue'], [[1, 'North', 2]]);
            expect(
                reconcileResultChartConfig({...stored, showValues: true}, changed)?.showValues,
            ).toBe(true);
        });

        it('drops value columns that disappeared', () => {
            const changed = makeResult(['region', 'revenue'], [['North', 1]]);
            expect(reconcileResultChartConfig(stored, changed)).toEqual({
                type: 'line',
                labelIndex: 0,
                valueIndices: [1],
                columns: changed.columns,
            });
        });

        it('drops value columns that are no longer numeric', () => {
            const changed = makeResult(
                ['id', 'region', 'revenue', 'cost'],
                [[1, 'North', 1, 'n/a']],
            );
            expect(reconcileResultChartConfig(stored, changed)?.valueIndices).toEqual([2]);
        });

        it('picks a new Y column when none of the stored ones remain', () => {
            const changed = makeResult(['region', 'profit'], [['North', 5]]);
            expect(reconcileResultChartConfig(stored, changed)).toEqual({
                type: 'line',
                labelIndex: 0,
                valueIndices: [1],
                columns: changed.columns,
            });
        });

        it('falls back to defaults but keeps the chart type when X disappeared', () => {
            const changed = makeResult(['country', 'revenue'], [['IT', 5]]);
            expect(reconcileResultChartConfig(stored, changed)).toEqual({
                type: 'line',
                labelIndex: 0,
                valueIndices: [1],
                columns: changed.columns,
            });
        });

        it('tells repeated column names apart when columns move', () => {
            const joined = makeResult(['id', 'name', 'id'], [[1, 'Ada', 10]]);
            const config: ResultChartConfig = {
                type: 'bar',
                labelIndex: 1,
                valueIndices: [2],
                columns: joined.columns,
            };
            // The second "id" is still the second "id" after a column is added in front.
            const moved = makeResult(['n', 'id', 'name', 'id'], [[0, 1, 'Ada', 10]]);
            expect(reconcileResultChartConfig(config, moved)).toMatchObject({
                labelIndex: 2,
                valueIndices: [3],
            });
        });

        it('starts over instead of plotting nothing when X holds the only numeric column', () => {
            const result = makeResult(['region', 'revenue'], [['North', 1]]);
            const stuck: ResultChartConfig = {
                type: 'line',
                labelIndex: 1,
                valueIndices: [],
                columns: result.columns,
            };
            expect(reconcileResultChartConfig(stuck, result)).toEqual({
                type: 'line',
                labelIndex: 0,
                valueIndices: [1],
                columns: result.columns,
            });

            const single = makeResult(['amount'], [[5], [8]]);
            expect(
                reconcileResultChartConfig({...stuck, labelIndex: 0, columns: ['amount']}, single),
            ).toMatchObject({labelIndex: ROW_NUMBER, valueIndices: [0]});
        });

        it('keeps plotting by row number when columns move', () => {
            const byRow: ResultChartConfig = {
                type: 'bar',
                labelIndex: ROW_NUMBER,
                valueIndices: [2],
                columns: sales.columns,
            };
            const moved = makeResult(['revenue', 'region'], [[1, 'North']]);
            expect(reconcileResultChartConfig(byRow, moved)).toMatchObject({
                labelIndex: ROW_NUMBER,
                valueIndices: [0],
            });
        });

        it('returns null for results that cannot be charted', () => {
            expect(reconcileResultChartConfig(stored, makeResult(['a'], []))).toBeNull();
            expect(reconcileResultChartConfig(stored, makeResult(['n'], [[42]]))).toBeNull();
        });
    });

    describe('toggleChartValueColumn', () => {
        const config: ResultChartConfig = {
            type: 'bar',
            labelIndex: 1,
            valueIndices: [2],
            columns: sales.columns,
        };

        it('adds and removes columns', () => {
            const added = toggleChartValueColumn(config, 3);
            expect(added.valueIndices).toEqual([2, 3]);
            expect(toggleChartValueColumn(added, 2).valueIndices).toEqual([3]);
        });

        it('never removes the last column', () => {
            expect(toggleChartValueColumn(config, 2)).toBe(config);
        });

        it('swaps the only column of a pie instead of adding one', () => {
            const pie: ResultChartConfig = {...config, type: 'pie'};
            expect(toggleChartValueColumn(pie, 3)).toEqual({...pie, valueIndices: [3]});
            expect(toggleChartValueColumn(pie, 2)).toBe(pie);
            // A pie switched from a chart with several columns keeps the one picked.
            const several: ResultChartConfig = {...pie, valueIndices: [2, 3]};
            expect(toggleChartValueColumn(several, 2).valueIndices).toEqual([2]);
            expect(toggleChartValueColumn(several, 0, 1).valueIndices).toEqual([0]);
        });

        it('never goes past the series limit', () => {
            const full: ResultChartConfig = {
                ...config,
                valueIndices: Array.from({length: MAX_CHART_SERIES}, (_, i) => i + 10),
            };
            expect(toggleChartValueColumn(full, 99)).toBe(full);
            expect(toggleChartValueColumn(config, 3, 1)).toBe(config);
        });
    });

    describe('setChartLabelColumn', () => {
        it('removes the new X column from Y and keeps the rest', () => {
            const config: ResultChartConfig = {
                type: 'bar',
                labelIndex: 1,
                valueIndices: [2, 3],
                columns: sales.columns,
            };
            expect(setChartLabelColumn(config, 2, sales)).toEqual({
                type: 'bar',
                labelIndex: 2,
                valueIndices: [3],
                columns: sales.columns,
            });
        });

        it('picks another Y column when X takes the only one', () => {
            const config: ResultChartConfig = {
                type: 'bar',
                labelIndex: 1,
                valueIndices: [2],
                columns: sales.columns,
            };
            expect(setChartLabelColumn(config, 2, sales)).toEqual({
                type: 'bar',
                labelIndex: 2,
                valueIndices: [3],
                columns: sales.columns,
            });
        });

        it('switches X to the row number and keeps every Y column', () => {
            const config: ResultChartConfig = {
                type: 'bar',
                labelIndex: 1,
                valueIndices: [2, 3],
                columns: sales.columns,
            };
            expect(setChartLabelColumn(config, ROW_NUMBER, sales)).toEqual({
                ...config,
                labelIndex: ROW_NUMBER,
            });
        });

        it('picks the second of two columns with the same name', () => {
            const joined = makeResult(
                ['id', 'id', 'total'],
                [
                    [1, 10, 5],
                    [2, 20, 6],
                ],
            );
            const config = buildDefaultResultChartConfig(joined)!;
            const next = setChartLabelColumn(config, 1, joined);
            expect(next.labelIndex).toBe(1);
            expect(shapeResultChartData(joined, next).map((p) => p.label)).toEqual(['10', '20']);
        });
    });

    describe('getResultChartScope', () => {
        it('reports loaded rows and pagination', () => {
            const paged = makeResult(['a', 'b'], [['x', 1]], {
                pagination: {page: 1, page_size: 1, total_rows: null, has_more: true},
            });
            expect(getResultChartScope(paged)).toEqual({
                plotted: 1,
                loaded: 1,
                capped: false,
                hasMore: true,
            });
        });

        it('reports a truncated result as having more rows', () => {
            const truncated = makeResult(['a'], [[1]], {truncated: true});
            expect(getResultChartScope(truncated).hasMore).toBe(true);
        });

        it('reports when the point cap applies', () => {
            const rows = Array.from({length: 5}, (_, i) => [`r${i}`, i]);
            expect(getResultChartScope(makeResult(['a', 'b'], rows), 3)).toEqual({
                plotted: 3,
                loaded: 5,
                capped: true,
                hasMore: false,
            });
        });
    });

    describe('shapeResultChartData', () => {
        const key = chartSeriesKey;

        it('maps rows to labelled points and converts numeric strings', () => {
            const config: ResultChartConfig = {
                type: 'line',
                labelIndex: 0,
                valueIndices: [2],
                columns: monthly.columns,
            };
            expect(shapeResultChartData(monthly, config)).toEqual([
                {label: '2024-01-01', [key(2)]: 1200.5},
                {label: '2024-02-01', [key(2)]: 1350},
                {label: '2024-03-01', [key(2)]: 990.1},
            ]);
        });

        it('plots several Y columns per point', () => {
            const config: ResultChartConfig = {
                type: 'bar',
                labelIndex: 1,
                valueIndices: [2, 3],
                columns: sales.columns,
            };
            expect(shapeResultChartData(sales, config)[1]).toEqual({
                label: 'South',
                [key(2)]: 200,
                [key(3)]: 80,
            });
        });

        it('keeps the values of columns that share a name apart', () => {
            const joined = makeResult(['name', 'total', 'total'], [['Ada', 1, 2]]);
            const config: ResultChartConfig = {
                type: 'bar',
                labelIndex: 0,
                valueIndices: [1, 2],
                columns: joined.columns,
            };
            expect(shapeResultChartData(joined, config)).toEqual([
                {label: 'Ada', [key(1)]: 1, [key(2)]: 2},
            ]);
        });

        it('labels points with their row number', () => {
            const config: ResultChartConfig = {
                type: 'bar',
                labelIndex: ROW_NUMBER,
                valueIndices: [2],
                columns: sales.columns,
            };
            expect(shapeResultChartData(sales, config)).toEqual([
                {label: '1', [key(2)]: 100},
                {label: '2', [key(2)]: 200},
                {label: '3', [key(2)]: 150},
            ]);
        });

        it('keeps a column named "label" apart from the X label', () => {
            const result = makeResult(['name', 'label'], [['Ada', 3]]);
            const config: ResultChartConfig = {
                type: 'bar',
                labelIndex: 0,
                valueIndices: [1],
                columns: result.columns,
            };
            expect(shapeResultChartData(result, config)).toEqual([{label: 'Ada', [key(1)]: 3}]);
        });

        it('keeps NULLs as missing values instead of plotting 0', () => {
            const config: ResultChartConfig = {
                type: 'line',
                labelIndex: 0,
                valueIndices: [1, 2],
                columns: monthly.columns,
            };
            expect(shapeResultChartData(monthly, config)[2]).toEqual({
                label: '2024-03-01',
                [key(1)]: null,
                [key(2)]: 990.1,
            });
        });

        it('keeps real zeros and handles sparse columns', () => {
            const sparse = makeResult(
                ['month', 'signups'],
                [
                    ['2024-01', 5],
                    ['2024-02', null],
                    ['2024-03', 0],
                    ['2024-04', undefined],
                    ['2024-05', '7'],
                    ['2024-06', BigInt(9)],
                ],
            );
            const config: ResultChartConfig = {
                type: 'line',
                labelIndex: 0,
                valueIndices: [1],
                columns: sparse.columns,
            };
            expect(shapeResultChartData(sparse, config).map((p) => p[key(1)])).toEqual([
                5,
                null,
                0,
                null,
                7,
                9,
            ]);
        });

        it('returns no points when the columns are gone', () => {
            const config: ResultChartConfig = {
                type: 'bar',
                labelIndex: 9,
                valueIndices: [2],
                columns: sales.columns,
            };
            expect(shapeResultChartData(sales, config)).toEqual([]);
            expect(
                shapeResultChartData(sales, {...config, labelIndex: 1, valueIndices: [9]}),
            ).toEqual([]);
        });

        it('caps the number of points', () => {
            const rows = Array.from({length: MAX_CHART_POINTS + 5}, (_, i) => [`r${i}`, i]);
            const config: ResultChartConfig = {
                type: 'bar',
                labelIndex: 0,
                valueIndices: [1],
                columns: ['a', 'b'],
            };
            const data = shapeResultChartData(makeResult(['a', 'b'], rows), config);
            expect(data).toHaveLength(MAX_CHART_POINTS);
            expect(data[data.length - 1].label).toBe(`r${MAX_CHART_POINTS - 1}`);
        });
    });

    describe('getIsolatedPoints', () => {
        it('finds values with no neighbour to draw a line to', () => {
            const data = [
                {label: 'a', v: 1},
                {label: 'b', v: null},
                {label: 'c', v: 3},
                {label: 'd', v: null},
                {label: 'e', v: 5},
                {label: 'f', v: 0},
            ];
            expect([...getIsolatedPoints(data, 'v')]).toEqual([0, 2]);
            expect(getIsolatedPoints([{label: 'a', v: 1}], 'v')).toEqual(new Set([0]));
            expect(getIsolatedPoints([], 'v').size).toBe(0);
        });
    });

    describe('toScatterPoints', () => {
        const key = chartSeriesKey(1);

        it('gives every point its X as a number', () => {
            const data = [
                {label: '1.5', [key]: 10},
                {label: '-2', [key]: 0},
                {label: '1200.50', [key]: 7},
            ];
            expect(toScatterPoints(data, key)).toEqual([
                {label: '1.5', [key]: 10, xValue: 1.5},
                {label: '-2', [key]: 0, xValue: -2},
                {label: '1200.50', [key]: 7, xValue: 1200.5},
            ]);
        });

        it('leaves out points with a NULL on either axis instead of placing them at 0', () => {
            const data = [
                {label: '', [key]: 4},
                {label: '3', [key]: null},
                {label: '5', [key]: 6},
            ];
            expect(toScatterPoints(data, key)).toEqual([{label: '5', [key]: 6, xValue: 5}]);
        });

        it('builds its points from the shaped result rows', () => {
            const config: ResultChartConfig = {
                type: 'scatter',
                labelIndex: 3,
                valueIndices: [2],
                columns: sales.columns,
            };
            const revenue = chartSeriesKey(2);
            const points = toScatterPoints(shapeResultChartData(sales, config), revenue);
            expect(points.map((p) => [p.xValue, p[revenue]])).toEqual([
                [40, 100],
                [80, 200],
                [60, 150],
            ]);
        });
    });

    describe('shapePieSlices', () => {
        it('gives each positive value a slice with its share, in row order', () => {
            const data = [
                {label: 'North', v: 30},
                {label: 'South', v: 10},
                {label: 'East', v: 60},
            ];
            expect(shapePieSlices(data, 'v')).toEqual([
                {label: 'North', value: 30, share: 0.3},
                {label: 'South', value: 10, share: 0.1},
                {label: 'East', value: 60, share: 0.6},
            ]);
        });

        it('gives NULLs, zeros and negative values no slice', () => {
            const data = [
                {label: 'a', v: null},
                {label: 'b', v: 0},
                {label: 'c', v: -4},
                {label: 'd', v: 2},
                {label: 'e', v: 6},
            ];
            expect(shapePieSlices(data, 'v')).toEqual([
                {label: 'd', value: 2, share: 0.25},
                {label: 'e', value: 6, share: 0.75},
            ]);
            expect(shapePieSlices([{label: 'a', v: 0}], 'v')).toEqual([]);
        });
    });

    describe('getSeriesSlots', () => {
        it('assigns slots by column, id-like columns last, skipping X', () => {
            // sales: id 0, region 1, revenue 2, cost 3
            expect([...getSeriesSlots(sales, 1)]).toEqual([
                [2, 0],
                [3, 1],
                [0, 2],
            ]);
            expect([...getSeriesSlots(sales, 2)]).toEqual([
                [3, 0],
                [0, 1],
            ]);
        });
    });

    describe('getSeriesDash', () => {
        it('keeps the first series solid and dashes the rest', () => {
            expect(getSeriesDash(0)).toBeUndefined();
            expect(getSeriesDash(1)).toMatch(/\d/);
            expect(getSeriesDash(1)).not.toBe(getSeriesDash(2));
        });
    });

    describe('getSeriesShape', () => {
        it('starts with a circle and gives every series up to the limit its own shape', () => {
            expect(getSeriesShape(0)).toBe('circle');
            const shapes = Array.from({length: MAX_CHART_SERIES}, (_, i) => getSeriesShape(i));
            expect(new Set(shapes).size).toBe(MAX_CHART_SERIES);
        });
    });

    describe('formatChartShare', () => {
        it('formats a share as a percentage for the locale', () => {
            expect(formatChartShare(0.425, 'en')).toBe('42.5%');
            expect(formatChartShare(1 / 3, 'en')).toBe('33.3%');
            expect(formatChartShare(0.425, 'de')).toMatch(/^42,5\s%$/);
            expect(formatChartShare(0.5, 'not a locale!')).toBe('50%');
        });
    });

    describe('formatChartValue', () => {
        it('groups digits and limits decimals', () => {
            expect(formatChartValue(1234567.891234, 'en')).toBe('1,234,567.8912');
            expect(formatChartValue(1234.5, 'de')).toBe('1.234,5');
        });

        it('shows a dash for missing values', () => {
            expect(formatChartValue(undefined, 'en')).toBe('—');
            expect(formatChartValue(null, 'en')).toBe('—');
            expect(formatChartValue(Number.NaN, 'en')).toBe('—');
        });

        it('falls back to English for an invalid locale', () => {
            expect(formatChartValue(1000, 'not a locale!')).toBe('1,000');
        });
    });

    describe('formatChartCount', () => {
        it('groups digits for the locale and falls back to English', () => {
            expect(formatChartCount(1234567, 'en')).toBe('1,234,567');
            expect(formatChartCount(1000, 'de')).toBe('1.000');
            expect(formatChartCount(1000, 'not a locale!')).toBe('1,000');
        });
    });

    describe('formatChartTick', () => {
        it('uses compact notation', () => {
            expect(formatChartTick(1500, 'en')).toBe('1.5K');
            expect(formatChartTick(2_000_000, 'en')).toBe('2M');
            expect(formatChartTick(12, 'en')).toBe('12');
            expect(formatChartTick('x', 'en')).toBe('');
        });
    });

    describe('truncateChartLabel', () => {
        it('shortens long labels with an ellipsis', () => {
            expect(truncateChartLabel('short')).toBe('short');
            expect(truncateChartLabel('a very long category name', 10)).toBe('a very lo…');
        });
    });

    describe('buildTemporalFormatters', () => {
        it('drops the year from day ticks within one year but keeps it in the tooltip', () => {
            const f = buildTemporalFormatters(['2024-01-05', '2024-02-10'], 'en');
            expect(f.tick('2024-01-05')).toBe('Jan 5');
            expect(f.full('2024-01-05')).toBe('Jan 5, 2024');
        });

        it('keeps the year when labels span several years', () => {
            const f = buildTemporalFormatters(['2023-12-31', '2024-01-01'], 'en');
            expect(f.tick('2023-12-31')).toBe('Dec 31, 2023');
        });

        it('formats month-only labels with their year', () => {
            const f = buildTemporalFormatters(['2024-01', '2024-02'], 'en');
            expect(f.tick('2024-02')).toBe('Feb 2024');
        });

        it('shows the time only when the data has one, without shifting time zones', () => {
            const f = buildTemporalFormatters(['2024-03-01 23:30:00', '2024-03-02 08:15:00'], 'en');
            expect(f.full('2024-03-01 23:30:00')).toMatch(/Mar 1, 2024.*11:30/);
            const midnight = buildTemporalFormatters(
                ['2024-03-01 00:00:00', '2024-03-02 00:00:00'],
                'en',
            );
            expect(midnight.tick('2024-03-01 00:00:00')).toBe('Mar 1');
        });

        it('treats month-start dates as monthly data', () => {
            const f = buildTemporalFormatters(['2024-01-01', '2024-02-01'], 'en');
            expect(f.tick('2024-02-01')).toBe('Feb 2024');
            expect(f.full('2024-02-01')).toBe('Feb 2024');
        });

        it('shows only the time on ticks for timestamps within one day', () => {
            const f = buildTemporalFormatters(['2024-05-01 00:00:00', '2024-05-01 09:30:00'], 'en');
            expect(f.tick('2024-05-01 09:30:00')).toBe('09:30 AM');
            expect(f.full('2024-05-01 09:30:00')).toMatch(/May 1, 2024.*09:30/);
        });

        it('shows seconds when timestamps differ by seconds', () => {
            const f = buildTemporalFormatters(
                ['2024-05-01 09:30:05', '2024-05-01 09:30:10', '2024-05-01 09:30:15'],
                'en',
            );
            expect(f.tick('2024-05-01 09:30:05')).toBe('09:30:05 AM');
            expect(f.tick('2024-05-01 09:30:10')).not.toBe(f.tick('2024-05-01 09:30:05'));
            expect(f.full('2024-05-01 09:30:15')).toMatch(/May 1, 2024.*09:30:15/);
        });

        it('leaves seconds out when every timestamp is on the minute', () => {
            const f = buildTemporalFormatters(['2024-05-01 09:30:00', '2024-05-01 09:31:00'], 'en');
            expect(f.tick('2024-05-01 09:31:00')).toBe('09:31 AM');
        });

        it('leaves unparseable labels unchanged', () => {
            const f = buildTemporalFormatters(['2024-01-05'], 'en');
            expect(f.tick('n/a')).toBe('n/a');
        });
    });

    describe('buildRowNumberFormatters', () => {
        it('groups digits on ticks and names the row in the tooltip', () => {
            const f = buildRowNumberFormatters('de', (row) => `Zeile ${row}`);
            expect(f.tick('1204')).toBe('1.204');
            expect(f.full('1204')).toBe('Zeile 1.204');
        });
    });

    describe('getBarCategoryGap', () => {
        it('falls back to a relative gap before the width is known', () => {
            expect(getBarCategoryGap(0, 5, 1)).toBe('10%');
            expect(getBarCategoryGap(600, 0, 1)).toBe('10%');
        });

        it('keeps the bars of one category together, capped in width', () => {
            // 6 categories in 600px: 100px bands, two 24px bars + 2px gap = 50px.
            const gap = getBarCategoryGap(600, 6, 2) as number;
            const band = 100;
            const barWidth = (band - 2 * gap - BAR_GAP) / 2;
            expect(barWidth).toBeCloseTo(MAX_BAR_SIZE);
        });

        it('makes room for a wider gap between the bars of one category', () => {
            // Value labels spread the bars 10px apart: 24 + 10 + 24 = 58px of a 100px band.
            const gap = getBarCategoryGap(600, 6, 2, 10) as number;
            expect((100 - 2 * gap - 10) / 2).toBeCloseTo(MAX_BAR_SIZE);
        });

        it('keeps some air when bars would be narrower than the cap', () => {
            expect(getBarCategoryGap(600, 60, 3)).toBeCloseTo(1);
        });
    });

    describe('histogram (#1862)', () => {
        const column = (values: unknown[]): QueryResult => ({
            columns: ['v'],
            rows: values.map((v) => [v]),
            affected_rows: 0,
        });
        const counts = (values: unknown[], bins: number) =>
            buildResultHistogram(column(values), 0, bins).bins.map((b) => b.count);

        describe('values exactly on a boundary', () => {
            it('counts an inner boundary in the interval that starts there', () => {
                // 0..100 in 10 intervals: every multiple of 10 is a boundary.
                const h = buildResultHistogram(column([0, 10, 20, 50, 90, 100]), 0, 10);
                expect(h.bins.map((b) => b.count)).toEqual([1, 1, 1, 0, 0, 1, 0, 0, 0, 2]);
            });

            it('counts the maximum in the last interval, which is closed', () => {
                const h = buildResultHistogram(column([0, 5, 10]), 0, 2);
                expect(h.bins).toMatchObject([
                    {start: 0, end: 5, count: 1, last: false},
                    {start: 5, end: 10, count: 2, last: true},
                ]);
            });

            it('places decimal boundaries where the labels say, despite float error', () => {
                // (0.3 - 0) / 0.1 is 2.9999999999999996, so floor() alone would put 0.3 in [0.2, 0.3).
                const values = [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1];
                const h = buildResultHistogram(column(values), 0, 10);
                expect(h.bins.map((b) => b.count)).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 1, 2]);
                for (const v of values) {
                    const bin = h.bins.find(
                        (b) => v >= b.start && (b.last ? v <= b.end : v < b.end),
                    );
                    expect(bin).toBeDefined();
                }
            });

            it('handles boundaries on both sides of zero', () => {
                // -10..10 in 4 intervals of 5: -5, 0 and 5 start an interval.
                expect(counts([-10, -5, 0, 5, 10], 4)).toEqual([1, 1, 1, 2]);
                expect(counts([-10, -5.0001, -5, -0.0001, 0], 2)).toEqual([2, 3]);
            });

            it('labels which ends an interval holds', () => {
                const [first, last] = buildResultHistogram(column([0, 5, 10]), 0, 2).bins;
                expect(formatHistogramBin(first, 'en')).toBe('[0, 5)');
                expect(formatHistogramBin(last, 'en')).toBe('[5, 10]');
                // A decimal comma would blur the ends.
                expect(formatHistogramBin({...first, end: 0.5}, 'de')).toBe('[0; 0,5)');
            });
        });

        it('keeps every interval label and tick distinct, however narrow', () => {
            const tenths = (lo: number, hi: number) =>
                buildResultHistogram(
                    column(Array.from({length: 11}, (_, i) => lo + ((hi - lo) * i) / 10)),
                    0,
                    10,
                ).bins;
            for (const bins of [tenths(0, 0.001), tenths(1_000_000, 1_000_010), tenths(0, 1e-9)]) {
                const labels = bins.map((b) => formatHistogramBin(b, 'en'));
                expect(new Set(labels).size).toBe(10);
                expect(new Set(formatHistogramTicks(bins, 'en')).size).toBe(10);
            }
            expect(formatHistogramBin(tenths(0, 0.001)[1], 'en')).toBe('[0.0001, 0.0002)');
            expect(formatHistogramTicks(tenths(1_000_000, 1_000_010), 'en')[1]).toBe('1000001');
            // Grouping commas would read as the separator.
            expect(formatHistogramBin(tenths(1000, 5000)[0], 'en')).toBe('[1000, 1400)');
            // Compact ticks when they stay distinct.
            expect(formatHistogramTicks(tenths(1000, 5000), 'en')[1]).toBe('1.4K');
        });

        it('splits ranges wider than the largest double', () => {
            for (const values of [
                [-1e308, 1e308],
                [0, 1e308],
                [-1.7e308, 0, 1.7e308],
            ]) {
                const h = buildResultHistogram(column(values), 0, 10);
                const edges = [h.bins[0].start, ...h.bins.map((b) => b.end)];
                for (const edge of edges) expect(Number.isFinite(edge)).toBe(true);
                for (let i = 1; i < edges.length; i++)
                    expect(edges[i]).toBeGreaterThan(edges[i - 1]);
                expect(h.bins[0].count).toBe(1);
                expect(h.bins[9].count).toBe(1);
                expect(h.bins.reduce((sum, b) => sum + b.count, 0)).toBe(values.length);
            }
        });

        it('keeps the edges of a range only a few doubles wide, with no empty-width intervals', () => {
            for (const values of [
                [0.123456789, 0.12345678900000001],
                [0, 5e-324],
                [1, 1 + 1e-15],
            ]) {
                const h = buildResultHistogram(column(values), 0, 10);
                const last = h.bins[h.bins.length - 1];
                expect(h.bins[0].start).toBe(values[0]);
                expect(last.end).toBe(values[1]);
                for (const bin of h.bins) expect(bin.end).toBeGreaterThan(bin.start);
                // Two neighbouring doubles leave one interval, holding both.
                expect(h.bins.map((b) => b.count)).toEqual(
                    h.bins.length === 1 ? [2] : [1, ...Array(h.bins.length - 2).fill(0), 1],
                );
                expect(last.last).toBe(true);
            }
        });

        it('labels the exact boundary the counting used', () => {
            // 1/3 is printed as 0.3333, so the boundary is 0.3333 itself and 0.3333 starts the second interval.
            const h = buildResultHistogram(column([0, 0.3333, 1]), 0, 3);
            expect(h.bins.map((b) => formatHistogramBin(b, 'en'))).toEqual([
                '[0, 0.3333)',
                '[0.3333, 0.6667)',
                '[0.6667, 1]',
            ]);
            expect(h.bins.map((b) => b.count)).toEqual([1, 1, 1]);
            // The ends round outwards, so the minimum and maximum stay inside the labels.
            const ends = buildResultHistogram(column([0.123456, 0.987654]), 0, 2).bins;
            expect(ends.map((b) => formatHistogramBin(b, 'en'))).toEqual([
                '[0.1234, 0.5556)',
                '[0.5556, 0.9877]',
            ]);
        });

        it('prints every edge in full when a rounded interval is a little narrower', () => {
            // 0..0.09995 in 10 intervals rounds to edges like 0.01999 and 0.02999,
            // one 0.01 wide: its width alone would print them as 0.02 and 0.03.
            const h = buildResultHistogram(column([0, 0.09995]), 0, 10);
            for (const bin of h.bins) {
                const [start, end] = formatHistogramBin(bin, 'en').slice(1, -1).split(', ');
                expect([Number(start), Number(end)]).toEqual([bin.start, bin.end]);
            }
            expect(formatHistogramBin(h.bins[2], 'en')).toBe('[0.01999, 0.02999)');
        });

        it('prints tiny edges in full in scientific notation too', () => {
            const h = buildResultHistogram(column([0, 9.995e-23]), 0, 10);
            expect(formatHistogramBin(h.bins[2], 'en')).toBe('[1.999E-23, 2.999E-23)');
        });

        it('labels very small ranges in scientific notation', () => {
            const h = buildResultHistogram(column([0, 5e-23, 1e-22]), 0, 3);
            const labels = h.bins.map((b) => formatHistogramBin(b, 'en'));
            expect(labels).toEqual(['[0, 3.33E-23)', '[3.33E-23, 6.67E-23)', '[6.67E-23, 1E-22]']);
            expect(new Set(formatHistogramTicks(h.bins, 'en')).size).toBe(3);
            expect(h.bins.map((b) => b.count)).toEqual([1, 1, 1]);
        });

        it('counts every included value exactly once', () => {
            const values = Array.from({length: 997}, (_, i) => ((i * 7919) % 1000) / 7 - 50);
            const h = buildResultHistogram(column(values), 0, 13);
            expect(h.included).toBe(997);
            expect(h.bins.reduce((sum, b) => sum + b.count, 0)).toBe(997);
            expect(h.bins).toHaveLength(13);
        });

        it('skips NULLs and values that are not finite numbers', () => {
            const h = buildResultHistogram(column([1, null, undefined, '1e999', 'abc', 2]), 0, 2);
            expect(h.included).toBe(2);
            expect(h.skipped).toBe(4);
            expect(h.bins.map((b) => b.count)).toEqual([1, 1]);
        });

        it('reads exact numerics sent as strings and bigints', () => {
            expect(counts(['1', '2.0', BigInt(3)], 3)).toEqual([1, 1, 1]);
        });

        it('gives a constant column a single interval', () => {
            const h = buildResultHistogram(column([7, 7, null, 7]), 0, 10);
            expect(h.bins).toMatchObject([{start: 7, end: 7, count: 3, last: true}]);
            expect(formatHistogramBin(h.bins[0], 'en')).toBe('[7, 7]');
        });

        it('has no intervals when nothing can be counted', () => {
            const h = buildResultHistogram(column([null, '1e999']), 0, 10);
            expect(h).toEqual({bins: [], included: 0, skipped: 2});
        });

        it('only reads the rows a chart plots', () => {
            const values = [...Array.from({length: MAX_CHART_POINTS}, () => 1), 1_000_000];
            const h = buildResultHistogram(column(values), 0, 10);
            expect(h.included).toBe(MAX_CHART_POINTS);
            expect(h.bins).toHaveLength(1);
        });

        it('keeps the bin count whole and in range', () => {
            expect(clampHistogramBins(undefined)).toBe(DEFAULT_HISTOGRAM_BINS);
            expect(clampHistogramBins(Number.NaN)).toBe(DEFAULT_HISTOGRAM_BINS);
            expect(clampHistogramBins(0)).toBe(MIN_HISTOGRAM_BINS);
            expect(clampHistogramBins(-4)).toBe(MIN_HISTOGRAM_BINS);
            expect(clampHistogramBins(7.6)).toBe(8);
            expect(clampHistogramBins(10_000)).toBe(MAX_HISTOGRAM_BINS);
            // A stored config out of range is drawn with a safe count.
            expect(buildResultHistogram(column([0, 1]), 0, 1e6).bins).toHaveLength(
                MAX_HISTOGRAM_BINS,
            );
        });

        describe('config', () => {
            const result: QueryResult = {
                columns: ['region', 'latency', 'size', 'email'],
                rows: [
                    ['a', 1, 10, 5],
                    ['b', 2, null, 6],
                ],
                affected_rows: 0,
            };
            const config: ResultChartConfig = {
                type: 'histogram',
                labelIndex: 0,
                valueIndices: [1],
                columns: result.columns,
                bins: 12,
            };

            it('keeps the bin count when columns move', () => {
                const moved = {
                    ...result,
                    columns: ['latency', 'region', 'size', 'email'],
                    rows: result.rows.map(([region, latency, ...rest]) => [
                        latency,
                        region,
                        ...rest,
                    ]),
                };
                expect(reconcileResultChartConfig(config, moved)).toEqual({
                    ...config,
                    labelIndex: 1,
                    valueIndices: [0],
                    columns: moved.columns,
                });
            });

            it('swaps the counted column instead of adding one', () => {
                expect(toggleChartValueColumn(config, 2).valueIndices).toEqual([2]);
                expect(toggleChartValueColumn(config, 1)).toBe(config);
            });

            it('can count the column that was on the X axis', () => {
                const onX = {...config, labelIndex: 2};
                expect(toggleChartValueColumn(onX, 2)).toEqual({
                    ...onX,
                    labelIndex: ROW_NUMBER,
                    valueIndices: [2],
                });
            });

            it('says why a histogram cannot be drawn', () => {
                expect(getChartTypeUnavailableReason('histogram', config, result)).toBeNull();
                expect(
                    getChartTypeUnavailableReason(
                        'histogram',
                        {...config, valueIndices: [1, 2]},
                        result,
                    ),
                ).toBe('histogramSeveralValues');
                expect(
                    getChartTypeUnavailableReason(
                        'histogram',
                        {...config, valueIndices: [3]},
                        result,
                        MAX_PIE_SLICES,
                        new Set([3]),
                    ),
                ).toBe('histogramMasked');
                const infinite = {...result, rows: [['a', '1e999', 1, 1]]};
                expect(getChartTypeUnavailableReason('histogram', config, infinite)).toBe(
                    'histogramNoValues',
                );
                // Masking only limits the histogram: a bar chart is unchanged here.
                expect(
                    getChartTypeUnavailableReason(
                        'bar',
                        config,
                        result,
                        MAX_PIE_SLICES,
                        new Set([1]),
                    ),
                ).toBeNull();
            });
        });
    });

    describe('bar value labels', () => {
        const points = [
            {label: 'a', v: 1200, w: -5},
            {label: 'b', v: null, w: 0},
        ];

        it('measures the widest locale-formatted value, skipping NULLs', () => {
            // "1,200" is 5 characters: 5 * 6 + 4.
            expect(getBarValueLabelWidth(points, ['v', 'w'], 'en')).toBe(34);
            expect(getBarValueLabelWidth([{label: 'a', v: 1234567.5}], ['v'], 'en')).toBe(70);
            expect(getBarValueLabelWidth([{label: 'a', v: null}], ['v'], 'en')).toBe(4);
        });

        it('spreads grouped bars to a label width between centres', () => {
            expect(getBarValueLabelGap(34)).toBe(10);
            expect(getBarValueLabelGap(16)).toBe(BAR_GAP);
        });

        it('fits one label per series in each category band', () => {
            // 2 categories of 200px: two 34px labels, bars 24 + 10 + 24 = 58px.
            expect(barValueLabelsFit(400, 2, 2, 34)).toBe(true);
            // 2 categories of 60px: two labels need 68px.
            expect(barValueLabelsFit(120, 2, 2, 34)).toBe(false);
            // One series: the label only has to fit its band.
            expect(barValueLabelsFit(68, 2, 1, 34)).toBe(true);
            expect(barValueLabelsFit(66, 2, 1, 34)).toBe(false);
            // A single bar narrower than MAX_BAR_SIZE still takes a short label.
            expect(barValueLabelsFit(536, 20, 1, 16)).toBe(true);
        });

        it('keeps the spread group inside the band margins', () => {
            // Band 100px: labels 3 * 30 = 90 fit, but bars 3 * 24 + 2 * 6 = 84 > 80.
            expect(barValueLabelsFit(100, 1, 3, 30)).toBe(false);
        });

        it('uses the series colour only when it passes AA on the surface', () => {
            expect(getBarValueLabelColor('#ffcc00', '#000000', '#eeeeee')).toBe('#ffcc00');
            expect(getBarValueLabelColor('#222222', '#000000', '#eeeeee')).toBe('#eeeeee');
            // Not a hex colour: contrast unknown, so the text colour.
            expect(getBarValueLabelColor('var(--x)', '#000000', '#eeeeee')).toBe('#eeeeee');
        });

        it('does not fit before the plot is measured', () => {
            expect(barValueLabelsFit(0, 2, 1, 34)).toBe(false);
            expect(barValueLabelsFit(400, 0, 1, 34)).toBe(false);
        });
    });
});
