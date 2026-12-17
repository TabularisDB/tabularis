import {useId, useMemo, type ReactNode} from 'react';
import {Select} from '@/components/ui/Select';
import {useTranslation} from 'react-i18next';
import clsx from 'clsx';
import {
    ChartArea,
    ChartColumn,
    ChartColumnBig,
    ChartLine,
    ChartPie,
    ChartScatter,
} from 'lucide-react';
import {useChartPalette} from '@/hooks/useChartPalette';
import {useMaskedColumns} from '@/hooks/useMaskedColumns';
import {usePrefersReducedMotion} from '@/hooks/usePrefersReducedMotion';
import {ResultChartPlot, type ResultChartSeries} from './ResultChartPlot';
import {SeriesKey} from './SeriesKey';
import type {QueryResult} from '@/types/editor';
import {
    MAX_CHART_SERIES,
    MAX_HISTOGRAM_BINS,
    MAX_PIE_SLICES,
    MIN_HISTOGRAM_BINS,
    RESULT_CHART_TYPES,
    ROW_NUMBER,
    buildResultHistogram,
    buildRowNumberFormatters,
    buildTemporalFormatters,
    chartSeriesKey,
    clampHistogramBins,
    classifyResultColumns,
    formatChartCount,
    formatHistogramBin,
    formatHistogramTicks,
    getChartColumnLabels,
    getChartTypeUnavailableReason,
    getChartUnavailableReason,
    getResultChartScope,
    getSeriesDash,
    getSeriesShape,
    getSeriesSlots,
    getSoleValueColumn,
    reconcileResultChartConfig,
    setChartLabelColumn,
    shapeResultChartData,
    toggleChartValueColumn,
    type ChartTypeUnavailableReason,
    type ChartUnavailableReason,
    type ResultChartConfig,
    type ResultChartType,
} from '@/utils/resultChart';

export interface ResultChartProps {
    result: QueryResult;
    /** Stored config for this result; null means "use the defaults". */
    config: ResultChartConfig | null;
    onConfigChange: (config: ResultChartConfig) => void;
    /** Switches the panel back to the grid (offered from the empty states). */
    onShowGrid?: () => void;
    /** A refresh is running: keep the chart, dimmed, instead of blanking it. */
    isRefreshing?: boolean;
    /** Table and connection of the result, for the column masking overrides. */
    tableName?: string | null;
    connectionId?: string | null;
}

const FOCUS_RING =
    'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus';

const CHART_TYPES: Record<ResultChartType, {labelKey: string; icon: typeof ChartColumn}> = {
    bar: {labelKey: 'editor.resultChart.typeBar', icon: ChartColumn},
    line: {labelKey: 'editor.resultChart.typeLine', icon: ChartLine},
    area: {labelKey: 'editor.resultChart.typeArea', icon: ChartArea},
    scatter: {labelKey: 'editor.resultChart.typeScatter', icon: ChartScatter},
    pie: {labelKey: 'editor.resultChart.typePie', icon: ChartPie},
    histogram: {labelKey: 'editor.resultChart.typeHistogram', icon: ChartColumnBig},
};

const EMPTY_STATES: Record<
    ChartUnavailableReason | ChartTypeUnavailableReason,
    {titleKey: string; hintKey?: string}
> = {
    noRows: {titleKey: 'editor.resultChart.emptyNoRowsTitle'},
    noNumeric: {
        titleKey: 'editor.resultChart.emptyNoNumericTitle',
        hintKey: 'editor.resultChart.emptyNoNumericHint',
    },
    singleValue: {
        titleKey: 'editor.resultChart.emptySingleValueTitle',
        hintKey: 'editor.resultChart.emptySingleValueHint',
    },
    scatterNoNumericX: {
        titleKey: 'editor.resultChart.emptyScatterNoNumericXTitle',
        hintKey: 'editor.resultChart.emptyScatterNoNumericXHint',
    },
    scatterNoPairs: {
        titleKey: 'editor.resultChart.emptyScatterNoPairsTitle',
        hintKey: 'editor.resultChart.emptyScatterNoPairsHint',
    },
    pieSeveralValues: {
        titleKey: 'editor.resultChart.emptyPieSeveralValuesTitle',
        hintKey: 'editor.resultChart.emptyPieSeveralValuesHint',
    },
    pieNotPositive: {
        titleKey: 'editor.resultChart.emptyPieNotPositiveTitle',
        hintKey: 'editor.resultChart.emptyPieNotPositiveHint',
    },
    pieTooManySlices: {
        titleKey: 'editor.resultChart.emptyPieTooManySlicesTitle',
        hintKey: 'editor.resultChart.emptyPieTooManySlicesHint',
    },
    histogramSeveralValues: {
        titleKey: 'editor.resultChart.emptyHistogramSeveralValuesTitle',
        hintKey: 'editor.resultChart.emptyHistogramSeveralValuesHint',
    },
    histogramMasked: {
        titleKey: 'editor.resultChart.emptyHistogramMaskedTitle',
        hintKey: 'editor.resultChart.emptyHistogramMaskedHint',
    },
    histogramNoValues: {
        titleKey: 'editor.resultChart.emptyHistogramNoValuesTitle',
        hintKey: 'editor.resultChart.emptyHistogramNoValuesHint',
    },
};

