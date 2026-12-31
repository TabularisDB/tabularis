import React from 'react';
import {isZebraStripedRow, type MergedRow} from '@/utils/dataGrid';
import type {EditSelection} from '@/utils/bulkCellEdit';
import {getFindMatchState} from '@/utils/gridFind';
import {DataGridCell, DataGridExpansionRow} from './DataGridCell';
import type {ForeignKey} from '@/types/editor';
import type {JoinEditGridBinding} from '@/utils/columnEditability';
import {
    getFormatGutterClass,
    getFormatRowClass,
    getFormatTextClass,
    type RowFormat,
} from '@/utils/conditionalFormatting';

/**
 * Why the inline editor opened. A double click selects the value, so typing
 * over it replaces it; Enter and F2 keep the caret where the browser puts it,
 * and a typed value keeps the caret behind the text.
 */
export type EditorOpenReason = 'doubleClick' | 'keyboard' | 'typed';

/**
 * Stable, per-grid dependencies shared by every row. Bundled into a single
 * object that is memoized in DataGrid so React.memo's default shallow compare
 * on MemoRow only sees a new `ctx` reference when one of these actually changes.
 */
export interface RowCtx {
    booleanTypeMap?: Map<string, string>;
    changeBooleanCell?: (rowIndex: number, colIndex: number, value: unknown) => void;
    tableName?: string | null;
    /** See `DataGridProps.joinEdit`. */
    joinEdit?: JoinEditGridBinding;
    generatedColumns?: Set<string> | null;
    columns: string[];
    autoIncrementColumns?: string[];
    defaultValueColumns?: string[];
    nullableColumns?: string[];
    pkColumns?: string[] | null;
    pendingChanges?: Record<string, {pkOriginalValue: unknown; changes: Record<string, unknown>}>;
    columnTypeMap: Map<string, string> | null;
    columnLengthMap: Map<string, number | undefined> | null;
    /**
     * Per-column result-coloring class (e.g. "rcell-number"), precomputed once in
     * DataGrid. `null` when colorize-by-type is disabled — in that case cells
     * render plain text with no extra wrapper, matching the original behavior.
     */
    resultColorClassMap: Map<string, string> | null;
    isJsonCellTarget: (colType: string | undefined, value: unknown) => boolean;
    fksByColumn: ReadonlyMap<string, ForeignKey>;
    t: (key: string, opts?: Record<string, unknown>) => string;
    mergedRows: MergedRow[];
    pkIndexMaps: number[];
    parentViewportWidth: number;
    readonly: boolean | undefined;
    /** Optional alternating row background (Settings > Appearance > Data Grid). */
    zebraStripes: boolean;
    /** Row height in px for the row density setting (#339), shared with the virtualizer. */
    rowHeight: number;
    /** Classes of body cells for the row density setting (#339): padding and alignment. */
    cellDensityClass: string;
    /** Label of NULL cells (Settings > General > Data Editor, #1300). */
    nullLabel: string;
    /** Sticky offsets and trailing edge of the visible frozen fields. */
    frozenOffsets: ReadonlyMap<number, number>;
    frozenBoundaryColIndex: number | null;
    /** Indices into `columns` of the columns rendered, in order (#1299). */
    visibleColIndices: readonly number[];
    /** Indices into `columns` of integer columns shown as date/time (#693). Display only. */
    dateTimeColIndices: ReadonlySet<number>;
    updateSelection: (s: Set<number>) => void;
    /** Sensitive-column masking (#485): columns rendered masked until revealed. */
    maskedColIndices: Set<number>;
    /** Columns revealed wholesale via the header eye toggle. */
    revealedColIndices: Set<number>;
    /** Individually revealed cells, keyed `${rowIndex}:${colIndex}`. */
    revealedCells: Set<string>;
    toggleRevealCell: (rowIndex: number, colIndex: number) => void;
    /** Currently selected column indices (DBeaver-style column selection). */
    selectedColIndices: Set<number>;
    /** Clears the column selection (row/column selection are exclusive). */
    clearColSelection: () => void;
    /** Active cell range (Shift+click rectangle), normalized bounds. */
    cellRange: {
        minRow: number;
        maxRow: number;
        minCol: number;
        maxCol: number;
    } | null;
    /** Cell click: focuses the anchor, or Shift+click extends the range. */
    handleCellClick: (rowIndex: number, colIndex: number, e: React.MouseEvent) => void;
    setFocusedCell: React.Dispatch<
        React.SetStateAction<{rowIndex: number; colIndex: number} | null>
    >;
    setExpandedCell: React.Dispatch<
        React.SetStateAction<{
            rowIndex: number;
            colIndex: number;
            kind: 'json' | 'text';
        } | null>
    >;
    setEditingCell: React.Dispatch<
        React.SetStateAction<{
            rowIndex: number;
            colIndex: number;
            value: unknown;
            isRawSql?: boolean;
            /**
             * The cells a value typed into the grid applies to (#1692). When it
             * is set the editor writes the whole selection.
             */
            bulkSelection?: EditSelection;
            /** Why the editor opened; see {@link EditorOpenReason}. */
            openReason?: EditorOpenReason;
        } | null>
    >;
    openInSidebar: (rowIndex: number, focusField?: string) => void;
    handleRowClick: (index: number, e: React.MouseEvent) => void;
    handleCellDoubleClick: (
        rowIndex: number,
        colIndex: number,
        value: unknown,
        directValue?: unknown,
        openReason?: EditorOpenReason,
    ) => void;
    handleContextMenu: (
        e: React.MouseEvent,
        row: unknown[],
        rowIndex: number,
        colIndex: number,
        colName: string,
    ) => void;
    handleEditCommit: () => void;
    commitEditWithValue: (value: unknown) => void;
    handleKeyDown: (e: React.KeyboardEvent) => void;
    onForeignKeyShowPanel?: (fk: ForeignKey, value: unknown) => void;
    onForeignKeyHidePanel?: () => void;
    onForeignKeyNavigate?: (fk: ForeignKey, value: unknown) => void;
    onPendingChange?: (pkVal: unknown, colName: string, value: unknown) => void;
    onPendingInsertionChange?: (tempId: string, colName: string, value: unknown) => void;
    openJsonViewerWindow: (
        value: unknown,
        originalValue: unknown,
        colName: string,
        rowData: unknown[],
        rowIndex: number,
        isInsertion: boolean,
        tempId: string | undefined,
        readOnly: boolean,
    ) => void;
    editInputRef: React.RefObject<HTMLInputElement | null>;
}

