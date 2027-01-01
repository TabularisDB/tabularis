/**
 * DataGrid utility functions for cell formatting, sorting, and selection
 * Extracted for testability
 */

import {formatGeometricValue, isGeometricType} from './geometry';
import {formatBlobValue, isBlobColumn, isBlobWireFormat} from './blob';
import {isJsonColumn, isJsonContent, jsonTextLosesDigits} from './json';
import type {ResultCommands} from '@/types/commands';
import type {FormatTone} from './conditionalFormatting';
import {DEFAULT_FONT_SIZE} from './settings';
import type {DefaultSortDirection, ResultGridDensity} from '@/contexts/SettingsContext';
import {isTextColumn} from './text';
import {formatSqlIdentifier} from './identifiers';
import type {DriverCapabilities, PluginManifest} from '@/types/plugins';
import {optionsFor, type DialectOptions} from './sqlSplitter';
import {collectSortProtectedSpans} from './sqlSplitter/nonCodeSpans';
import {
    endsInsideLineComment,
    maskSqlComments,
    trimSqlPreservingTrailingLineComment,
} from './sqlSplitter/comments';
import {resolveSqlSyntax} from './sqlSyntax';
import {getDocumentSortInfo, updateDocumentSort} from './documentSort';
import {usesQueryDocuments} from './driverCapabilities';
import {storedValue} from './extendedJson';

/** Sentinel value indicating that the database DEFAULT value should be used */
export const USE_DEFAULT_SENTINEL = '__USE_DEFAULT__';

/**
 * Fixed height of a comfortable grid row, shared by the row markup and the
 * virtualizer. The transposed layout's record header row keeps it at every density.
 */
export const DATA_GRID_ROW_HEIGHT = 35;

/**
 * Compact rows are 1.75rem: the text line (1.25rem), `py-0.5` (0.25rem) and room
 * for the cell border. In rem, so they still fit their content at any font size.
 */
const COMPACT_ROW_HEIGHT_REM = 1.75;

/**
 * Height in px of a grid row for the row density setting. Comfortable (the
 * default, and any value other than "compact") keeps the fixed 35 px; compact
 * follows the app font size, which sets the root font size.
 */
export function getDataGridRowHeight(
    density: ResultGridDensity | undefined,
    fontSize: number | undefined,
): number {
    if (density !== 'compact') return DATA_GRID_ROW_HEIGHT;
    return Math.round((fontSize || DEFAULT_FONT_SIZE) * COMPACT_ROW_HEIGHT_REM);
}

/**
 * Classes of the grid's body cells for the row density setting: the vertical
 * padding, and for compact rows top-aligned inline-flex content (the Boolean
 * checkbox, FK and blob buttons), which on the text baseline would make the
 * line, and so the row, taller than the compact height.
 */
export function getDataGridCellDensityClass(density: ResultGridDensity | undefined): string {
    return density === 'compact' ? 'py-0.5 [&_.inline-flex]:align-top' : 'py-1.5';
}

/** Narrowest a data column can be resized to: its padding plus a few characters. */
export const DATA_GRID_MIN_COLUMN_WIDTH = 48;

/** Widest a data column can be resized to. */
export const DATA_GRID_MAX_COLUMN_WIDTH = 2000;

/** Transposed layout (#561): fixed width of each record column. */
export const TRANSPOSED_RECORD_WIDTH = 220;

/** Transposed layout (#561): width of the sticky field-name column. */
export const TRANSPOSED_FIELD_LABEL_WIDTH = 220;

export interface SelectionSummary {
    count: number;
    nullCount: number;
    sum: string | null;
    average: string | null;
    minimum: string | null;
    maximum: string | null;
}

/** Maximum logical cells scanned during one synchronous selection summary. */
export const MAX_SELECTION_SUMMARY_CELLS = 10_000;

/**
 * Maximum characters in one numeric input. This keeps individual BigInt
 * conversions bounded while allowing several thousand integer digits in
 * addition to the existing 1,000-place decimal scale.
 */
export const MAX_SELECTION_SUMMARY_VALUE_LENGTH = 4_096;

/**
 * Maximum numeric input characters inspected for one summary. At the maximum
 * 10,000-cell selection this allows an average of 100 characters per cell,
 * comfortably covering common DECIMAL precision while bounding regex and
 * BigInt work across the selection.
 */
export const MAX_SELECTION_SUMMARY_PARSE_CHARACTERS = 1_000_000;

interface ExactDecimal {
    coefficient: bigint;
    scale: number;
}

const NUMERIC_SELECTION_STRING = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
// Covers database decimals while bounding the scale shared by every selected value.
const MAX_SELECTION_EXPONENT_ABSOLUTE = 1_000;
const MAX_SELECTION_DECIMAL_PLACES = 1_000;
const MAX_SELECTION_SUMMARY_BIGINT = 10n ** BigInt(MAX_SELECTION_SUMMARY_VALUE_LENGTH);
const MIN_SELECTION_SUMMARY_BIGINT = -MAX_SELECTION_SUMMARY_BIGINT;

function parseExactDecimal(value: string): ExactDecimal | null {
    const text = value.trim();
    if (!text || !NUMERIC_SELECTION_STRING.test(text)) return null;

    const exponentMatch = text.match(/^(.*?)[eE]([+-]?\d+)$/);
    let mantissa = exponentMatch?.[1] ?? text;
    const exponent = exponentMatch ? Number(exponentMatch[2]) : 0;
    if (!Number.isSafeInteger(exponent)) return null;
    if (Math.abs(exponent) > MAX_SELECTION_EXPONENT_ABSOLUTE) return null;

    let sign = '';
    if (mantissa.startsWith('+') || mantissa.startsWith('-')) {
        sign = mantissa[0] === '-' ? '-' : '';
        mantissa = mantissa.slice(1);
    }

    const parts = mantissa.split('.');
    const whole = parts[0] || '0';
    const fraction = parts[1] ?? '';
    const digits = `${whole}${fraction}`.replace(/^0+(?=\d)/, '') || '0';
    const scale = fraction.length - exponent;
    if (scale > MAX_SELECTION_DECIMAL_PLACES || -scale > MAX_SELECTION_EXPONENT_ABSOLUTE) {
        return null;
    }
    let coefficient = BigInt(`${sign}${digits}`);

    if (scale < 0) {
        coefficient *= 10n ** BigInt(-scale);
        return {coefficient, scale: 0};
    }

    return {coefficient, scale};
}

function alignDecimals(values: ExactDecimal[]): ExactDecimal[] {
    const scale = values.reduce((maximum, value) => Math.max(maximum, value.scale), 0);
    return values.map((value) => ({
        coefficient: value.coefficient * 10n ** BigInt(scale - value.scale),
        scale,
    }));
}

function formatExactDecimal(coefficient: bigint, scale: number): string {
    if (scale === 0) return coefficient.toString();

    const negative = coefficient < 0n;
    const digits = (negative ? -coefficient : coefficient).toString().padStart(scale + 1, '0');
    const split = digits.length - scale;
    let text = `${digits.slice(0, split)}.${digits.slice(split)}`;
    text = text.replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
    return `${negative ? '-' : ''}${text}`;
}

function formatAverage(sum: ExactDecimal, count: number): string {
    const scaleFactor = 10n ** BigInt(sum.scale);
    const denominator = BigInt(count) * scaleFactor;
    const negative = sum.coefficient < 0n;
    const absoluteNumerator = negative ? -sum.coefficient : sum.coefficient;
    const twelveDecimalPlaces = 10n ** 12n;
    let scaled = (absoluteNumerator * twelveDecimalPlaces) / denominator;
    const remainder = (absoluteNumerator * twelveDecimalPlaces) % denominator;
    if (remainder * 2n >= denominator) {
        scaled += 1n;
    }
    if (scaled === 0n) return '0';

    const integerPart = scaled / twelveDecimalPlaces;
    let fraction = (scaled % twelveDecimalPlaces).toString().padStart(12, '0');
    fraction = fraction.replace(/0+$/, '');
    const integerText = integerPart.toString();
    const result = fraction ? `${integerText}.${fraction}` : integerText;
    return `${negative ? '-' : ''}${result}`;
}

export function summarizeSelection(
    values: readonly unknown[],
    columnTypes?: readonly (string | undefined)[],
    nullCountExclusions?: ReadonlySet<number>,
): SelectionSummary | null {
    const inputs: (string | bigint | null)[] = [];
    let inspectedCharacters = 0;
    let nullCount = 0;

    for (let index = 0; index < values.length; index++) {
        const value = values[index];
        if (value === null && !nullCountExclusions?.has(index)) {
            nullCount++;
        }
        if (typeof value === 'string' && isTextColumn(columnTypes?.[index])) {
            inputs.push(null);
            continue;
        }

        if (typeof value === 'bigint') {
            if (value >= MAX_SELECTION_SUMMARY_BIGINT || value <= MIN_SELECTION_SUMMARY_BIGINT) {
                return null;
            }
            const textLength = value.toString().length;
            if (textLength > MAX_SELECTION_SUMMARY_VALUE_LENGTH) return null;
            inspectedCharacters += textLength;
            if (inspectedCharacters > MAX_SELECTION_SUMMARY_PARSE_CHARACTERS) return null;
            inputs.push(value);
            continue;
        }

        let text: string;
        if (typeof value === 'string') {
            if (value.length > MAX_SELECTION_SUMMARY_VALUE_LENGTH) return null;
            text = value;
        } else if (typeof value === 'number') {
            if (!Number.isFinite(value)) {
                inputs.push(null);
                continue;
            }
            text = String(value);
        } else {
            inputs.push(null);
            continue;
        }

        if (text.length > MAX_SELECTION_SUMMARY_VALUE_LENGTH) return null;
        inspectedCharacters += text.length;
        if (inspectedCharacters > MAX_SELECTION_SUMMARY_PARSE_CHARACTERS) return null;
        inputs.push(text);
    }

    const numericValues = inputs
        .map((value) =>
            typeof value === 'bigint'
                ? {coefficient: value, scale: 0}
                : value === null
                  ? null
                  : parseExactDecimal(value),
        )
        .filter((value): value is ExactDecimal => value !== null);

    if (numericValues.length === 0) {
        return {
            count: values.length,
            nullCount,
            sum: null,
            average: null,
            minimum: null,
            maximum: null,
        };
    }

    const aligned = alignDecimals(numericValues);
    const scale = aligned[0].scale;
    let sumCoefficient = 0n;
    let minimum = aligned[0];
    let maximum = aligned[0];

    for (const value of aligned) {
        sumCoefficient += value.coefficient;
        if (value.coefficient < minimum.coefficient) minimum = value;
        if (value.coefficient > maximum.coefficient) maximum = value;
    }

    const sum = {coefficient: sumCoefficient, scale};
    return {
        count: values.length,
        nullCount,
        sum: formatExactDecimal(sumCoefficient, scale),
        average: formatAverage(sum, numericValues.length),
        minimum: formatExactDecimal(minimum.coefficient, minimum.scale),
        maximum: formatExactDecimal(maximum.coefficient, maximum.scale),
    };
}

