import {useCallback, useMemo, useRef, useState, type ComponentProps} from 'react';
import {DataGrid} from './DataGrid';
import {
    applyColumnOrder,
    identityColumnOrder,
    isIdentityColumnOrder,
    moveVisibleColumn,
    moveVisibleColumnBy,
    toDisplayIndices,
    toSourceIndices,
    type ColumnOrder,
} from '@/utils/columnOrder';
import {NO_HIDDEN_COLUMNS} from '@/utils/hiddenColumns';

type DataGridProps = ComponentProps<typeof DataGrid>;

export type OrderedDataGridProps = DataGridProps & {
    /**
     * The order to show the columns in (#1709), every result column by index.
     * The result order, or none, shows the grid untouched.
     */
    columnOrder?: ColumnOrder;
    /** Changes the order. The header menu offers moving columns only with it. */
    onColumnOrderChange?: (order: ColumnOrder) => void;
};

/**
 * The data grid with its columns in `columnOrder`. The grid talks to its
 * parent by column name, so reordering only has to happen on the way in: the
 * grid gets the columns and every row's cells already in order, and the hidden
 * columns, which it names by index, are translated both ways. Inside the grid
 * the order simply is the order, so selection, copy, paste, the frozen first
 * column and the transposed layout all follow it.
 */
export function OrderedDataGrid({
    columnOrder,
    onColumnOrderChange,
    columns,
    data,
    hiddenColumns,
    onHiddenColumnsChange,
    ...rest
}: OrderedDataGridProps) {
    const order =
        columnOrder && columnOrder.length === columns.length && !isIdentityColumnOrder(columnOrder)
            ? columnOrder
            : null;

    const view = useMemo(
        () => (order ? applyColumnOrder(columns, data, order) : null),
        [order, columns, data],
    );
    const displayHidden = useMemo(
        () => (order && hiddenColumns ? toDisplayIndices(hiddenColumns, order) : hiddenColumns),
        [order, hiddenColumns],
    );
    const handleHiddenChange = useCallback(
        (next: ReadonlySet<number>) => {
            onHiddenColumnsChange?.(order ? toSourceIndices(next, order) : next);
        },
        [order, onHiddenColumnsChange],
    );

    // The grid remounts with a new order, so its horizontal scroll position is
    // read when the order changes and handed to the new grid.
    const scrollLeft = useRef(0);
    const [carriedLeft, setCarriedLeft] = useState<number>();
    const {onScrollLeftChange} = rest;
    const handleScrollLeftChange = useCallback(
        (left: number) => {
            scrollLeft.current = left;
            onScrollLeftChange?.(left);
        },
        [onScrollLeftChange],
    );
    const changeOrder = useCallback(
        (next: ColumnOrder) => {
            setCarriedLeft(scrollLeft.current);
            onColumnOrderChange?.(next);
        },
        [onColumnOrderChange],
    );

    // The grid names columns by screen position; the order is kept by result column.
    const handleMoveColumn = useCallback(
        (position: number, delta: -1 | 1) => {
            const current = order ?? identityColumnOrder(columns.length);
            const colIndex = current[position];
            if (colIndex === undefined) return;
            changeOrder(
                moveVisibleColumnBy(current, hiddenColumns ?? NO_HIDDEN_COLUMNS, colIndex, delta),
            );
        },
        [order, columns.length, hiddenColumns, changeOrder],
    );
    const handleMoveColumnTo = useCallback(
        (position: number, target: number) => {
            const current = order ?? identityColumnOrder(columns.length);
            const colIndex = current[position];
            if (colIndex === undefined) return;
            const next = moveVisibleColumn(
                current,
                hiddenColumns ?? NO_HIDDEN_COLUMNS,
                colIndex,
                target,
            );
            if (next !== current) changeOrder(next);
        },
        [order, columns.length, hiddenColumns, changeOrder],
    );
    const handleResetColumnOrder = useCallback(() => {
        changeOrder(identityColumnOrder(columns.length));
    }, [columns.length, changeOrder]);

    // Selection, focus and widths are kept by screen position, so a new order
    // starts the grid afresh. Callers already hand the vertical scroll position
    // back in (initialScrollTop), as they do when the grid remounts on a tab
    // switch; the horizontal one is carried over here, for this remount only.
    return (
        <DataGrid
            key={order ? order.join(',') : 'result-order'}
            {...rest}
            initialScrollLeft={carriedLeft ?? rest.initialScrollLeft}
            onScrollLeftChange={handleScrollLeftChange}
            columns={view ? view.columns : columns}
            data={view ? view.data : data}
            hiddenColumns={displayHidden}
            onHiddenColumnsChange={onHiddenColumnsChange ? handleHiddenChange : undefined}
            onMoveColumn={onColumnOrderChange ? handleMoveColumn : undefined}
            onMoveColumnTo={onColumnOrderChange ? handleMoveColumnTo : undefined}
            onResetColumnOrder={onColumnOrderChange && order ? handleResetColumnOrder : undefined}
        />
    );
}
