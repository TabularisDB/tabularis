/**
 * Query documents for the data grid's "Filter by value" on drivers that filter with documents
 * (`{ city: "Porto" }`) instead of SQL conditions. The SQL counterpart is `cellValueFilter`.
 */

import type {CellValueFilterOperator} from './cellValueFilter';
import {asExtendedScalar, flattenExtendedJson} from './extendedJson';
import {isNumericColumnType} from './foreignKeys';
import {normalizeDocumentText, stripDocumentComments} from './smartQuotes';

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

/** JSON that survives the way to the driver, inside the table query. */
function toJson(value: unknown): string {
    return normalizeDocumentText(JSON.stringify(value));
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

/**
 * Text that is not in the result (the clipboard, a value from the column statistics) with the
 * type of its field, as Extended JSON where JSON has no such type.
 */
function typedText(text: string, fieldType: string): unknown {
    const type = fieldType.toLowerCase();
    if (type === 'objectid' && OBJECT_ID.test(text)) return {$oid: text};
    // MongoDB stores a UUID as binary data and reports the field as such.
    if ((type === 'uuid' || type === 'binary') && UUID.test(text)) return {$uuid: text};
    if (type === 'date' && ISO_DATE.test(text) && !Number.isNaN(Date.parse(text))) {
        return {$date: text};
    }
    if (type === 'boolean' && (text === 'true' || text === 'false')) return text === 'true';
    if (NUMBER.test(text)) {
        if (type === 'decimal128') return {$numberDecimal: text};
        if (isNumericColumnType(type)) {
            return Number.isInteger(Number(text)) ? {$numberLong: text} : Number(text);
        }
    }
    return text;
}

/** A value in shell notation, keeping the BSON type of Extended JSON values. */
function valueLiteral(value: unknown): string {
    if (value === undefined) return 'null';
    if (typeof value === 'bigint') return numberLiteral(String(value));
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
            return toJson(value);
    }
}

/** Matches the text the grid shows, literally: regular expression characters are escaped. */
function pattern(value: unknown, before = '', after = ''): string {
    const text = String(flattenExtendedJson(value)).replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
    return `{ $regex: ${toJson(`${before}${text}${after}`)} }`;
}

function condition(operator: CellValueFilterOperator, value: unknown): string {
    switch (operator) {
        case 'IS NULL':
            return 'null';
        case 'IS NOT NULL':
            return '{ $ne: null }';
        case 'IN': {
            const values = Array.isArray(value) ? value : [value];
            return `{ $in: [${values.map(valueLiteral).join(', ')}] }`;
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
            const literal = valueLiteral(value);
            const comparison = COMPARISONS[operator];
            return comparison ? `{ ${comparison}: ${literal} }` : literal;
        }
    }
}

/**
 * The query document for a grid filter, such as `{ city: "Porto" }` or `{ age: { $gte: 18 } }`.
 * `value` is written with the type it has, so it has to be the stored value of a cell, or text
 * that went through {@link resolveTypedValue}.
 */
export function buildDocumentFilter(
    field: string,
    operator: CellValueFilterOperator,
    value: unknown,
): string {
    return `{ ${documentKey(field)}: ${condition(operator, value)} }`;
}

/**
 * Both filters at once. `$and` keeps the existing one whole, even on the same field, except for
 * its comments: a trailing `// note` would swallow the added filter.
 */
export function combineDocumentFilters(existing: string | undefined | null, added: string): string {
    const current = stripDocumentComments(existing ?? '').trim();
    if (!current || /^\{\s*\}$/.test(current)) return added;
    return `{ $and: [${current}, ${added}] }`;
}

/**
 * The typed value for text that comes without its cell, such as the clipboard or a value from the
 * column statistics. The grid shows Extended JSON as plain text, so a loaded cell that shows the
 * same text gives the type. Text that is not in the result takes the type of its field.
 */
export function resolveTypedValue(
    rows: readonly (readonly unknown[])[],
    columnIndex: number,
    text: unknown,
    fieldType = '',
): unknown {
    if (typeof text !== 'string') return text;
    const row = rows.find((cells) => flattenExtendedJson(cells[columnIndex]) === text);
    return row ? row[columnIndex] : typedText(text, fieldType);
}