/** Whether a database column stores UUID values supported by the grid. */
export function isUuidColumnType(dataType: string): boolean {
    const normalizedType = dataType.trim().toLowerCase();
    return normalizedType === 'uuid' || normalizedType === 'uniqueidentifier';
}

/**
 * Whether the row at `rowIndex` gets the zebra-stripe background — only when
 * the setting is enabled, and then on every other row (odd indices) so the
 * first row stays unstriped.
 */
export function isZebraStripedRow(rowIndex: number, enabled: boolean): boolean {
    return enabled && rowIndex % 2 === 1;
}

export function rowToRecord(columns: string[], row: unknown[]): Record<string, unknown> {
    return Object.fromEntries(columns.map((name, i) => [name, row[i]]));
}

/**
 * Build an object mapping PK column names to their values from a data row. A row the grid shows
 * without Extended JSON wrappers gives the stored values, so the key of a row is the same for the
 * grid and for the editor, and an id keeps its type.
 */
export function buildPkMap(
    pkColumns: string[],
    row: unknown[],
    pkIndices: number[],
): Record<string, unknown> {
    const stored = storedValue(row);
    // SQL column names, including "__proto__", must be own data properties.
    return Object.fromEntries(pkColumns.map((name, i) => [name, stored[pkIndices[i]]]));
}

/**
 * Produce a stable string key for a pk map to use as a pendingChanges key.
 * Keys are sorted alphabetically before serializing so the result is
 * deterministic regardless of insertion order.
 */
export function serializePkKey(pkMap: Record<string, unknown>): string {
    const entries = Object.entries(pkMap).sort(([a], [b]) => a.localeCompare(b));
    return JSON.stringify(Object.fromEntries(entries));
}

export const MAX_SELECTION_SUMMARY_IDENTITY_VALUE_LENGTH = 4_096;
const MAX_SELECTION_SUMMARY_IDENTITY_ARRAY_ITEMS = 10_000;
const MAX_SELECTION_SUMMARY_IDENTITY_DEPTH = 64;

/** Estimate JSON-serialized identity value length without serializing it. */
export function estimateIdentityValueLength(
    value: unknown,
    remaining: number,
    ancestors: Set<object> = new Set(),
    depth = 0,
): number | null {
    if (value === null) return remaining >= 4 ? 4 : null;
    if (typeof value === 'string') {
        if (value.length > MAX_SELECTION_SUMMARY_IDENTITY_VALUE_LENGTH) return null;
        const length = value.length * 6 + 2;
        return length <= remaining ? length : null;
    }
    if (typeof value === 'number') {
        const length = Number.isFinite(value) ? String(value).length : 4;
        return length <= remaining ? length : null;
    }
    if (typeof value === 'boolean') {
        const length = value ? 4 : 5;
        return length <= remaining ? length : null;
    }
    if (typeof value === 'bigint') {
        // serializePkKey uses JSON.stringify without a BigInt replacer.
        return null;
    }
    if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol') {
        return remaining >= 4 ? 4 : null;
    }
    if (value instanceof Date) {
        if (
            Object.getPrototypeOf(value) !== Date.prototype ||
            Object.prototype.hasOwnProperty.call(value, 'toJSON')
        ) {
            return null;
        }
        const length = Number.isNaN(Date.prototype.getTime.call(value)) ? 4 : 26;
        return length <= remaining ? length : null;
    }
    if (!Array.isArray(value)) {
        const prototype = Object.getPrototypeOf(value);
        if (
            // Custom prototypes and serialization hooks cannot be preflighted safely.
            (prototype !== Object.prototype && prototype !== null) ||
            Object.prototype.hasOwnProperty.call(value, 'toJSON') ||
            (prototype === Object.prototype &&
                Object.prototype.hasOwnProperty.call(Object.prototype, 'toJSON')) ||
            ancestors.has(value) ||
            depth >= MAX_SELECTION_SUMMARY_IDENTITY_DEPTH
        ) {
            return null;
        }

        ancestors.add(value);
        let length = 2;
        let itemCount = 0;
        for (const key in value) {
            if (!Object.prototype.hasOwnProperty.call(value, key)) {
                ancestors.delete(value);
                return null;
            }
            if (itemCount >= MAX_SELECTION_SUMMARY_IDENTITY_ARRAY_ITEMS) {
                ancestors.delete(value);
                return null;
            }
            const descriptor = Object.getOwnPropertyDescriptor(value, key);
            if (!descriptor || !descriptor.enumerable) continue;
            if (!('value' in descriptor)) {
                ancestors.delete(value);
                return null;
            }

            const separatorLength = itemCount === 0 ? 0 : 1;
            const keyLength = key.length * 6 + 2;
            if (key.length > MAX_SELECTION_SUMMARY_IDENTITY_VALUE_LENGTH) {
                ancestors.delete(value);
                return null;
            }
            const valueLength = estimateIdentityValueLength(
                descriptor.value,
                remaining - length - separatorLength - keyLength - 1,
                ancestors,
                depth + 1,
            );
            if (valueLength === null) {
                ancestors.delete(value);
                return null;
            }
            length += separatorLength + keyLength + 1 + valueLength;
            if (length > remaining) {
                ancestors.delete(value);
                return null;
            }
            itemCount++;
        }
        ancestors.delete(value);
        return length <= remaining ? length : null;
    }
    if (
        depth >= MAX_SELECTION_SUMMARY_IDENTITY_DEPTH ||
        value.length > MAX_SELECTION_SUMMARY_IDENTITY_ARRAY_ITEMS ||
        Object.getPrototypeOf(value) !== Array.prototype ||
        Object.prototype.hasOwnProperty.call(value, 'toJSON') ||
        Object.prototype.hasOwnProperty.call(Array.prototype, 'toJSON') ||
        ancestors.has(value)
    ) {
        return null;
    }

    ancestors.add(value);
    let length = 2;
    for (let index = 0; index < value.length; index++) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if ((descriptor && !('value' in descriptor)) || (!descriptor && index in value)) {
            ancestors.delete(value);
            return null;
        }
        const separatorLength = index === 0 ? 0 : 1;
        const item = descriptor?.value ?? null;
        const itemLength = estimateIdentityValueLength(
            item,
            remaining - length - separatorLength,
            ancestors,
            depth + 1,
        );
        if (itemLength === null) {
            ancestors.delete(value);
            return null;
        }
        length += separatorLength + itemLength;
    }
    ancestors.delete(value);
    return length <= remaining ? length : null;
}

function cellValuesEqual(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if (typeof a === 'object' || typeof b === 'object') {
        try {
            return JSON.stringify(a) === JSON.stringify(b);
        } catch {
            return false;
        }
    }
    return String(a) === String(b);
}

export type SortDirection = 'asc' | 'desc' | null;

/** Represents a merged row combining existing data and pending insertions */
export interface MergedRow {
    type: 'existing' | 'insertion';
    rowData: unknown[];
    displayIndex: number;
    tempId?: string;
}

/**
 * Formats a cell value for display in the DataGrid
 * @param value - The raw cell value
 * @param nullLabel - The label to show for null values (i18n)
 * @param columnType - Optional column data type for type-specific formatting
 * @returns Formatted string representation
 */
export function formatCellValue(
    value: unknown,
    nullLabel: string = 'NULL',
    columnType?: string,
    characterMaximumLength?: number,
): string {
    // Handle geometric types first (before null check to preserve geometric NULL handling)
    if (columnType && isGeometricType(columnType)) {
        return formatGeometricValue(value);
    }

    // Handle BLOB types - show metadata instead of raw data.
    // Also handle the case where the column is typed as text-length VARBINARY but
    // the backend still returned a wire-format BLOB (e.g. non-UTF-8 binary content).
    if (
        columnType &&
        (isBlobColumn(columnType, characterMaximumLength) || isBlobWireFormat(value))
    ) {
        if (value === null || value === undefined) {
            return nullLabel;
        }
        return formatBlobValue(value, columnType ?? 'VARBINARY');
    }

    if (value === null || value === undefined) {
        return nullLabel;
    }

    if (columnType && isJsonColumn(columnType)) {
        // JSON sent as text because JavaScript cannot hold one of its numbers.
        if (typeof value === 'string' && isJsonContent(value) && jsonTextLosesDigits(value)) {
            return value;
        }
        return JSON.stringify(value);
    }

    if (typeof value === 'boolean') {
        return value ? 'true' : 'false';
    }

    if (typeof value === 'object') {
        return JSON.stringify(value);
    }

    return String(value);
}

/**
 * Integers whose magnitude is at least this are Unix times in milliseconds;
 * smaller ones are in seconds (#693). 1e11 seconds is in the year 5138 and
 * 1e11 milliseconds is in March 1973, so real times of both units fit.
 */
export const EPOCH_MILLISECONDS_THRESHOLD = 1e11;

const INTEGER_TEXT = /^-?\d+$/;

const INTEGER_COLUMN_TYPE =
    /^\s*(?:unsigned\s+)?(?:u?int\d*|integer|(?:tiny|small|medium|big)\s*int|(?:small|big)?serial\d*)\b/i;

/**
 * True when `type` is an integer SQL type (INTEGER, BIGINT, int4, INT(11)
 * UNSIGNED, ...). SQLite keeps declared spellings such as `BIG INT` and
 * `UNSIGNED BIG INT`, so a space and a leading UNSIGNED are allowed.
 */
export function isIntegerColumnType(type: string | undefined): boolean {
    return !!type && INTEGER_COLUMN_TYPE.test(type);
}

/** The safe integer that `value` holds (a number or a string of digits), or null. */
export function toSafeInteger(value: unknown): number | null {
    if (typeof value === 'number') return Number.isSafeInteger(value) ? value : null;
    if (typeof value === 'string' && INTEGER_TEXT.test(value)) {
        const n = Number(value);
        return Number.isSafeInteger(n) ? n : null;
    }
    return null;
}

/** True when every non-null value is an integer and at least one value is not null. */
export function hasOnlyIntegerValues(values: Iterable<unknown>): boolean {
    let found = false;
    for (const value of values) {
        if (value === null || value === undefined) continue;
        if (toSafeInteger(value) === null) return false;
        found = true;
    }
    return found;
}

const pad2 = (n: number) => String(n).padStart(2, '0');

/**
 * An integer Unix time as `YYYY-MM-DD HH:mm:ss` in local time (#693), or
 * null when `value` is not an integer or is out of the Date range. See
 * EPOCH_MILLISECONDS_THRESHOLD for the unit.
 */
