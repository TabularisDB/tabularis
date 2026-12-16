import type {ReactNode} from 'react';
import {useTranslation} from 'react-i18next';
import {
    Area,
    AreaChart,
    Bar,
    BarChart,
    CartesianGrid,
    Cell,
    Dot,
    LabelList,
    Line,
    LineChart,
    Pie,
    PieChart,
    ResponsiveContainer,
    Scatter,
    ScatterChart,
    Tooltip,
    XAxis,
    YAxis,
    type TooltipContentProps,
} from 'recharts';
import type {ChartPalette} from '@/hooks/useChartPalette';
import {useContainerWidth} from '@/hooks/useContainerWidth';
import {
    AREA_FILL_OPACITY,
    BAR_GAP,
    barValueLabelsFit,
    getBarValueLabelColor,
    getBarValueLabelGap,
    getBarValueLabelWidth,
    MAX_BAR_SIZE,
    formatChartShare,
    formatChartTick,
    getBarCategoryGap,
    getIsolatedPoints,
    formatChartValue,
    shapePieSlices,
    toScatterPoints,
    truncateChartLabel,
    type ChartSeriesShape,
    type ResultChartPoint,
    type ResultChartType,
    type ResultPieSlice,
    type ChartLabelFormatters,
} from '@/utils/resultChart';
import {SeriesKey} from './SeriesKey';

/** Above this many points, line markers become clutter: show them on hover only. */
const MAX_LINE_MARKERS = 40;
const Y_AXIS_WIDTH = 48;
/** Entry animation: short and decelerating, skipped for reduced motion. */
const ANIMATION_MS = 250;
/** Data key of the numeric X of scatter points (`toScatterPoints`). */
const SCATTER_X_KEY = 'xValue';

export interface ResultChartSeries {
    /** Data key of the series in the chart points (`chartSeriesKey`). */
    key: string;
    /** Column name shown to the user. */
    name: string;
    color: string;
    /** Dash pattern for line and area charts; undefined is a solid line. */
    dash?: string;
    /** Marker shape for scatter plots; undefined is a circle. */
    shape?: ChartSeriesShape;
}

interface ResultChartPlotProps {
    type: ResultChartType;
    data: ResultChartPoint[];
    series: ResultChartSeries[];
    palette: ChartPalette;
    locale: string;
    /** Formats X labels; null shows them as they are, shortened on ticks. */
    labelFormat: ChartLabelFormatters | null;
    animate: boolean;
    /** Name of the X column, shown next to the X value in scatter tooltips. */
    xName?: string;
    /** Bar charts: print each bar's value at its end, when there is room. */
    showValues?: boolean;
}

/** Geometry Recharts passes to a bar's label. */
interface BarLabelProps {
    x?: number | string;
    y?: number | string;
    width?: number | string;
    height?: number | string;
    value?: unknown;
}

/** A pie slice with the colour it is drawn in. */
interface PieDatum extends ResultPieSlice {
    color: string;
}

type ChartTooltipProps = TooltipContentProps<number, string> & {
    type: ResultChartType;
    series: ResultChartSeries[];
    locale: string;
    labelFormat: ChartLabelFormatters | null;
    xName?: string;
};

function TooltipFrame({title, children}: {title: ReactNode; children: ReactNode}) {
    return (
        <div className="bg-tooltip border border-default rounded-md shadow-lg px-2.5 py-2 text-[11px] min-w-[120px] max-w-[280px]">
            <div className="text-primary mb-1 break-words">{title}</div>
            <ul className="space-y-0.5">{children}</ul>
        </div>
    );
}

function TooltipRow({
    keyMark,
    value,
    detail,
    name,
}: {
    keyMark: ReactNode;
    value: string;
    detail?: string;
    name: string;
}) {
    return (
        <li className="flex items-center gap-2">
            {keyMark}
            <span className="text-primary font-semibold tabular-nums">{value}</span>
            {detail && <span className="text-muted tabular-nums">{detail}</span>}
            <span className="text-primary truncate">{name}</span>
        </li>
    );
}

