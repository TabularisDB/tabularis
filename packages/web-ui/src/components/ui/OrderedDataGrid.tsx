import {useCallback, useMemo, type ComponentProps} from 'react';
import {DataGrid} from './DataGrid';
import {
    applyColumnOrder,
    isIdentityColumnOrder,
    toDisplayIndices,
    toSourceIndices,
    type ColumnOrder,
} from '@/utils/columnOrder';

type DataGridProps = ComponentProps<typeof DataGrid>;

export type OrderedDataGridProps = DataGridProps & {
    /**
     * The order to show the columns in (#1709), every result column by index.
     * The result order, or none, shows the grid untouched.
     */
    columnOrder?: ColumnOrder;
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

    // Selection, focus and widths are kept by screen position, so a new order
    // starts the grid afresh. Callers already hand the scroll position back in
    // (initialScrollTop), as they do when the grid remounts on a tab switch.
    return (
        <DataGrid
            key={order ? order.join(',') : 'result-order'}
            {...rest}
            columns={view ? view.columns : columns}
            data={view ? view.data : data}
            hiddenColumns={displayHidden}
            onHiddenColumnsChange={onHiddenColumnsChange ? handleHiddenChange : undefined}
        />
    );
}