export function formatEpochDateTime(value: unknown): string | null {
    const n = toSafeInteger(value);
    if (n === null) return null;
    const date = new Date(Math.abs(n) >= EPOCH_MILLISECONDS_THRESHOLD ? n : n * 1000);
    if (Number.isNaN(date.getTime())) return null;
    const year = date.getFullYear();
    return (
        `${year < 0 ? '-' : ''}${String(Math.abs(year)).padStart(4, '0')}-` +
        `${pad2(date.getMonth() + 1)}-` +
        `${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:` +
        pad2(date.getSeconds())
    );
}

export type ResultValueType = 'number' | 'string' | 'date' | 'boolean';

/**
 * Classifies a non-null cell value into a semantic type used for result
 * colorization. Prefers the column's declared type, then falls back to the
 * runtime JS type. NULL is handled separately by the cell renderer.
 */
export function getResultValueType(value: unknown, columnType?: string): ResultValueType {
    if (typeof value === 'boolean') return 'boolean';

    if (columnType) {
        const t = columnType.toLowerCase();
        if (/bool|^bit/.test(t)) return 'boolean';
        if (/date|time|timestamp|year/.test(t)) return 'date';
        if (
            /\b(?:tiny|small|medium|big)?int(?:eger)?\d*\b|serial|float|double|decimal|numeric|real|money|number|fixed/.test(
                t,
            )
        )
            return 'number';
    }

    if (typeof value === 'number' || typeof value === 'bigint') return 'number';
    return 'string';
}

interface ParsedSortTerm {
    identifierParts: string[];
    direction: Exclude<SortDirection, null>;
    directionStart: number | null;
    directionEnd: number | null;
    directionInsertionIndex: number;
}

interface SortClauseTerm {
    raw: string;
    start: number;
    end: number;
    active: boolean;
    hasExecutableComment: boolean;
    parsed: ParsedSortTerm | null;
}

interface SortColumnLookup {
    exact: Map<string, string>;
    caseInsensitive: Map<string, {columnName: string; ambiguous: boolean}>;
}

interface ResolvedSortClause {
    terms: SortClauseTerm[];
    columnByTerm: (string | null)[];
    byColumn: Map<string, {direction: SortDirection; priority: number}>;
}

interface ParsedIdentifierPath {
    parts: string[];
    end: number;
}

function getSortDialectOptions(
    driver: string | PluginManifest | DriverCapabilities | null | undefined,
): DialectOptions {
    return typeof driver === 'string' ? optionsFor(driver) : resolveSqlSyntax(driver).options;
}

function splitSortTermRanges(
    sortClause: string,
    dialectOptions: DialectOptions,
): Array<{start: number; end: number}> {
    const terms: Array<{start: number; end: number}> = [];
    const nonCodeSpans = collectSortProtectedSpans(sortClause, dialectOptions);
    let nonCodeIndex = 0;
    let start = 0;
    let parenthesisDepth = 0;
    let bracketDepth = 0;

    for (let index = 0; index < sortClause.length; index += 1) {
        let nonCodeSpan = nonCodeSpans[nonCodeIndex];
        while (nonCodeSpan && nonCodeSpan.end <= index) {
            nonCodeIndex += 1;
            nonCodeSpan = nonCodeSpans[nonCodeIndex];
        }
        if (nonCodeSpan && nonCodeSpan.start <= index) {
            index = nonCodeSpan.end - 1;
            nonCodeIndex += 1;
            continue;
        }

        const char = sortClause[index];
        if (char === '(') {
            parenthesisDepth += 1;
        } else if (char === ')' && parenthesisDepth > 0) {
            parenthesisDepth -= 1;
        } else if (char === '[') {
            bracketDepth += 1;
        } else if (char === ']' && bracketDepth > 0) {
            bracketDepth -= 1;
        } else if (char === ',' && parenthesisDepth === 0 && bracketDepth === 0) {
            terms.push({start, end: index});
            start = index + 1;
        }
    }

    terms.push({start, end: sortClause.length});
    return terms;
}

