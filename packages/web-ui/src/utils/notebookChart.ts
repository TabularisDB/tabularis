import type {QueryResult} from '@/types/editor';
import type {CellChartConfig, ChartType} from '@/types/notebook';

export interface ChartDataPoint {
    category: string;
    /**
     * Series values keyed by value column. Recharts copies a data point's
     * fields onto the SVG elements it draws for pie sectors and bars when the
     * field name is an SVG attribute (`values` is one), and React then fails to
     * stringify this prototype-less object. Keep this name off the SVG
     * attribute list.
     */
    series: Record<string, number>;
}

/**
 * A prototype-less dictionary for series values. SQL aliases are arbitrary
 * strings, so a plain object would treat names such as `__proto__`,
 * `constructor` or `toString` as inherited members instead of series entries.
 */
function createSeriesValues(): Record<string, number> {
    return Object.create(null) as Record<string, number>;
}

/**
 * SQL results can contain JSON objects. An object without a callable
 * `toString`/`valueOf` throws when coerced, which would abort the whole chart
 * render or HTML export. Treat uncoercible values as zero instead.
 */
function toChartNumber(value: unknown): number {
    if (typeof value === 'number') return value;
    try {
        return Number(value) || 0;
    } catch {
        return 0;
    }
}

/** Same guard for category labels; an uncoercible value becomes an empty label. */
function toChartLabel(value: unknown): string {
    if (value == null) return '';
    try {
        return String(value);
    } catch {
        return '';
    }
}

export function canRenderChart(result: QueryResult): boolean {
    return result.columns.length >= 2 && result.rows.length > 0;
}

/**
 * A string holding a finite number, such as `'1500.00'`. PostgreSQL `NUMERIC`
 * and MySQL `DECIMAL` values (sums and averages included) arrive as strings to
 * keep their precision.
 */
function isNumericString(value: unknown): value is string {
    return typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value));
}

/** Every non-NULL value in the column is a numeric string, and there is one. */
function hasOnlyNumericStrings(result: QueryResult, colIndex: number): boolean {
    let found = false;
    for (const row of result.rows) {
        const value = row[colIndex];
        if (value === null || value === undefined) continue;
        if (!isNumericString(value)) return false;
        found = true;
    }
    return found;
}

export function getNumericColumns(result: QueryResult): string[] {
    if (result.rows.length === 0) return [];
    return result.columns.filter(
        (_, colIndex) =>
            result.rows.some((row) => typeof row[colIndex] === 'number') ||
            hasOnlyNumericStrings(result, colIndex),
    );
}

export function getLabelColumns(result: QueryResult): string[] {
    if (result.rows.length === 0) return [];
    return result.columns.filter((_, colIndex) =>
        result.rows.some((row) => typeof row[colIndex] === 'string'),
    );
}

export function buildDefaultChartConfig(result: QueryResult): CellChartConfig | null {
    const labelCols = getLabelColumns(result);
    const numericCols = getNumericColumns(result);

    // A column of numeric strings (a DECIMAL total) is a better value than label.
    const labelColumn =
        labelCols.find((col) => !hasOnlyNumericStrings(result, result.columns.indexOf(col))) ??
        labelCols[0];
    const valueColumn = numericCols.find((col) => col !== labelColumn);
    if (labelColumn === undefined || valueColumn === undefined) return null;

    return {
        type: 'bar' as ChartType,
        labelColumn,
        valueColumns: [valueColumn],
    };
}

/** A chart type this build knows how to render. */
export function isKnownChartType(type: string): type is ChartType {
    return type === 'bar' || type === 'line' || type === 'pie';
}

/**
 * A chart config from an untrusted notebook file, or null. An incomplete
 * config (no label column field, or no value column) is dropped instead of failing the
 * whole import: the cell keeps its result and can get a fresh default config
 * when the chart is toggled on again. A type named by a non-empty string this
 * build does not know (a later build may have added it) is kept as found, like
 * `sanitizeParam` keeps unknown parameter types: the chart renders nothing
 * today, and dropping it would let the next save strip it from the file.
 */
export function sanitizeChartConfig(raw: unknown): CellChartConfig | null {
    if (typeof raw !== 'object' || raw === null) return null;
    const obj = raw as Record<string, unknown>;
    if (typeof obj.type !== 'string' || obj.type === '') return null;
    // Column names may be empty: SQLite accepts `SELECT 'West' AS ""`, and
    // buildDefaultChartConfig picks such a column like any other.
    if (typeof obj.labelColumn !== 'string') return null;
    if (!Array.isArray(obj.valueColumns) || obj.valueColumns.length === 0) return null;
    if (!obj.valueColumns.every((col) => typeof col === 'string')) return null;
    return {
        type: obj.type as ChartType,
        labelColumn: obj.labelColumn,
        valueColumns: obj.valueColumns as string[],
    };
}

export function transformResultToChartData(
    result: QueryResult,
    config: CellChartConfig,
): ChartDataPoint[] {
    // Defense in depth for configs that entered the app before import
    // sanitization existed: a config without value columns renders nothing.
    if (!Array.isArray(config.valueColumns)) return [];

    const labelIdx = result.columns.indexOf(config.labelColumn);
    if (labelIdx === -1) return [];

    const valueIndices = config.valueColumns
        .map((col) => ({name: col, idx: result.columns.indexOf(col)}))
        .filter((v) => v.idx !== -1);

    if (valueIndices.length === 0) return [];

    return result.rows.map((row) => {
        const series = createSeriesValues();
        for (const {name, idx} of valueIndices) {
            series[name] = toChartNumber(row[idx]);
        }
        return {
            category: toChartLabel(row[labelIdx]),
            series,
        };
    });
}
