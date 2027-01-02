import {parseTree, type Node, type ParseError} from 'jsonc-parser';
import {jsonNumberFitsInferredType, normalizeJsonImportNumber} from './jsonImportNumbers';

export type ClipboardFormat = 'tsv' | 'csv' | 'json-array' | 'markdown-table' | 'xlsx' | 'unknown';

export type InferredSqlType =
    'INTEGER' | 'REAL' | 'BOOLEAN' | 'DATE' | 'DATETIME' | 'TEXT' | 'JSON';

export interface InferredColumn {
    name: string;
    /**
     * The header as the source wrote it, before `name` was sanitized for a
     * new table (lowercased, `_` for other characters). Used to map the
     * column onto an existing table, whose columns can differ only in case.
     * Missing when the source has no header row.
     */
    sourceName?: string;
    sqlType: InferredSqlType;
    nullable: boolean;
    sampleValues: string[];
    confidence: 'high' | 'low';
}

type CsvSeparator = ',' | ';';
type ClipboardDelimiter = '\t' | CsvSeparator;
type DetectedFormat = {format: ClipboardFormat; csvSeparator?: CsvSeparator};

export interface ParsedClipboardData {
    format: ClipboardFormat;
    csvSeparator?: CsvSeparator;
    headers: string[];
    rows: string[][];
    inferredColumns: InferredColumn[];
    rowCount: number;
    hasHeaderRow: boolean;
    warnings: string[];
}

function detectFormat(text: string): DetectedFormat {
    const trimmed = text.trim();
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
        try {
            JSON.parse(trimmed);
            return {format: 'json-array'};
        } catch {
            /* not JSON */
        }
    }
    const lines = trimmed.split('\n');
    if (lines.length >= 2 && lines[0].includes('|') && lines[1].match(/^\s*\|[\s\-:|]+\|\s*$/)) {
        return {format: 'markdown-table'};
    }
    return detectDelimitedFormat(text);
}

/** Find a closing quote that actually ends a field for this candidate delimiter. */
function quotedFieldEnd(
    input: string,
    start: number,
    delimiter: ClipboardDelimiter,
): number | null {
    for (let i = start + 1; i < input.length; i++) {
        if (input[i] !== '"') continue;
        if (input[i + 1] === '"') {
            i++;
            continue;
        }
        let after = i + 1;
        if (delimiter !== '\t') {
            while (input[after] === ' ') after++;
        }
        const next = input[after];
        return next === undefined || next === delimiter || next === '\n' || next === '\r'
            ? i + 1
            : null;
    }
    return null;
}

function scanDelimiterEvidence(text: string, delimiter: ClipboardDelimiter) {
    const frequencies = new Map<number, number>();
    let firstCount: number | undefined;
    let outsideTabs = 0;
    let count = 0;
    let score = 0;
    let hasContent = false;
    let hasInvalidQuote = false;
    const finishRecord = () => {
        if (hasContent || count > 0) {
            firstCount ??= count;
            const frequency = (frequencies.get(count) ?? 0) + 1;
            frequencies.set(count, frequency);
            if (count > 0) score = Math.max(score, frequency);
        }
        count = 0;
        hasContent = false;
    };

    let atFieldStart = true;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        const opensQuote = ch === '"' && atFieldStart;
        const end = opensQuote ? quotedFieldEnd(text, i, delimiter) : null;
        if (opensQuote && end === null) hasInvalidQuote = true;
        if (end !== null) {
            i = end - 1;
            atFieldStart = false;
            hasContent = true;
            continue;
        }
        if (ch === '\t') outsideTabs++;
        if (ch === delimiter) {
            count++;
            atFieldStart = true;
        } else if (ch === '\r' || ch === '\n') {
            if (ch === '\r' && text[i + 1] === '\n') i++;
            finishRecord();
            atFieldStart = true;
        } else if (delimiter === '\t' || (ch !== ' ' && ch !== '\uFEFF')) {
            hasContent = true;
            atFieldStart = false;
        }
    }
    finishRecord();
    return {
        firstCount: firstCount ?? 0,
        outsideTabs,
        score,
        // Ignore blank lines, but a nonempty record with zero separators has one field.
        consistent: !hasInvalidQuote && frequencies.size === 1 && score > 0,
    };
}

