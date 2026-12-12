export type ClipboardFormat = 'tsv' | 'csv' | 'json-array' | 'markdown-table' | 'xlsx' | 'unknown';

export type InferredSqlType =
    'INTEGER' | 'REAL' | 'BOOLEAN' | 'DATE' | 'DATETIME' | 'TEXT' | 'JSON';

export interface InferredColumn {
    name: string;
    sqlType: InferredSqlType;
    nullable: boolean;
    sampleValues: string[];
    confidence: 'high' | 'low';
}

export interface ParsedClipboardData {
    format: ClipboardFormat;
    headers: string[];
    rows: string[][];
    inferredColumns: InferredColumn[];
    rowCount: number;
    hasHeaderRow: boolean;
    warnings: string[];
}

function detectFormat(text: string): ClipboardFormat {
    const trimmed = text.trim();
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
        try {
            JSON.parse(trimmed);
            return 'json-array';
        } catch {
            /* not JSON */
        }
    }
    const lines = trimmed.split('\n');
    if (lines.length >= 2 && lines[0].includes('|') && lines[1].match(/^\s*\|[\s\-:|]+\|\s*$/)) {
        return 'markdown-table';
    }
    return detectDelimitedFormat(text);
}

/** Score separators by the number of records with the same nonzero field count. */
function detectDelimitedFormat(text: string): ClipboardFormat {
    // Keep TSV precedence when the visible separators are genuinely ambiguous.
    const delimiters = ['\t', ',', ';'];
    const counts = [0, 0, 0];
    const frequencies = delimiters.map(() => new Map<number, number>());
    const scores = [0, 0, 0];
    const finishRecord = () => {
        for (let i = 0; i < counts.length; i++) {
            const count = counts[i];
            if (count === 0) continue;
            const frequency = (frequencies[i].get(count) ?? 0) + 1;
            frequencies[i].set(count, frequency);
            scores[i] = Math.max(scores[i], frequency);
            counts[i] = 0;
        }
    };

    let inQuotes = false;
    let atFieldStart = true;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === '"' && (inQuotes || atFieldStart)) {
            if (inQuotes && text[i + 1] === '"') i++;
            else inQuotes = !inQuotes;
            atFieldStart = false;
        } else if (!inQuotes) {
            const index = delimiters.indexOf(ch);
            if (index !== -1) {
                counts[index]++;
                atFieldStart = true;
            } else if (ch === '\r' || ch === '\n') {
                if (ch === '\r' && text[i + 1] === '\n') i++;
                finishRecord();
                atFieldStart = true;
            } else if (ch !== ' ' && ch !== '\uFEFF') {
                atFieldStart = false;
            }
        }
    }
    finishRecord();

    const csvScore = Math.max(scores[1], scores[2]);
    if (scores[0] > 0 && scores[0] >= csvScore) return 'tsv';
    return csvScore > 0 ? 'csv' : 'unknown';
}

/**
 * Where a quoted TSV field that starts at `start` (on its opening quote) ends, and its
 * text. Spreadsheets quote a copied cell that holds a tab, a line break or a quote and
 * double the quotes inside, so a field is quoted only when its closing quote is
 * followed by a tab, a line break or the end. Returns null otherwise, and the quote is
 * then plain text (`5"`, `"quoted" text`).
 */
function readQuotedTsvField(input: string, start: number): {end: number; text: string} | null {
    let text = '';
    for (let i = start + 1; i < input.length; i++) {
        if (input[i] !== '"') {
            text += input[i];
        } else if (input[i + 1] === '"') {
            text += '"';
            i++;
        } else {
            const next = input[i + 1];
            const closesField =
                next === undefined || next === '\t' || next === '\n' || next === '\r';
            return closesField ? {end: i + 1, text} : null;
        }
    }
    return null;
}

function parseTsv(text: string): string[][] {
    const rows: string[][] = [];
    let cells: string[] = [];
    let current = '';
    // Strip only surrounding line breaks: a leading or trailing tab is an empty
    // cell (a range copied with an empty top-left cell starts with one), and
    // trimming it would shift that row's cells one column to the left.
    const input = text.replace(/^[\r\n]+|[\r\n]+$/g, '');
    for (let i = 0; i < input.length; i++) {
        const ch = input[i];
        const quoted = ch === '"' && current === '' ? readQuotedTsvField(input, i) : null;
        if (quoted) {
            current = quoted.text;
            i = quoted.end - 1;
        } else if (ch === '\t') {
            cells.push(current.trim());
            current = '';
        } else if (ch === '\n' || ch === '\r') {
            if (ch === '\r' && input[i + 1] === '\n') i++;
            cells.push(current.trim());
            rows.push(cells);
            cells = [];
            current = '';
        } else {
            current += ch;
        }
    }
    cells.push(current.trim());
    rows.push(cells);
    return rows;
}