function parseIdentifierPath(
    term: string,
    startIndex: number,
    dialectOptions: DialectOptions,
): ParsedIdentifierPath | null {
    const parts: string[] = [];
    let index = startIndex;

    while (index < term.length) {
        while (/\s/.test(term[index] ?? '')) index += 1;
        if (index >= term.length) return null;

        let part = '';
        const identifierQuote = dialectOptions.quotes.find(
            (quote) => quote.kind === 'identifier' && term.startsWith(quote.open, index),
        );

        if (identifierQuote) {
            index += identifierQuote.open.length;
            let closed = false;
            while (index < term.length) {
                if (
                    identifierQuote.escape !== undefined &&
                    term[index] === identifierQuote.escape &&
                    index + 1 < term.length
                ) {
                    part += term[index + 1];
                    index += 2;
                } else if (term.startsWith(identifierQuote.close, index)) {
                    if (
                        identifierQuote.doubleClose &&
                        term.startsWith(identifierQuote.close, index + identifierQuote.close.length)
                    ) {
                        part += identifierQuote.close;
                        index += identifierQuote.close.length * 2;
                    } else {
                        index += identifierQuote.close.length;
                        closed = true;
                        break;
                    }
                } else {
                    part += term[index];
                    index += 1;
                }
            }
            if (!closed) return null;
        } else {
            const start = index;
            while (index < term.length && !/[\s.]/.test(term[index])) index += 1;
            if (start === index) return null;
            part = term.slice(start, index);
            if (
                /[(),'"`=<>!+*/%|&:;]/.test(part) ||
                part.includes('-') ||
                part.includes('[') ||
                part.includes(']')
            ) {
                return null;
            }
        }

        parts.push(part);
        while (/\s/.test(term[index] ?? '')) index += 1;
        if (term[index] !== '.') break;
        index += 1;
    }

    return parts.length === 0 ? null : {parts, end: index};
}

function isSortKeywordAt(term: string, index: number, keyword: string): boolean {
    const end = index + keyword.length;
    return term.slice(index, end).toLowerCase() === keyword && !/[a-z0-9_$]/i.test(term[end] ?? '');
}

function skipWhitespace(term: string, index: number): number {
    while (/\s/.test(term[index] ?? '')) index += 1;
    return index;
}

function parseSortTerm(
    raw: string,
    maskedRaw: string,
    dialectOptions: DialectOptions,
): ParsedSortTerm | null {
    const rawStart = raw.length - raw.trimStart().length;
    const rawEnd = raw.trimEnd().length;
    const maskedBody = maskedRaw.slice(rawStart, rawEnd);
    const leadingCodeOffset = maskedBody.search(/\S/);
    if (leadingCodeOffset === -1) return null;

    const term = maskedBody.slice(leadingCodeOffset).trimEnd();
    const positionOffset = leadingCodeOffset;
    const identifier = parseIdentifierPath(term, 0, dialectOptions);
    if (!identifier) return null;

    let cursor = identifier.end;
    let direction: Exclude<SortDirection, null> = 'asc';
    let directionStart: number | null = null;
    let directionEnd: number | null = null;
    let directionInsertionIndex = term.length;
    let hasCollation = false;
    let hasNullOrdering = false;

    while ((cursor = skipWhitespace(term, cursor)) < term.length) {
        const tokenStart = cursor;

        if (isSortKeywordAt(term, tokenStart, 'collate')) {
            if (hasCollation || directionStart !== null || hasNullOrdering) return null;
            const collationStart = skipWhitespace(term, tokenStart + 'collate'.length);
            if (collationStart === tokenStart + 'collate'.length) return null;
            const collation = parseIdentifierPath(term, collationStart, dialectOptions);
            if (!collation) return null;
            cursor = collation.end;
            hasCollation = true;
            continue;
        }

        const directionToken = (['asc', 'desc'] as const).find((keyword) =>
            isSortKeywordAt(term, tokenStart, keyword),
        );
        if (directionToken) {
            if (directionStart !== null || hasNullOrdering) return null;
            direction = directionToken;
            directionStart = tokenStart;
            directionEnd = tokenStart + directionToken.length;
            cursor = directionEnd;
            continue;
        }

        if (isSortKeywordAt(term, tokenStart, 'nulls')) {
            if (hasNullOrdering) return null;
            const orderingStart = skipWhitespace(term, tokenStart + 'nulls'.length);
            if (orderingStart === tokenStart + 'nulls'.length) return null;
            const ordering = ['first', 'last'].find((keyword) =>
                isSortKeywordAt(term, orderingStart, keyword),
            );
            if (!ordering) return null;
            if (directionStart === null) directionInsertionIndex = tokenStart;
            cursor = orderingStart + ordering.length;
            hasNullOrdering = true;
            continue;
        }

        return null;
    }

    return {
        identifierParts: identifier.parts,
        direction,
        directionStart: directionStart === null ? null : directionStart + positionOffset,
        directionEnd: directionEnd === null ? null : directionEnd + positionOffset,
        directionInsertionIndex: directionInsertionIndex + positionOffset,
    };
}

function parseSortClause(
    sortClause: string | undefined,
    dialectOptions: DialectOptions,
): SortClauseTerm[] {
    if (!sortClause) return [];
    const maskedClause = maskSqlComments(sortClause, dialectOptions).text.split('');
    for (const span of collectSortProtectedSpans(sortClause, dialectOptions)) {
        if (sortClause.startsWith('/*!', span.start) || sortClause.startsWith('/*M!', span.start)) {
            for (let index = span.start; index < span.end; index += 1) {
                if (sortClause[index] !== '\n' && sortClause[index] !== '\r')
                    maskedClause[index] = ' ';
            }
        }
    }

    return splitSortTermRanges(sortClause, dialectOptions)
        .map(({start, end}) => {
            const raw = sortClause.slice(start, end);
            const maskedRaw = maskedClause.slice(start, end).join('');
            const hasExecutableComment =
                dialectOptions.executableComments &&
                collectSortProtectedSpans(raw, dialectOptions).some(
                    (span) =>
                        raw.startsWith('/*!', span.start) || raw.startsWith('/*M!', span.start),
                );
            return {
                raw,
                start,
                end,
                active: maskedRaw.trim().length > 0,
                hasExecutableComment,
                parsed: parseSortTerm(raw, maskedRaw, dialectOptions),
            };
        })
        .filter((term) => term.raw.trim().length > 0);
}

function prepareSortColumnLookup(
    columnNames: readonly string[],
    additionalColumnName?: string,
): SortColumnLookup {
    const exact = new Map<string, string>();
    const caseInsensitive = new Map<string, {columnName: string; ambiguous: boolean}>();

    const addColumn = (columnName: string): void => {
        exact.set(columnName, columnName);
        const normalized = columnName.toLowerCase();
        const existing = caseInsensitive.get(normalized);
        if (!existing) {
            caseInsensitive.set(normalized, {columnName, ambiguous: false});
        } else if (existing.columnName !== columnName) {
            existing.ambiguous = true;
        }
    };

    for (const columnName of columnNames) {
        addColumn(columnName);
    }
    if (additionalColumnName !== undefined && !exact.has(additionalColumnName)) {
        addColumn(additionalColumnName);
    }

    return {exact, caseInsensitive};
}

function resolveSortTermColumn(term: ParsedSortTerm, lookup: SortColumnLookup): string | null {
    const sortColumn = term.identifierParts[term.identifierParts.length - 1];
    if (sortColumn === undefined) return null;

    const exactMatch = lookup.exact.get(sortColumn);
    if (exactMatch !== undefined) return exactMatch;

    const fallbackMatch = lookup.caseInsensitive.get(sortColumn.toLowerCase());
    return fallbackMatch && !fallbackMatch.ambiguous ? fallbackMatch.columnName : null;
}

function resolveSortClause(
    columnNames: readonly string[],
    sortClause: string | undefined,
    dialectOptions: DialectOptions,
    additionalColumnName?: string,
): ResolvedSortClause {
    const lookup = prepareSortColumnLookup(columnNames, additionalColumnName);
    const terms = parseSortClause(sortClause, dialectOptions);
    const columnByTerm: (string | null)[] = [];
    const byColumn = new Map<string, {direction: SortDirection; priority: number}>();
    let priority = 0;

    for (const term of terms) {
        if (!term.active) {
            columnByTerm.push(null);
            continue;
        }

        priority += 1;
        const columnName = term.parsed ? resolveSortTermColumn(term.parsed, lookup) : null;
        columnByTerm.push(columnName);
        if (columnName !== null && !byColumn.has(columnName)) {
            byColumn.set(columnName, {
                direction: term.hasExecutableComment ? null : (term.parsed?.direction ?? null),
                priority,
            });
        }
    }

    return {terms, columnByTerm, byColumn};
}

function updateSortTermDirection(
    term: SortClauseTerm,
    direction: Exclude<SortDirection, null>,
): string {
    const parsed = term.parsed;
    if (!parsed) return term.raw;

    const leadingWhitespace = term.raw.length - term.raw.trimStart().length;
    const trailingWhitespace = term.raw.length - term.raw.trimEnd().length;
    const rawEnd = term.raw.length - trailingWhitespace;
    const raw = term.raw.slice(leadingWhitespace, rawEnd);
    const formattedDirection = direction.toUpperCase();
    let updated: string;
    if (parsed.directionStart !== null && parsed.directionEnd !== null) {
        updated =
            raw.slice(0, parsed.directionStart) +
            formattedDirection +
            raw.slice(parsed.directionEnd);
    } else {
        const before = raw.slice(0, parsed.directionInsertionIndex);
        const after = raw.slice(parsed.directionInsertionIndex);
        const spaceBefore = before && !/\s$/.test(before) ? ' ' : '';
        const spaceAfter = after && !/^\s/.test(after) ? ' ' : '';
        updated = `${before}${spaceBefore}${formattedDirection}${spaceAfter}${after}`;
    }

    return `${term.raw.slice(0, leadingWhitespace)}${updated}${term.raw.slice(rawEnd)}`;
}

function joinSortTerms(terms: readonly SortClauseTerm[], dialectOptions: DialectOptions): string {
    const joined = terms.map((term) => term.raw).join(',');
    return trimSqlPreservingTrailingLineComment(joined, dialectOptions);
}

/** Recognize only a complete, versioned conditional comment with one bare sort key. */
function simpleExecutableSortColumn(raw: string): string | null {
    const match = raw
        .trim()
        .match(
            /^\/\*(?:!|M!)\d{5,6}[ \t\r\n]+([A-Za-z_][A-Za-z0-9_]*)[ \t\r\n]+(?:ASC|DESC)[ \t\r\n]*\*\/$/i,
        );
    return match?.[1] ?? null;
}

/**
 * Determines the sort state for a column based on the current sort clause
 * @param columnName - The column to check
 * @param sortClause - The current ORDER BY clause (e.g., "name ASC, id DESC")
 * @returns The sort direction for this column: "asc", "desc", or null
 */
export function getColumnSortState(
    columnName: string,
    sortClause: string | undefined,
    columnNames: readonly string[] = [columnName],
    driver?: string | PluginManifest | DriverCapabilities | null,
): SortDirection {
    return (
        resolveSortClause(
            columnNames,
            sortClause,
            getSortDialectOptions(driver),
            columnName,
        ).byColumn.get(columnName)?.direction ?? null
    );
}

/** Returns the 1-based position of a column in the sort clause, or null when absent. */
export function getColumnSortPriority(
    columnName: string,
    sortClause: string | undefined,
    columnNames: readonly string[] = [columnName],
    driver?: string | PluginManifest | DriverCapabilities | null,
): number | null {
    return (
        resolveSortClause(
            columnNames,
            sortClause,
            getSortDialectOptions(driver),
            columnName,
        ).byColumn.get(columnName)?.priority ?? null
    );
}

/** Parses the clause once and returns sort state and priority for the requested columns. */
export function getColumnSortInfo(
    columnNames: readonly string[],
    sortClause: string | undefined,
    driver?: string | PluginManifest | DriverCapabilities | null,
): {
    byColumn: Map<string, {direction: SortDirection; priority: number}>;
    termCount: number;
} {
    if (usesQueryDocuments(driver)) return getDocumentSortInfo(sortClause);
    const resolved = resolveSortClause(columnNames, sortClause, getSortDialectOptions(driver));
    return {
        byColumn: resolved.byColumn,
        termCount: resolved.terms.filter((term) => term.active).length,
    };
}

/**
 * Updates a grid sort clause for a normal or additive (Shift) column-header click.
 * A normal click replaces the clause; additive clicks preserve all other terms.
 */
export function updateSortClause(
    currentSortClause: string | undefined,
    columnName: string,
    additive: boolean,
    defaultSortDirection: DefaultSortDirection = 'asc',
    driver?: string | PluginManifest | DriverCapabilities | null,
    columnNames: readonly string[] = [columnName],
): string {
    if (usesQueryDocuments(driver)) {
        return updateDocumentSort(currentSortClause, columnName, additive, defaultSortDirection);
    }
    const dialectOptions = getSortDialectOptions(driver);
    const terms = parseSortClause(currentSortClause, dialectOptions);
    const lookup = prepareSortColumnLookup(columnNames, columnName);
    const columnByTerm = terms.map((term) =>
        term.active && term.parsed ? resolveSortTermColumn(term.parsed, lookup) : null,
    );
    const activeIndex = columnByTerm.findIndex((resolvedColumn) => resolvedColumn === columnName);
    const matchingTerms = terms.filter((_, index) => columnByTerm[index] === columnName);
    const activeTermHasExecutableComment =
        activeIndex !== -1 && terms[activeIndex].hasExecutableComment;
    // A normal click replaces the entire clause. Do not discard executable SQL
    // belonging to another term, including a later duplicate of this column.
    if (!additive && terms.some((term) => term.hasExecutableComment)) {
        return currentSortClause ?? '';
    }
    // An executable comment attached to visible SQL hides the rest of that
    // term's effective sort expression: it may add another key, a comma or a
    // direction the visible parse cannot see. Such a term is opaque, so no key
    // can be added, cycled or removed anywhere in the clause.
    if (terms.some((term) => term.active && term.parsed !== null && term.hasExecutableComment)) {
        return currentSortClause ?? '';
    }
    const standaloneExecutableTerms = terms.filter(
        (term) => !term.active && term.hasExecutableComment,
    );
    // Only a complete, simple executable key known to be a different result
    // column can be left in place while editing the selected visible key.
    const unsafeStandaloneExecutableTerm = standaloneExecutableTerms.some((term) => {
        const identifier = simpleExecutableSortColumn(term.raw);
        if (identifier === null) return true;
        const exactColumn = lookup.exact.get(identifier);
        const caseMatch = lookup.caseInsensitive.get(identifier.toLowerCase());
        const resolvedColumn =
            exactColumn ?? (!caseMatch?.ambiguous ? caseMatch?.columnName : null);
        return (
            resolvedColumn === null || resolvedColumn === undefined || resolvedColumn === columnName
        );
    });
    if (unsafeStandaloneExecutableTerm) {
        return currentSortClause ?? '';
    }
    // A duplicate may contain executable SQL even when the first match does not.
    // Removing duplicates or editing the first term would leave its meaning unclear.
    if (matchingTerms.length > 1 && matchingTerms.some((term) => term.hasExecutableComment)) {
        return currentSortClause ?? '';
    }
    // An implicit direction may actually be supplied by executable SQL. Inserting
    // a visible direction here could produce two direction tokens.
    if (activeTermHasExecutableComment && terms[activeIndex].parsed?.directionStart === null) {
        return currentSortClause ?? '';
    }
    const currentDirection =
        activeIndex === -1 ? null : (terms[activeIndex].parsed?.direction ?? null);
    const nextDirection =
        currentDirection === null
            ? defaultSortDirection
            : currentDirection === defaultSortDirection
              ? defaultSortDirection === 'asc'
                  ? 'desc'
                  : 'asc'
              : null;

    if (!additive) {
        if (nextDirection === null)
            return activeTermHasExecutableComment ? (currentSortClause ?? '') : '';
        if (activeIndex !== -1) {
            return trimSqlPreservingTrailingLineComment(
                updateSortTermDirection(terms[activeIndex], nextDirection),
                dialectOptions,
            );
        }
        return `${formatSqlIdentifier(columnName, driver)} ${nextDirection.toUpperCase()}`;
    }

    if (activeIndex === -1) {
        if (
            dialectOptions.executableComments &&
            terms.some((term) => term.active && !term.parsed && term.hasExecutableComment)
        ) {
            return currentSortClause ?? '';
        }
        const identifierSql = formatSqlIdentifier(columnName, driver);
        const newTerm = `${identifierSql} ${defaultSortDirection.toUpperCase()}`;
        const source = currentSortClause ?? '';
        if (!source.trim()) return newTerm;

        // A bare `--` at EOF becomes a comment as soon as the new term's
        // separating space follows it (MySQL), so treat it like a real
        // trailing comment and break the line first.
        const endsInLineComment = endsInsideLineComment(source, dialectOptions);
        if (!terms.some((term) => term.active)) {
            const separator = endsInLineComment ? '\n' : /\s$/.test(source) ? '' : ' ';
            return `${source}${separator}${newTerm}`;
        }

        return `${source}${endsInLineComment ? '\n, ' : ', '}${newTerm}`;
    }

    if (nextDirection === null) {
        // Rejoining after removal could trim whitespace belonging to a
        // standalone executable term, so keep that operation unchanged.
        if (standaloneExecutableTerms.length > 0) return currentSortClause ?? '';
        // Removing this term would also remove an executable conditional comment.
        // Leave the clause untouched when the comment belongs to the clicked term.
        if (activeTermHasExecutableComment) {
            return currentSortClause ?? '';
        }
        return joinSortTerms(
            terms.filter((_, index) => columnByTerm[index] !== columnName),
            dialectOptions,
        );
    }

    const activeTerm = terms[activeIndex];
    const updatedTerm = updateSortTermDirection(activeTerm, nextDirection);
    const source = currentSortClause ?? '';
    return `${source.slice(0, activeTerm.start)}${updatedTerm}${source.slice(activeTerm.end)}`;
}

/**
 * Calculates a range of indices for shift-click selection
 * @param startIndex - The previously selected index (anchor)
 * @param endIndex - The newly clicked index
 * @returns Array of indices from start to end (inclusive)
 */
export function calculateSelectionRange(startIndex: number, endIndex: number): number[] {
    const start = Math.min(startIndex, endIndex);
    const end = Math.max(startIndex, endIndex);

    const range: number[] = [];
    for (let i = start; i <= end; i++) {
        range.push(i);
    }
    return range;
}

/** Normalized rectangular cell range (inclusive bounds). */
export interface CellRangeRect {
    minRow: number;
    maxRow: number;
    minCol: number;
    maxCol: number;
}

interface SelectionSummaryCandidateCountInput {
    rowCount: number;
    columnCount: number;
    /** Sorted result-column indices, as returned by getVisibleColumnIndices. */
    visibleColumnIndices: readonly number[];
    hiddenColumnIndices: ReadonlySet<number>;
    selectedRowIndices: ReadonlySet<number>;
    selectedColumnIndices: ReadonlySet<number>;
    cellRange: CellRangeRect | null;
}

/**
 * Counts the unique visible cells a summary would visit, saturating above the
 * synchronous work budget so callers can skip an oversized selection early.
 */
export function countSelectionSummaryCandidateCells({
    rowCount,
    columnCount,
    visibleColumnIndices,
    hiddenColumnIndices,
    selectedRowIndices,
    selectedColumnIndices,
    cellRange,
}: SelectionSummaryCandidateCountInput): number {
    if (rowCount <= 0 || columnCount <= 0 || visibleColumnIndices.length === 0) return 0;

    const range =
        cellRange &&
        cellRange.minRow >= 0 &&
        cellRange.maxRow < rowCount &&
        cellRange.minCol >= 0 &&
        cellRange.maxCol < columnCount &&
        cellRange.maxRow >= cellRange.minRow &&
        cellRange.maxCol >= cellRange.minCol
            ? cellRange
            : null;
    const rangeRowCount = range ? range.maxRow - range.minRow + 1 : 0;
    const visibleColumnLowerBound = (target: number) => {
        let low = 0;
        let high = visibleColumnIndices.length;
        while (low < high) {
            const middle = Math.floor((low + high) / 2);
            if (visibleColumnIndices[middle] < target) low = middle + 1;
            else high = middle;
        }
        return low;
    };
    const rangeVisibleColumnCount = range
        ? visibleColumnLowerBound(range.maxCol + 1) - visibleColumnLowerBound(range.minCol)
        : 0;

    const rangeCellCount = rangeRowCount * rangeVisibleColumnCount;
    if (rangeCellCount > MAX_SELECTION_SUMMARY_CELLS) {
        return MAX_SELECTION_SUMMARY_CELLS + 1;
    }

    // Bound selection metadata inspection as well as cell visitation.
    if (
        selectedRowIndices.size > MAX_SELECTION_SUMMARY_CELLS ||
        selectedColumnIndices.size > MAX_SELECTION_SUMMARY_CELLS
    ) {
        return MAX_SELECTION_SUMMARY_CELLS + 1;
    }

    let validSelectedRowCount = 0;
    let selectedRowsInRange = 0;
    for (const rowIndex of selectedRowIndices) {
        if (rowIndex < 0 || rowIndex >= rowCount) continue;
        validSelectedRowCount++;
        if (range && rowIndex >= range.minRow && rowIndex <= range.maxRow) {
            selectedRowsInRange++;
        }
    }

    let validSelectedColumnCount = 0;
    let selectedColumnsInRange = 0;
    for (const columnIndex of selectedColumnIndices) {
        if (columnIndex < 0 || columnIndex >= columnCount || hiddenColumnIndices.has(columnIndex)) {
            continue;
        }
        validSelectedColumnCount++;
        if (range && columnIndex >= range.minCol && columnIndex <= range.maxCol) {
            selectedColumnsInRange++;
        }
    }

    // Count the range first, then add row/column cells only where those
    // selections do not overlap an already-counted selection.
    const selectedRowsOutsideRange = validSelectedRowCount - selectedRowsInRange;
    const visibleColumnsOutsideRange = visibleColumnIndices.length - rangeVisibleColumnCount;
    const rowSelectionCellCount =
        selectedRowsOutsideRange * visibleColumnIndices.length +
        selectedRowsInRange * visibleColumnsOutsideRange;

    const unselectedRowCount = rowCount - validSelectedRowCount;
    const unselectedRowsOutsideRange = unselectedRowCount - (rangeRowCount - selectedRowsInRange);
    const selectedColumnsOutsideRange = validSelectedColumnCount - selectedColumnsInRange;
    const columnSelectionCellCount =
        selectedColumnsOutsideRange * unselectedRowCount +
        selectedColumnsInRange * unselectedRowsOutsideRange;

    return Math.min(
        rangeCellCount + rowSelectionCellCount + columnSelectionCellCount,
        MAX_SELECTION_SUMMARY_CELLS + 1,
    );
}

export interface CellPosition {
    rowIndex: number;
    colIndex: number;
}

interface DataGridResultCommandsInput {
    cellRange: CellRangeRect | null;
    focusedCell: CellPosition | null;
    selectedRowIndices: ReadonlySet<number>;
    selectedColIndices: ReadonlySet<number>;
    columns: string[];
    dataLength: number;
    totalRows: number | null | undefined;
    hasRowsBeyondLoadedPage: boolean;
    onCopyAllRows?: () => void | Promise<void>;
    copyCellRange: () => void | Promise<void>;
    copyCellValue: (rowIndex: number, colIndex: number) => void | Promise<void>;
    copySelectedRows: () => void | Promise<void>;
    copySelectedColumns: () => void | Promise<void>;
    copyColumnValuesAsSqlIn: (columnIndex: number) => void | Promise<void>;
    copyAllLoadedRows: () => void | Promise<void>;
    /** Hidden columns (#1299): a cell range copies only its visible columns. */
    hiddenColIndices?: ReadonlySet<number>;
}

export function createDataGridResultCommands({
    cellRange,
    focusedCell,
    selectedRowIndices,
    selectedColIndices,
    columns,
    dataLength,
    totalRows,
    hasRowsBeyondLoadedPage,
    onCopyAllRows,
    copyCellRange,
    copyCellValue,
    copySelectedRows,
    copySelectedColumns,
    copyColumnValuesAsSqlIn,
    copyAllLoadedRows,
    hiddenColIndices,
}: DataGridResultCommandsInput): ResultCommands {
    const commands: ResultCommands = {};

    if (cellRange) {
        let rangeColumns = 0;
        for (let col = cellRange.minCol; col <= cellRange.maxCol; col++) {
            if (!hiddenColIndices?.has(col)) rangeColumns++;
        }
        commands.copySelectedCells = {
            count: (cellRange.maxRow - cellRange.minRow + 1) * rangeColumns,
            execute: copyCellRange,
        };
    } else if (focusedCell) {
        commands.copySelectedCells = {
            count: 1,
            execute: () => copyCellValue(focusedCell.rowIndex, focusedCell.colIndex),
        };
    }

    if (selectedRowIndices.size > 0) {
        commands.copySelectedRows = {
            count: selectedRowIndices.size,
            execute: copySelectedRows,
        };
    }

    if (selectedColIndices.size > 0) {
        commands.copySelectedColumns = {
            count: selectedColIndices.size,
            execute: copySelectedColumns,
        };
    }

    if (selectedColIndices.size === 1) {
        const columnIndex = selectedColIndices.values().next().value;
        if (columnIndex !== undefined) {
            commands.copyColumnValuesAsSqlIn = {
                columnName: columns[columnIndex] ?? '',
                execute: () => copyColumnValuesAsSqlIn(columnIndex),
            };
        }
    }

    if (dataLength > 0 && (!hasRowsBeyondLoadedPage || onCopyAllRows)) {
        commands.copyAllRows = {
            count: hasRowsBeyondLoadedPage ? (totalRows ?? undefined) : dataLength,
            execute: hasRowsBeyondLoadedPage && onCopyAllRows ? onCopyAllRows : copyAllLoadedRows,
        };
    }

    return commands;
}

/** Arrow keys that extend a cell range when pressed with Shift. */
export type RangeExtendKey = 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight';

/**
 * Returns the corner of a range opposite to the anchor — the cell that moves
 * when the range is extended with Shift+Arrow (Google Sheets semantics: the
 * anchor stays put, the active corner walks).
 */
export function getRangeCursor(anchor: CellPosition, range: CellRangeRect | null): CellPosition {
    if (!range) return anchor;
    return {
        rowIndex: anchor.rowIndex === range.minRow ? range.maxRow : range.minRow,
        colIndex: anchor.colIndex === range.minCol ? range.maxCol : range.minCol,
    };
}

/** Builds the normalized rectangle spanning two cells. */
export function buildCellRange(a: CellPosition, b: CellPosition): CellRangeRect {
    return {
        minRow: Math.min(a.rowIndex, b.rowIndex),
        maxRow: Math.max(a.rowIndex, b.rowIndex),
        minCol: Math.min(a.colIndex, b.colIndex),
        maxCol: Math.max(a.colIndex, b.colIndex),
    };
}

/**
 * The smallest scroll that brings `[start, end]` inside `[viewStart, viewEnd]`:
 * zero when it already fits, the overflowing edge's distance otherwise. An
 * element larger than the viewport aligns its start.
 */
export function getNearestRevealDelta(
    start: number,
    end: number,
    viewStart: number,
    viewEnd: number,
): number {
    if (start >= viewStart && end <= viewEnd) return 0;
    if (end - start >= viewEnd - viewStart) return start - viewStart;
    return end > viewEnd ? end - viewEnd : start - viewStart;
}

/** Allow for device-pixel snapping without clipping the opposite edge. */
export function getSnappedRevealDelta(
    start: number,
    end: number,
    viewStart: number,
    viewEnd: number,
    pixelRatio = 1,
    scrollOffset = 0,
): number {
    const delta = getNearestRevealDelta(start, end, viewStart, viewEnd);
    const spare = viewEnd - viewStart - (end - start);
    if (!delta || spare < 0) return delta;
    if (pixelRatio > 0 && pixelRatio < 1 && spare * pixelRatio < 2) {
        // Choose the device pixel nearest the middle of the valid range.
        // If neither edge can fit exactly, this minimizes the larger overflow.
        const shift = Math.round(((start - viewStart + end - viewEnd) / 2) * pixelRatio);
        if (!shift) return 0;
        if (!Number.isInteger(scrollOffset)) return shift / pixelRatio;
        // WebKitGTK exposes a truncated CSS offset and snaps writes down.
        // Recover the current physical pixel before rounding the absolute target.
        const current = Math.ceil(scrollOffset * pixelRatio);
        return Math.ceil((current + shift) / pixelRatio) - scrollOffset;
    }
    const distance = Math.abs(delta);
    return Math.sign(delta) * Math.min(Math.ceil(distance) + 1, distance + spare);
}

/**
 * Moves a cell position in the direction of an arrow key, clamped to the grid.
 * With `toEdge` the position jumps straight to the first/last row or column
 * (spreadsheet Ctrl+Arrow); otherwise it moves a single step.
 */
export function moveCellPosition(
    pos: CellPosition,
    key: RangeExtendKey,
    totalRows: number,
    totalCols: number,
    toEdge = false,
): CellPosition {
    let {rowIndex, colIndex} = pos;
    switch (key) {
        case 'ArrowUp':
            rowIndex = toEdge ? 0 : Math.max(0, rowIndex - 1);
            break;
        case 'ArrowDown':
            rowIndex = toEdge ? totalRows - 1 : Math.min(totalRows - 1, rowIndex + 1);
            break;
        case 'ArrowLeft':
            colIndex = toEdge ? 0 : Math.max(0, colIndex - 1);
            break;
        case 'ArrowRight':
            colIndex = toEdge ? totalCols - 1 : Math.min(totalCols - 1, colIndex + 1);
            break;
    }
    return {rowIndex, colIndex};
}

/**
 * Extends (or shrinks) a cell range from its moving corner while keeping the
 * anchor fixed — one step by default, straight to the grid edge with `toEdge`
 * (Shift+Arrow vs Ctrl+Shift+Arrow). Returns the new range and cursor, or
 * null when the cursor is already at the grid edge in that direction.
 */
export function extendCellRange(
    anchor: CellPosition,
    range: CellRangeRect | null,
    key: RangeExtendKey,
    totalRows: number,
    totalCols: number,
    toEdge = false,
): {range: CellRangeRect; cursor: CellPosition} | null {
    const cursor = getRangeCursor(anchor, range);
    const next = moveCellPosition(cursor, key, totalRows, totalCols, toEdge);
    if (next.rowIndex === cursor.rowIndex && next.colIndex === cursor.colIndex) {
        return null;
    }
    return {range: buildCellRange(anchor, next), cursor: next};
}

const TRANSPOSED_ARROW_KEYS: Record<RangeExtendKey, RangeExtendKey> = {
    ArrowUp: 'ArrowLeft',
    ArrowDown: 'ArrowRight',
    ArrowLeft: 'ArrowUp',
    ArrowRight: 'ArrowDown',
};

/**
 * Maps an arrow key as seen on screen to the logical direction it moves in.
 * In the transposed layout (#561) fields run down and records run across, so
 * ArrowDown means the next column and ArrowRight the next row.
 */
export function toLogicalArrowKey(key: RangeExtendKey, transposed: boolean): RangeExtendKey {
    return transposed ? TRANSPOSED_ARROW_KEYS[key] : key;
}

/**
 * Where a plain navigation key moves the focused cell, following what is on
 * screen: arrows step one cell, Home/End jump to the first/last cell of the
 * visual row, PageUp/PageDown move `pageStep` visual rows. Positions stay
 * logical (result row, result column) in both layouts. Returns null for keys
 * that don't move the focus.
 */
export function navigateCell(
    key: string,
    pos: CellPosition,
    totalRows: number,
    totalCols: number,
    pageStep: number,
    transposed = false,
): CellPosition | null {
    switch (key) {
        case 'ArrowUp':
        case 'ArrowDown':
        case 'ArrowLeft':
        case 'ArrowRight':
            return moveCellPosition(pos, toLogicalArrowKey(key, transposed), totalRows, totalCols);
        case 'Home':
        case 'End':
            return moveCellPosition(
                pos,
                toLogicalArrowKey(key === 'Home' ? 'ArrowLeft' : 'ArrowRight', transposed),
                totalRows,
                totalCols,
                true,
            );
        case 'PageUp':
        case 'PageDown': {
            const delta = key === 'PageUp' ? -pageStep : pageStep;
            if (transposed) {
                return {
                    ...pos,
                    colIndex: Math.min(totalCols - 1, Math.max(0, pos.colIndex + delta)),
                };
            }
            return {
                ...pos,
                rowIndex: Math.min(totalRows - 1, Math.max(0, pos.rowIndex + delta)),
            };
        }
        default:
            return null;
    }
}

/**
 * Toggles a value in a Set (adds if not present, removes if present)
 * @param set - The Set to modify
 * @param value - The value to toggle
 * @returns New Set with the value toggled
 */
export function toggleSetValue<T>(set: ReadonlySet<T>, value: T): Set<T> {
    const newSet = new Set(set);
    if (newSet.has(value)) {
        newSet.delete(value);
    } else {
        newSet.add(value);
    }
    return newSet;
}

/** Column metadata relevant for cell display resolution */
export interface ColumnDisplayInfo {
    colName: string;
    autoIncrementColumns?: string[];
    defaultValueColumns?: string[];
    nullableColumns?: string[];
}

/** Result of resolving what value and styling a cell should display */
export interface ResolvedCellDisplay {
    displayValue: unknown;
    hasPendingChange: boolean;
    isModified: boolean;
    isAutoIncrementPlaceholder: boolean;
    isDefaultValuePlaceholder: boolean;
}

/**
 * Resolves the display value for an insertion cell, computing placeholder states
 * for auto-increment and default-value columns.
 */
export function resolveInsertionCellDisplay(
    cellValue: unknown,
    columnInfo: ColumnDisplayInfo,
): ResolvedCellDisplay {
    let displayValue = cellValue;
    let isAutoIncrementPlaceholder = false;
    let isDefaultValuePlaceholder = false;
    const isModified = displayValue !== null && displayValue !== '';

    if (
        columnInfo.autoIncrementColumns?.includes(columnInfo.colName) &&
        (displayValue === null || displayValue === '')
    ) {
        displayValue = '<generated>';
        isAutoIncrementPlaceholder = true;
    } else if (
        columnInfo.defaultValueColumns?.includes(columnInfo.colName) &&
        !columnInfo.nullableColumns?.includes(columnInfo.colName) &&
        (displayValue === null || displayValue === '')
    ) {
        displayValue = '<default>';
        isDefaultValuePlaceholder = true;
    }

    return {
        displayValue,
        hasPendingChange: true,
        isModified,
        isAutoIncrementPlaceholder,
        isDefaultValuePlaceholder,
    };
}

/**
 * Resolves the display value for an existing row cell, checking pending changes
 * and computing placeholder states.
 */
export function resolveExistingCellDisplay(
    cellValue: unknown,
    pkVal: string | null,
    pkColumns: string[] | null | undefined,
    pendingChanges:
        Record<string, {pkOriginalValue: unknown; changes: Record<string, unknown>}> | undefined,
    columnInfo: ColumnDisplayInfo,
): ResolvedCellDisplay {
    const hasPk = pkColumns && pkColumns.length > 0;
    const pendingVal = hasPk && pkVal && pendingChanges?.[pkVal]?.changes?.[columnInfo.colName];
    const hasPendingChange = hasPk && pkVal ? pendingVal !== undefined : false;
    let displayValue = hasPendingChange ? pendingVal : cellValue;
    const isModified = hasPendingChange && !cellValuesEqual(pendingVal, cellValue);
    let isAutoIncrementPlaceholder = false;
    let isDefaultValuePlaceholder = false;

    if (hasPendingChange) {
        if (displayValue === USE_DEFAULT_SENTINEL) {
            displayValue = '<default>';
            isDefaultValuePlaceholder = true;
        } else if (displayValue === null || displayValue === '') {
            if (columnInfo.autoIncrementColumns?.includes(columnInfo.colName)) {
                displayValue = '<generated>';
                isAutoIncrementPlaceholder = true;
            } else if (
                columnInfo.defaultValueColumns?.includes(columnInfo.colName) &&
                !columnInfo.nullableColumns?.includes(columnInfo.colName)
            ) {
                displayValue = '<default>';
                isDefaultValuePlaceholder = true;
            }
        }
    }

    return {
        displayValue,
        hasPendingChange,
        isModified,
        isAutoIncrementPlaceholder,
        isDefaultValuePlaceholder,
    };
}

/** Parameters for computing a cell's CSS class */
export interface CellClassParams {
    isPendingDelete: boolean;
    isSelected: boolean;
    isInsertion: boolean;
    isAutoIncrementPlaceholder: boolean;
    isDefaultValuePlaceholder: boolean;
    isModified: boolean;
    /** JSON cells render their own colored tokens — skip overlay text/italic. */
    isJsonCell?: boolean;
}

/**
 * Computes the dynamic CSS class for a data cell based on its state.
 * Returns only the state-dependent portion; base classes are applied separately.
 */
export function getCellStateClass(params: CellClassParams): string {
    const {
        isPendingDelete,
        isSelected,
        isInsertion,
        isAutoIncrementPlaceholder,
        isDefaultValuePlaceholder,
        isModified,
        isJsonCell = false,
    } = params;

    const isPlaceholder = isAutoIncrementPlaceholder || isDefaultValuePlaceholder;

    // Edited values keep the primary text color: the tint already marks the
    // state, and a semantic color on its own tint is unreadable (#826).

    if (isPendingDelete) {
        return 'text-semantic-deleted/60 line-through decoration-semantic-deleted/30';
    }

    if (isSelected && isInsertion) {
        if (isPlaceholder) return 'text-muted italic select-none';
        if (isModified)
            return isJsonCell
                ? 'bg-semantic-modified/25 border-l-2 border-l-semantic-modified'
                : 'bg-semantic-modified/20 text-primary italic font-medium';
        return isJsonCell ? 'bg-accent-primary/10' : 'bg-accent-primary/10 text-secondary italic';
    }

    if (isInsertion) {
        if (isPlaceholder) return 'text-muted italic select-none';
        if (isModified)
            return isJsonCell
                ? 'bg-semantic-new/25 border-l-2 border-l-semantic-new'
                : 'bg-semantic-new/15 text-primary italic';
        return isJsonCell ? 'bg-semantic-new/5' : 'bg-semantic-new/5 text-secondary italic';
    }

    if (isModified) {
        return isJsonCell
            ? 'bg-semantic-modified/25 border-l-2 border-l-semantic-modified'
            : 'bg-semantic-modified/30 text-primary italic font-medium';
    }

    return isJsonCell ? '' : 'text-secondary';
}

/**
 * Whether writing `value` puts a cell back to its stored `original`, so the
 * pending change can be cleared instead of staging a no-op. Text matches by
 * its text, as a paste always has: "5" over 5, and "null" (how a copied NULL
 * reads) over NULL. A NULL or structured value written by "Edit selection"
 * only matches itself, so Set NULL over the text "null" and a JSON value
 * filled over another one are staged.
 */
export function isOriginalCellValue(value: unknown, original: unknown): boolean {
    const isStructured = (v: unknown) => typeof v === 'object' && v !== null;
    if (value === null || isStructured(value) || isStructured(original)) {
        return Object.is(value, original) || (value === null && original === undefined);
    }
    return String(value) === String(original);
}

/** The input types whose text can be selected. */
const TEXT_SELECTABLE_INPUT_TYPES = new Set(['text', 'search', 'url', 'tel', 'password']);

/**
 * Whether an editor element can take a text selection. Number and date inputs
 * refuse `select()`, and a checkbox has no text to select, so the editor only
 * selects its value when the element supports it.
 */
export function canSelectEditorText(element: Element | null | undefined): boolean {
    if (!element) return false;
    if (element instanceof HTMLTextAreaElement) return true;
    if (element instanceof HTMLInputElement) {
        return TEXT_SELECTABLE_INPUT_TYPES.has(element.type.toLowerCase());
    }
    return false;
}

export interface EditorFocusOptions {
    /**
     * What happens to the input's text once it has the focus: `all` selects
     * the whole value, `end` puts the caret behind it, `none` leaves it.
     */
    selection?: 'all' | 'end' | 'none';
    /** Whether the focus may scroll the cell into view. */
    preventScroll?: boolean;
    /** How many frames to wait for a virtualized input to mount. */
    maxFrames?: number;
    /**
     * How long to wait for the input, in milliseconds. The bound keeps a
     * backgrounded tab, where the frames are throttled, from leaving the
     * editor open without a focused input.
     */
    maxWaitMs?: number;
    /**
     * Called when the input never mounts. The editor is then closed, so it
     * doesn't stay open without a focused input.
     */
    onGiveUp?: () => void;
}

/**
 * Focuses the editor input as soon as it is mounted, and places the caret as
 * the editor asks for.
 *
 * A virtualized cell is only rendered once the grid has scrolled to it, so
 * the editor can open before its input exists. The focus follows the input
 * over the next frames instead of being lost, which would leave the editor
 * open without a focused input. The wait is bounded by the frames and by the
 * wall clock, so a throttled background tab cannot wait forever.
 *
 * Returns a function that stops waiting for the input.
 */
export function focusEditorInput(
    getInput: () => HTMLInputElement | HTMLTextAreaElement | null,
    options: EditorFocusOptions = {},
): () => void {
    const {
        selection = 'none',
        preventScroll = false,
        maxFrames = 30,
        maxWaitMs = 1000,
        onGiveUp,
    } = options;
    let frame: number | null = null;
    let attempts = 0;
    const startedAt = Date.now();
    const focus = () => {
        const input = getInput();
        if (!input) {
            const waited = Date.now() - startedAt;
            if (attempts < maxFrames && waited < maxWaitMs) {
                attempts += 1;
                frame = requestAnimationFrame(focus);
            } else {
                // The input never mounted: the editor is closed, so it doesn't
                // stay open without a focused input.
                onGiveUp?.();
            }
            return;
        }
        frame = null;
        input.focus({preventScroll});
        if (selection !== 'none' && canSelectEditorText(input)) {
            if (selection === 'all') {
                input.select();
            } else {
                const end = input.value.length;
                input.setSelectionRange(end, end);
            }
        }
    };
    focus();
    return () => {
        if (frame !== null) {
            cancelAnimationFrame(frame);
            frame = null;
        }
    };
}

/** One cell write produced by a paste operation */
export interface PasteTarget {
    rowIndex: number;
    colIndex: number;
    value: string;
}

/** Splits one delimited line into cells, honoring double-quote escaping. */
function splitDelimitedLine(line: string, delimiter: string): string[] {
    const cells: string[] = [];
    let current = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
            if (inQuotes && line[i + 1] === '"') {
                current += '"';
                i++;
            } else {
                inQuotes = !inQuotes;
            }
        } else if (ch === delimiter && !inQuotes) {
            cells.push(current);
            current = '';
        } else {
            current += ch;
        }
    }
    cells.push(current);
    return cells;
}