function detectDelimitedFormat(text: string): DetectedFormat {
    const hasComma = text.includes(',');
    const hasSemicolon = text.includes(';');
    const hasTabs = text.includes('\t');
    if (!hasComma && !hasSemicolon) return {format: hasTabs ? 'tsv' : 'unknown'};
    if (!hasTabs && !(hasComma && hasSemicolon)) return {format: 'csv'};

    const comma = {...scanDelimiterEvidence(text, ','), separator: ',' as const};
    const semicolon = {...scanDelimiterEvidence(text, ';'), separator: ';' as const};
    const candidates =
        semicolon.firstCount > comma.firstCount ? [semicolon, comma] : [comma, semicolon];

    // Judge each candidate across records before accepting its separator.
    const cleanCsv = candidates.find((candidate) => candidate.consistent && !candidate.outsideTabs);
    if (cleanCsv) return {format: 'csv', csvSeparator: cleanCsv.separator};
    if (!hasTabs) return {format: 'csv'};

    // A TSV header remains evidence even when later records omit trailing cells.
    const tsv = scanDelimiterEvidence(text, '\t');
    if (tsv.firstCount > 0) return {format: 'tsv'};
    const csv = candidates.find(
        (candidate) => candidate.consistent && candidate.score > Math.max(1, tsv.score),
    );
    if (csv) return {format: 'csv', csvSeparator: csv.separator};
    // Preserve quoted single-column spreadsheet copies and literal unmatched quotes.
    return {format: 'tsv'};
}

function readQuotedTsvField(input: string, start: number): {end: number; text: string} | null {
    const end = quotedFieldEnd(input, start, '\t');
    return end === null ? null : {end, text: input.slice(start + 1, end - 1).replace(/""/g, '"')};
}

function parseTsv(text: string): string[][] {
    const rows: string[][] = [];
    let cells: string[] = [];
    let current = '';
    let quotedField = false;
    const finishField = () => {
        cells.push(quotedField ? current : current.trim());
        current = '';
        quotedField = false;
    };
    // Strip only surrounding line breaks: a leading or trailing tab is an empty
    // cell (a range copied with an empty top-left cell starts with one), and
    // trimming it would shift that row's cells one column to the left.
    const input = text.replace(/^[\r\n]+|[\r\n]+$/g, '');
    for (let i = 0; i < input.length; i++) {
        const ch = input[i];
        const quoted = ch === '"' && current === '' ? readQuotedTsvField(input, i) : null;
        if (quoted) {
            quotedField = true;
            current = quoted.text;
            i = quoted.end - 1;
        } else if (ch === '\t') {
            finishField();
        } else if (ch === '\n' || ch === '\r') {
            if (ch === '\r' && input[i + 1] === '\n') i++;
            finishField();
            rows.push(cells);
            cells = [];
        } else {
            current += ch;
        }
    }
    finishField();
    rows.push(cells);
    return rows;
}

// Keep the first-record heuristic for explicit CSV hints and ambiguous pastes.
function guessCsvSeparator(input: string): CsvSeparator {
    let commas = 0;
    let semicolons = 0;
    let quoted = false;
    let atFieldStart = true;
    for (let i = 0; i < input.length; i++) {
        const ch = input[i];
        if (ch === '"' && (quoted || atFieldStart)) {
            if (quoted && input[i + 1] === '"') i++;
            else quoted = !quoted;
            atFieldStart = false;
        } else if (!quoted) {
            if (ch === '\r' || ch === '\n') break;
            if (ch === ',') commas++;
            if (ch === ';') semicolons++;
            if (ch === ',' || ch === ';') atFieldStart = true;
            else if (ch !== ' ' && ch !== '\t') atFieldStart = false;
        }
    }
    return semicolons > commas ? ';' : ',';
}

