import {
    createVBI,
    zVBIChartDSL,
    type VBIChartBuilder,
    type VBIChartDSL,
    type VBIChartDSLInput,
    type VBIConnector,
    type VBIDimension,
    type VBIFieldType,
    type VBIHavingClause,
    type VBIHavingGroup,
    type VBIInstance,
    type VBIMeasure,
    type VBIWhereClause,
    type VBIWhereGroup,
} from '@visactor/vbi';
import {
    VQuery,
    type Dataset,
    type DatasetColumn,
    type RawDatasetSource,
    type VQueryDSL,
} from '@visactor/vquery';
import type {Locale} from '@visactor/vseed';
import type {QueryResult, TableColumn} from '@/types/editor';
import {isBlobColumn} from '@/utils/blob';
import {getDateInputMode} from '@/utils/dateInput';
import {isNumericColumnType} from '@/utils/foreignKeys';
import {isGeometricType} from '@/utils/geometry';
import {isJsonColumn} from '@/utils/json';
import {getChartColumnLabels, isNumericValue, isTemporalValue} from '@/utils/resultChart';
import {isTextColumn} from '@/utils/text';

/** Default label for the synthetic always-non-null row-count column on text-only results. */
export const VBI_ROW_COUNT_LABEL = 'Row count';

/** Display tokens keeping NULL and empty-string dimension keys visually distinct. */
export const VBI_NULL_DISPLAY = '(NULL)';
export const VBI_EMPTY_DISPLAY = '(empty)';

/**
 * Explicit cardinality limits for 2D PivotTable cross-tabs so massive cardinalities
 * produce a clear warning instead of silently dropping groups or stalling Canvas layout.
 */
export const MAX_PIVOT_ROW_GROUPS = 500;
export const MAX_PIVOT_COL_GROUPS = 100;
export const MAX_PIVOT_CELLS = 25_000;

/** Positional metadata for one non-masked column of a QueryResult. */
export interface VbiColumnMeta {
    /**
     * Unique field identifier in VQuery and VBI Field Sidebar, derived positionally
     * via `getChartColumnLabels` (`id`, `id (2)`, ...) so duplicate SQL column labels
     * never collide while staying human-readable in the visual workbench.
     */
    readonly field: string;
    /** Zero-based index into `QueryResult.columns` and each row tuple. */
    readonly index: number;
    /** Original SQL column header. */
    readonly name: string;
    /** Disambiguated display label (`id`, `id (2)`). */
    readonly label: string;
    /** Inferred VBI field type across ALL loaded rows. */
    readonly fieldType: VBIFieldType;
    /** True when any numeric value in this column exceeds JS safe integer precision. */
    readonly hasPrecisionWarning: boolean;
}

export interface VbiDatasetPreparation {
    readonly columns: readonly VbiColumnMeta[];
    readonly schema: readonly DatasetColumn[];
    readonly rows: readonly Record<string, string | number | null>[];
    /** Name of the synthetic row-count field when added for text-only results, else null. */
    readonly rowCountField: string | null;
    readonly maskedCount: number;
    readonly precisionWarningColumns: readonly string[];
    readonly fieldTypeByName: ReadonlyMap<string, VBIFieldType>;
    readonly nullDisplayTokenByField: ReadonlyMap<string, string>;
    readonly emptyDisplayTokenByField: ReadonlyMap<string, string>;
}

export type PivotUnavailableReason = 'noRows' | 'allMasked';

export interface PivotScope {
    /** Total rows loaded into memory and analyzed (no 1,000-row SVG truncation). */
    readonly loaded: number;
    /** True when the server has more rows or the batch snapshot was truncated. */
    readonly hasMore: boolean;
    /** Count of columns excluded due to column-masking rules. */
    readonly maskedColumns: number;
}

export interface PivotCardinalityExceeded {
    readonly rowGroups: number;
    readonly colGroups: number;
    readonly cells: number;
    readonly maxRowGroups: number;
    readonly maxColGroups: number;
    readonly maxCells: number;
}

/** Stored per-tab/per-entry VBI snapshot so switching views preserves the user's configuration. */
export interface ResultPivotSnapshot {
    readonly dsl: VBIChartDSLInput;
    /** Original column headers when the snapshot was captured, for safe re-run validation. */
    readonly columns: readonly string[];
    /** Normalized SQL statement when captured, so a different query in the same slot resets stale filters. */
    readonly queryKey?: string;
}

const ID_COLUMN_PATTERN = /(^id$|_id$)/i;
const DATETIME_PATTERN = /[ T]\d{2}:\d{2}/;
const BOOLEAN_TYPE_PATTERN = /^(bool(ean)?|bit(\(\s*1\s*\))?)$/i;

/**
 * Resolves a result column's SQL `TableColumn` metadata when available from Tabularis's
 * active table schema or JOIN edit model:
 * - Positional match when `columnMetadata` is aligned with `result.columns` (e.g. `joinEdit.columnMetadata`).
 * - Source-column match via `QueryResult.column_sources[colIndex].column`.
 * - Name match against `result.columns[colIndex]` for unambiguous single-table results.
 */
