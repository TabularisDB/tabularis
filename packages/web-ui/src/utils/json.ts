/**
 * Utility functions for handling JSON data types in MySQL, PostgreSQL, and SQLite.
 */

import {jsonNumberFitsInferredType} from './jsonImportNumbers';

const JSON_TYPES = ['JSON', 'JSONB'];

/**
 * Returns true if the column data type is a JSON/JSONB type.
 */
export function isJsonColumn(dataType: string): boolean {
    if (!dataType) return false;
    return JSON_TYPES.includes(dataType.toUpperCase());
}

/**
 * Returns true if the column is a PostgreSQL hstore column. The backend
 * unfolds information_schema's generic "USER-DEFINED" to the real catalog
 * type name (udt_name), so hstore columns report their data_type as "hstore".
 */
export function isHstoreColumn(dataType?: string | null): boolean {
    return dataType?.toLowerCase() === 'hstore';
}

// An escape, a quote or a number. No nested repeats, which overflow the stack on a huge cell.
const JSON_ESCAPE_QUOTE_OR_NUMBER = /\\.|"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;

/** Replaces the numbers of valid JSON text that `JSON.parse` would change. */
function replaceLossyNumbers(text: string, replace: (number: string) => string): string {
    let inString = false;
    return text.replace(JSON_ESCAPE_QUOTE_OR_NUMBER, (token) => {
        if (token === '"') inString = !inString;
        else if (!inString && !jsonNumberFitsInferredType(token, 'REAL')) return replace(token);
        return token;
    });
}

/**
 * True when valid JSON text holds a number that `JSON.parse` would change, such as an
 * integer past 2^53 or a decimal with more digits than a double keeps.
 */
export function jsonTextLosesDigits(text: string): boolean {
    let found = false;
    replaceLossyNumbers(text, (number) => {
        found = true;
        return number;
    });
    return found;
}

/**
 * Re-indents JSON text and writes every number JavaScript cannot hold with its own digits.
 * Throws a SyntaxError when the text is not valid JSON.
 */
export function reformatJsonText(text: string, indent?: number): string {
    const parsed: unknown = JSON.parse(text);
    if (!jsonTextLosesDigits(text)) return JSON.stringify(parsed, null, indent);

    // Such numbers go through parse and stringify as marked strings. The mark has more colons
    // than any "number:" in the decoded strings and keys, where an escape can spell it too.
    let colons = 1;
    for (const [run] of JSON.stringify(parsed).matchAll(/number:+/g)) {
        colons = Math.max(colons, run.length - 'number'.length + 1);
    }
    const mark = `number${':'.repeat(colons)}`;
    const marked = replaceLossyNumbers(text, (number) => `"${mark}${number}"`);
    return JSON.stringify(JSON.parse(marked), null, indent).replace(
        new RegExp(`"${mark}([^"]*)"`, 'g'),
        '$1',
    );
}

/**
 * Serializes a value for display in a JSON editor.
 * Objects/arrays are pretty-printed; primitives and strings are returned as-is.
 */
export function formatJsonForEditor(value: unknown): string {
    if (value === null || value === undefined) return '';
    if (typeof value === 'object') {
        try {
            return JSON.stringify(value, null, 2);
        } catch {
            return String(value);
        }
    }
    if (typeof value === 'string') {
        try {
            return reformatJsonText(value, 2);
        } catch {
            return value;
        }
    }
    return String(value);
}

/**
 * Validates a JSON string. Returns null if valid, or an error message if invalid.
 */
export function validateJson(text: string): string | null {
    if (text.trim() === '') return null;
    try {
        JSON.parse(text);
        return null;
    } catch (e) {
        return e instanceof SyntaxError ? e.message : 'Invalid JSON';
    }
}

/**
 * Parses a JSON editor value back to a structured value for submission.
 * Returns the parsed object/array/primitive, or the raw string if parsing fails.
 * Text with a number JavaScript cannot hold stays text (compact JSON), so the
 * database gets the digits the user sees.
 */
export function parseJsonEditorValue(text: string): unknown {
    if (text.trim() === '') return null;
    try {
        const parsed: unknown = JSON.parse(text);
        return jsonTextLosesDigits(text) ? reformatJsonText(text) : parsed;
    } catch {
        return text;
    }
}

/**
 * Returns true if the driver already handed us decoded JSON (an object or
 * array) rather than a string. Values cross the Tauri bridge as JSON, so
 * dates and BLOBs arrive as strings — an object here can only have come from
 * a JSON/JSONB (or array) column, regardless of whether column type metadata
 * was available.
 */
export function isStructuredValue(value: unknown): boolean {
    return typeof value === 'object' && value !== null;
}

/**
 * Heuristic detector: returns true if `value` is a string that parses as a
 * JSON object or array. Scalars (numbers, booleans, null, quoted strings)
 * are intentionally rejected — only structured JSON triggers JSON-cell
 * affordances in non-typed columns.
 */
export function isJsonContent(value: unknown): boolean {
    if (typeof value !== 'string') return false;
    const trimmed = value.trim();
    if (!trimmed) return false;
    const first = trimmed[0];
    if (first !== '{' && first !== '[') return false;
    try {
        JSON.parse(trimmed);
        return true;
    } catch {
        return false;
    }
}