function parseCsv(text: string, csvSeparator?: CsvSeparator): string[][] {
    // A UTF-8 BOM (common in spreadsheet exports) would sit before the first
    // field's opening quote and make it read as plain text.
    const input = text.replace(/^\uFEFF/, '').trim();
    const separator = csvSeparator ?? guessCsvSeparator(input);
    const rows: string[][] = [];
    let cells: string[] = [];
    let current = '';
    let inQuotes = false;
    let quotedField = false;
    const finishField = () => {
        cells.push(quotedField ? current : current.trim());
        current = '';
        quotedField = false;
    };
    // Keep quote state across physical lines: a quoted newline is cell data.
    for (let i = 0; i < input.length; i++) {
        const ch = input[i];
        if (ch === '"' && !quotedField && current.trim() === '') {
            current = ''; // Discard padding before the opening quote only.
            quotedField = true;
            inQuotes = true;
        } else if (ch === '"' && inQuotes) {
            if (input[i + 1] === '"') {
                current += '"';
                i++;
            } else inQuotes = false;
        } else if (ch === separator && !inQuotes) {
            finishField();
        } else if ((ch === '\n' || ch === '\r') && !inQuotes) {
            if (ch === '\r' && input[i + 1] === '\n') i++;
            finishField();
            rows.push(cells);
            cells = [];
        } else if (inQuotes || !quotedField || ch.trim() !== '') {
            current += ch;
        }
    }
    finishField();
    rows.push(cells);
    return rows;
}

function nonEmptyRows(rows: string[][], format: ClipboardFormat): string[][] {
    // CSV and TSV parsers already trimmed unquoted fields. Remaining whitespace is data.
    const delimited = format === 'csv' || format === 'tsv';
    return rows.filter((row) => row.some((cell) => (delimited ? cell : cell.trim()) !== ''));
}

function jsonRowFields(row: Node): Record<string, Node> {
    const children = row.children ?? [];
    if (row.type === 'array') {
        return Object.fromEntries(children.map((cell, index) => [String(index), cell]));
    }
    const entries: [string, Node][] = [];
    for (const property of children) {
        const [name, value] = property.children ?? [];
        if (typeof name?.value === 'string' && value) entries.push([name.value, value]);
    }
    return Object.fromEntries(entries);
}

function parseJsonArray(text: string): {headers: string[]; rows: string[][]} | null {
    try {
        const source = text.trim();
        const errors: ParseError[] = [];
        const root = parseTree(source, errors, {disallowComments: true});
        if (!root || errors.length > 0) return null;

        const nodes = root.type === 'array' ? (root.children ?? []) : [root];
        const first = nodes[0]?.type;
        if (first !== 'array' && first !== 'object' && first !== 'null') return null;

        // Include keys from every row: some JSON exports omit null fields.
        const fields = nodes.map(jsonRowFields);
        const headers = [...new Set(fields.flatMap((row) => Object.keys(row)))];
        const rows = fields.map((row) =>
            headers.map((header) => {
                if (!Object.hasOwn(row, header)) return '';
                const cell = row[header];
                if (cell.type === 'null') return '';
                if (cell.type === 'string') return String(cell.value);
                // Read numbers from source, not from the rounded AST value. Normalize
                // integral top-level numbers for SQL integer input; nested JSON stays verbatim.
                const token = source.slice(cell.offset, cell.offset + cell.length);
                return cell.type === 'number' ? normalizeJsonImportNumber(token) : token;
            }),
        );
        return {headers, rows};
    } catch {
        return null;
    }
}

function parseMarkdown(text: string): string[][] {
    // Only the row directly below the header can delimit it. Dashes in later rows are data.
    return text
        .trim()
        .split('\n')
        .filter((l) => l.trim().startsWith('|'))
        .filter((l, index) => index !== 1 || !/^\s*\|[\s\-:|]+\|\s*$/.test(l))
        .map(splitMarkdownRow);
}

/**
 * Splits a Markdown table row into trimmed cells the way GFM does: a backslash
 * escapes the next character, so `\|` is a pipe and `\\` a backslash inside the cell
 * (Copy as Markdown escapes both, and backticks) and only an unescaped `|` separates cells.
 * `\*` is a `*` only after an escaped backslash, where Copy as Markdown writes it, so that
 * a pasted `C:\_tmp` keeps its backslash.
 */
function splitMarkdownRow(line: string): string[] {
    const pieces: string[] = [];
    let cell = '';
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '\\' && i + 1 < line.length) {
            const escapable = cell.endsWith('\\') ? /[\\|`*_~[\])<&!]/ : /[\\|`]/;
            cell += escapable.test(line[i + 1]) ? line[i + 1] : ch + line[i + 1];
            i++;
        } else if (ch === '|') {
            pieces.push(cell);
            cell = '';
        } else {
            cell += ch;
        }
    }
    pieces.push(cell);
    return pieces.slice(1, -1).map((c) => c.trim());
}