export function resolveSqlColumnMetadata(
    result: QueryResult,
    colIndex: number,
    columnMetadata?: readonly TableColumn[],
): TableColumn | undefined {
    if (!columnMetadata || columnMetadata.length === 0) return undefined;
    const hasAlignedSources =
        Array.isArray(result.column_sources) &&
        result.column_sources.length === result.columns.length;
    if (hasAlignedSources && result.column_sources![colIndex] == null) {
        // Driver explicitly reported this column is an expression/literal with no source table column.
        return undefined;
    }

    const header = result.columns[colIndex];
    const sourceCol = result.column_sources?.[colIndex]?.column;

    if (columnMetadata.length === result.columns.length) {
        const positional = columnMetadata[colIndex];
        if (positional && (positional.data_type || positional.full_type)) {
            if (
                positional.name === header ||
                (sourceCol !== undefined && positional.name === sourceCol) ||
                positional.name.startsWith(`${header} (`)
            ) {
                return positional;
            }
        }
    }

    if (sourceCol) {
        const bySource = columnMetadata.find(
            (col) => col.name.toLowerCase() === sourceCol.toLowerCase(),
        );
        if (bySource) return bySource;
    }

    if (header) {
        // Avoid matching ambiguous repeated headers when `column_sources` is absent.
        let occurrences = 0;
        for (const colName of result.columns) {
            if (colName === header) occurrences++;
        }
        if (occurrences === 1) {
            return columnMetadata.find((col) => col.name.toLowerCase() === header.toLowerCase());
        }
    }

    return undefined;
}

/**
 * Maps a Tabularis SQL `TableColumn` to a VBI field type using Tabularis's native SQL
 * type guards (`isNumericColumnType`, `getDateInputMode`, `isGeometricType`, `isTextColumn`,
 * `isJsonColumn`, `isBlobColumn`). Returns `null` when metadata is missing or generic so
 * full-row value inference handles computed expressions (e.g. `SUM(x)`, `COUNT(*)`).
 */
export function inferFieldTypeFromSqlColumn(column: TableColumn | undefined): VBIFieldType | null {
    const rawType = (column?.full_type ?? column?.data_type ?? '').trim();
    if (!rawType) return null;

    const baseType = rawType
        .replace(/\([^)]*\)/g, '')
        .replace(/\s+/g, ' ')
        .trim();

    if (
        BOOLEAN_TYPE_PATTERN.test(rawType) ||
        isGeometricType(rawType) ||
        isJsonColumn(baseType.toLowerCase()) ||
        isBlobColumn(rawType, column?.character_maximum_length) ||
        isTextColumn(rawType)
    ) {
        return 'string';
    }

    const dateMode = getDateInputMode(baseType);
    if (dateMode === 'date') return 'date';
    if (dateMode === 'datetime') return 'datetime';
    if (dateMode === 'time') return 'string';

    if (isNumericColumnType(rawType)) {
        return 'number';
    }

    return null;
}

const DATE_AGGREGATE_FUNCTIONS = new Set([
    'to_year',
    'to_quarter',
    'to_month',
    'to_week',
    'to_day',
    'to_hour',
    'to_minute',
    'to_second',
]);

const COUNT_AGGREGATE_FUNCTIONS = new Set(['count', 'count_distinct', 'countDistinct']);

/** Maps a Tabularis i18next language code to a supported `@visactor/vbi-component` locale. */
export function mapLocaleToVbi(language: string | undefined): Locale {
    const normalized = (language ?? 'en').toLowerCase();
    if (normalized.startsWith('zh')) return 'zh-CN';
    if (normalized.startsWith('ja')) return 'ja-JP';
    if (normalized.startsWith('de')) return 'de-DE';
    if (normalized.startsWith('fr')) return 'fr-FR';
    if (normalized.startsWith('ko')) return 'ko-KR';
    if (normalized.startsWith('id')) return 'id-ID';
    if (normalized.startsWith('vi')) return 'vi-VN';
    return 'en-US';
}

function exceedsSafePrecision(value: unknown): boolean {
    if (typeof value === 'number') {
        return !Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value));
    }
    if (typeof value === 'bigint') {
        return value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER);
    }
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!isNumericValue(trimmed)) return false;
        const digits = trimmed
            .replace(/^-/, '')
            .replace(/[eE].*$/, '')
            .replace('.', '');
        const significant = digits.replace(/^0+/, '');
        if (significant.length > 15) return true;
        const asNumber = Number(trimmed);
        return !Number.isFinite(asNumber);
    }
    return false;
}

function toVQueryNumber(value: unknown): number | null {
    if (value === null || value === undefined) return null;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'bigint') {
        const n = Number(value);
        return Number.isFinite(n) ? n : null;
    }
    if (typeof value === 'string' && isNumericValue(value)) {
        const n = Number(value);
        return Number.isFinite(n) ? n : null;
    }
    return null;
}

function toVQueryDimensionValue(value: unknown): string | null {
    if (value === null || value === undefined) return null;
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
        return String(value);
    }
    try {
        return JSON.stringify(value);
    } catch {
        return String(value);
    }
}

function uniqueFieldName(base: string, taken: ReadonlySet<string>): string {
    if (!taken.has(base)) return base;
    let suffix = 2;
    while (taken.has(`${base} (${suffix})`)) suffix++;
    return `${base} (${suffix})`;
}

/**
 * Allocates stable, unique positional field names across every original SQL column
 * before masking is applied, so masking a column never shifts a later duplicate column
 * into a previously masked column's identity.
 */
function allocateResultFieldNames(columns: readonly string[]): string[] {
    const labels = getChartColumnLabels(columns);
    const taken = new Set<string>();
    const allocated: string[] = new Array(columns.length);
    for (let colIndex = 0; colIndex < columns.length; colIndex++) {
        const baseLabel = labels[colIndex] || `col_${colIndex + 1}`;
        const field = uniqueFieldName(baseLabel, taken);
        taken.add(field);
        allocated[colIndex] = field;
    }
    return allocated;
}

/** Own-property-safe setter so arbitrary SQL column names like `__proto__` are never dropped. */
function defineOwnField<T extends Record<string, unknown>>(
    target: T,
    key: string,
    value: T[string],
): void {
    Object.defineProperty(target, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
    });
}