export interface MemoRowProps {
    ctx: RowCtx;
    rowIndex: number;
    rowOriginal: unknown[];
    isSelected: boolean;
    isInsertion: boolean;
    isPendingDelete: boolean;
    pkVal: string | null;
    editingColIndex: number | null;
    editingValue: unknown;
    /** The cells the editor applies its value to, when it edits a selection (#1692). */
    bulkSelection?: EditSelection;
    focusedColIndex: number | null;
    expandedColIndex: number | null;
    expandedKind: 'json' | 'text' | null;
    /** Columns of this row matching Find in results (#1298), null without matches. */
    findMatchColIndices: ReadonlySet<number> | null;
    /** Column of the current find match when it is in this row. */
    currentFindColIndex: number | null;
    /** Conditional formatting of this row (#991), null or absent when no rule matches. */
    format?: RowFormat | null;
}

export const MemoRow = React.memo(function MemoRow(rowCtx: MemoRowProps) {
    const {
        ctx,
        rowIndex,
        rowOriginal,
        isSelected,
        isInsertion,
        isPendingDelete,
        pkVal,
        editingColIndex,
        editingValue,
        bulkSelection,
        focusedColIndex,
        expandedColIndex,
        expandedKind,
        findMatchColIndices,
        currentFindColIndex,
        format,
    } = rowCtx;

    const {
        columns,
        readonly: readonlyProp,
        zebraStripes,
        rowHeight,
        cellDensityClass,
        frozenOffsets,
        frozenBoundaryColIndex,
        visibleColIndices,
        setFocusedCell,
        openInSidebar,
        handleRowClick,
        onForeignKeyHidePanel,
        t,
    } = ctx;

    return (
        <>
            <tr
                data-row-index={rowIndex}
                style={{height: rowHeight}}
                className={`transition-colors group ${
                    isSelected
                        ? 'bg-accent-primary/10 border-s-4 border-accent-primary'
                        : isInsertion
                          ? 'bg-semantic-new/8 border-s-4 border-semantic-new'
                          : isPendingDelete
                            ? 'bg-semantic-deleted/10 opacity-60'
                            : format?.row
                              ? getFormatRowClass(format)
                              : isZebraStripedRow(rowIndex, zebraStripes)
                                ? 'bg-surface-secondary/40 hover:bg-surface-secondary/90'
                                : 'hover:bg-surface-secondary/50'
                }`}
            >
                <td
                    title={format ? format.names.join(', ') : undefined}
                    onClick={(e) => {
                        setFocusedCell(null);
                        onForeignKeyHidePanel?.();
                        handleRowClick(rowIndex, e);
                    }}
                    onDoubleClick={() => {
                        if (!readonlyProp) {
                            openInSidebar(rowIndex);
                        }
                    }}
                    className={`px-2 ${cellDensityClass} text-xs text-center border-b border-e border-default sticky start-0 z-10 cursor-pointer select-none w-[50px] min-w-[50px] ${
                        isInsertion
                            ? isSelected
                                ? 'bg-accent-primary/20 text-accent font-bold'
                                : 'bg-semantic-new/15 text-semantic-new font-bold'
                            : isPendingDelete
                              ? 'bg-semantic-deleted/25 text-semantic-deleted line-through'
                              : isSelected
                                ? 'bg-accent-primary/20 text-accent font-bold'
                                : (getFormatGutterClass(format) ??
                                  (isZebraStripedRow(rowIndex, zebraStripes)
                                      ? 'bg-[color-mix(in_srgb,var(--surface-secondary)_40%,var(--bg-base))] text-muted hover:bg-surface-tertiary'
                                      : 'bg-base text-muted hover:bg-surface-secondary'))
                    }`}
                >
                    {isInsertion ? t('dataGrid.newBadge', {defaultValue: 'NEW'}) : rowIndex + 1}
                    {format && (
                        <span className="sr-only">
                            {t('dataGrid.conditionalFormatting.matchedRules', {
                                names: format.names.join(', '),
                            })}
                        </span>
                    )}
                </td>
                {visibleColIndices.map((colIndex) => (
                    <DataGridCell
                        key={columns[colIndex]}
                        ctx={ctx}
                        rowIndex={rowIndex}
                        colIndex={colIndex}
                        rowOriginal={rowOriginal}
                        isSelected={isSelected}
                        isInsertion={isInsertion}
                        isPendingDelete={isPendingDelete}
                        pkVal={pkVal}
                        isEditing={editingColIndex === colIndex}
                        editingValue={editingValue}
                        bulkSelection={bulkSelection}
                        isFocused={focusedColIndex === colIndex}
                        expandedKind={expandedColIndex === colIndex ? expandedKind : null}
                        frozenLeft={frozenOffsets.get(colIndex) ?? null}
                        isFrozenBoundary={colIndex === frozenBoundaryColIndex}
                        findMatch={getFindMatchState(
                            colIndex,
                            findMatchColIndices,
                            currentFindColIndex,
                        )}
                        formatTextClass={getFormatTextClass(format, colIndex)}
                        formatRowTone={format?.row?.tone ?? null}
                    />
                ))}
            </tr>
            {expandedColIndex !== null && expandedKind !== null && (
                <DataGridExpansionRow
                    ctx={ctx}
                    rowIndex={rowIndex}
                    expandedCell={{colIndex: expandedColIndex, kind: expandedKind}}
                    colSpan={visibleColIndices.length + 1}
                />
            )}
        </>
    );
});