/**
 * Column name for a header: letters, digits and combining marks of any script stay,
 * anything else becomes `_`. `sanitize_column_name` in `xlsx_import.rs` does the same.
 */
function sanitizeColumnName(name: string, index: number): string {
    const sanitized = name
        .trim()
        .replace(/[^\p{Alphabetic}\p{N}\p{M}_]/gu, '_')
        .replace(/^_+|_+$/g, '')
        .replace(/_+/g, '_')
        .toLowerCase();
    return sanitized || `col_${index + 1}`;
}

function sourceNameAt(sourceNames: string[] | null, index: number): {sourceName?: string} {
    const sourceName = sourceNames?.[index]?.trim();
    return sourceName ? {sourceName} : {};
}

function deduplicateNames(names: string[]): string[] {
    // Reserve every original name so a generated suffix cannot steal a later header.
    const used = new Set(names);
    const nextSuffix = new Map<string, number>();
    return names.map((name) => {
        let suffix = nextSuffix.get(name);
        if (suffix === undefined) {
            nextSuffix.set(name, 1);
            return name;
        }

        let candidate: string;
        do {
            candidate = `${name}_${suffix++}`;
        } while (used.has(candidate));
        used.add(candidate);
        nextSuffix.set(name, suffix);
        return candidate;
    });
}

const INTEGER_RE = /^-?\d+$/;
// `007`, `01234` or `00.5`: codes (ZIP codes, phone numbers, ids) whose leading zeros
// a numeric column would drop.
const LEADING_ZERO_RE = /^-?0\d/;
// Values are inserted as written, so only types the database reads directly are inferred;
// decimal commas (`1,5`) and day/month dates (`31/12/2024`) stay TEXT.
const REAL_RE = /^-?(?:\d*\.\d+|\d+(?:\.\d+)?[eE][+-]?\d+)$/;
const BOOL_VALUES = new Set(['true', 'false', 'yes', 'no', '1', '0']);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// The whole value has to be a date and time: `2024-01-01 10:00 Server started` is text.
const DATETIME_RE =
    /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?: ?[AP]M)?(?: ?(?:Z|UTC|GMT|[+-]\d{2}(?::?\d{2})?))?$/i;
// Header detection still reads those values as data: a first row of `1,5`, `31/12/2024`
// or `2024-01-01 10:00 Server started` is not a row of column names.
const DATETIME_START_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/;
const LOCALE_REAL_RE = /^-?(?:\d*,\d+|\d+(?:,\d+)?[eE][+-]?\d+)$/;
const LOCALE_DATE_RE = /^\d{2}\/\d{2}\/\d{4}$|^\d{2}-\d{2}-\d{4}$/;

type RawType = InferredSqlType;

function classifyValue(v: string): RawType {
    const lv = v.toLowerCase();
    if (DATETIME_RE.test(v)) return 'DATETIME';
    if (DATE_RE.test(v)) return 'DATE';
    if (LEADING_ZERO_RE.test(v)) return 'TEXT';
    if (INTEGER_RE.test(v)) return 'INTEGER';
    if (REAL_RE.test(v)) return 'REAL';
    if (BOOL_VALUES.has(lv)) return 'BOOLEAN';
    if (
        (v.startsWith('{') || v.startsWith('[')) &&
        (() => {
            try {
                JSON.parse(v);
                return true;
            } catch {
                return false;
            }
        })()
    )
        return 'JSON';
    return 'TEXT';
}

/** Like `classifyValue`, but also reads decimal commas, day/month dates and log lines as data. */
function classifyValueShape(v: string): RawType {
    const type = classifyValue(v);
    if (type !== 'TEXT') return type;
    if (DATETIME_START_RE.test(v)) return 'DATETIME';
    if (LOCALE_DATE_RE.test(v)) return 'DATE';
    if (LOCALE_REAL_RE.test(v) && !LEADING_ZERO_RE.test(v)) return 'REAL';
    return type;
}

function inferType(
    values: string[],
    classify: (v: string) => RawType = classifyValue,
): {type: InferredSqlType; confidence: 'high' | 'low'} {
    const nonEmpty = values.filter((v) => v !== '');
    if (nonEmpty.length === 0) return {type: 'TEXT', confidence: 'low'};

    const types = nonEmpty.map(classify);
    const unique = new Set(types);

    if (unique.size === 1) return {type: types[0], confidence: 'high'};
    if (unique.size === 2 && unique.has('INTEGER') && unique.has('REAL'))
        return {type: 'REAL', confidence: 'high'};

    return {type: 'TEXT', confidence: 'low'};
}