function hasOwnField(target: Record<string, unknown>, key: string): boolean {
    return Object.prototype.hasOwnProperty.call(target, key);
}

/**
 * Selects a display token for NULL or empty-string dimension keys that does not collide
 * with any literal string present in the column (including fallback forms like `(NULL) [null]`).
 */
function pickUniqueDisplayToken(
    baseToken: string,
    fallbackTag: string,
    takenLiterals: ReadonlySet<string> | null,
): string {
    if (!takenLiterals || !takenLiterals.has(baseToken)) return baseToken;
    const firstFallback = `${baseToken} [${fallbackTag}]`;
    if (!takenLiterals.has(firstFallback)) return firstFallback;
    let suffix = 2;
    while (takenLiterals.has(`${baseToken} [${fallbackTag} #${suffix}]`)) {
        suffix += 1;
    }
    return `${baseToken} [${fallbackTag} #${suffix}]`;
}

/**
 * Prepares all loaded rows of a `QueryResult` for `@visactor/vquery`:
 * - Identifies every column by position and assigns unique human-readable labels
 *   (`id`, `id (2)`) across all original columns before excluding masked columns so
 *   masking never shifts surviving column identities.
 * - Excludes masked columns completely so masked values are never grouped, aggregated, or exported.
 * - Classifies column types (`number`, `date`, `datetime`, `string`) across ALL loaded rows
 *   (not capped at 1,000), unlocking VBI date granularities and statistical aggregations.
 * - Adds a synthetic row-count column (`1` per row) when no numeric column exists so
 *   text-only results still open directly into a row-count Pivot Table.
 */
export function prepareVbiDataset(
    result: QueryResult,
    masked: ReadonlySet<number> = new Set(),
    rowCountLabel = VBI_ROW_COUNT_LABEL,
    columnMetadata?: readonly TableColumn[],
): VbiDatasetPreparation {
    const allocatedFields = allocateResultFieldNames(result.columns);
    const takenFields = new Set<string>(allocatedFields);
    const rowCount = result.rows.length;
    const columns: VbiColumnMeta[] = [];
    const precisionWarningColumns: string[] = [];
    const fieldTypeByName = new Map<string, VBIFieldType>();
    const nullDisplayTokenByField = new Map<string, string>();
    const emptyDisplayTokenByField = new Map<string, string>();
    let maskedCount = 0;

    for (let colIndex = 0; colIndex < result.columns.length; colIndex++) {
        if (masked.has(colIndex)) {
            maskedCount++;
            continue;
        }
        const sqlCol = resolveSqlColumnMetadata(result, colIndex, columnMetadata);
        const declaredType = inferFieldTypeFromSqlColumn(sqlCol);

        let seenNonNull = false;
        let allNumeric = true;
        let allTemporal = true;
        let hasTimeComponent = false;
        let precisionWarning = false;
        let collidingLiterals: Set<string> | null = null;

        for (let r = 0; r < rowCount; r++) {
            const value = result.rows[r]?.[colIndex];
            if (value === null || value === undefined) continue;
            seenNonNull = true;
            if (
                typeof value === 'string' &&
                (value.startsWith(VBI_NULL_DISPLAY) || value.startsWith(VBI_EMPTY_DISPLAY))
            ) {
                collidingLiterals ??= new Set<string>();
                collidingLiterals.add(value);
            }
            if (declaredType === 'number' || declaredType === null) {
                if (allNumeric) {
                    if (!isNumericValue(value)) {
                        allNumeric = false;
                    } else if (!precisionWarning && exceedsSafePrecision(value)) {
                        precisionWarning = true;
                    }
                }
                if (allTemporal) {
                    if (!isTemporalValue(value)) {
                        allTemporal = false;
                    } else if (typeof value === 'string' && DATETIME_PATTERN.test(value)) {
                        hasTimeComponent = true;
                    }
                }
            }
        }

        // Guard against misclassifying non-numeric values as `number` if a query aliases
        // a text expression to a numeric table column name: keep `number` for all-NULL
        // numeric columns (e.g. DECIMAL) and valid numeric values, otherwise fall back.
        const inferredFromValues: VBIFieldType = !seenNonNull
            ? 'string'
            : allNumeric
              ? 'number'
              : allTemporal
                ? hasTimeComponent
                    ? 'datetime'
                    : 'date'
                : 'string';

        const fieldType: VBIFieldType =
            declaredType === 'number'
                ? !seenNonNull || allNumeric
                    ? 'number'
                    : inferredFromValues
                : declaredType !== null
                  ? declaredType
                  : inferredFromValues;

        const field = allocatedFields[colIndex];
        fieldTypeByName.set(field, fieldType);

        if (precisionWarning && fieldType === 'number') {
            precisionWarningColumns.push(field);
        }
        nullDisplayTokenByField.set(
            field,
            pickUniqueDisplayToken(VBI_NULL_DISPLAY, 'null', collidingLiterals),
        );
        emptyDisplayTokenByField.set(
            field,
            pickUniqueDisplayToken(VBI_EMPTY_DISPLAY, '""', collidingLiterals),
        );

        columns.push({
            field,
            index: colIndex,
            name: result.columns[colIndex],
            label: field,
            fieldType,
            hasPrecisionWarning: precisionWarning && fieldType === 'number',
        });
    }

    const hasNumeric = columns.some((c) => c.fieldType === 'number');
    const rowCountField =
        !hasNumeric && columns.length > 0 ? uniqueFieldName(rowCountLabel, takenFields) : null;
    if (rowCountField) {
        fieldTypeByName.set(rowCountField, 'number');
    }

    const schema: DatasetColumn[] = [
        ...columns.map((col): DatasetColumn => ({
            name: col.field,
            type:
                col.fieldType === 'number'
                    ? 'number'
                    : col.fieldType === 'datetime'
                      ? 'datetime'
                      : col.fieldType === 'date'
                        ? 'date'
                        : 'string',
        })),
        ...(rowCountField ? [{name: rowCountField, type: 'number' as const}] : []),
    ];

    const rows: Record<string, string | number | null>[] = new Array(rowCount);
    for (let r = 0; r < rowCount; r++) {
        const sourceRow = result.rows[r] ?? [];
        const record: Record<string, string | number | null> = {};
        if (rowCountField) {
            defineOwnField(record, rowCountField, 1);
        }
        for (const col of columns) {
            const raw = sourceRow[col.index];
            defineOwnField(
                record,
                col.field,
                col.fieldType === 'number' ? toVQueryNumber(raw) : toVQueryDimensionValue(raw),
            );
        }
        rows[r] = record;
    }

    return {
        columns,
        schema,
        rows,
        rowCountField,
        maskedCount,
        precisionWarningColumns,
        fieldTypeByName,
        nullDisplayTokenByField,
        emptyDisplayTokenByField,
    };
}

