import React from 'react';
import {
    FROZEN_FIELD_BOUNDARY_CLASS,
    TRANSPOSED_FIELD_LABEL_CLASS,
    TRANSPOSED_FROZEN_FIELD_LABEL_CLASS,
    TRANSPOSED_RECORD_WIDTH,
} from '@/utils/dataGrid';
import {getFindMatchState} from '@/utils/gridFind';
import type {EditSelection} from '@/utils/bulkCellEdit';
import {DataGridCell} from './DataGridCell';
import type {RowCtx} from './DataGridRow';
import {getFormatRowClass, getFormatTextClass, type RowFormat} from '@/utils/conditionalFormatting';

/**
 * Per-record state for the record columns currently in the horizontal
 * virtual window. Computed once in DataGrid and shared by every field row.
 */
export interface TransposedRecord {
    rowIndex: number;
    rowOriginal: unknown[];
    isSelected: boolean;
    isInsertion: boolean;
    isPendingDelete: boolean;
    pkVal: string | null;
    /** Conditional formatting of the record (#991), null or absent when no rule matches. */
    format?: RowFormat | null;
}

// The whole-record tint, matching the row tint of the normal layout.
function getTransposedRecordClass(record: TransposedRecord): string {
    if (record.isSelected) return 'bg-accent-primary/10';
    if (record.isInsertion) return 'bg-semantic-new/8';
    if (record.isPendingDelete) return 'bg-semantic-deleted/10 opacity-60';
    return getFormatRowClass(record.format) ?? '';
}

export interface MemoTransposedRowProps {
    ctx: RowCtx;
    /** The result column this visual row shows. */
    colIndex: number;
    /** Header content for the field label (name, sort state, type tooltip). */
    label: React.ReactNode;
    isFieldSelected: boolean;
    fieldLabelWidth: number;
    onLabelContextMenu: (e: React.MouseEvent, colIndex: number) => void;
    /** Drag and drop of the field label to reorder fields (#1709); stable. */
    labelDrag?: TransposedLabelDrag;
    /** Highlight while this label is dragged or dragged over. */
    labelDragClass?: string;
    records: TransposedRecord[];
    paddingLeft: number;
    paddingRight: number;
    /** Row index of the editing/focused/expanded cell when it is in this field. */
    editingRowIndex: number | null;
    editingValue: unknown;
    /** The cells the editor applies its value to, when it edits a selection (#1692). */
    bulkSelection?: EditSelection;
    focusedRowIndex: number | null;
    expandedRowIndex: number | null;
    expandedKind: 'json' | 'text' | null;
    /** Sticky `top` offset while this field row is frozen, otherwise null. */
    frozenTop: number | null;
    isFrozenBoundary: boolean;
    /** Whether this field row gets the zebra-stripe background. */
    isZebra: boolean;
    /** Find in results (#1298): matched column indices by row index. */
    findMatchesByRow: ReadonlyMap<number, ReadonlySet<number>>;
    /** Row index of the current find match when it is in this field. */
    currentFindRowIndex: number | null;
}

/**
 * One field of the result rendered as a visual row (#561): a sticky field
 * label followed by that field's value in each visible record.
 */
export interface TransposedLabelDrag {
    onMouseDown: (e: React.MouseEvent, colIndex: number) => void;
    onDragStart: (e: React.DragEvent, colIndex: number) => void;
    onDragOver: (e: React.DragEvent, colIndex: number) => void;
    onDrop: (e: React.DragEvent, colIndex: number) => void;
    onDragEnd: () => void;
}

