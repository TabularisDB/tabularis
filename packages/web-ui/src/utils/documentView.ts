/** Helpers for the document view: one result row rendered as a nested document. */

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

/** A string cut to `max` characters, with whether it was cut. */
export function previewString(
    value: string,
    max: number = DOCUMENT_STRING_PREVIEW,
): {text: string; truncated: boolean} {
    return value.length <= max
        ? {text: value, truncated: false}
        : {text: `${value.slice(0, max)}…`, truncated: true};
}
