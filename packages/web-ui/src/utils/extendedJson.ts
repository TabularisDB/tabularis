/**
 * MongoDB Extended JSON v2 (relaxed) scalars, as document drivers send the
 * BSON types JSON cannot express: `{"$oid": "..."}`, `{"$date": "..."}`,
 * `{"$uuid": "..."}`, and so on.
 */

export type ExtendedScalarKind =
    | 'objectId'
    | 'uuid'
    | 'date'
    | 'binary'
    | 'decimal'
    | 'long'
    | 'double'
    | 'timestamp'
    | 'regex'
    | 'minKey'
    | 'maxKey';

export interface ExtendedScalar {
    kind: ExtendedScalarKind;
    /** The value as text: the hex id, the UUID, the ISO date, and so on. */
    text: string;
}

type PlainObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is PlainObject {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
    return typeof value === 'string';
}

/** A date can arrive as `{"$date": {"$numberLong": "ms"}}` outside the ISO range. */
function dateText(value: unknown): string | null {
    if (isString(value)) return value;
    if (isPlainObject(value) && isString(value.$numberLong)) {
        const date = new Date(Number(value.$numberLong));
        return Number.isNaN(date.getTime()) ? value.$numberLong : date.toISOString();
    }
    return null;
}

/**
 * The scalar an Extended JSON wrapper stands for, or null for anything else
 * (plain values, ordinary objects, wrappers this does not know).
 */
export function asExtendedScalar(value: unknown): ExtendedScalar | null {
    if (!isPlainObject(value)) return null;
    const keys = Object.keys(value);
    if (keys.length !== 1) return null;
    const [key] = keys;
    const inner = value[key];

    switch (key) {
        case '$oid':
            return isString(inner) ? {kind: 'objectId', text: inner} : null;
        case '$uuid':
            return isString(inner) ? {kind: 'uuid', text: inner} : null;
        case '$date': {
            const text = dateText(inner);
            return text === null ? null : {kind: 'date', text};
        }
        case '$binary':
            if (isPlainObject(inner) && isString(inner.base64) && isString(inner.subType)) {
                return {
                    kind: 'binary',
                    text: `BinData(${parseInt(inner.subType, 16)}, '${inner.base64}')`,
                };
            }
            return null;
        case '$numberDecimal':
            return isString(inner) ? {kind: 'decimal', text: inner} : null;
        case '$numberLong':
            return isString(inner) ? {kind: 'long', text: inner} : null;
        case '$numberDouble':
            return isString(inner) ? {kind: 'double', text: inner} : null;
        case '$timestamp':
            if (
                isPlainObject(inner) &&
                typeof inner.t === 'number' &&
                typeof inner.i === 'number'
            ) {
                return {kind: 'timestamp', text: `Timestamp(${inner.t}, ${inner.i})`};
            }
            return null;
        case '$regularExpression':
            if (isPlainObject(inner) && isString(inner.pattern) && isString(inner.options)) {
                return {kind: 'regex', text: `/${inner.pattern}/${inner.options}`};
            }
            return null;
        case '$minKey':
            return {kind: 'minKey', text: 'MinKey'};
        case '$maxKey':
            return {kind: 'maxKey', text: 'MaxKey'};
        default:
            return null;
    }
}

/** Shell-notation text for a scalar: `ObjectId('...')`, `UUID('...')`, the bare ISO date, and so on. */
export function formatExtendedScalar(scalar: ExtendedScalar): string {
    switch (scalar.kind) {
        case 'objectId':
            return `ObjectId('${scalar.text}')`;
        case 'uuid':
            return `UUID('${scalar.text}')`;
        case 'decimal':
            return `Decimal128('${scalar.text}')`;
        default:
            return scalar.text;
    }
}

function flattenScalar(scalar: ExtendedScalar): string | number {
    if (scalar.kind === 'double') return Number(scalar.text);
    if (scalar.kind === 'long') {
        // Past 2^53 a number would round, so the digits stay as text.
        const number = Number(scalar.text);
        return Number.isSafeInteger(number) ? number : scalar.text;
    }
    return scalar.text;
}

/** Flattened rows, objects and arrays, with the value each one was made from. */
const flattenedFrom = new WeakMap<object, unknown>();

/**
 * The same value with every Extended JSON wrapper replaced by plain text (the
 * id, the UUID, the ISO date). The data grid shows and edits plain text, so it
 * gets this form; the document view keeps the wrappers to show the types.
 * {@link storedValue} gives the original back.
 */
export function flattenExtendedJson(value: unknown): unknown {
    const scalar = asExtendedScalar(value);
    if (scalar) return flattenScalar(scalar);
    if (Array.isArray(value)) {
        const flat = value.map(flattenExtendedJson);
        flattenedFrom.set(flat, value);
        return flat;
    }
    if (isPlainObject(value)) {
        return flattenFields(value);
    }
    return value;
}

/** `flattenExtendedJson` over the values of a record of fields. */
export function flattenFields(fields: Record<string, unknown>): Record<string, unknown> {
    const flat = Object.fromEntries(
        Object.entries(fields).map(([key, inner]) => [key, flattenExtendedJson(inner)]),
    );
    flattenedFrom.set(flat, fields);
    return flat;
}

/** `flattenExtendedJson` over every cell of a result. */
export function flattenExtendedRows(rows: readonly (readonly unknown[])[]): unknown[][] {
    return rows.map((row) => {
        const flat = row.map(flattenExtendedJson);
        flattenedFrom.set(flat, row);
        return flat;
    });
}

/**
 * The value as the driver sent it, BSON types included, for a row, a record of fields, an object
 * or an array made by {@link flattenExtendedJson}. Anything else, plain text included, comes back
 * as it is: text does not know its type, so the type of a single cell comes from its stored row,
 * and the type of a pending edit from its stored record.
 */
export function storedValue<T>(value: T): T {
    if (typeof value !== 'object' || value === null) return value;
    return flattenedFrom.has(value) ? (flattenedFrom.get(value) as T) : value;
}

/** `storedValue` over the values of a record of fields. */
export function storedFields(fields: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(
        Object.entries(fields).map(([key, inner]) => [key, storedValue(inner)]),
    );
}