/** Tooltip of one X category (bar, line, area): every series' value at that X. */
function CategoryTooltip({
    active,
    payload,
    label,
    type,
    series,
    locale,
    labelFormat,
}: ChartTooltipProps) {
    if (!active || !payload || payload.length === 0) return null;
    const title = String(label ?? '');
    return (
        <TooltipFrame title={labelFormat ? labelFormat.full(title) : title}>
            {series.map((s) => {
                const entry = payload.find((p) => p.dataKey === s.key);
                if (!entry) return null;
                // NULL rows show a dash rather than disappearing, so the gap reads as missing data.
                const missing = typeof entry.value !== 'number';
                return (
                    <li key={s.key} className="flex items-center gap-2">
                        <SeriesKey type={type} color={s.color} dash={s.dash} />
                        <span
                            className={
                                missing
                                    ? 'text-muted tabular-nums'
                                    : 'text-primary font-semibold tabular-nums'
                            }
                        >
                            {formatChartValue(entry.value, locale)}
                        </span>
                        <span className="text-primary truncate">{s.name}</span>
                    </li>
                );
            })}
        </TooltipFrame>
    );
}

/** Tooltip of one scatter point: its X and the value of the series it belongs to. */
function ScatterTooltip({active, payload, series, locale, xName}: ChartTooltipProps) {
    if (!active || !payload || payload.length === 0) return null;
    const x = payload.find((p) => p.dataKey === SCATTER_X_KEY);
    const s = series.find((candidate) => payload.some((p) => p.dataKey === candidate.key));
    const y = s && payload.find((p) => p.dataKey === s.key);
    if (!x || !s || !y) return null;
    const title = (
        <>
            {xName && <span className="text-muted">{xName} </span>}
            <span className="tabular-nums">{formatChartValue(x.value, locale)}</span>
        </>
    );
    return (
        <TooltipFrame title={title}>
            <TooltipRow
                keyMark={<SeriesKey type="scatter" color={s.color} shape={s.shape} />}
                value={formatChartValue(y.value, locale)}
                name={s.name}
            />
        </TooltipFrame>
    );
}

/** Tooltip of one pie slice: its label, value and share of the total. */
function PieTooltip({active, payload, series, locale, labelFormat}: ChartTooltipProps) {
    const slice = payload?.[0]?.payload as PieDatum | undefined;
    if (!active || !slice) return null;
    return (
        <TooltipFrame title={labelFormat ? labelFormat.full(slice.label) : slice.label}>
            <TooltipRow
                keyMark={<SeriesKey type="pie" color={slice.color} />}
                value={formatChartValue(slice.value, locale)}
                detail={formatChartShare(slice.share, locale)}
                name={series[0]?.name ?? ''}
            />
        </TooltipFrame>
    );
}

