import React from 'react';
import {booleanEditValue, parseBooleanValue} from '@/utils/boolean';
import {BooleanInput} from './BooleanInput';
import {ExternalLink, Eye, EyeOff} from 'lucide-react';
import {MASKED_PLACEHOLDER} from '@/utils/columnMasking';
import {
    formatCellValue,
    formatEpochDateTime,
    resolveInsertionCellDisplay,
    resolveExistingCellDisplay,
    getCellStateClass,
    getResultValueType,
    buildPkMap,
    serializePkKey,
    isZebraStripedRow,
    getFrozenCellBackdropClass,
    FROZEN_COLUMN_BOUNDARY_CLASS,
    FROZEN_FIELD_BOUNDARY_CLASS,
    type ColumnDisplayInfo,
} from '@/utils/dataGrid';
import {storedValue} from '@/utils/extendedJson';
import {isGeometricType} from '@/utils/geometry';
import {isEnumType, parseEnumValues, isSetType, parseSetValues} from '@/utils/columnTypes';
import {isBlobFieldValue, hasCellImagePreview, extractCellImagePreviewUrl} from '@/utils/blob';
import {isLongTextCellTarget, truncateCellPreview} from '@/utils/text';
import {getForeignKeyForPreview} from '@/utils/foreignKeys';
import {getDateInputMode} from '@/utils/dateInput';
import type {FormatTone} from '@/utils/conditionalFormatting';
import {renderDefaultCellContent} from '@/utils/dataGridCell';
import {FIND_MATCH_CELL_CLASS, type FindMatchState} from '@/utils/gridFind';
import {resolveResultFontFamily} from '@/utils/settings';
import type {EditSelection} from '@/utils/bulkCellEdit';
import {GeometryInput} from './GeometryInput';
import {DateInput} from './DateInput';
import {JsonCell} from './JsonCell';
import {JsonExpansionEditor} from './JsonExpansionEditor';
import {TextCell} from './TextCell';
import {TextExpansionEditor} from './TextExpansionEditor';
import {EnumSetInput} from './EnumSetInput';
import {ImagePreviewHover} from './ImagePreviewHover';
import type {RowCtx} from './DataGridRow';

export interface DataGridCellProps {
    ctx: RowCtx;
    rowIndex: number;
    colIndex: number;
    rowOriginal: unknown[];
    isSelected: boolean;
    isInsertion: boolean;
    isPendingDelete: boolean;
    pkVal: string | null;
    isEditing: boolean;
    editingValue: unknown;
    /**
     * The editor edits a whole selection instead of this cell alone (#1692):
     * a plain text input that applies its value to every selected cell.
     */
    bulkSelection?: EditSelection;
    isFocused: boolean;
    expandedKind: 'json' | 'text' | null;
    /** Sticky `left` offset while this cell is frozen (#1152), otherwise null. */
    frozenLeft: number | null;
    /** Find in results (#1298): whether this cell is a match, or the current one. */
    findMatch?: FindMatchState;
    /** Sticky `top` offset while this cell's row is frozen (transposed layout, #561). */
    frozenTop?: number | null;
    isFrozenBoundary: boolean;
    /** Zebra backdrop for a frozen cell; defaults to the row's zebra stripe. */
    isZebra?: boolean;
    /** Width constraint applied to the cell when it isn't being edited. */
    widthClassName?: string;
    /** Extra classes, e.g. the record tint in the transposed layout. */
    className?: string;
    /** Text color from a conditional formatting rule (#991), or null. */
    formatTextClass?: string | null;
    /** Tone of the row rule that paints this cell's row (#991), for the frozen backdrop. */
    formatRowTone?: FormatTone | null;
    style?: React.CSSProperties;
}

/**
 * One data cell, addressed by its logical (rowIndex, colIndex) in the result
 * set. Shared by the normal row layout and the transposed layout (#561), so
 * editing, masking, FK preview and pending-change styling behave the same in both.
 */
