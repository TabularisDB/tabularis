/**
 * The order of the columns of the current result in the data grid (#1709).
 *
 * Like hidden columns, the order is a view over the result: the row data keeps
 * its own column order, so editing, primary key lookups and pending changes
 * keep using result-column indices. An order lists every result column by
 * index, in the order the grid shows them. The result order is the default.
 */
import {getColumnSetKey} from './hiddenColumns';

/** Every result column by index, in screen order. */
export type ColumnOrder = readonly number[];

/** An order tied to the column list it was made for. */
export interface ColumnOrderState {
    /** The column list (names, in order) the order was made for. */
    columnSetKey: string;
    order: ColumnOrder;
}

/** The result order of `columnCount` columns. */
export function identityColumnOrder(columnCount: number): number[] {
    return Array.from({length: columnCount}, (_, index) => index);
}

/** Whether `order` is the result order. */
export function isIdentityColumnOrder(order: ColumnOrder): boolean {
    return order.every((colIndex, position) => colIndex === position);
}

/** Whether `order` lists each of `columnCount` columns exactly once. */
function isOrderOf(order: ColumnOrder, columnCount: number): boolean {
    if (order.length !== columnCount) return false;
    const seen = new Set<number>();
    for (const colIndex of order) {
        if (!Number.isInteger(colIndex) || colIndex < 0 || colIndex >= columnCount) return false;
        seen.add(colIndex);
    }
    return seen.size === columnCount;
}

/** Stores `order` for `columns`; nothing for the result order. */
export function toColumnOrderState(
    columns: readonly string[],
    order: ColumnOrder,
): ColumnOrderState | null {
    if (isIdentityColumnOrder(order)) return null;
    return {columnSetKey: getColumnSetKey(columns), order: [...order]};
}

/**
 * The order that applies to `columns`. A state made for another column list,
 * or one that is not an order of these columns, gives the result order, so
 * re-running or paging the same query keeps the order while a result with
 * different columns shows them as they come.
 */
export function resolveColumnOrder(
    state: ColumnOrderState | null | undefined,
    columns: readonly string[],
): ColumnOrder {
    if (!state || state.columnSetKey !== getColumnSetKey(columns)) {
        return identityColumnOrder(columns.length);
    }
    if (!isOrderOf(state.order, columns.length)) return identityColumnOrder(columns.length);
    return state.order;
}

/** The columns shown, in screen order: `order` without the hidden columns. */
export function getDisplayColumnIndices(order: ColumnOrder, hidden: ReadonlySet<number>): number[] {
    return order.filter((colIndex) => !hidden.has(colIndex));
}

/**
 * `order` with `colIndex` moved so it sits at `position` among the visible
 * columns (0 is the first one on screen). Hidden columns do not count and
 * keep their place relative to their neighbours. A position past either end
 * moves the column to that end. The same order when nothing moves: the column
 * is hidden or unknown, is the only visible one, or already sits there.
 */
export function moveVisibleColumn(
    order: ColumnOrder,
    hidden: ReadonlySet<number>,
    colIndex: number,
    position: number,
): ColumnOrder {
    if (hidden.has(colIndex) || !order.includes(colIndex)) return order;
    const visible = getDisplayColumnIndices(order, hidden);
    if (visible.length < 2) return order;

    const target = Math.min(Math.max(position, 0), visible.length - 1);
    if (visible[target] === colIndex) return order;

    const others = visible.filter((index) => index !== colIndex);
    const without = order.filter((index) => index !== colIndex);
    const insertAt =
        target >= others.length
            ? without.indexOf(others[others.length - 1]) + 1
            : without.indexOf(others[target]);
    return [...without.slice(0, insertAt), colIndex, ...without.slice(insertAt)];
}

/** `moveVisibleColumn` by `delta` places on screen: -1 is one place left. */
export function moveVisibleColumnBy(
    order: ColumnOrder,
    hidden: ReadonlySet<number>,
    colIndex: number,
    delta: number,
): ColumnOrder {
    const position = getDisplayColumnIndices(order, hidden).indexOf(colIndex);
    if (position < 0) return order;
    return moveVisibleColumn(order, hidden, colIndex, position + delta);
}

/**
 * The columns and rows as the grid shows them: the same data with every row's
 * cells in `order`. The inputs themselves when `order` is the result order or
 * does not fit the columns, so an untouched grid pays nothing.
 */
export function applyColumnOrder(
    columns: string[],
    data: unknown[][],
    order: ColumnOrder,
): {columns: string[]; data: unknown[][]} {
    if (order.length !== columns.length || isIdentityColumnOrder(order)) return {columns, data};
    return {
        columns: order.map((colIndex) => columns[colIndex]),
        data: data.map((row) => order.map((colIndex) => row[colIndex])),
    };
}

/** Hidden columns given as result-column indices, as screen positions under `order`. */
export function toDisplayIndices(
    hidden: ReadonlySet<number>,
    order: ColumnOrder,
): ReadonlySet<number> {
    if (hidden.size === 0) return hidden;
    const shown = new Set<number>();
    order.forEach((colIndex, position) => {
        if (hidden.has(colIndex)) shown.add(position);
    });
    return shown;
}

/** Hidden columns given as screen positions under `order`, as result-column indices. */
export function toSourceIndices(
    displayHidden: ReadonlySet<number>,
    order: ColumnOrder,
): ReadonlySet<number> {
    if (displayHidden.size === 0) return displayHidden;
    const source = new Set<number>();
    for (const position of displayHidden) {
        if (position >= 0 && position < order.length) source.add(order[position]);
    }
    return source;
}
