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
import {uniqueColumnLabels} from '@/utils/columnEditability';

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
    // Repeated names are numbered in result order, so a moved column keeps its label.
    const displayLabels = useMemo(() => {
        if (!order) return undefined;
        const labels = uniqueColumnLabels(columns);
        return order.map((colIndex) => labels[colIndex]);
    }, [order, columns]);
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

    // The grid remounts with a new order, so its scroll position is read when
    // the order changes and handed to the new grid. The caller's own offset is
    // not enough: the order lives in a store, so a reorder can re-render this
    // grid without re-rendering the caller that holds the offset, and a
    // detached results window holds none.
    const scroll = useRef({top: 0, left: 0});
    const [carried, setCarried] = useState<{top: number; left: number}>();
    const {onScrollTopChange, onScrollLeftChange} = rest;
    const handleScrollTopChange = useCallback(
        (top: number) => {
            scroll.current.top = top;
            onScrollTopChange?.(top);
        },
        [onScrollTopChange],
    );
    const handleScrollLeftChange = useCallback(
        (left: number) => {
            scroll.current.left = left;
            onScrollLeftChange?.(left);
        },
        [onScrollLeftChange],
    );
    const changeOrder = useCallback(
        (next: ColumnOrder) => {
            setCarried({...scroll.current});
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
    // starts the grid afresh, at the scroll position it had.
    return (
        <DataGrid
            key={order ? order.join(',') : 'result-order'}
            {...rest}
            initialScrollTop={carried?.top ?? rest.initialScrollTop}
            onScrollTopChange={handleScrollTopChange}
            initialScrollLeft={carried?.left ?? rest.initialScrollLeft}
            onScrollLeftChange={handleScrollLeftChange}
            columns={view ? view.columns : columns}
            data={view ? view.data : data}
            columnLabels={displayLabels}
            hiddenColumns={displayHidden}
            onHiddenColumnsChange={onHiddenColumnsChange ? handleHiddenChange : undefined}
            onMoveColumn={onColumnOrderChange ? handleMoveColumn : undefined}
            onMoveColumnTo={onColumnOrderChange ? handleMoveColumnTo : undefined}
            onResetColumnOrder={onColumnOrderChange && order ? handleResetColumnOrder : undefined}
        />
    );
}