/**
 * Whether a quoted field pasted into a JSON column is the grid's own CSV
 * quoting of a JSON value, so its quotes can be removed. The copy only
 * quotes a field that contains the delimiter, a quote or a line break (see
 * `csvField`), and a value from a JSON column is valid JSON. Anything else,
 * like the JSON string `"abc"` or `""`, keeps its quotes.
 */
function isCsvQuotedJson(unquoted: string, delimiter?: string): boolean {
    const neededQuotes =
        /["\t\r\n]/.test(unquoted) || (!!delimiter && unquoted.includes(delimiter));
    if (!neededQuotes) return false;
    try {
        JSON.parse(unquoted);
        return true;
    } catch {
        return false;
    }
}

/**
 * Splits one tab-separated line into cells. A cell that is one fully quoted
 * field, as the CSV copy writes it, is unquoted (its doubled quotes become
 * one); any other cell, including one that only starts with a quote, is kept
 * as written. A line with no tab is a single cell and is unquoted the same
 * way. `keepQuotes` can veto the unquoting of a cell, given its index in the
 * line and its unquoted text.
 */
function splitTabLine(
    line: string,
    keepQuotes?: (colIndex: number, unquoted: string) => boolean,
): string[] {
    const cells: string[] = [];
    let pos = 0;
    for (;;) {
        if (line[pos] === '"') {
            const quoted = /^"((?:[^"]|"")*)"(?=\t|$)/.exec(line.slice(pos));
            const unquoted = quoted?.[1].replace(/""/g, '"');
            if (quoted && unquoted !== undefined && !keepQuotes?.(cells.length, unquoted)) {
                cells.push(unquoted);
                pos += quoted[0].length + 1;
                if (pos > line.length) return cells;
                continue;
            }
        }
        const end = line.indexOf('\t', pos);
        if (end === -1) {
            cells.push(line.slice(pos));
            return cells;
        }
        cells.push(line.slice(pos, end));
        pos = end + 1;
    }
}