function inferClipboardColumnType(
    sample: string[],
    format: ClipboardFormat,
    rows: string[][],
    column: number,
): ReturnType<typeof inferType> {
    const inferred = inferType(sample);
    const type = inferred.type;
    if (type !== 'INTEGER' && type !== 'REAL') return inferred;

    // A code such as 007 can first appear after the sample.
    if (rows.some((row) => LEADING_ZERO_RE.test(row[column] ?? ''))) {
        return {type: 'TEXT', confidence: 'low'};
    }
    if (
        format === 'json-array' &&
        rows.some((row) => !jsonNumberFitsInferredType(row[column] ?? '', type))
    ) {
        // Preserve the exact text rather than silently rounding or overflowing in SQL.
        return {type: 'TEXT', confidence: 'high'};
    }
    return inferred;
}

/**
 * Whether any row leaves this column empty. The import writes an empty cell as NULL, so
 * a single one, also after the sampled rows, means the new column can't be NOT NULL.
 */
function hasEmptyCell(rows: string[][], column: number): boolean {
    return rows.some((row) => (row[column] ?? '') === '');
}

function isLikelyHeader(firstRow: string[], dataRows: string[][]): boolean {
    if (dataRows.length === 0) return true;
    // If all first-row values are non-numeric strings while data has numerics, likely header
    const sample = dataRows.slice(0, Math.min(5, dataRows.length));
    let headerMatchesDataType = 0;
    firstRow.forEach((h, i) => {
        const colValues = sample.map((r) => r[i] ?? '').filter(Boolean);
        if (colValues.length === 0) return;
        const {type: colType} = inferType(colValues, classifyValueShape);
        const {type: headerType} = inferType([h], classifyValueShape);
        if (colType !== 'TEXT' && headerType === colType) headerMatchesDataType++;
    });
    return headerMatchesDataType < firstRow.length / 2;
}

function normalizeRows(rows: string[][]): string[][] {
    if (rows.length === 0) return rows;
    let maxCols = 0;
    for (const row of rows) maxCols = Math.max(maxCols, row.length);
    return rows.map((r) => {
        const padded = [...r];
        while (padded.length < maxCols) padded.push('');
        return padded;
    });
}

function buildImportWarnings(skipped: number, columns: InferredColumn[]): string[] {
    const warnings: string[] = [];
    if (skipped > 0) warnings.push(`${skipped} empty rows skipped`);
    for (const {name, confidence} of columns) {
        if (confidence === 'low') {
            warnings.push(`Column "${name}" has mixed types, defaulted to TEXT`);
        }
    }
    return warnings;
}

