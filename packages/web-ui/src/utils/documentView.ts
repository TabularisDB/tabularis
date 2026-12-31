/** Helpers for the document view: one result row rendered as a nested document. */

import {buildPkMap, serializePkKey} from './dataGrid';

export type DocumentValueKind = 'string' | 'number' | 'boolean' | 'null' | 'object' | 'array';

/** Longest value shown inline before it is cut with an ellipsis. */
export const DOCUMENT_STRING_PREVIEW = 160;

/** Documents rendered before the view asks the user to show more. */
export const DOCUMENT_RENDER_LIMIT = 200;

/** Fields or items rendered in an open object or array before it asks to show more. */
export const NESTED_RENDER_LIMIT = 100;

/** Whether the driver stores documents rather than rows (registry `paradigms`, primary first). */
export function isDocumentParadigm(paradigms: readonly string[] | undefined): boolean {
    return paradigms?.[0] === 'document';
}

export function documentValueKind(value: unknown): DocumentValueKind {
    if (value === null || value === undefined) return 'null';
    if (Array.isArray(value)) return 'array';
    switch (typeof value) {
        case 'string':
            return 'string';
        case 'number':
        case 'bigint':
            return 'number';
        case 'boolean':
            return 'boolean';
        default:
            return 'object';
    }
}

/** True for values that expand into child fields. */
export function isNestedValue(value: unknown): value is Record<string, unknown> | unknown[] {
    const kind = documentValueKind(value);
    return kind === 'object' || kind === 'array';
}

/** The `[name, value]` pairs of a document or array; array entries are named by index. */
export function nestedEntries(value: Record<string, unknown> | unknown[]): [string, unknown][] {
    return Array.isArray(value)
        ? value.map((item, index): [string, unknown] => [String(index), item])
        : Object.entries(value);
}

/** The fields of one result row, in column order. */
export function rowToDocument(
    columns: readonly string[],
    row: readonly unknown[],
): [string, unknown][] {
    return columns.map((column, index): [string, unknown] => [column, row[index]]);
}

/**
 * A key for each row that follows its document when others come or go. Without key columns, or
 * with one missing from the result, a row is known only by its position.
 */
export function documentKeys(
    columns: readonly string[],
    rows: readonly (readonly unknown[])[],
    keyColumns: readonly string[] | null | undefined,
): string[] {
    const names = [...(keyColumns ?? [])];
    const indexes = names.map((name) => columns.indexOf(name));
    if (names.length === 0 || indexes.includes(-1)) return rows.map((_, index) => String(index));
    const seen = new Map<string, number>();
    return rows.map((row) => {
        const key = serializePkKey(buildPkMap(names, [...row], indexes));
        const count = seen.get(key) ?? 0;
        seen.set(key, count + 1);
        return count === 0 ? key : `${key}#${count}`;
    });
}

/** A string cut to `max` characters, with whether it was cut. */
export function previewString(
    value: string,
    max: number = DOCUMENT_STRING_PREVIEW,
): {text: string; truncated: boolean} {
    return value.length <= max
        ? {text: value, truncated: false}
        : {text: `${value.slice(0, max)}…`, truncated: true};
}