export function DataGridCell({
    ctx,
    rowIndex,
    colIndex,
    rowOriginal,
    isSelected,
    isInsertion,
    isPendingDelete,
    pkVal,
    isEditing,
    editingValue,
    bulkSelection,
    isFocused,
    expandedKind,
    frozenLeft,
    findMatch,
    frozenTop = null,
    isFrozenBoundary,
    isZebra,
    widthClassName = 'max-w-[300px]',
    className = '',
    formatTextClass = null,
    formatRowTone = null,
    style,
}: DataGridCellProps) {
    const {
        columns,
        autoIncrementColumns,
        defaultValueColumns,
        nullableColumns,
        pkColumns,
        pendingChanges,
        columnTypeMap,
        columnLengthMap,
        resultColorClassMap,
        isJsonCellTarget,
        fksByColumn,
        t,
        mergedRows,
        readonly: readonlyProp,
        nullLabel,
        zebraStripes,
        cellDensityClass,
        maskedColIndices,
        revealedColIndices,
        revealedCells,
        toggleRevealCell,
        selectedColIndices,
        cellRange,
        handleCellClick,
        setExpandedCell,
        setEditingCell,
        openInSidebar,
        handleCellDoubleClick,
        handleContextMenu,
        handleEditCommit,
        commitEditWithValue,
        handleKeyDown,
        onForeignKeyShowPanel,
        onForeignKeyHidePanel,
        onForeignKeyNavigate,
        openJsonViewerWindow,
        editInputRef,
    } = ctx;

    const colName = columns[colIndex];
    const isInRange =
        cellRange !== null &&
        rowIndex >= cellRange.minRow &&
        rowIndex <= cellRange.maxRow &&
        colIndex >= cellRange.minCol &&
        colIndex <= cellRange.maxCol;

    const cellValue = rowOriginal[colIndex];

    const columnInfo: ColumnDisplayInfo = {
        colName,
        autoIncrementColumns,
        defaultValueColumns,
        nullableColumns,
    };

    const resolved = isInsertion
        ? resolveInsertionCellDisplay(cellValue, columnInfo)
        : resolveExistingCellDisplay(cellValue, pkVal, pkColumns, pendingChanges, columnInfo);

    const {
        displayValue,
        hasPendingChange,
        isModified,
        isAutoIncrementPlaceholder,
        isDefaultValuePlaceholder,
    } = resolved;

    const colTypeForCell = columnTypeMap?.get(colName);
    const booleanType = ctx.booleanTypeMap?.get(colName);
    const isBooleanCell =
        booleanType !== undefined || (!colTypeForCell && typeof displayValue === 'boolean');
    const booleanValue = isBooleanCell ? parseBooleanValue(displayValue) : undefined;
    const booleanDisabled = !!(
        readonlyProp ||
        !(ctx.tableName || ctx.joinEdit) ||
        isPendingDelete ||
        (!isInsertion && !pkColumns?.length) ||
        ctx.generatedColumns?.has(colName.toLowerCase()) ||
        ctx.joinEdit?.isCellLocked(rowIndex, colName)
    );
    const rawCellValue = cellValue;
    const isJsonCell = isJsonCellTarget(colTypeForCell, rawCellValue) && !isPendingDelete;
    const isLongTextCell =
        !isJsonCell &&
        !isPendingDelete &&
        isLongTextCellTarget(colTypeForCell, hasPendingChange ? displayValue : rawCellValue);

    const stateClass = getCellStateClass({
        isPendingDelete,
        isSelected,
        isInsertion,
        isAutoIncrementPlaceholder,
        isDefaultValuePlaceholder,
        isModified,
        isJsonCell,
    });

    // A conditional formatting color (#991) yields to the pending-change states,
    // which carry their own meaning, and replaces the colorize-by-type color.
    // Outside those states the only state class is the default text color,
    // which it replaces too.
    const formatClass =
        formatTextClass && !isPendingDelete && !isInsertion && !isModified ? formatTextClass : '';

    let valueColorClass: string | undefined;
    if (
        !formatClass &&
        resultColorClassMap &&
        rawCellValue !== null &&
        rawCellValue !== undefined &&
        !isPendingDelete &&
        !isInsertion &&
        !isModified &&
        !isAutoIncrementPlaceholder &&
        !isDefaultValuePlaceholder
    ) {
        valueColorClass =
            resultColorClassMap.get(colName) ??
            `rcell-${getResultValueType(rawCellValue, colTypeForCell)}`;
    }

    // Frozen fields sit on an opaque backdrop and already anchor the inline editor, so the
    // cell must not switch to `relative` while editing, and its focus mark is
    // an outline because an inset ring would sit under the backdrop.
    const isFrozen = frozenLeft !== null || frozenTop !== null;
    const frozenClass = isFrozen
        ? `sticky ${isEditing ? 'z-[7]' : 'z-[5]'} ${getFrozenCellBackdropClass({
              isSelected,
              isInsertion,
              isPendingDelete,
              isZebra: isZebra ?? isZebraStripedRow(rowIndex, zebraStripes),
              formatTone: formatRowTone,
          })}`
        : '';
    const boundaryClass = isFrozenBoundary
        ? frozenLeft !== null
            ? FROZEN_COLUMN_BOUNDARY_CLASS
            : FROZEN_FIELD_BOUNDARY_CLASS
        : '';
    const editingPositionClass = ctx.frozenOffsets.size > 0 ? 'relative z-[4]' : 'relative';
    const focusClass = !isFocused
        ? ''
        : isFrozen
          ? 'outline outline-2 -outline-offset-2 outline-accent-primary'
          : 'ring-2 ring-inset ring-accent-primary';

    // Sensitive-column masking (#485): the real value stays in `data`
    // (copy/export unaffected); only the render is replaced.
    const isCellRevealed = revealedCells.has(`${rowIndex}:${colIndex}`);
    const isMasked =
        maskedColIndices.has(colIndex) && !revealedColIndices.has(colIndex) && !isCellRevealed;
    // An individually revealed cell in a still-masked column gets an
    // eye-off toggle so it can be re-masked.
    const showCellMaskToggle =
        maskedColIndices.has(colIndex) && !revealedColIndices.has(colIndex) && isCellRevealed;

    const fkForPreview = getForeignKeyForPreview(colName, rawCellValue, fksByColumn, {
        isPendingDelete,
        isInsertion,
    });

    const actionTargetClass =
        'flex shrink-0 items-center justify-center rounded p-0.5 text-muted transition-opacity focus-visible:opacity-100 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus group-data-[compact=true]/grid:min-h-6 group-data-[compact=true]/grid:min-w-6 group-data-[compact=true]/grid:opacity-100';
    const isBlobCell = isBlobFieldValue(
        displayValue,
        colTypeForCell,
        columnLengthMap?.get(colName),
    );
    const cellHasInlineAction =
        (isBlobCell || !!(fkForPreview && onForeignKeyNavigate)) && !hasPendingChange;

    // An integer column shown as date/time (#693) renders the date and keeps
    // the raw integer in the tooltip. Null and non-integer values fall through.
    const dateTimeText = ctx.dateTimeColIndices.has(colIndex)
        ? formatEpochDateTime(displayValue)
        : null;
    // Format once and reuse for both the title tooltip and
    // the rendered content (previously formatted twice).
    const formattedDisplay =
        dateTimeText ??
        formatCellValue(displayValue, nullLabel, colTypeForCell, columnLengthMap?.get(colName));
    const tooltipText = dateTimeText === null ? formattedDisplay : String(displayValue);

    return (
        <td
            data-row-index={rowIndex}
            data-col-index={colIndex}
            data-find-match={findMatch}
            onMouseDown={(e) => {
                // Shift+click extends the cell range — suppress the browser's
                // text selection that a Shift+click would otherwise start.
                if (e.shiftKey) e.preventDefault();
            }}
            onClick={(e) => {
                // Don't handle row click if clicking on a button
                const target = e.target as HTMLElement;
                if (target.closest('button')) {
                    return;
                }
                handleCellClick(rowIndex, colIndex, e);

                if (e.shiftKey) {
                    // Range extension click — don't pivot the FK panel.
                    onForeignKeyHidePanel?.();
                } else if (fkForPreview && onForeignKeyShowPanel) {
                    onForeignKeyShowPanel(fkForPreview, rawCellValue);
                } else {
                    onForeignKeyHidePanel?.();
                }
            }}
            onDoubleClick={(e) =>
                // A nested control invokes its own action, not cell editing.
                !(e.target as HTMLElement).closest('button, input, textarea, select') &&
                // Masked cells must be revealed before they can be edited —
                // the inline editor would otherwise expose the real value.
                !isPendingDelete &&
                !isMasked &&
                handleCellDoubleClick(
                    rowIndex,
                    colIndex,
                    isAutoIncrementPlaceholder || isDefaultValuePlaceholder ? '' : displayValue,
                )
            }
            onContextMenu={(e) => handleContextMenu(e, rowOriginal, rowIndex, colIndex, colName)}
            style={
                isFrozen
                    ? {...style, left: frozenLeft ?? undefined, top: frozenTop ?? undefined}
                    : style
            }
            className={`px-4 ${cellDensityClass} ${cellHasInlineAction ? 'group-data-[compact=true]/grid:py-0' : ''} text-sm border-b border-r border-default last:border-r-0 font-result ${isEditing ? (isFrozen ? '' : editingPositionClass) : `whitespace-nowrap truncate ${widthClassName}`} ${frozenClass} ${boundaryClass} ${fkForPreview ? 'cursor-pointer' : 'cursor-text'} ${formatClass ? '' : stateClass} ${selectedColIndices.has(colIndex) || isInRange ? 'bg-accent-primary/15' : ''} ${focusClass} ${FIND_MATCH_CELL_CLASS} ${formatClass} ${className}`}
            title={
                // The hover tooltip would leak the real value of a masked cell.
                !isEditing && !isMasked ? truncateCellPreview(tooltipText).text : ''
            }
        >
            {isMasked ? (
                <span className="flex items-center gap-1.5 select-none">
                    <span className="text-muted tracking-widest">{MASKED_PLACEHOLDER}</span>
                    <button
                        type="button"
                        title={t('dataGrid.revealCell')}
                        onClick={(e) => {
                            e.stopPropagation();
                            toggleRevealCell(rowIndex, colIndex);
                        }}
                        className="text-muted hover:text-primary transition-colors"
                    >
                        <Eye size={12} />
                    </button>
                </span>
            ) : isEditing ? (
                (() => {
                    if (bulkSelection) {
                        // The value typed into the grid applies to a whole
                        // selection (#1692), so the editor is a plain text
                        // input: the typed text is written as it is.
                        const selectedCells = bulkSelection.rows.length * bulkSelection.cols.length;
                        const scopeColumns = bulkSelection.cols
                            .map((col) => columns[col])
                            .filter((name): name is string => !!name);
                        const isSingleCell = selectedCells === 1 && scopeColumns.length === 1;
                        const editorLabel = isSingleCell
                            ? t('dataGrid.typeEditValue', {column: scopeColumns[0]})
                            : t('dataGrid.typeEditValueSelected', {
                                  count: selectedCells,
                                  columns: scopeColumns.join(', '),
                              });
                        return (
                            <>
                                {/* Invisible placeholder to preserve td width */}
                                <span className="invisible whitespace-nowrap">
                                    {String(displayValue)}
                                </span>
                                <input
                                    autoCorrect="off"
                                    autoCapitalize="off"
                                    autoComplete="off"
                                    spellCheck={false}
                                    data-bulk-edit
                                    aria-label={editorLabel}
                                    ref={(el) => {
                                        (
                                            editInputRef as React.MutableRefObject<HTMLInputElement | null>
                                        ).current = el;
                                    }}
                                    value={String(editingValue ?? '')}
                                    onChange={(e) =>
                                        setEditingCell((prev) =>
                                            prev ? {...prev, value: e.target.value} : null,
                                        )
                                    }
                                    onBlur={handleEditCommit}
                                    onKeyDown={handleKeyDown}
                                    className="absolute left-0 top-0 w-full min-w-[80px] max-w-[300px] bg-base text-primary border border-accent-primary rounded shadow-lg px-2 py-1 font-result text-sm z-50 outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                                />
                            </>
                        );
                    }
                    if (booleanValue !== undefined) {
                        const editingBoolean = parseBooleanValue(editingValue);
                        if (editingBoolean !== undefined) {
                            return (
                                <BooleanInput
                                    name={colName}
                                    value={editingBoolean}
                                    nullLabel={nullLabel}
                                    nullable={nullableColumns?.includes(colName)}
                                    disabled={booleanDisabled}
                                    onBlur={handleEditCommit}
                                    onKeyDown={handleKeyDown}
                                    onChange={(next) =>
                                        commitEditWithValue(
                                            booleanEditValue(next, cellValue, booleanType),
                                        )
                                    }
                                />
                            );
                        }
                    }
                    const colType = columnTypeMap?.get(colName);
                    if (colType && isGeometricType(colType)) {
                        return (
                            <GeometryInput
                                inputRef={editInputRef}
                                value={String(editingValue ?? '')}
                                dataType={colType}
                                onChange={(newValue, isRawSql) =>
                                    setEditingCell((prev) =>
                                        prev
                                            ? {
                                                  ...prev,
                                                  value: newValue,
                                                  isRawSql,
                                              }
                                            : null,
                                    )
                                }
                                onBlur={handleEditCommit}
                                onKeyDown={handleKeyDown}
                                onSqlFunctionsClick={() => {
                                    // Close inline editing
                                    setEditingCell(null);

                                    // Open sidebar with the current row
                                    openInSidebar(rowIndex, colName);
                                }}
                                className="w-full bg-base text-primary border-none outline-none p-0 m-0 font-result"
                            />
                        );
                    }
                    const dateMode = colType ? getDateInputMode(colType) : null;
                    if (dateMode) {
                        return (
                            <DateInput
                                value={String(editingValue ?? '')}
                                mode={dateMode}
                                onChange={(newValue) =>
                                    setEditingCell((prev) =>
                                        prev ? {...prev, value: newValue} : null,
                                    )
                                }
                                onBlur={handleEditCommit}
                                onKeyDown={handleKeyDown}
                                onCommitValue={commitEditWithValue}
                                inputRef={editInputRef}
                            />
                        );
                    }
                    const isEnumCol = colType && isEnumType(colType);
                    const isSetCol = colType && isSetType(colType);
                    if (isEnumCol || isSetCol) {
                        const allowedValues = isSetCol
                            ? parseSetValues(colType!)
                            : parseEnumValues(colType!);
                        const isNullable = columnInfo.nullableColumns?.includes(colName) ?? false;
                        const rawVal = editingValue;
                        const currentValue =
                            rawVal === null || rawVal === undefined ? null : String(rawVal);
                        return (
                            <>
                                <span className="invisible whitespace-nowrap">
                                    {String(displayValue)}
                                </span>
                                <EnumSetInput
                                    variant="grid"
                                    multiple={!!isSetCol}
                                    autoOpen
                                    rootRef={
                                        editInputRef as React.MutableRefObject<HTMLElement | null>
                                    }
                                    value={currentValue}
                                    options={allowedValues}
                                    isNullable={isNullable}
                                    onChange={(newVal) =>
                                        setEditingCell((prev) =>
                                            prev ? {...prev, value: newVal} : null,
                                        )
                                    }
                                    onCommitValue={commitEditWithValue}
                                    onClose={handleEditCommit}
                                    onCancel={() => setEditingCell(null)}
                                />
                            </>
                        );
                    }
                    const textValue = String(editingValue ?? '');
                    // Measure the longest line to size the textarea
                    const lines = textValue.split('\n');
                    const canvas = document.createElement('canvas');
                    const ctx = canvas.getContext('2d');
                    if (ctx) {
                        // Measure with the same font the textarea renders in
                        // (the "Result font" setting), otherwise a proportional
                        // font would be sized with monospace metrics.
                        ctx.font = `14px ${resolveResultFontFamily()}`;
                    }
                    const longestLineWidth = ctx
                        ? Math.max(...lines.map((line) => ctx.measureText(line).width))
                        : 200;
                    // padding (p-2 = 8px * 2) + small buffer
                    const textareaWidth = Math.ceil(longestLineWidth) + 32;

                    return (
                        <>
                            {/* Invisible placeholder to preserve td width */}
                            <span className="invisible whitespace-nowrap">
                                {String(displayValue)}
                            </span>
                            <textarea
                                autoCorrect="off"
                                autoCapitalize="off"
                                autoComplete="off"
                                spellCheck={false}
                                ref={(el) => {
                                    (
                                        editInputRef as React.MutableRefObject<HTMLElement | null>
                                    ).current = el;
                                    if (el) {
                                        const td = el.parentElement;
                                        if (td) {
                                            el.style.width = `${Math.max(td.offsetWidth, textareaWidth)}px`;
                                        }
                                    }
                                }}
                                value={textValue}
                                rows={Math.min(lines.length, 10)}
                                onChange={(e) => {
                                    setEditingCell((prev) =>
                                        prev
                                            ? {
                                                  ...prev,
                                                  value: e.target.value,
                                              }
                                            : null,
                                    );
                                }}
                                onBlur={handleEditCommit}
                                onKeyDown={handleKeyDown}
                                className="absolute left-0 top-0 max-w-[400px] max-h-[120px] bg-base text-primary border border-accent-primary rounded shadow-lg p-2 font-result text-sm resize-none z-50 outline-none"
                            />
                        </>
                    );
                })()
            ) : (
                <>
                    {(() => {
                        if (
                            booleanValue !== undefined &&
                            dateTimeText === null &&
                            !isAutoIncrementPlaceholder &&
                            !isDefaultValuePlaceholder
                        ) {
                            return (
                                <span className={valueColorClass}>
                                    <BooleanInput
                                        name={colName}
                                        value={booleanValue}
                                        nullLabel={nullLabel}
                                        nullable={nullableColumns?.includes(colName)}
                                        disabled={booleanDisabled}
                                        display
                                        onChange={(next) =>
                                            ctx.changeBooleanCell?.(
                                                rowIndex,
                                                colIndex,
                                                booleanEditValue(next, cellValue, booleanType),
                                            )
                                        }
                                    />
                                </span>
                            );
                        }
                        if (isJsonCell) {
                            const isExpanded = expandedKind === 'json';
                            return (
                                <JsonCell
                                    value={displayValue}
                                    displayText={formattedDisplay}
                                    isExpanded={isExpanded}
                                    isPendingDelete={isPendingDelete}
                                    inheritColor={!!formatClass}
                                    onToggleExpand={() =>
                                        setExpandedCell(
                                            isExpanded
                                                ? null
                                                : {
                                                      rowIndex,
                                                      colIndex,
                                                      kind: 'json',
                                                  },
                                        )
                                    }
                                    onOpenViewer={() => {
                                        const mergedRow = mergedRows[rowIndex];
                                        if (!mergedRow) return;
                                        const isInsertion = mergedRow.type === 'insertion';
                                        openJsonViewerWindow(
                                            displayValue,
                                            rawCellValue,
                                            colName,
                                            mergedRow.rowData,
                                            rowIndex,
                                            isInsertion,
                                            mergedRow.tempId,
                                            (readonlyProp ?? false) ||
                                                (ctx.joinEdit?.isCellLocked(rowIndex, colName) ??
                                                    false),
                                        );
                                    }}
                                />
                            );
                        }

                        if (isLongTextCell) {
                            const isExpanded = expandedKind === 'text';
                            return (
                                <TextCell
                                    value={displayValue}
                                    displayText={formattedDisplay}
                                    isExpanded={isExpanded}
                                    isPendingDelete={isPendingDelete}
                                    onToggleExpand={() =>
                                        setExpandedCell(
                                            isExpanded
                                                ? null
                                                : {
                                                      rowIndex,
                                                      colIndex,
                                                      kind: 'text',
                                                  },
                                        )
                                    }
                                />
                            );
                        }

                        if (hasPendingChange) {
                            return formattedDisplay;
                        }

                        if (isBlobCell && !isPendingDelete) {
                            const hasImagePreview = hasCellImagePreview(displayValue);
                            const blobContent = (
                                <span className="inline-flex items-center gap-1 group/blobcell w-full min-w-0">
                                    <span className="truncate flex-1 min-w-0">
                                        {renderDefaultCellContent(
                                            displayValue,
                                            formattedDisplay,
                                            undefined,
                                            !!formatClass,
                                        )}
                                    </span>
                                    <button
                                        type="button"
                                        onClick={() => {
                                            openInSidebar(rowIndex, colName);
                                        }}
                                        className={`${actionTargetClass} ${isFocused || isSelected ? '' : 'opacity-0 group-hover/blobcell:opacity-100'} hover:text-secondary hover:bg-surface-tertiary`}
                                        aria-label={t('blobInput.openSidebar')}
                                        title={t('blobInput.openSidebar')}
                                    >
                                        <ExternalLink size={11} />
                                    </button>
                                </span>
                            );

                            if (hasImagePreview) {
                                return (
                                    <ImagePreviewHover
                                        getSrc={() => extractCellImagePreviewUrl(displayValue)}
                                    >
                                        {blobContent}
                                    </ImagePreviewHover>
                                );
                            }

                            return blobContent;
                        }

                        if (fkForPreview && onForeignKeyNavigate) {
                            return (
                                <span className="inline-flex items-center gap-1 group/fkcell w-full min-w-0">
                                    <span className="truncate flex-1 min-w-0">
                                        {renderDefaultCellContent(
                                            displayValue,
                                            formattedDisplay,
                                            valueColorClass,
                                            !!formatClass,
                                        )}
                                    </span>
                                    <button
                                        type="button"
                                        onClick={(e) => {
                                            e.stopPropagation();
                                            onForeignKeyNavigate(fkForPreview, rawCellValue);
                                        }}
                                        className={`${actionTargetClass} ${isFocused || isSelected ? '' : 'opacity-0 group-hover/fkcell:opacity-100'} hover:text-accent hover:bg-surface-tertiary`}
                                        aria-label={t('dataGrid.openReferenced', {
                                            table: fkForPreview.ref_table,
                                        })}
                                        title={t('dataGrid.openReferenced', {
                                            table: fkForPreview.ref_table,
                                        })}
                                    >
                                        <ExternalLink size={11} />
                                    </button>
                                </span>
                            );
                        }

                        return renderDefaultCellContent(
                            displayValue,
                            formattedDisplay,
                            valueColorClass,
                            !!formatClass,
                        );
                    })()}
                    {showCellMaskToggle && !isEditing && (
                        <button
                            type="button"
                            title={t('dataGrid.maskCell')}
                            onClick={(e) => {
                                e.stopPropagation();
                                toggleRevealCell(rowIndex, colIndex);
                            }}
                            className="ml-1 shrink-0 text-muted hover:text-primary transition-colors"
                        >
                            <EyeOff size={12} />
                        </button>
                    )}
                </>
            )}
        </td>
    );
}