export function parseClipboardText(
    text: string,
    formatHint?: ClipboardFormat,
): ParsedClipboardData {
    const detected = formatHint ? {format: formatHint} : detectFormat(text);
    const {format, csvSeparator} = detected;

    let rawRows: string[][] = [];
    let hasHeaderRow = true;
    let presetHeaders: string[] | null = null;

    if (format === 'tsv') {
        rawRows = parseTsv(text);
    } else if (format === 'csv') {
        rawRows = parseCsv(text, csvSeparator);
    } else if (format === 'json-array') {
        const result = parseJsonArray(text);
        if (result) {
            presetHeaders = result.headers;
            rawRows = result.rows;
            hasHeaderRow = false;
        }
    } else if (format === 'markdown-table') {
        rawRows = parseMarkdown(text);
    } else {
        rawRows = text
            .trim()
            .split('\n')
            .map((l) => [l.trim()]);
    }

    const before = rawRows.length;
    rawRows = nonEmptyRows(rawRows, format);
    const skipped = before - rawRows.length;

    if (rawRows.length === 0) {
        return {
            ...detected,
            headers: [],
            rows: [],
            inferredColumns: [],
            rowCount: 0,
            hasHeaderRow: false,
            warnings: buildImportWarnings(skipped, []),
        };
    }

    rawRows = normalizeRows(rawRows);

    let headers: string[];
    let sourceNames: string[] | null = null;
    let dataRows: string[][];

    if (presetHeaders) {
        headers = deduplicateNames(presetHeaders.map((h, i) => sanitizeColumnName(h, i)));
        sourceNames = presetHeaders;
        dataRows = rawRows;
        hasHeaderRow = false;
    } else {
        const firstRow = rawRows[0];
        const rest = rawRows.slice(1);
        hasHeaderRow = isLikelyHeader(firstRow, rest);

        if (hasHeaderRow) {
            headers = deduplicateNames(firstRow.map((h, i) => sanitizeColumnName(h, i)));
            sourceNames = firstRow;
            dataRows = rest;
        } else {
            headers = Array.from({length: rawRows[0].length}, (_, i) => `col_${i + 1}`);
            dataRows = rawRows;
        }
    }

    const SAMPLE_SIZE = 50;
    const sample = dataRows.slice(0, SAMPLE_SIZE);

    const inferredColumns: InferredColumn[] = headers.map((name, i) => {
        const values = sample.map((r) => r[i] ?? '');
        const nonEmpty = values.filter((v) => v !== '');
        const nullable = hasEmptyCell(dataRows, i);
        const {type, confidence} = inferClipboardColumnType(nonEmpty, format, dataRows, i);
        return {
            name,
            ...sourceNameAt(sourceNames, i),
            sqlType: type,
            nullable,
            sampleValues: nonEmpty.slice(0, 5),
            confidence,
        };
    });

    return {
        ...detected,
        headers,
        rows: dataRows,
        inferredColumns,
        rowCount: dataRows.length,
        hasHeaderRow,
        warnings: buildImportWarnings(skipped, inferredColumns),
    };
}

export function reParseWithHeaderOption(
    text: string,
    hasHeaderRow: boolean,
    existingParsed: ParsedClipboardData,
): ParsedClipboardData {
    const format = existingParsed.format;
    let rawRows: string[][] = [];
    let presetHeaders: string[] | null = null;

    if (format === 'tsv') rawRows = parseTsv(text);
    else if (format === 'csv') rawRows = parseCsv(text, existingParsed.csvSeparator);
    else if (format === 'json-array') {
        const result = parseJsonArray(text);
        if (result) {
            presetHeaders = result.headers;
            rawRows = result.rows;
        }
    } else if (format === 'markdown-table') rawRows = parseMarkdown(text);
    else
        rawRows = text
            .trim()
            .split('\n')
            .map((l) => [l.trim()]);

    const before = rawRows.length;
    rawRows = nonEmptyRows(rawRows, format);
    const skipped = before - rawRows.length;
    if (rawRows.length === 0) {
        return {
            ...existingParsed,
            headers: [],
            rows: [],
            inferredColumns: [],
            rowCount: 0,
            warnings: buildImportWarnings(skipped, []),
        };
    }

    rawRows = normalizeRows(rawRows);

    let headers: string[];
    let sourceNames: string[] | null = null;
    let dataRows: string[][];

    if (presetHeaders) {
        headers = deduplicateNames(presetHeaders.map((h, i) => sanitizeColumnName(h, i)));
        sourceNames = presetHeaders;
        dataRows = rawRows;
    } else if (hasHeaderRow) {
        headers = deduplicateNames(rawRows[0].map((h, i) => sanitizeColumnName(h, i)));
        sourceNames = rawRows[0];
        dataRows = rawRows.slice(1);
    } else {
        headers = Array.from({length: rawRows[0].length}, (_, i) => `col_${i + 1}`);
        dataRows = rawRows;
    }

    const SAMPLE_SIZE = 50;
    const sample = dataRows.slice(0, SAMPLE_SIZE);
    const inferredColumns: InferredColumn[] = headers.map((name, i) => {
        const values = sample.map((r) => r[i] ?? '');
        const nonEmpty = values.filter((v) => v !== '');
        const nullable = hasEmptyCell(dataRows, i);
        const {type, confidence} = inferClipboardColumnType(nonEmpty, format, dataRows, i);
        return {
            name,
            ...sourceNameAt(sourceNames, i),
            sqlType: type,
            nullable,
            sampleValues: nonEmpty.slice(0, 5),
            confidence,
        };
    });

    return {
        ...existingParsed,
        headers,
        rows: dataRows,
        inferredColumns,
        rowCount: dataRows.length,
        hasHeaderRow,
        warnings: buildImportWarnings(skipped, inferredColumns),
    };
}