// A quote opens a quoted CSV field only at the start of the field, after any
// blanks, as spreadsheets read it. Elsewhere it is plain text (`55" screen`),
// and treating it as an opening quote would swallow the separators and line
// breaks that follow.
function parseCsv(text: string): string[][] {
    // A UTF-8 BOM (common in spreadsheet exports) would sit before the first
    // field's opening quote and make it read as plain text.
    const input = text.replace(/^\uFEFF/, '').trim();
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
    const separator = semicolons > commas ? ';' : ',';

    const rows: string[][] = [];
    let cells: string[] = [];
    let current = '';
    let inQuotes = false;
    // Keep quote state across physical lines: a quoted newline is cell data.
    for (let i = 0; i < input.length; i++) {
        const ch = input[i];
        if (ch === '"' && (inQuotes || current.trim() === '')) {
            if (inQuotes && input[i + 1] === '"') {
                current += '"';
                i++;
            } else inQuotes = !inQuotes;
        } else if (ch === separator && !inQuotes) {
            cells.push(current.trim());
            current = '';
        } else if ((ch === '\n' || ch === '\r') && !inQuotes) {
            if (ch === '\r' && input[i + 1] === '\n') i++;
            cells.push(current.trim());
            rows.push(cells);
            cells = [];
            current = '';
        } else {
            current += ch;
        }
    }
    cells.push(current.trim());
    rows.push(cells);
    return rows;
}

function parseJsonArray(text: string): {headers: string[]; rows: string[][]} | null {
    try {
        const parsed = JSON.parse(text.trim());
        const arr = Array.isArray(parsed) ? parsed : [parsed];
        if (arr.length === 0 || typeof arr[0] !== 'object') return null;
        // Every key of every object, in order of first appearance: exports
        // often leave out a key whose value is null, so the first object alone
        // can miss columns that later objects have.
        const headers = [
            ...new Set(
                arr.flatMap((obj: unknown) =>
                    obj !== null && typeof obj === 'object' ? Object.keys(obj) : [],
                ),
            ),
        ];
        const rows = arr.map((obj: Record<string, unknown> | null) =>
            headers.map((h) => {
                // Only the object's own keys: a missing `constructor` or
                // `toString` must not read the inherited Object.prototype value.
                const v =
                    obj !== null && typeof obj === 'object' && Object.hasOwn(obj, h)
                        ? obj[h]
                        : undefined;
                if (v === null || v === undefined) return '';
                if (typeof v === 'object') return JSON.stringify(v);
                return String(v);
            }),
        );
        return {headers, rows};
    } catch {
        return null;
    }
}

function parseMarkdown(text: string): string[][] {
    return text
        .trim()
        .split('\n')
        .filter((l) => l.trim().startsWith('|'))
        .filter((l) => !l.match(/^\s*\|[\s\-:|]+\|\s*$/))
        .map(splitMarkdownRow);
}

/**
 * Splits a Markdown table row into trimmed cells the way GFM does: a backslash
 * escapes the next character, so `\|` is a pipe inside the cell (Copy as Markdown
 * writes `a|b` as `a\|b`) and only an unescaped `|` separates cells.
 */
