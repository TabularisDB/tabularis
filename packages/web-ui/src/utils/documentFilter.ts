/**
 * Query documents for the data grid's "Filter by value" on drivers that filter with documents
 * (`{ city: "Porto" }`) instead of SQL conditions. The SQL counterpart is `cellValueFilter`.
 */

import type {CellValueFilterOperator} from './cellValueFilter';
import {asExtendedScalar, flattenExtendedJson} from './extendedJson';
import {isNumericColumnType} from './foreignKeys';

const PLAIN_KEY = /^[A-Za-z_$][\w$]*$/;
const OBJECT_ID = /^[0-9a-f]{24}$/i;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const NUMBER = /^-?\d+(\.\d+)?$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/;

const COMPARISONS: Partial<Record<CellValueFilterOperator, string>> = {
    '<>': '$ne',
    '>': '$gt',
    '>=': '$gte',
    '<': '$lt',
    '<=': '$lte',
};

/**
 * JSON that survives the way to the driver. The table query is built as SQL text around the
 * filter: typographic quotes are turned into plain ones there, runs of whitespace into one space,
 * and a `\"` would end the string early for the SQL scanner. All of them are written as `\u`
 * escapes, which read back as the same text.
 */
function toJson(value: unknown): string {
    return JSON.stringify(value)
        .replace(/\\[\s\S]/g, (escape) => (escape === '\\"' ? unicodeEscape('"') : escape))
        .replace(/[‘’‚‛“”„‟]|(?<= ) |[^\S ]/g, unicodeEscape);
}

function unicodeEscape(character: string): string {
    return `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`;
}

/** A field name as a document key, quoted when it is not a plain name. */
export function documentKey(field: string): string {
    return PLAIN_KEY.test(field) ? field : toJson(field);
}

function helper(name: string, text: string): string {
    return `${name}(${toJson(text)})`;
}

/** A number, or `NumberLong` when a JavaScript number would round it. */
function numberLiteral(text: string): string {
    const isUnsafeInteger = /^-?\d+$/.test(text) && !Number.isSafeInteger(Number(text));
    return isUnsafeInteger ? helper('NumberLong', text) : String(Number(text));
}

/** Plain text (an id, a date, a number copied as text) written with the type of its field. */
function textLiteral(text: string, fieldType: string): string {
    const type = fieldType.toLowerCase();
    if (type === 'objectid' && OBJECT_ID.test(text)) return helper('ObjectId', text);
    // MongoDB stores a UUID as binary data and reports the field as such.
    if ((type === 'uuid' || type === 'binary') && UUID.test(text)) return helper('UUID', text);
    if (type === 'date' && ISO_DATE.test(text) && !Number.isNaN(Date.parse(text))) {
        return helper('ISODate', text);
    }
    if (type === 'boolean' && (text === 'true' || text === 'false')) return text;
    if (NUMBER.test(text)) {
        if (type === 'decimal128') return helper('NumberDecimal', text);
        if (isNumericColumnType(type)) return numberLiteral(text);
    }
    return toJson(text);
}

/** A value in shell notation, keeping the BSON type of Extended JSON values. */
function valueLiteral(value: unknown, fieldType: string): string {
    if (value === undefined) return 'null';
    const scalar = asExtendedScalar(value);
    switch (scalar?.kind) {
        case 'objectId':
            return helper('ObjectId', scalar.text);
        case 'uuid':
            return helper('UUID', scalar.text);
        case 'decimal':
            return helper('NumberDecimal', scalar.text);
        case 'date':
            return ISO_DATE.test(scalar.text) ? helper('ISODate', scalar.text) : toJson(value);
        case 'long':
            return numberLiteral(scalar.text);
        case 'double':
            return Number.isFinite(Number(scalar.text))
                ? String(Number(scalar.text))
                : toJson(value);
        default:
            break;
    }
    if (typeof value === 'string') return textLiteral(value, fieldType);
    // Drivers that do not send Extended JSON give a date as milliseconds.
    if (typeof value === 'number' && fieldType.toLowerCase() === 'date') return `ISODate(${value})`;
    if (typeof value === 'bigint') return numberLiteral(String(value));
    return toJson(value);
}

/** Matches the text literally: regular expression characters are escaped. */
function pattern(value: unknown, before = '', after = ''): string {
    const text = String(value).replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
    return `{ $regex: ${toJson(`${before}${text}${after}`)} }`;
}

function condition(operator: CellValueFilterOperator, value: unknown, fieldType: string): string {
    switch (operator) {
        case 'IS NULL':
            return 'null';
        case 'IS NOT NULL':
            return '{ $ne: null }';
        case 'IN': {
            const values = Array.isArray(value) ? value : [value];
            return `{ $in: [${values.map((item) => valueLiteral(item, fieldType)).join(', ')}] }`;
        }
        case 'contains':
            return pattern(value);
        case 'not contains':
            return `{ $not: ${pattern(value)} }`;
        case 'starts with':
            return pattern(value, '^');
        case 'ends with':
            return pattern(value, '', '$');
        default: {
            const literal = valueLiteral(value, fieldType);
            const comparison = COMPARISONS[operator];
            return comparison ? `{ ${comparison}: ${literal} }` : literal;
        }
    }
}

/**
 * The query document for a grid filter, such as `{ city: "Porto" }` or `{ age: { $gte: 18 } }`.
 * `value` is the stored value when it is known (see {@link findStoredValue}); plain text, such as
 * the clipboard, takes the type of the field from `fieldType`.
 */
export function buildDocumentFilter(
    field: string,
    operator: CellValueFilterOperator,
    value: unknown,
    fieldType = '',
): string {
    return `{ ${documentKey(field)}: ${condition(operator, value, fieldType)} }`;
}

/** Both filters at once. `$and` keeps the existing one whole, even on the same field. */
export function combineDocumentFilters(existing: string | undefined | null, added: string): string {
    const current = existing?.trim() ?? '';
    if (!current || /^\{\s*\}$/.test(current)) return added;
    return `{ $and: [${current}, ${added}] }`;
}

/**
 * The value as the driver sent it, for a value picked in the grid. The grid shows Extended JSON
 * as plain text, so the type of an id or a date has to come from the result. Falls back to
 * `value` itself, for text that is not in the result.
 */
export function findStoredValue(
    rows: readonly (readonly unknown[])[],
    columnIndex: number,
    value: unknown,
): unknown {
    if (columnIndex < 0) return value;
    const row = rows.find((cells) => isShownAs(cells[columnIndex], value));
    return row ? row[columnIndex] : value;
}

function isShownAs(stored: unknown, value: unknown): boolean {
    const shown = flattenExtendedJson(stored);
    if (Object.is(shown, value)) return true;
    const areObjects =
        typeof shown === 'object' && typeof value === 'object' && shown !== null && value !== null;
    return areObjects && JSON.stringify(shown) === JSON.stringify(value);
}