/**
 * Parses clipboard text into a cell matrix. Tab-separated cells win
 * (spreadsheet convention); multi-line text without tabs is parsed as CSV so
 * the grid's own comma/semicolon/pipe copy formats round-trip. A single line
 * without tabs is always one value — free text like "hello, world" must land
 * in one cell. A single trailing newline (Excel/Sheets append one to every
 * copy) is ignored.
 *
 * `delimiterHint` is the grid's configured CSV delimiter; when it appears in
 * the text it takes precedence over frequency-based detection.
 *
 * When quotes are removed: tab-separated lines, a single line and a
 * one-column copy (lines without any delimiter) unquote a cell that is one
 * fully quoted field, so the grid's own CSV copy round-trips; `""` becomes
 * an empty string. A cell that only starts with a quote is kept as written.
 * `isJsonColumn` tells, by the cell's index in its line, which cells land in
 * a JSON column. There the quotes are only removed when the field is the
 * CSV copy's quoting of a JSON value (it needed quoting and is valid JSON),
 * so text copied from elsewhere, like the JSON string `"abc"`, keeps them.
 * Multi-line text split on a CSV delimiter is parsed as CSV in every column.
 */
export function parsePasteMatrix(
    text: string,
    delimiterHint?: string,
    isJsonColumn?: (colIndex: number) => boolean,
): string[][] {
    if (!text) return [];
    const lines = text.replace(/\r\n?/g, '\n').split('\n');
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();

    const keepQuotes = isJsonColumn
        ? (colIndex: number, unquoted: string) =>
              isJsonColumn(colIndex) && !isCsvQuotedJson(unquoted, delimiterHint)
        : undefined;

    if (lines.some((line) => line.includes('\t'))) {
        return lines.map((line) => splitTabLine(line, keepQuotes));
    }

    if (lines.length === 1) {
        return lines[0] === '' ? [] : [splitTabLine(lines[0], keepQuotes)];
    }

    const first = lines[0];
    const count = (d: string) => first.split(d).length - 1;
    let delimiter: string | null = null;
    if (delimiterHint && delimiterHint !== '\t' && count(delimiterHint) > 0) {
        delimiter = delimiterHint;
    } else {
        let best = 0;
        for (const candidate of [';', ',', '|']) {
            if (count(candidate) > best) {
                best = count(candidate);
                delimiter = candidate;
            }
        }
    }
    if (!delimiter) {
        return lines.map((line) => splitTabLine(line, keepQuotes));
    }
    return lines.map((line) => splitDelimitedLine(line, delimiter!));
}