/**
 * The inline JSON/text editor row shown under a row (or under a field, in the
 * transposed layout) while one of its cells is expanded.
 */
export function DataGridExpansionRow({
    ctx,
    rowIndex,
    expandedCell,
    colSpan,
}: {
    ctx: RowCtx;
    rowIndex: number;
    expandedCell: {colIndex: number; kind: 'json' | 'text'};
    colSpan: number;
}) {
    const {
        columns,
        mergedRows,
        pkIndexMaps,
        pkColumns,
        pendingChanges,
        parentViewportWidth,
        readonly: readonlyProp,
        joinEdit,
        setExpandedCell,
        onPendingChange,
        onPendingInsertionChange,
    } = ctx;

    const expColName = columns[expandedCell.colIndex];
    const mergedRow = mergedRows[rowIndex];
    // The JSON editor works on the stored value, so BSON types survive a save. The text editor
    // works on the text the grid shows.
    const source = <T,>(value: T): T => (expandedCell.kind === 'json' ? storedValue(value) : value);
    const pendingExpansionValue = (() => {
        if (!mergedRow) return undefined;
        if (mergedRow.type === 'existing' && pkIndexMaps.length > 0 && pkColumns) {
            const pkMapVal = buildPkMap(pkColumns, mergedRow.rowData, pkIndexMaps);
            const pkKeyStr = serializePkKey(pkMapVal);
            const pendingVal = source(pendingChanges?.[pkKeyStr]?.changes)?.[expColName];
            if (pendingVal !== undefined) return pendingVal;
        }
        return source(mergedRow.rowData)?.[expandedCell.colIndex];
    })();
    // A cell a join result can't write is inspectable, not editable.
    const expansionReadOnly =
        (readonlyProp ?? false) || (joinEdit?.isCellLocked(rowIndex, expColName) ?? false);
    const expansionOriginalValue =
        mergedRow?.type === 'existing'
            ? source(mergedRow.rowData)?.[expandedCell.colIndex]
            : undefined;
    const persistExpansionSave = (next: unknown) => {
        if (!mergedRow) return;
        if (mergedRow.type === 'insertion' && onPendingInsertionChange && mergedRow.tempId) {
            onPendingInsertionChange(mergedRow.tempId, expColName, next);
        } else if (
            mergedRow.type === 'existing' &&
            onPendingChange &&
            pkIndexMaps.length > 0 &&
            pkColumns
        ) {
            const pkMapVal = buildPkMap(pkColumns, mergedRow.rowData, pkIndexMaps);
            onPendingChange(pkMapVal, expColName, next);
        }
        setExpandedCell(null);
    };
    return (
        <tr>
            <td colSpan={colSpan} className="p-0 border-b border-default">
                <div
                    className="sticky left-0 bg-base/60 p-3"
                    style={{
                        width: parentViewportWidth > 0 ? `${parentViewportWidth}px` : '100%',
                    }}
                >
                    {expandedCell.kind === 'json' ? (
                        <JsonExpansionEditor
                            value={pendingExpansionValue}
                            originalValue={expansionOriginalValue}
                            readOnly={expansionReadOnly}
                            onCancel={() => setExpandedCell(null)}
                            onSave={persistExpansionSave}
                        />
                    ) : (
                        <TextExpansionEditor
                            value={pendingExpansionValue}
                            originalValue={expansionOriginalValue}
                            readOnly={expansionReadOnly}
                            onCancel={() => setExpandedCell(null)}
                            onSave={persistExpansionSave}
                        />
                    )}
                </div>
            </td>
        </tr>
    );
}