/** Returns why a result cannot be opened in the Pivot & Visual BI view, or null when ready. */
export function getPivotUnavailableReason(
    result: QueryResult,
    masked: ReadonlySet<number> = new Set(),
): PivotUnavailableReason | null {
    if (result.columns.length === 0 || result.rows.length === 0) return 'noRows';
    let unmasked = 0;
    for (let i = 0; i < result.columns.length; i++) {
        if (!masked.has(i)) unmasked++;
    }
    return unmasked === 0 ? 'allMasked' : null;
}

/** Loaded scope of a query result for the VBI explorer (no 1,000-row cap). */
export function getPivotScope(
    result: QueryResult,
    masked: ReadonlySet<number> = new Set(),
): PivotScope {
    let maskedCount = 0;
    for (let i = 0; i < result.columns.length; i++) {
        if (masked.has(i)) maskedCount++;
    }
    return {
        loaded: result.rows.length,
        hasMore:
            !!result.pagination?.has_more ||
            (result.pagination?.page ?? 1) > 1 ||
            !!result.truncated,
        maskedColumns: maskedCount,
    };
}

/** Formats NULL and empty-string dimension values into distinct non-colliding display tokens. */
export function formatDimensionKeyValue(
    value: unknown,
    nullToken: string | boolean = VBI_NULL_DISPLAY,
    emptyToken: string | boolean = VBI_EMPTY_DISPLAY,
): string | number | boolean | null | undefined {
    if (value === null || value === undefined) {
        if (typeof nullToken === 'string') return nullToken;
        return nullToken ? `${VBI_NULL_DISPLAY} [null]` : VBI_NULL_DISPLAY;
    }
    if (value === '') {
        if (typeof emptyToken === 'string') return emptyToken;
        return emptyToken ? `${VBI_EMPTY_DISPLAY} [""]` : VBI_EMPTY_DISPLAY;
    }
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        return value;
    }
    return String(value);
}

type QueryValue = string | number;
type LocalRow = Record<string, string | number | boolean | null | undefined>;

interface SelectProjection {
    readonly alias: string;
    readonly field: string;
    readonly aggrFunc?: string;
}

function collectSelectProjections(queryDSL: VQueryDSL<Record<string, QueryValue>>): {
    dimensionFields: SelectProjection[];
    measureFields: SelectProjection[];
} {
    const dimensionFields: SelectProjection[] = [];
    const measureFields: SelectProjection[] = [];

    const visit = (dsl: unknown): void => {
        if (!dsl || typeof dsl !== 'object') return;
        const record = dsl as {from?: unknown; select?: unknown[]};
        if (record.from && typeof record.from === 'object') {
            visit(record.from);
        }
        for (const item of record.select ?? []) {
            if (typeof item === 'string') {
                if (item === '*') continue;
                dimensionFields.push({alias: item, field: item});
                continue;
            }
            if (!item || typeof item !== 'object') continue;
            const entry = item as {field?: unknown; alias?: unknown; aggr?: {func?: unknown}};
            if (typeof entry.field !== 'string' || !entry.field) continue;
            const alias =
                typeof entry.alias === 'string' && entry.alias ? entry.alias : entry.field;
            const aggrFunc = typeof entry.aggr?.func === 'string' ? entry.aggr.func : undefined;
            if (aggrFunc && !DATE_AGGREGATE_FUNCTIONS.has(aggrFunc)) {
                measureFields.push({alias, field: entry.field, aggrFunc});
            } else {
                dimensionFields.push({alias, field: entry.field, aggrFunc});
            }
        }
    };

    visit(queryDSL);
    return {dimensionFields, measureFields};
}

function normalizeMeasureOutput(value: unknown): number | null {
    if (value === null || value === undefined) return null;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'bigint') return Number(value);
    if (typeof value === 'string') {
        if (value.trim() === '') return null;
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
}

/**
 * Normalizes connector query rows while preserving calculated columns (`*` / `{alias, expr}`),
 * non-numeric `MIN`/`MAX` aggregates, and numeric `null`s in Detail mode:
 * - Starts from a shallow copy of each row so `*` projections and calculated fields survive intact.
 * - Formats `null` and `""` into distinct display tokens ONLY on non-numeric dimension fields
 *   (numeric columns in `queryMode: 'detail'` keep `null` as `null`).
 * - Coerces numeric/count measures to finite numbers while preserving string/date `MIN`/`MAX` values.
 */
