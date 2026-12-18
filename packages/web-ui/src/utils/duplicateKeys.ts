import type {MergedRow} from './dataGrid';
import type {GridCellPosition} from './gridFind';

/**
 * Duplicate key check for the data grid (#1864): groups the loaded rows by
 * the values of one or more columns and reports the combinations that repeat.
 * It reads the rows as loaded and never changes them.
 */

/** Rows sharing one key, by logical row index in the grid's row model. */
export interface DuplicateKeyGroup {
    rows: number[];
}

export interface DuplicateKeyReport {
    /** Repeated keys, in the order of their first row. */
    groups: DuplicateKeyGroup[];
    /** Rows that belong to a repeated key. */
    rowCount: number;
}

/**
 * A value's part of a key, tagged with its type so NULL, empty text, the text
 * "1" and the number 1 stay apart, while every NULL is equal to every other.
 */
function keyPart(value: unknown): unknown[] {
    if (value === null || value === undefined) return [0];
    switch (typeof value) {
        case 'string':
            return [1, value];
        // String() keeps NaN and Infinity, which JSON would turn into null.
        case 'number':
            return [2, String(value)];
        case 'bigint':
            return [3, String(value)];
        case 'boolean':
            return [4, value];
        default:
            try {
                return [5, JSON.stringify(value)];
            } catch {
                return [5, String(value)];
            }
    }
}

/**
 * The key of a row as text. Every part is encoded on its own, so no
 * combination of values can be mistaken for another: ('a,b', 'c') is not
 * ('a', 'b,c').
 */
export function getDuplicateKey(
    rowData: readonly unknown[],
    keyColumns: readonly number[],
): string {
    return JSON.stringify(keyColumns.map((colIndex) => keyPart(rowData[colIndex])));
}

/**
 * Groups the loaded rows by `keyColumns` (indices into the result columns)
 * and returns the keys found more than once. Rows added in the grid and not
 * saved yet are left out: the check covers the loaded result. So are rows
 * that `isSkipped` names, such as rows waiting to be deleted.
 */
export function findDuplicateKeys(
    rows: readonly MergedRow[],
    keyColumns: readonly number[],
    isSkipped?: (row: MergedRow) => boolean,
): DuplicateKeyReport {
    const byKey = new Map<string, number[]>();
    rows.forEach((row, rowIndex) => {
        if (row.type !== 'existing' || isSkipped?.(row)) return;
        const key = getDuplicateKey(row.rowData, keyColumns);
        const group = byKey.get(key);
        if (group) group.push(rowIndex);
        else byKey.set(key, [rowIndex]);
    });
    const groups: DuplicateKeyGroup[] = [];
    let rowCount = 0;
    for (const group of byKey.values()) {
        if (group.length < 2) continue;
        groups.push({rows: group});
        rowCount += group.length;
    }
    return {groups, rowCount};
}

/** The rows of every repeated key, group by group, at the column to show them in. */
export function getDuplicateKeyOccurrences(
    report: DuplicateKeyReport,
    colIndex: number,
): GridCellPosition[] {
    return report.groups.flatMap((group) => group.rows.map((rowIndex) => ({rowIndex, colIndex})));
}