/** Why there is no chart to show, in place of the plot. */
function ChartMessage({
    icon: Icon,
    title,
    hint,
    children,
}: {
    icon: typeof ChartColumn;
    title: string;
    hint?: string;
    children?: ReactNode;
}) {
    return (
        <div className="flex-1 min-h-0 flex flex-col items-center justify-center gap-2 px-6 text-center">
            <Icon size={28} aria-hidden="true" className="text-muted" />
            <p className="text-sm font-medium text-secondary">{title}</p>
            {hint && <p className="text-xs text-muted max-w-sm">{hint}</p>}
            {children}
        </div>
    );
}

/** Chart of the loaded rows of a query result, with type and axis pickers. */
export function ResultChart({
    result,
    config,
    onConfigChange,
    onShowGrid,
    isRefreshing = false,
    tableName,
    connectionId,
}: ResultChartProps) {
    const {t, i18n} = useTranslation();
    const locale = i18n?.language || 'en';
    const palette = useChartPalette();
    // Columns the grid masks: a histogram never counts them.
    const maskedColumns = useMaskedColumns(result.columns, tableName, connectionId);
    const reducedMotion = usePrefersReducedMotion();
    const xSelectId = useId();
    const yLabelId = useId();
    const captionId = useId();
    const binsInputId = useId();

    const unavailable = useMemo(() => getChartUnavailableReason(result), [result]);
    const effective = useMemo(() => reconcileResultChartConfig(config, result), [config, result]);
    const data = useMemo(
        () => (effective ? shapeResultChartData(result, effective) : []),
        [result, effective],
    );
    const labels = useMemo(() => getChartColumnLabels(result.columns), [result.columns]);
    const xAxisOptions = useMemo(
        () => [String(ROW_NUMBER), ...labels.map((_, index) => String(index))],
        [labels],
    );
    const xAxisLabels = useMemo(
        () => ({
            [String(ROW_NUMBER)]: t('editor.resultChart.rowNumber'),
            ...Object.fromEntries(labels.map((label, index) => [String(index), label])),
        }),
        [labels, t],
    );
    const labelIsTemporal = useMemo(
        () => !!effective && classifyResultColumns(result)[effective.labelIndex] === 'temporal',
        [result, effective],
    );
    const byRow = effective?.labelIndex === ROW_NUMBER;
    const labelFormat = useMemo(() => {
        if (byRow) {
            return buildRowNumberFormatters(locale, (row) =>
                t('editor.resultChart.rowLabel', {row}),
            );
        }
        return labelIsTemporal
            ? buildTemporalFormatters(
                  data.map((d) => d.label),
                  locale,
              )
            : null;
    }, [byRow, labelIsTemporal, data, locale, t]);
    const isHistogram = effective?.type === 'histogram';
    const slots = useMemo(
        () =>
            effective
                ? // A histogram has no X axis: every numeric column can be counted.
                  getSeriesSlots(result, isHistogram ? ROW_NUMBER : effective.labelIndex)
                : new Map<number, number>(),
        [result, effective, isHistogram],
    );
    // Every slice needs its own colour, so a theme with fewer lowers the limit.
    const maxSlices = Math.max(1, Math.min(MAX_PIE_SLICES, palette.categorical.length));
    const typeReasons = useMemo(() => {
        const reasons = new Map<ResultChartType, ChartTypeUnavailableReason>();
        if (!effective) return reasons;
        for (const type of RESULT_CHART_TYPES) {
            const reason = getChartTypeUnavailableReason(
                type,
                effective,
                result,
                maxSlices,
                maskedColumns,
            );
            if (reason) reasons.set(type, reason);
        }
        return reasons;
    }, [effective, result, maxSlices, maskedColumns]);
    const bins = clampHistogramBins(effective?.bins);
    const histogram = useMemo(
        () =>
            effective && isHistogram && !typeReasons.has('histogram')
                ? buildResultHistogram(result, effective.valueIndices[0], bins)
                : null,
        [result, effective, isHistogram, typeReasons, bins],
    );
    const histogramData = useMemo(
        () =>
            histogram && effective
                ? histogram.bins.map((bin) => ({
                      label: formatHistogramBin(bin, locale),
                      [chartSeriesKey(effective.valueIndices[0])]: bin.count,
                  }))
                : [],
        [histogram, effective, locale],
    );
    // Ticks show where each interval starts; the tooltip names the whole interval.
    const histogramFormat = useMemo(() => {
        if (!histogram) return null;
        const ticks = formatHistogramTicks(histogram.bins, locale);
        const starts = new Map(histogramData.map((point, i) => [point.label, ticks[i]]));
        return {
            tick: (label: string) => starts.get(label) ?? label,
            full: (label: string) => label,
        };
    }, [histogram, histogramData, locale]);

    if (unavailable || !effective) {
        const {titleKey, hintKey} = EMPTY_STATES[unavailable ?? 'noNumeric'];
        return (
            <ChartMessage
                icon={ChartColumn}
                title={t(titleKey)}
                hint={hintKey ? t(hintKey) : undefined}
            >
                {onShowGrid && (
                    <button
                        type="button"
                        onClick={onShowGrid}
                        className={clsx(
                            'mt-1 px-2.5 py-1 text-xs rounded border border-strong text-secondary hover:text-primary hover:bg-surface-secondary transition-colors',
                            FOCUS_RING,
                        )}
                    >
                        {t('editor.resultChart.showGrid')}
                    </button>
                )}
            </ChartMessage>
        );
    }

    const scope = getResultChartScope(result);
    // Passed as strings: these keys have no plural forms, so i18next uses them as written.
    const plotted = formatChartCount(scope.plotted, locale);
    const chartType = effective.type;
    // Map iteration follows slot order.
    const yCandidates = [...slots.keys()];
    const colorFor = (index: number) =>
        palette.categorical[(slots.get(index) ?? 0) % palette.categorical.length];
    const visible = yCandidates.filter((index) => effective.valueIndices.includes(index));
    // Colour follows the column; the dash and the marker shape follow the
    // visible order, so the first line drawn is always solid.
    const dashFor = (index: number) =>
        chartType === 'line' || chartType === 'area'
            ? getSeriesDash(visible.indexOf(index))
            : undefined;
    const shapeFor = (index: number) =>
        chartType === 'scatter' ? getSeriesShape(visible.indexOf(index)) : undefined;
    const series: ResultChartSeries[] = visible.map((index) => ({
        key: chartSeriesKey(index),
        // A histogram plots how many rows fall in each interval of the column.
        name: chartType === 'histogram' ? t('editor.resultChart.histogramCount') : labels[index],
        color: colorFor(index),
        dash: dashFor(index),
        shape: shapeFor(index),
    }));
    // A custom theme with fewer distinct colours lowers the limit so colours never repeat.
    const maxSeries = Math.max(1, Math.min(MAX_CHART_SERIES, palette.categorical.length));
    // A pie or a histogram swaps its single column instead of adding one, so it has no limit to reach.
    const atSeriesLimit =
        chartType !== 'pie' &&
        chartType !== 'histogram' &&
        effective.valueIndices.length >= maxSeries;
    const typeReason = typeReasons.get(chartType);
    const typeHintKey = typeReason && EMPTY_STATES[typeReason].hintKey;
    // The only numeric column can't go on X: nothing would be left to plot.
    const soleValue = getSoleValueColumn(result);
    const xName = byRow ? t('editor.resultChart.rowNumber') : labels[effective.labelIndex];

    return (
        <div className="flex-1 min-h-0 flex flex-col">
            <div className="flex items-center gap-x-4 gap-y-1.5 px-3 py-1.5 bg-elevated border-b border-default flex-wrap text-[11px] shrink-0">
                <div
                    role="group"
                    aria-label={t('editor.resultChart.chartType')}
                    className="flex items-center bg-surface-secondary rounded border border-strong overflow-hidden"
                >
                    {RESULT_CHART_TYPES.map((type, i) => {
                        const {labelKey, icon: Icon} = CHART_TYPES[type];
                        const active = chartType === type;
                        const reason = typeReasons.get(type);
                        return (
                            <button
                                key={type}
                                type="button"
                                aria-pressed={active}
                                // Still selectable: the chart then says how to make it fit.
                                title={
                                    reason
                                        ? t(EMPTY_STATES[reason].titleKey, {max: maxSlices})
                                        : undefined
                                }
                                onClick={() => onConfigChange({...effective, type})}
                                className={clsx(
                                    'flex items-center gap-1 px-1.5 py-0.5 font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus',
                                    i > 0 && 'border-l border-strong',
                                    active
                                        ? 'bg-accent-primary/15 text-accent'
                                        : 'text-secondary hover:text-primary hover:bg-surface-tertiary',
                                )}
                            >
                                <Icon size={12} aria-hidden="true" />
                                {t(labelKey)}
                            </button>
                        );
                    })}
                </div>

                {chartType === 'bar' && (
                    <button
                        type="button"
                        aria-pressed={!!effective.showValues}
                        // Stored with the chart, so it applies to the rows already loaded.
                        onClick={() =>
                            onConfigChange({...effective, showValues: !effective.showValues})
                        }
                        className={clsx(
                            'px-1.5 py-0.5 rounded border transition-colors',
                            FOCUS_RING,
                            effective.showValues
                                ? 'border-strong bg-surface-secondary text-primary'
                                : 'border-default text-muted hover:text-primary hover:bg-surface-secondary',
                        )}
                    >
                        {t('editor.resultChart.showValues')}
                    </button>
                )}

                {chartType === 'histogram' ? (
                    <div className="flex items-center gap-1.5">
                        <label htmlFor={binsInputId} className="text-muted font-medium">
                            {t('editor.resultChart.bins')}
                        </label>
                        <input
                            id={binsInputId}
                            type="number"
                            min={MIN_HISTOGRAM_BINS}
                            max={MAX_HISTOGRAM_BINS}
                            step={1}
                            value={bins}
                            onChange={(e) => {
                                const next = e.target.valueAsNumber;
                                if (Number.isFinite(next)) {
                                    onConfigChange({...effective, bins: clampHistogramBins(next)});
                                }
                            }}
                            className={clsx(
                                'w-14 px-1.5 py-0.5 rounded border border-strong bg-surface-secondary text-primary tabular-nums',
                                FOCUS_RING,
                            )}
                        />
                    </div>
                ) : (
                    <div className="flex items-center gap-1.5">
                        <label htmlFor={xSelectId} className="text-muted font-medium">
                            {t('editor.resultChart.xAxis')}
                        </label>
                        <Select
                            id={xSelectId}
                            ariaLabel={t('editor.resultChart.xAxis')}
                            variant="micro"
                            value={String(effective.labelIndex)}
                            onChange={(value) =>
                                onConfigChange(
                                    setChartLabelColumn(effective, Number(value), result),
                                )
                            }
                            // Keyed by index: a result can repeat a column name.
                            options={xAxisOptions}
                            labels={xAxisLabels}
                            disabledOptions={soleValue === null ? undefined : [String(soleValue)]}
                            className="max-w-[180px]"
                        />
                    </div>
                )}

                <div className="flex items-center gap-1.5 min-w-0">
                    <span id={yLabelId} className="text-muted font-medium">
                        {chartType === 'histogram'
                            ? t('editor.resultChart.histogramColumn')
                            : t('editor.resultChart.yAxis')}
                    </span>
                    <div
                        role="group"
                        aria-labelledby={yLabelId}
                        className="flex items-center gap-1 flex-wrap"
                    >
                        {yCandidates.map((index) => {
                            const selected = effective.valueIndices.includes(index);
                            const blocked = !selected && atSeriesLimit;
                            return (
                                <button
                                    key={index}
                                    type="button"
                                    aria-pressed={selected}
                                    disabled={blocked}
                                    title={
                                        blocked
                                            ? t('editor.resultChart.maxSeries', {max: maxSeries})
                                            : undefined
                                    }
                                    onClick={() =>
                                        onConfigChange(
                                            toggleChartValueColumn(effective, index, maxSeries),
                                        )
                                    }
                                    className={clsx(
                                        'flex items-center gap-1 px-1.5 py-0.5 rounded border transition-colors max-w-[180px] disabled:opacity-40 disabled:cursor-not-allowed',
                                        FOCUS_RING,
                                        selected
                                            ? 'border-strong bg-surface-secondary text-primary'
                                            : 'border-default text-muted hover:text-primary hover:bg-surface-secondary',
                                    )}
                                >
                                    {/* Pie slices take their colours from the rows, not the column. */}
                                    {selected && chartType !== 'pie' && (
                                        <SeriesKey
                                            type={chartType}
                                            color={colorFor(index)}
                                            dash={dashFor(index)}
                                            shape={shapeFor(index)}
                                        />
                                    )}
                                    <span className="truncate">{labels[index]}</span>
                                </button>
                            );
                        })}
                    </div>
                </div>

                <p
                    className={clsx(
                        'ml-auto whitespace-nowrap tabular-nums',
                        scope.capped ? 'text-accent-warning' : 'text-muted',
                    )}
                >
                    {scope.capped
                        ? t('editor.resultChart.scopeCapped', {
                              plotted,
                              loaded: formatChartCount(scope.loaded, locale),
                          })
                        : t('editor.resultChart.scopeLoaded', {count: plotted})}
                    {scope.hasMore && ` · ${t('editor.resultChart.scopeMore')}`}
                    {histogram &&
                        histogram.skipped > 0 &&
                        ` · ${t('editor.resultChart.histogramSkipped', {
                            count: formatChartCount(histogram.skipped, locale),
                        })}`}
                </p>
            </div>

            {typeReason ? (
                <ChartMessage
                    icon={CHART_TYPES[chartType].icon}
                    title={t(EMPTY_STATES[typeReason].titleKey, {max: maxSlices})}
                    hint={typeHintKey ? t(typeHintKey, {max: maxSlices}) : undefined}
                />
            ) : (
                <figure
                    aria-labelledby={captionId}
                    aria-busy={isRefreshing || undefined}
                    className={clsx(
                        'flex-1 min-h-0 m-0 px-2 pt-2 pb-1 transition-opacity duration-200',
                        '[&_svg:focus]:outline-none [&_svg:focus-visible]:outline [&_svg:focus-visible]:outline-2 [&_svg:focus-visible]:outline-focus',
                        isRefreshing && 'opacity-60',
                    )}
                >
                    <figcaption id={captionId} className="sr-only">
                        {histogram
                            ? t('editor.resultChart.histogramSummary', {
                                  column: labels[effective.valueIndices[0]],
                                  count: formatChartCount(histogram.included, locale),
                                  bins: formatChartCount(histogram.bins.length, locale),
                              })
                            : t('editor.resultChart.summary', {
                                  type: t(CHART_TYPES[chartType].labelKey),
                                  values: series.map((s) => s.name).join(', '),
                                  label: xName,
                                  count: plotted,
                              })}
                    </figcaption>
                    {histogram && (
                        // The counts without a mouse: screen readers read the intervals as a table.
                        <table className="sr-only">
                            <thead>
                                <tr>
                                    <th scope="col">{t('editor.resultChart.histogramInterval')}</th>
                                    <th scope="col">{t('editor.resultChart.histogramCount')}</th>
                                </tr>
                            </thead>
                            <tbody>
                                {histogram.bins.map((bin, i) => (
                                    <tr key={i}>
                                        <th scope="row">{histogramData[i].label}</th>
                                        <td>{formatChartCount(bin.count, locale)}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    )}
                    <ResultChartPlot
                        type={chartType}
                        data={histogram ? histogramData : data}
                        series={series}
                        palette={palette}
                        locale={locale}
                        labelFormat={histogramFormat ?? labelFormat}
                        animate={!reducedMotion}
                        xName={xName}
                        showValues={effective.showValues}
                    />
                </figure>
            )}
        </div>
    );
}