export const MemoTransposedRow = React.memo(function MemoTransposedRow({
    ctx,
    colIndex,
    label,
    isFieldSelected,
    fieldLabelWidth,
    onLabelContextMenu,
    labelDrag,
    labelDragClass,
    records,
    paddingLeft,
    paddingRight,
    editingRowIndex,
    editingValue,
    bulkSelection,
    focusedRowIndex,
    expandedRowIndex,
    expandedKind,
    frozenTop,
    isFrozenBoundary,
    isZebra,
    findMatchesByRow,
    currentFindRowIndex,
}: MemoTransposedRowProps) {
    const paddingClass =
        frozenTop !== null
            ? `sticky z-[5] bg-elevated ${isFrozenBoundary ? `after:absolute after:inset-0 after:pointer-events-none ${FROZEN_FIELD_BOUNDARY_CLASS}` : ''}`
            : undefined;
    return (
        <tr
            data-field-index={colIndex}
            style={{height: ctx.rowHeight}}
            className={isZebra ? 'bg-surface-secondary/40' : undefined}
        >
            <th
                scope="row"
                data-col-index={colIndex}
                onContextMenu={(e) => onLabelContextMenu(e, colIndex)}
                draggable={labelDrag ? true : undefined}
                onMouseDown={labelDrag && ((e) => labelDrag.onMouseDown(e, colIndex))}
                onDragStart={labelDrag && ((e) => labelDrag.onDragStart(e, colIndex))}
                onDragOver={labelDrag && ((e) => labelDrag.onDragOver(e, colIndex))}
                onDrop={labelDrag && ((e) => labelDrag.onDrop(e, colIndex))}
                onDragEnd={labelDrag?.onDragEnd}
                style={{
                    width: fieldLabelWidth,
                    top: frozenTop ?? undefined,
                }}
                className={`${
                    frozenTop !== null
                        ? TRANSPOSED_FROZEN_FIELD_LABEL_CLASS
                        : TRANSPOSED_FIELD_LABEL_CLASS
                } ${isFrozenBoundary ? FROZEN_FIELD_BOUNDARY_CLASS : ''} px-4 ${ctx.cellDensityClass} text-xs font-semibold tracking-wider border-b border-r border-default whitespace-nowrap max-w-0 ${frozenTop === null ? 'hover:z-[6] focus-within:z-[6]' : ''} ${labelDragClass ?? ''} ${
                    isFieldSelected
                        ? 'text-primary bg-accent-primary/20'
                        : isZebra
                          ? 'text-secondary bg-surface-secondary/40'
                          : 'text-secondary'
                }`}
            >
                {label}
            </th>
            <td
                aria-hidden
                className={paddingClass}
                style={{
                    width: paddingLeft,
                    padding: 0,
                    border: 'none',
                    top: frozenTop ?? undefined,
                }}
            />
            {records.map((record) => (
                <DataGridCell
                    key={record.rowIndex}
                    ctx={ctx}
                    rowIndex={record.rowIndex}
                    colIndex={colIndex}
                    rowOriginal={record.rowOriginal}
                    isSelected={record.isSelected}
                    isInsertion={record.isInsertion}
                    isPendingDelete={record.isPendingDelete}
                    pkVal={record.pkVal}
                    isEditing={editingRowIndex === record.rowIndex}
                    editingValue={editingValue}
                    bulkSelection={bulkSelection}
                    isFocused={focusedRowIndex === record.rowIndex}
                    expandedKind={expandedRowIndex === record.rowIndex ? expandedKind : null}
                    frozenLeft={null}
                    frozenTop={frozenTop}
                    isFrozenBoundary={isFrozenBoundary}
                    findMatch={getFindMatchState(
                        colIndex,
                        findMatchesByRow.get(record.rowIndex) ?? null,
                        currentFindRowIndex === record.rowIndex ? colIndex : null,
                    )}
                    isZebra={isZebra}
                    formatTextClass={getFormatTextClass(record.format, colIndex)}
                    widthClassName=""
                    className={getTransposedRecordClass(record)}
                    style={{width: TRANSPOSED_RECORD_WIDTH, maxWidth: TRANSPOSED_RECORD_WIDTH}}
                />
            ))}
            <td
                aria-hidden
                className={paddingClass}
                style={{
                    width: paddingRight,
                    padding: 0,
                    border: 'none',
                    top: frozenTop ?? undefined,
                }}
            />
        </tr>
    );
});