/**
 * Drops a leading header row that round-tripped from the grid's own copy
 * (the "export column names" option). Because targets are mapped
 * positionally, the first row must match the column names starting at the
 * paste anchor, in order — a positional match, not a membership test, so
 * external data whose values merely coincide with column names is kept.
 */
export function stripHeaderRow(
    matrix: string[][],
    columnNames: string[],
    anchorCol: number,
): string[][] {
    if (matrix.length < 2) return matrix;
    const first = matrix[0];
    if (first.length > 0 && first.every((cell, i) => columnNames[anchorCol + i] === cell)) {
        return matrix.slice(1);
    }
    return matrix;
}

/**
 * Maps a parsed paste matrix onto grid cells.
 *
 * A single value fills every cell of the selected range (spreadsheet-style
 * fill); a multi-cell matrix is anchored at the range's top-left (or the
 * anchor cell when no range is selected) and clipped at the grid's edges.
 */
export function computePasteTargets(
    matrix: string[][],
    anchor: {rowIndex: number; colIndex: number},
    totalRows: number,
    totalCols: number,
    range?: {
        minRow: number;
        maxRow: number;
        minCol: number;
        maxCol: number;
    } | null,
): PasteTarget[] {
    const targets: PasteTarget[] = [];
    if (matrix.length === 0) return targets;

    if (range && matrix.length === 1 && matrix[0].length === 1) {
        const value = matrix[0][0];
        for (let r = range.minRow; r <= Math.min(range.maxRow, totalRows - 1); r++) {
            for (let c = range.minCol; c <= Math.min(range.maxCol, totalCols - 1); c++) {
                targets.push({rowIndex: r, colIndex: c, value});
            }
        }
        return targets;
    }

    const baseRow = range ? range.minRow : anchor.rowIndex;
    const baseCol = range ? range.minCol : anchor.colIndex;
    matrix.forEach((cells, r) => {
        const rowIndex = baseRow + r;
        if (rowIndex >= totalRows) return;
        cells.forEach((value, c) => {
            const colIndex = baseCol + c;
            if (colIndex >= totalCols) return;
            targets.push({rowIndex, colIndex, value});
        });
    });
    return targets;
}