function normalizeConnectorDataset(
    queryDSL: VQueryDSL<Record<string, QueryValue>>,
    dataset: LocalRow[],
    prepared: VbiDatasetPreparation,
): LocalRow[] {
    const {dimensionFields, measureFields} = collectSelectProjections(queryDSL);
    if (dimensionFields.length === 0 && measureFields.length === 0) return dataset;

    return dataset.map((row) => {
        const normalized: LocalRow = {...row};

        for (const {alias, field} of dimensionFields) {
            const key = alias || field;
            if (!hasOwnField(row, key)) continue;
            const fieldType = prepared.fieldTypeByName.get(field);
            if (fieldType === 'number') {
                // Keep numeric columns numeric (and null as null) in Detail mode.
                const value = row[key];
                defineOwnField(
                    normalized,
                    key,
                    value === null || value === undefined ? null : normalizeMeasureOutput(value),
                );
            } else {
                defineOwnField(
                    normalized,
                    key,
                    formatDimensionKeyValue(
                        row[key],
                        prepared.nullDisplayTokenByField.get(field) ?? VBI_NULL_DISPLAY,
                        prepared.emptyDisplayTokenByField.get(field) ?? VBI_EMPTY_DISPLAY,
                    ),
                );
            }
        }

        for (const {alias, field, aggrFunc} of measureFields) {
            const key = alias || field;
            if (!hasOwnField(row, key)) continue;
            const fieldType = prepared.fieldTypeByName.get(field);
            const expectsNumeric =
                fieldType === 'number' ||
                (aggrFunc !== undefined && COUNT_AGGREGATE_FUNCTIONS.has(aggrFunc));
            if (expectsNumeric) {
                const value = normalizeMeasureOutput(row[key]);
                if (value === null) {
                    delete normalized[key];
                } else {
                    defineOwnField(normalized, key, value);
                }
            } else {
                // Non-numeric MIN/MAX: preserve original string/date value (including "") without Number() coercion.
                const value = row[key];
                if (value === null || value === undefined) {
                    delete normalized[key];
                } else {
                    defineOwnField(normalized, key, value);
                }
            }
        }

        return normalized;
    });
}

/**
 * Checks whether a PivotTable cross-tab exceeds explicit row/column/cell limits.
 * Operates on the post-query aggregated dataset so active WHERE/HAVING filters are respected.
 * Never silently omits groups — callers surface an explicit notice when non-null.
 */
export function checkPivotCardinality(
    dsl: Pick<VBIChartDSL, 'chartType' | 'dimensions'>,
    dataset: readonly Record<string, unknown>[],
    limits = {
        maxRowGroups: MAX_PIVOT_ROW_GROUPS,
        maxColGroups: MAX_PIVOT_COL_GROUPS,
        maxCells: MAX_PIVOT_CELLS,
    },
): PivotCardinalityExceeded | null {
    if (dsl.chartType !== 'pivotTable' || dataset.length === 0) return null;

    const dims = dsl.dimensions.filter((d): d is VBIDimension => 'field' in d);
    const rowDims = dims.filter((d) => d.encoding === 'row');
    const colDims = dims.filter((d) => d.encoding === 'column');

    const rowKeys = new Set<string>();
    const colKeys = new Set<string>();

    for (const row of dataset) {
        if (rowDims.length > 0) {
            rowKeys.add(
                JSON.stringify(rowDims.map((d) => (hasOwnField(row, d.id) ? row[d.id] : null))),
            );
        }
        if (colDims.length > 0) {
            colKeys.add(
                JSON.stringify(colDims.map((d) => (hasOwnField(row, d.id) ? row[d.id] : null))),
            );
        }
    }

    const rowGroups = rowDims.length > 0 ? rowKeys.size : 1;
    const colGroups = colDims.length > 0 ? colKeys.size : 1;
    const cells = rowGroups * colGroups;

    if (
        rowGroups > limits.maxRowGroups ||
        colGroups > limits.maxColGroups ||
        cells > limits.maxCells
    ) {
        return {
            rowGroups,
            colGroups,
            cells,
            maxRowGroups: limits.maxRowGroups,
            maxColGroups: limits.maxColGroups,
            maxCells: limits.maxCells,
        };
    }

    return null;
}

export class PivotCardinalityError extends Error {
    public readonly detail: PivotCardinalityExceeded;

    constructor(detail: PivotCardinalityExceeded) {
        super(
            `Pivot table exceeds display limit: ${detail.rowGroups} row groups × ${detail.colGroups} column groups (${detail.cells} cells; limit: ${detail.maxRowGroups} rows × ${detail.maxColGroups} columns, max ${detail.maxCells} cells). Add a filter or switch chart type so no groups are silently dropped.`,
        );
        this.name = 'PivotCardinalityError';
        this.detail = detail;
    }
}

export interface QueryResultVbiSession {
    readonly vbi: VBIInstance;
    readonly connectorId: string;
    readonly prepared: VbiDatasetPreparation;
    readonly createChartBuilder: (dsl: VBIChartDSLInput) => VBIChartBuilder;
    readonly dispose: () => Promise<void>;
}

let sessionCounter = 0;

function rewriteProtoConditions(node: unknown, safeKey: string): unknown {
    if (!node || typeof node !== 'object') return node;
    if (Array.isArray(node)) {
        return node.map((item) => rewriteProtoConditions(item, safeKey));
    }
    const obj = node as Record<string, unknown>;
    const next: Record<string, unknown> = {...obj};
    if (obj.field === '__proto__') {
        next.field = safeKey;
    }
    if (Array.isArray(obj.conditions)) {
        next.conditions = obj.conditions.map((item) => rewriteProtoConditions(item, safeKey));
    }
    return next;
}

/**
 * Rewrites `'__proto__'` column references to a safe internal VQuery identifier because
 * `@visactor/vquery`'s in-memory loader assigns `shaped[col.name] = ...` on plain objects.
 */