/** Recharts plot styled after the theme: hairline grid, recessive axes, thin marks. */
export function ResultChartPlot({
    type,
    data,
    series,
    palette,
    locale,
    labelFormat,
    animate,
    xName,
    showValues = false,
}: ResultChartPlotProps) {
    const {ref, width} = useContainerWidth<HTMLDivElement>();
    const {t} = useTranslation();
    const tick = {
        fontSize: 11,
        fill: palette.tick,
        style: {fontVariantNumeric: 'tabular-nums'},
    };
    // A histogram is drawn as bars of interval counts.
    const bars = type === 'bar' || type === 'histogram';
    const formatX = (value: unknown) => {
        const text = String(value ?? '');
        return labelFormat ? labelFormat.tick(text) : truncateChartLabel(text);
    };
    const TooltipContent =
        type === 'pie' ? PieTooltip : type === 'scatter' ? ScatterTooltip : CategoryTooltip;
    const tooltip = (
        <Tooltip
            cursor={
                type === 'pie'
                    ? false
                    : bars
                      ? {fill: palette.cursor}
                      : {stroke: palette.axis, strokeWidth: 1}
            }
            isAnimationActive={false}
            // Keep NULL entries so the tooltip can show them as missing.
            filterNull={false}
            content={(props) => (
                <TooltipContent
                    {...(props as TooltipContentProps<number, string>)}
                    type={type}
                    series={series}
                    locale={locale}
                    labelFormat={labelFormat}
                    xName={xName}
                />
            )}
        />
    );
    const grid = <CartesianGrid vertical={false} stroke={palette.grid} />;
    const margin = {top: 12, right: 16, left: 0, bottom: 4};
    const plotWidth = width - Y_AXIS_WIDTH - margin.right - margin.left;
    const wantValues = type === 'bar' && showValues;
    const labelWidth = wantValues
        ? getBarValueLabelWidth(
              data,
              series.map((s) => s.key),
              locale,
          )
        : 0;
    const valueLabels =
        wantValues && barValueLabelsFit(plotWidth, data.length, series.length, labelWidth);
    // Labelled bars of one category sit a label width apart instead of touching.
    const barGap = valueLabels ? getBarValueLabelGap(labelWidth) : BAR_GAP;
    const barCategoryGap = getBarCategoryGap(plotWidth, data.length, series.length, barGap);
    // Width known and still too tight: say so instead of drawing overlapping labels.
    const valuesHidden = wantValues && width > 0 && !valueLabels;
    // Above a positive bar, below a negative one. NULLs get no bar and so no
    // label, while a 0 gets a hairline bar (minPointSize) and its "0".
    const renderValueLabel =
        (color: string) =>
        ({x, y, width: w, height: h, value}: BarLabelProps) => {
            const [left, top, barWidth, barHeight] = [x, y, w, h].map(Number);
            if (typeof value !== 'number' || ![left, top, barWidth].every(Number.isFinite)) {
                return null;
            }
            const below = value < 0;
            const span = Number.isFinite(barHeight) ? barHeight : 0;
            return (
                <text
                    x={left + barWidth / 2}
                    y={below ? Math.max(top, top + span) + 4 : Math.min(top, top + span) - 4}
                    textAnchor="middle"
                    dominantBaseline={below ? 'hanging' : 'auto'}
                    fontSize={10}
                    fill={color}
                    style={{fontVariantNumeric: 'tabular-nums'}}
                    className="recharts-bar-value"
                >
                    {formatChartValue(value, locale)}
                </text>
            );
        };
    // Room above and below the bars so the labels (or the hidden note) stay
    // clear of them; the axis keeps its round ticks and its 0 line.
    const hasNegative = valueLabels && data.some((d) => series.some((s) => Number(d[s.key]) < 0));
    const valuePadding =
        valueLabels || valuesHidden ? {top: 16, bottom: hasNegative ? 16 : 0} : undefined;
    const yAxis = (
        <YAxis
            tick={tick}
            tickLine={false}
            axisLine={false}
            tickFormatter={(v) => formatChartTick(v, locale)}
            width={Y_AXIS_WIDTH}
            // Bars and areas are measured from 0; lines and points use the data's range.
            domain={bars || type === 'area' ? [0, 'auto'] : ['auto', 'auto']}
            padding={valuePadding}
            // Histogram counts are whole rows.
            allowDecimals={type !== 'histogram'}
        />
    );
    const axes = (
        <>
            {grid}
            <XAxis
                dataKey="label"
                tick={tick}
                tickLine={false}
                axisLine={{stroke: palette.axis}}
                tickFormatter={formatX}
                interval="preserveStartEnd"
                minTickGap={12}
                tickMargin={6}
            />
            {yAxis}
        </>
    );
    const marker = (color: string) => ({
        r: 4,
        fill: color,
        stroke: palette.surface,
        strokeWidth: 2,
    });
    const showMarkers = data.length <= MAX_LINE_MARKERS;
    // Without markers, a value with NULLs on both sides has no segment to draw,
    // so it gets a marker of its own.
    const lineDots = (s: ResultChartSeries) => {
        if (showMarkers) return marker(s.color);
        const isolated = getIsolatedPoints(data, s.key);
        if (isolated.size === 0) return false;
        return ({index, cx, cy}: {index: number; cx?: number; cy?: number}) =>
            isolated.has(index) ? <Dot cx={cx} cy={cy} {...marker(s.color)} /> : null;
    };
    const motion = {
        isAnimationActive: animate,
        animationDuration: ANIMATION_MS,
        animationEasing: 'ease-out',
    } as const;

    if (type === 'pie') {
        const key = series[0]?.key;
        const slices: PieDatum[] = key
            ? shapePieSlices(data, key).map((slice, i) => ({
                  ...slice,
                  color: palette.categorical[i % palette.categorical.length],
              }))
            : [];
        const sliceLabel = (label: string) => (labelFormat ? labelFormat.full(label) : label);
        return (
            <div ref={ref} className="w-full h-full flex items-center gap-3">
                <div className="h-full flex-1 min-w-0">
                    <ResponsiveContainer width="100%" height="100%">
                        <PieChart margin={margin}>
                            {tooltip}
                            <Pie
                                data={slices}
                                dataKey="value"
                                nameKey="label"
                                name={series[0]?.name}
                                cx="50%"
                                cy="50%"
                                outerRadius="85%"
                                // Clockwise from 12 o'clock, in row order.
                                startAngle={90}
                                endAngle={-270}
                                stroke={palette.surface}
                                strokeWidth={1}
                                {...motion}
                            >
                                {slices.map((slice, i) => (
                                    <Cell key={i} fill={slice.color} />
                                ))}
                            </Pie>
                        </PieChart>
                    </ResponsiveContainer>
                </div>
                {/* The legend names every slice; colours alone can't. */}
                <ul className="shrink-0 max-w-[40%] max-h-full overflow-y-auto pr-2 space-y-1 text-[11px]">
                    {slices.map((slice, i) => (
                        <li key={i} className="flex items-center gap-2 min-w-0">
                            <SeriesKey type="pie" color={slice.color} />
                            <span className="text-primary truncate" title={sliceLabel(slice.label)}>
                                {sliceLabel(slice.label)}
                            </span>
                            <span className="ml-auto pl-2 text-muted tabular-nums">
                                {formatChartShare(slice.share, locale)}
                            </span>
                        </li>
                    ))}
                </ul>
            </div>
        );
    }

    return (
        <div ref={ref} className="relative w-full h-full">
            <ResponsiveContainer width="100%" height="100%">
                {type === 'scatter' ? (
                    <ScatterChart margin={margin}>
                        {grid}
                        <XAxis
                            type="number"
                            dataKey={SCATTER_X_KEY}
                            name={xName}
                            tick={tick}
                            tickLine={false}
                            axisLine={{stroke: palette.axis}}
                            tickFormatter={(v) => formatChartTick(v, locale)}
                            domain={['auto', 'auto']}
                            minTickGap={12}
                            tickMargin={6}
                        />
                        {yAxis}
                        {tooltip}
                        {series.map((s) => (
                            <Scatter
                                key={s.key}
                                data={toScatterPoints(data, s.key)}
                                dataKey={s.key}
                                name={s.name}
                                fill={s.color}
                                shape={s.shape ?? 'circle'}
                                {...motion}
                            />
                        ))}
                    </ScatterChart>
                ) : type === 'area' ? (
                    <AreaChart data={data} margin={margin}>
                        {axes}
                        {tooltip}
                        {series.map((s) => (
                            <Area
                                key={s.key}
                                type="linear"
                                dataKey={s.key}
                                name={s.name}
                                // Several columns stack, so the top edge reads as their total.
                                stackId="values"
                                stroke={s.color}
                                strokeWidth={2}
                                strokeDasharray={s.dash}
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                fill={s.color}
                                fillOpacity={AREA_FILL_OPACITY}
                                // NULLs break the area, as they break a line.
                                connectNulls={false}
                                dot={lineDots(s)}
                                activeDot={{...marker(s.color), r: 5}}
                                {...motion}
                            />
                        ))}
                    </AreaChart>
                ) : type === 'line' ? (
                    <LineChart data={data} margin={margin}>
                        {axes}
                        {tooltip}
                        {series.map((s) => (
                            <Line
                                key={s.key}
                                type="linear"
                                dataKey={s.key}
                                name={s.name}
                                stroke={s.color}
                                strokeWidth={2}
                                strokeDasharray={s.dash}
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                // NULLs break the line: joining across them would draw
                                // values the query never returned.
                                connectNulls={false}
                                dot={lineDots(s)}
                                activeDot={{...marker(s.color), r: 5}}
                                {...motion}
                            />
                        ))}
                    </LineChart>
                ) : (
                    <BarChart
                        data={data}
                        margin={margin}
                        barGap={barGap}
                        // Histogram intervals touch: together they cover the whole range.
                        barCategoryGap={type === 'histogram' ? 1 : barCategoryGap}
                    >
                        {axes}
                        {tooltip}
                        {series.map((s) => (
                            <Bar
                                key={s.key}
                                dataKey={s.key}
                                name={s.name}
                                fill={s.color}
                                maxBarSize={type === 'histogram' ? undefined : MAX_BAR_SIZE}
                                radius={
                                    type === 'histogram'
                                        ? 0
                                        : [palette.barRadius, palette.barRadius, 0, 0]
                                }
                                minPointSize={valueLabels ? (v) => (v === 0 ? 1 : 0) : undefined}
                                {...motion}
                            >
                                {valueLabels && (
                                    <LabelList
                                        dataKey={s.key}
                                        content={renderValueLabel(
                                            getBarValueLabelColor(
                                                s.color,
                                                palette.surface,
                                                palette.tooltipText,
                                            ),
                                        )}
                                    />
                                )}
                            </Bar>
                        ))}
                    </BarChart>
                )}
            </ResponsiveContainer>
            {valuesHidden && (
                <p role="status" className="absolute top-0 right-2 text-[11px] text-muted">
                    {t('editor.resultChart.valuesHidden')}
                </p>
            )}
        </div>
    );
}