function splitMarkdownRow(line: string): string[] {
    const pieces: string[] = [];
    let cell = '';
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '\\' && i + 1 < line.length) {
            cell += line[i + 1] === '|' ? '|' : ch + line[i + 1];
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

function sanitizeColumnName(name: string, index: number): string {
    const sanitized = name
        .trim()
        .replace(/[^a-zA-Z0-9_]/g, '_')
        .replace(/^_+|_+$/g, '')
        .replace(/_+/g, '_')
        .toLowerCase();
    return sanitized || `col_${index + 1}`;
}

function deduplicateNames(names: string[]): string[] {
    const seen = new Map<string, number>();
    return names.map((name) => {
        const count = seen.get(name) ?? 0;
        seen.set(name, count + 1);
        return count === 0 ? name : `${name}_${count}`;
    });
}

const INTEGER_RE = /^-?\d+$/;
// `007`, `01234` or `00.5`: codes (ZIP codes, phone numbers, ids) whose leading zeros
// a numeric column would drop.
const LEADING_ZERO_RE = /^-?0\d/;
const REAL_RE = /^-?\d*[.,]\d+$|^-?\d+[eE][+-]?\d+$/;
const BOOL_VALUES = new Set(['true', 'false', 'yes', 'no', '1', '0']);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$|^\d{2}\/\d{2}\/\d{4}$|^\d{2}-\d{2}-\d{4}$/;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/;

type RawType = InferredSqlType;

function classifyValue(v: string): RawType {
    const lv = v.toLowerCase();
    if (DATETIME_RE.test(v)) return 'DATETIME';
    if (DATE_RE.test(v)) return 'DATE';
    if (LEADING_ZERO_RE.test(v)) return 'TEXT';
    if (INTEGER_RE.test(v)) return 'INTEGER';
    if (REAL_RE.test(v.replace(',', '.'))) return 'REAL';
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

function inferType(values: string[]): {type: InferredSqlType; confidence: 'high' | 'low'} {
    const nonEmpty = values.filter((v) => v !== '');
    if (nonEmpty.length === 0) return {type: 'TEXT', confidence: 'low'};

    const types = nonEmpty.map(classifyValue);
    const unique = new Set(types);

    if (unique.size === 1) return {type: types[0], confidence: 'high'};
    if (unique.size === 2 && unique.has('INTEGER') && unique.has('REAL'))
        return {type: 'REAL', confidence: 'high'};

    return {type: 'TEXT', confidence: 'low'};
}

function isLikelyHeader(firstRow: string[], dataRows: string[][]): boolean {
    if (dataRows.length === 0) return true;
    // If all first-row values are non-numeric strings while data has numerics, likely header
    const sample = dataRows.slice(0, Math.min(5, dataRows.length));
    let headerMatchesDataType = 0;
    firstRow.forEach((h, i) => {
        const colValues = sample.map((r) => r[i] ?? '').filter(Boolean);
        if (colValues.length === 0) return;
        const {type: colType} = inferType(colValues);
        const {type: headerType} = inferType([h]);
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

export function parseClipboardText(
    text: string,
    formatHint?: ClipboardFormat,
): ParsedClipboardData {
    const warnings: string[] = [];
    const format = formatHint ?? detectFormat(text);

    let rawRows: string[][] = [];
    let hasHeaderRow = true;
    let presetHeaders: string[] | null = null;

    if (format === 'tsv') {
        rawRows = parseTsv(text);
    } else if (format === 'csv') {
        rawRows = parseCsv(text);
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
    rawRows = rawRows.filter((r) => r.some((c) => c.trim() !== ''));
    const skipped = before - rawRows.length;
    if (skipped > 0) warnings.push(`${skipped} empty rows skipped`);

    if (rawRows.length === 0) {
        return {
            format,
            headers: [],
            rows: [],
            inferredColumns: [],
            rowCount: 0,
            hasHeaderRow: false,
            warnings,
        };
    }

    rawRows = normalizeRows(rawRows);

    let headers: string[];
    let dataRows: string[][];

    if (presetHeaders) {
        headers = deduplicateNames(presetHeaders.map((h, i) => sanitizeColumnName(h, i)));
        dataRows = rawRows;
        hasHeaderRow = false;
    } else {
        const firstRow = rawRows[0];
        const rest = rawRows.slice(1);
        hasHeaderRow = isLikelyHeader(firstRow, rest);

        if (hasHeaderRow) {
            headers = deduplicateNames(firstRow.map((h, i) => sanitizeColumnName(h, i)));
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
        const nullable = values.length > 0 && nonEmpty.length < values.length * 0.8;
        const {type, confidence} = inferType(nonEmpty);
        if (confidence === 'low') {
            warnings.push(`Column "${name}" has mixed types, defaulted to TEXT`);
        }
        return {name, sqlType: type, nullable, sampleValues: nonEmpty.slice(0, 5), confidence};
    });

    return {
        format,
        headers,
        rows: dataRows,
        inferredColumns,
        rowCount: dataRows.length,
        hasHeaderRow,
        warnings,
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
    else if (format === 'csv') rawRows = parseCsv(text);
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

    rawRows = rawRows.filter((r) => r.some((c) => c.trim() !== ''));
    if (rawRows.length === 0) return {...existingParsed, headers: [], rows: [], rowCount: 0};

    rawRows = normalizeRows(rawRows);

    let headers: string[];
    let dataRows: string[][];

    if (presetHeaders) {
        headers = deduplicateNames(presetHeaders.map((h, i) => sanitizeColumnName(h, i)));
        dataRows = rawRows;
    } else if (hasHeaderRow) {
        headers = deduplicateNames(rawRows[0].map((h, i) => sanitizeColumnName(h, i)));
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
        const nullable = values.length > 0 && nonEmpty.length < values.length * 0.8;
        const {type, confidence} = inferType(nonEmpty);
        return {name, sqlType: type, nullable, sampleValues: nonEmpty.slice(0, 5), confidence};
    });

    return {
        ...existingParsed,
        headers,
        rows: dataRows,
        inferredColumns,
        rowCount: dataRows.length,
        hasHeaderRow,
        warnings: existingParsed.warnings,
    };
}