function rewriteVQueryDslForProto(
    dsl: VQueryDSL<Record<string, QueryValue>>,
    safeKey: string,
): VQueryDSL<Record<string, QueryValue>> {
    const raw = dsl as unknown as Record<string, unknown>;
    const next: Record<string, unknown> = {...raw};

    if (raw.from && typeof raw.from === 'object') {
        next.from = rewriteVQueryDslForProto(
            raw.from as VQueryDSL<Record<string, QueryValue>>,
            safeKey,
        );
    }
    if (Array.isArray(raw.select)) {
        next.select = raw.select.map((item) => {
            if (typeof item === 'string') {
                return item === '__proto__' ? {field: safeKey, alias: safeKey} : item;
            }
            if (!item || typeof item !== 'object') return item;
            const entry = item as Record<string, unknown>;
            const field = entry.field === '__proto__' ? safeKey : entry.field;
            const alias =
                entry.alias === '__proto__' ||
                (entry.alias === undefined && entry.field === '__proto__')
                    ? safeKey
                    : entry.alias;
            return {
                ...entry,
                ...(field !== undefined ? {field} : {}),
                ...(alias !== undefined ? {alias} : {}),
            };
        });
    }
    if (Array.isArray(raw.groupBy)) {
        next.groupBy = raw.groupBy.map((item) => {
            if (typeof item === 'string') return item === '__proto__' ? safeKey : item;
            if (
                item &&
                typeof item === 'object' &&
                (item as Record<string, unknown>).field === '__proto__'
            ) {
                return {...(item as Record<string, unknown>), field: safeKey};
            }
            return item;
        });
    }
    if (Array.isArray(raw.orderBy)) {
        next.orderBy = raw.orderBy.map((item) => {
            if (
                item &&
                typeof item === 'object' &&
                (item as Record<string, unknown>).field === '__proto__'
            ) {
                return {...(item as Record<string, unknown>), field: safeKey};
            }
            return item;
        });
    }
    if (raw.where) {
        next.where = rewriteProtoConditions(raw.where, safeKey);
    }
    if (raw.having) {
        next.having = rewriteProtoConditions(raw.having, safeKey);
    }

    return next as unknown as VQueryDSL<Record<string, QueryValue>>;
}

function restoreProtoKeyInRows(rows: LocalRow[], safeKey: string): LocalRow[] {
    return rows.map((row) => {
        if (!hasOwnField(row, safeKey)) return row;
        const restored: LocalRow = {};
        for (const [k, v] of Object.entries(row)) {
            defineOwnField(restored, k === safeKey ? '__proto__' : k, v);
        }
        return restored;
    });
}

/**
 * Creates an isolated Headless VBI + `@visactor/vquery` (`InMemoryQueryAdapter`) session
 * over a loaded `QueryResult`. Caches the connected `Dataset` once per session so repeated
 * queries and filter-value searches avoid reloading rows, and serializes `dispose()` against
 * any in-flight initialization.
 */
export function createQueryResultVbiSession(
    result: QueryResult,
    masked: ReadonlySet<number> = new Set(),
    rowCountLabel = VBI_ROW_COUNT_LABEL,
    columnMetadata?: readonly TableColumn[],
): QueryResultVbiSession {
    const vbi = createVBI();
    const vquery = new VQuery();
    const prepared = prepareVbiDataset(result, masked, rowCountLabel, columnMetadata);
    sessionCounter += 1;
    const connectorId = `tabularis-result-${sessionCounter}`;
    const hasProtoField = prepared.schema.some((col) => col.name === '__proto__');
    const vqueryProtoKey = hasProtoField
        ? uniqueFieldName('__vquery_proto__', new Set(prepared.schema.map((col) => col.name)))
        : null;
    let connectedDataset: Dataset | null = null;
    let loadingPromise: Promise<Dataset | null> | null = null;
    let disposed = false;

    const ensureDatasetConnected = async (): Promise<Dataset | null> => {
        if (disposed || prepared.rows.length === 0) return null;
        if (connectedDataset) return connectedDataset;
        if (loadingPromise) {
            return loadingPromise;
        }
        loadingPromise = (async () => {
            const vquerySchema = vqueryProtoKey
                ? prepared.schema.map((col) =>
                      col.name === '__proto__' ? {...col, name: vqueryProtoKey} : col,
                  )
                : [...prepared.schema];
            const vqueryRows = vqueryProtoKey
                ? prepared.rows.map((row) => {
                      const remapped: Record<string, unknown> = {};
                      for (const [k, v] of Object.entries(row)) {
                          remapped[k === '__proto__' ? vqueryProtoKey : k] = v;
                      }
                      return remapped;
                  })
                : (prepared.rows as Record<string, unknown>[]);
            await vquery.createDataset(connectorId, vquerySchema, {
                rawDataset: vqueryRows,
                type: 'json',
            } as RawDatasetSource);
            if (disposed) return null;
            const dataset = await vquery.connectDataset(connectorId);
            if (disposed) return null;
            connectedDataset = dataset;
            return dataset;
        })();
        try {
            return await loadingPromise;
        } finally {
            loadingPromise = null;
        }
    };

    const connector: VBIConnector = {
        discoverSchema: async () =>
            prepared.schema.map((col) => ({
                name: col.name,
                type: col.type,
            })),
        query: async ({queryDSL, signal}) => {
            signal?.throwIfAborted();
            if (disposed || prepared.rows.length === 0) {
                return {dataset: []};
            }
            const dataset = await ensureDatasetConnected();
            signal?.throwIfAborted();
            if (disposed || !dataset) {
                return {dataset: []};
            }
            const typedDSL = queryDSL as VQueryDSL<Record<string, QueryValue>>;
            const effectiveDSL = vqueryProtoKey
                ? rewriteVQueryDslForProto(typedDSL, vqueryProtoKey)
                : typedDSL;
            const queryResult = await dataset.query(effectiveDSL, {signal});
            signal?.throwIfAborted();
            if (disposed) {
                return {dataset: []};
            }
            const rawRows = vqueryProtoKey
                ? restoreProtoKeyInRows(queryResult.dataset as LocalRow[], vqueryProtoKey)
                : (queryResult.dataset as LocalRow[]);
            return {
                dataset: normalizeConnectorDataset(typedDSL, rawRows, prepared),
            };
        },
    };

    vbi.connectors.register(connectorId, async () => connector);

    const createChartBuilder = (dsl: VBIChartDSLInput): VBIChartBuilder => {
        const builder = vbi.chart.create({
            ...dsl,
            connectorId,
        });
        // Enforce explicit PivotTable cardinality guard before VSeed rendering so groups
        // are never silently omitted when users put high-cardinality fields on rows/columns.
        const defaultBuildVSeed = builder.adapters.buildVSeed;
        builder.adapters.buildVSeed = async (context) => {
            const vseed = await defaultBuildVSeed(context);
            const dataset = Array.isArray(vseed.dataset)
                ? (vseed.dataset as Record<string, unknown>[])
                : [];
            const violation = checkPivotCardinality(context.vbiDSL, dataset);
            if (violation) {
                throw new PivotCardinalityError(violation);
            }
            return vseed;
        };
        return builder;
    };

    const dispose = async () => {
        if (disposed) return;
        disposed = true;
        vbi.connectors.unregister(connectorId);
        if (loadingPromise) {
            await loadingPromise.catch(() => {});
        }
        connectedDataset = null;
        try {
            if (await vquery.hasDataset(connectorId)) {
                await vquery.dropDataset(connectorId);
            }
        } catch {
            // Ignore cleanup errors if the adapter is already closed.
        }
        try {
            await vquery.close();
        } catch {
            // Ignore close errors during teardown.
        }
    };

    return {vbi, connectorId, prepared, createChartBuilder, dispose};
}