/**
 * Column widths measured once for a result set and then held fixed, so that
 * scrolling a virtualized grid (which only renders the visible rows) does not
 * resize the columns as wider or narrower values come into view (#844).
 */
export interface LockedColumnWidths {
    key: string;
    widths: number[];
    /** Set once the user resized a column of this layout (#1151). */
    resized?: boolean;
}

/**
 * Identifies the column layout the widths were measured for. A new set of
 * columns, or the first rows arriving in a previously empty result, calls for
 * a fresh measurement; paging or refreshing the same columns does not.
 */
export function getColumnLayoutKey(columnIds: string[], hasRows: boolean): string {
    return `${hasRows ? 1 : 0}:${columnIds.join('\u0000')}`;
}

/**
 * The locked widths to apply for the current layout, or null when they were
 * measured for a different one (the grid then falls back to auto layout and
 * measures again).
 */
export function resolveLockedColumnWidths(
    locked: LockedColumnWidths | null,
    key: string,
    columnCount: number,
): number[] | null {
    if (!locked || locked.key !== key) return null;
    if (locked.widths.length !== columnCount) return null;
    return locked.widths;
}

/**
 * The locked widths with one column set to `width` (rounded to whole pixels)
 * and marked as resized. Every other column keeps its width.
 */
export function resizeLockedColumn(
    locked: LockedColumnWidths,
    index: number,
    width: number,
): LockedColumnWidths {
    if (index < 0 || index >= locked.widths.length) return locked;
    return {
        ...locked,
        widths: locked.widths.map((w, i) => (i === index ? Math.round(width) : w)),
        resized: true,
    };
}

/**
 * The explicit table width for a resized layout: the sum of its columns.
 * A fixed-layout table stretched to the container would hand any width a
 * column gives up to the other columns, so once the user resizes, the table
 * is exactly as wide as its columns. Before that it keeps filling the
 * container (undefined).
 */
export function getResizedTableWidth(
    locked: LockedColumnWidths | null,
    widths: readonly number[] | null,
): number | undefined {
    if (!locked?.resized || !widths) return undefined;
    return widths.reduce((sum, w) => sum + w, 0);
}

/** Row-number gutter width before the grid has measured its columns. */
export const DATA_GRID_GUTTER_FALLBACK_WIDTH = 50;

/**
 * Width of the collapsed border between the gutter and the first column. The
 * table paints it where the column started, inside the column's box, so a
 * sticky cell at the full gutter width leaves a 1px strip of scrolled content
 * showing at the gutter edge.
 */
const DATA_GRID_GUTTER_BORDER_WIDTH = 1;

export interface FrozenFieldLayout {
    /** Sticky left (normal) or top (transposed), keyed by logical column index. */
    offsets: ReadonlyMap<number, number>;
    boundaryColIndex: number | null;
    scrollPadding: number;
}

interface FrozenFieldLayoutOptions {
    visibleColIndices: readonly number[];
    /** The logical column selected in the menu, including when it is later hidden. */
    frozenThrough: number | null;
    /** Rendered widths (gutter first), once measured. */
    columnWidths: readonly number[] | null;
    transposed: boolean;
    stickyColumnHeaders: boolean;
    rowHeight: number;
    /** Actual transposed row heights can exceed their CSS minimum. */
    transposedHeights?: {header: number; fields: ReadonlyMap<number, number>};
    /** Viewport extent along the frozen axis, or zero before measurement. */
    viewportSize: number;
}

/** Compute the visible frozen prefix and its cumulative offsets in either layout. */
export function getFrozenFieldLayout({
    visibleColIndices,
    frozenThrough,
    columnWidths,
    transposed,
    stickyColumnHeaders,
    rowHeight,
    transposedHeights,
    viewportSize,
}: FrozenFieldLayoutOptions): FrozenFieldLayout {
    const leadingSize = transposed
        ? stickyColumnHeaders
            ? (transposedHeights?.header ?? DATA_GRID_ROW_HEIGHT)
            : 0
        : (columnWidths?.[0] ?? DATA_GRID_GUTTER_FALLBACK_WIDTH);
    const offsets = new Map<number, number>();
    let boundaryColIndex = null;
    let scrollPadding = leadingSize;
    if (frozenThrough === null) return {offsets, boundaryColIndex, scrollPadding};

    const fieldSizes = visibleColIndices.map((colIndex, position) =>
        transposed
            ? (transposedHeights?.fields.get(colIndex) ?? rowHeight)
            : (columnWidths?.[position + 1] ?? DATA_GRID_MIN_COLUMN_WIDTH),
    );
    const remainingSizes = new Array<number>(fieldSizes.length + 1);
    remainingSizes[fieldSizes.length] = 0;
    for (let position = fieldSizes.length - 1; position >= 0; position--) {
        remainingSizes[position] = fieldSizes[position] + remainingSizes[position + 1];
    }

    // Leave space to scroll, or just enough for the remaining fields if smaller.
    const minScrollableSize = transposed ? rowHeight : DATA_GRID_MIN_COLUMN_WIDTH;
    for (const [position, colIndex] of visibleColIndices.entries()) {
        if (colIndex > frozenThrough) break;
        const nextPadding = scrollPadding + fieldSizes[position];
        const reserve = Math.min(minScrollableSize, remainingSizes[position + 1]);
        if (viewportSize > 0 && nextPadding + reserve > viewportSize) break;
        offsets.set(colIndex, scrollPadding - (transposed ? 0 : DATA_GRID_GUTTER_BORDER_WIDTH));
        boundaryColIndex = colIndex;
        scrollPadding = nextPadding;
    }
    return {offsets, boundaryColIndex, scrollPadding};
}

// Paint the separator on the sticky overlay: collapsed table borders do not move.
export const FROZEN_COLUMN_BOUNDARY_CLASS = 'after:border-r-2 after:border-strong';
export const FROZEN_FIELD_BOUNDARY_CLASS = 'after:border-b-2 after:border-strong';

export interface FrozenCellRowState {
    isSelected: boolean;
    isInsertion: boolean;
    isPendingDelete: boolean;
    isZebra: boolean;
    /** Tone of a conditional formatting row rule (#991), or null. */
    formatTone?: FormatTone | null;
}

/**
 * Opaque backdrop of a frozen cell in a row painted by a rule (#991): the
 * row tint of `FORMAT_ROW_CLASS` pre-mixed over the grid background. A muted
 * row has no tint, so it keeps the plain backdrop.
 */
const FROZEN_FORMAT_BACKDROP_CLASS: Record<FormatTone, string> = {
    danger: 'before:bg-[color-mix(in_srgb,var(--accent-error)_15%,var(--bg-elevated))] group-hover:before:bg-[color-mix(in_srgb,var(--accent-error)_25%,var(--bg-elevated))]',
    warning:
        'before:bg-[color-mix(in_srgb,var(--accent-warning)_15%,var(--bg-elevated))] group-hover:before:bg-[color-mix(in_srgb,var(--accent-warning)_25%,var(--bg-elevated))]',
    success:
        'before:bg-[color-mix(in_srgb,var(--accent-success)_15%,var(--bg-elevated))] group-hover:before:bg-[color-mix(in_srgb,var(--accent-success)_25%,var(--bg-elevated))]',
    info: 'before:bg-[color-mix(in_srgb,var(--accent-info)_15%,var(--bg-elevated))] group-hover:before:bg-[color-mix(in_srgb,var(--accent-info)_25%,var(--bg-elevated))]',
    muted: 'before:bg-elevated group-hover:before:bg-[color-mix(in_srgb,var(--surface-secondary)_50%,var(--bg-elevated))]',
};

// Both layers sit under the cell content. `::before` is the opaque row
// background, `::after` repaints the cell's own tint (selection, edits) on top.
// Collapsed table borders stay where the column started, so `::before` also
// draws the frozen column's right border.
const FROZEN_CELL_LAYERS =
    'before:absolute before:inset-0 before:-z-10 before:pointer-events-none before:transition-colors before:border-r before:border-default after:absolute after:inset-0 after:-z-10 after:pointer-events-none after:bg-inherit';

/**
 * Frozen header cell: the header background under its own tint, stacked below
 * the gutter header (z-20).
 */
export const FROZEN_HEADER_CELL_CLASS = `sticky z-[15] ${FROZEN_CELL_LAYERS} before:bg-base`;

/**
 * Sticky field-name cell of the transposed layout (#561): the header
 * background under its own tint, at the frozen body-cell layer so it stays
 * below the sticky header row.
 */
export const TRANSPOSED_FIELD_LABEL_CLASS = `sticky left-0 z-[5] ${FROZEN_CELL_LAYERS} before:bg-base`;

/**
 * Frozen field labels stay above frozen cells (including their editors) and
 * other field labels, still below the record header row.
 */
export const TRANSPOSED_FROZEN_FIELD_LABEL_CLASS = `sticky left-0 z-[8] ${FROZEN_CELL_LAYERS} before:bg-base`;

/**
 * Backdrop for a frozen (sticky) body cell. The row tints are translucent, so
 * a sticky cell would show the cells scrolling under it; this paints the same
 * tint pre-mixed over the grid background instead. Mirrors the row classes in
 * DataGridRow, in the same precedence.
 */
export function getFrozenCellBackdropClass(row: FrozenCellRowState): string {
    let backdrop: string;
    if (row.isSelected) {
        backdrop = 'before:bg-[color-mix(in_srgb,var(--accent-primary)_10%,var(--bg-elevated))]';
    } else if (row.isInsertion) {
        backdrop = 'before:bg-[color-mix(in_srgb,var(--semantic-new)_8%,var(--bg-elevated))]';
    } else if (row.isPendingDelete) {
        backdrop = 'before:bg-[color-mix(in_srgb,var(--semantic-deleted)_10%,var(--bg-elevated))]';
    } else if (row.formatTone) {
        backdrop = FROZEN_FORMAT_BACKDROP_CLASS[row.formatTone];
    } else if (row.isZebra) {
        backdrop =
            'before:bg-[color-mix(in_srgb,var(--surface-secondary)_40%,var(--bg-elevated))] group-hover:before:bg-[color-mix(in_srgb,var(--surface-secondary)_90%,var(--bg-elevated))]';
    } else {
        backdrop =
            'before:bg-elevated group-hover:before:bg-[color-mix(in_srgb,var(--surface-secondary)_50%,var(--bg-elevated))]';
    }
    return `${FROZEN_CELL_LAYERS} ${backdrop}`;
}