function countDistinctFieldValues(
    rows: readonly Record<string, string | number | null>[],
    field: string,
    stopAt: number,
): number {
    const distinct = new Set<string>();
    for (const row of rows) {
        const value = hasOwnField(row, field) ? row[field] : undefined;
        distinct.add(value === null || value === undefined ? '\u0000NULL' : `S:${String(value)}`);
        if (distinct.size > stopAt) return distinct.size;
    }
    return distinct.size;
}

/**
 * Picks a sensible default VBI chart DSL starting on `pivotTable` (#1861):
 * - Row dimension: first non-masked categorical or temporal column (or first column).
 * - Column dimension: second low-cardinality categorical/temporal column when available.
 * - Measure: first non-id numeric column with `SUM`, else `Row count` (`COUNT`).
 */
export function buildDefaultVbiDsl(
    prepared: VbiDatasetPreparation,
    connectorId: string,
): VBIChartDSLInput {
    const categorical = prepared.columns.filter((c) => c.fieldType !== 'number');
    const numeric = prepared.columns.filter((c) => c.fieldType === 'number');
    const nonIdNumeric = numeric.filter((c) => !ID_COLUMN_PATTERN.test(c.name));

    const rowDim = categorical[0] ?? prepared.columns[0];
    const colDim = categorical.find(
        (col) =>
            col.field !== rowDim?.field &&
            countDistinctFieldValues(prepared.rows, col.field, MAX_PIVOT_COL_GROUPS) <=
                MAX_PIVOT_COL_GROUPS,
    );

    const dimensions: VBIDimension[] = [];
    if (rowDim) {
        dimensions.push({
            id: `dim-row-${rowDim.index}`,
            field: rowDim.field,
            alias: rowDim.label,
            encoding: 'row',
        });
    }
    if (colDim) {
        dimensions.push({
            id: `dim-col-${colDim.index}`,
            field: colDim.field,
            alias: colDim.label,
            encoding: 'column',
        });
    }

    const defaultMeasureCol = nonIdNumeric[0] ?? numeric[0];
    const measures: VBIMeasure[] = defaultMeasureCol
        ? [
              {
                  id: `mea-${defaultMeasureCol.index}-sum`,
                  field: defaultMeasureCol.field,
                  alias: defaultMeasureCol.label,
                  encoding: 'column',
                  aggregate: {func: 'sum'},
              },
          ]
        : prepared.rowCountField
          ? [
                {
                    id: 'mea-row-count',
                    field: prepared.rowCountField,
                    alias: prepared.rowCountField,
                    encoding: 'column',
                    aggregate: {func: 'count'},
                },
            ]
          : [];

    return {
        connectorId,
        chartType: 'pivotTable',
        dimensions,
        measures,
        whereFilter: {id: 'root', op: 'and', conditions: []},
        havingFilter: {id: 'root', op: 'and', conditions: []},
        limit: MAX_PIVOT_CELLS,
        theme: 'dark',
        locale: 'en-US',
        version: 1,
    };
}

function pruneWhereGroup(
    group: VBIWhereGroup | undefined,
    validFields: ReadonlySet<string>,
): VBIWhereGroup {
    if (!group || typeof group !== 'object' || !Array.isArray(group.conditions)) {
        return {id: 'root', op: 'and', conditions: []};
    }

    const pruneClauses = (clauses: readonly VBIWhereClause[]): VBIWhereClause[] => {
        const kept: VBIWhereClause[] = [];
        for (const clause of clauses) {
            if (!clause || typeof clause !== 'object') continue;
            if ('conditions' in clause && Array.isArray(clause.conditions)) {
                const nested = pruneClauses(clause.conditions);
                if (nested.length > 0) {
                    kept.push({...clause, conditions: nested});
                }
            } else if ('field' in clause && typeof clause.field === 'string') {
                if (validFields.has(clause.field)) {
                    kept.push(clause);
                }
            }
        }
        return kept;
    };

    return {
        id: typeof group.id === 'string' && group.id ? group.id : 'root',
        op: group.op === 'or' ? 'or' : 'and',
        conditions: pruneClauses(group.conditions),
    };
}

function pruneHavingGroup(
    group: VBIHavingGroup | undefined,
    validFields: ReadonlySet<string>,
): VBIHavingGroup {
    if (!group || typeof group !== 'object' || !Array.isArray(group.conditions)) {
        return {id: 'root', op: 'and', conditions: []};
    }

    const pruneClauses = (clauses: readonly VBIHavingClause[]): VBIHavingClause[] => {
        const kept: VBIHavingClause[] = [];
        for (const clause of clauses) {
            if (!clause || typeof clause !== 'object') continue;
            if ('conditions' in clause && Array.isArray(clause.conditions)) {
                const nested = pruneClauses(clause.conditions);
                if (nested.length > 0) {
                    kept.push({...clause, conditions: nested});
                }
            } else if ('field' in clause && typeof clause.field === 'string') {
                if (validFields.has(clause.field)) {
                    kept.push(clause);
                }
            }
        }
        return kept;
    };

    return {
        id: typeof group.id === 'string' && group.id ? group.id : 'root',
        op: group.op === 'or' ? 'or' : 'and',
        conditions: pruneClauses(group.conditions),
    };
}

/**
 * Reconciles a saved snapshot against a refreshed `QueryResult`. If columns changed
 * or any referenced field was masked/removed, prunes dimensions, measures, nested
 * `whereFilter`/`havingFilter` trees, and affected `calculations` so masked fields
 * are never leaked into VQuery.
 */
export function reconcileVbiSnapshot(
    snapshot: ResultPivotSnapshot | null,
    result: QueryResult,
    prepared: VbiDatasetPreparation,
    connectorId: string,
    queryKey?: string | null,
): VBIChartDSLInput {
    if (!snapshot || !snapshot.dsl || typeof snapshot.dsl !== 'object') {
        return buildDefaultVbiDsl(prepared, connectorId);
    }

    const normalizedQueryKey = queryKey?.trim() || undefined;
    if (normalizedQueryKey && snapshot.queryKey && snapshot.queryKey !== normalizedQueryKey) {
        return buildDefaultVbiDsl(prepared, connectorId);
    }

    const sameHeaders =
        Array.isArray(snapshot.columns) &&
        snapshot.columns.length === result.columns.length &&
        snapshot.columns.every((name, idx) => name === result.columns[idx]);
    if (!sameHeaders) {
        return buildDefaultVbiDsl(prepared, connectorId);
    }

    const validFields = new Set<string>([
        ...prepared.columns.map((c) => c.field),
        ...(prepared.rowCountField ? [prepared.rowCountField] : []),
    ]);

    const removedNodeIds = new Set<string>();
    const removedFieldNames = new Set<string>();
    for (const fieldName of allocateResultFieldNames(result.columns)) {
        if (!validFields.has(fieldName)) removedFieldNames.add(fieldName);
    }

    const isValidDimNode = (item: unknown): item is VBIDimension => {
        if (typeof item !== 'object' || item === null || !('field' in item)) return false;
        const field = (item as {field?: unknown}).field;
        const id = (item as {id?: unknown}).id;
        if (typeof field === 'string' && validFields.has(field)) return true;
        if (typeof id === 'string') removedNodeIds.add(id);
        return false;
    };

    const isValidMeaNode = (item: unknown): item is VBIMeasure => {
        if (typeof item !== 'object' || item === null || !('field' in item)) return false;
        const field = (item as {field?: unknown}).field;
        const id = (item as {id?: unknown}).id;
        if (typeof field === 'string' && validFields.has(field)) return true;
        if (typeof id === 'string') removedNodeIds.add(id);
        return false;
    };

    const dimensions = Array.isArray(snapshot.dsl.dimensions)
        ? snapshot.dsl.dimensions.filter(isValidDimNode)
        : [];
    const measures = Array.isArray(snapshot.dsl.measures)
        ? snapshot.dsl.measures.filter(isValidMeaNode)
        : [];

    if (dimensions.length === 0 && measures.length === 0) {
        return buildDefaultVbiDsl(prepared, connectorId);
    }

    const rawCalculations = Array.isArray(snapshot.dsl.calculations)
        ? snapshot.dsl.calculations
        : undefined;
    const calculations = rawCalculations?.filter((calc) => {
        if (!calc || typeof calc !== 'object' || typeof calc.expr !== 'string') return false;
        for (const id of removedNodeIds) {
            if (calc.expr.includes(id)) return false;
        }
        for (const fieldName of removedFieldNames) {
            if (calc.expr.includes(fieldName)) return false;
        }
        return true;
    });

    const whereFilter = pruneWhereGroup(
        snapshot.dsl.whereFilter as VBIWhereGroup | undefined,
        validFields,
    );
    const havingFilter = pruneHavingGroup(
        snapshot.dsl.havingFilter as VBIHavingGroup | undefined,
        validFields,
    );

    const candidate: VBIChartDSLInput = {
        ...snapshot.dsl,
        connectorId,
        dimensions,
        measures,
        ...(calculations !== undefined ? {calculations} : {}),
        whereFilter,
        havingFilter,
    };

    const parsed = zVBIChartDSL.safeParse(candidate);
    if (!parsed.success) {
        return buildDefaultVbiDsl(prepared, connectorId);
    }

    return parsed.data;
}
