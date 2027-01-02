import React, {
    useState,
    useEffect,
    useLayoutEffect,
    useRef,
    useCallback,
    useMemo,
    useImperativeHandle,
    useContext,
    useId,
} from 'react';
import {useTranslation} from 'react-i18next';
import {usePluginDecorations} from '@/hooks/usePluginDecorations';
import {isBooleanColumnType} from '@/utils/boolean';
import {isOptimisticComparableValue} from '@/utils/gridConflicts';
import {
    useReactTable,
    getCoreRowModel,
    flexRender,
    createColumnHelper,
    type HeaderGroup,
} from '@tanstack/react-table';
import {useVirtualizer, type VirtualItem} from '@tanstack/react-virtual';
import {ContextMenu, type ContextMenuItem} from './ContextMenu';
import {SlotAnchor} from './SlotAnchor';
import {ColumnStatsPopover} from './ColumnStatsPopover';
import {ColumnVisibilityPopover} from './ColumnVisibilityPopover';
import {
    ArrowUp,
    ArrowDown,
    ArrowUpDown,
    Braces,
    ClipboardList,
    ClipboardPaste,
    ClipboardType,
    Copy,
    CopyPlus,
    Clock,
    Undo,
    Trash2,
    Edit,
    Sparkles,
    Ban,
    Eraser,
    FileDigit,
    Download,
    FileText,
    ExternalLink,
    Filter,
    PanelBottomOpen,
    Eye,
    EyeOff,
    Hash,
    KeyRound,
    Link2,
    ListChecks,
    PencilLine,
    ArrowDownToLine,
    TextCursorInput,
    Scissors,
    CaseUpper,
    CaseLower,
    CaseSensitive,
    Table,
    ChartColumn,
    Pin,
    PinOff,
    RotateCcw,
    Columns3,
    ArrowLeft,
    ArrowRight,
    Paintbrush,
    Lock,
} from 'lucide-react';
import {usePlatformCapabilities} from '@/hooks/usePlatformCapabilities';
import {getJsonViewerSessionHost} from '@/platform/secondaryWindowSessions';
import {useAlert} from '@/hooks/useAlert';
import {useToast} from '@/hooks/useToast';
import {
    USE_DEFAULT_SENTINEL,
    DATA_GRID_ROW_HEIGHT,
    getDataGridRowHeight,
    getDataGridCellDensityClass,
    DATA_GRID_MIN_COLUMN_WIDTH,
    DATA_GRID_MAX_COLUMN_WIDTH,
    formatCellValue,
    formatEpochDateTime,
    hasOnlyIntegerValues,
    isIntegerColumnType,
    getColumnSortInfo,
    calculateSelectionRange,
    toggleSetValue,
    getResultValueType,
    rowToRecord,
    buildPkMap,
    serializePkKey,
    resolveInsertionCellDisplay,
    resolveExistingCellDisplay,
    parsePasteMatrix,
    stripHeaderRow,
    computePasteTargets,
    isOriginalCellValue,
    type PasteTarget,
    type ColumnDisplayInfo,
    type MergedRow,
    buildCellRange,
    toLogicalArrowKey,
    TRANSPOSED_FIELD_LABEL_WIDTH,
    TRANSPOSED_RECORD_WIDTH,
    getColumnLayoutKey,
    resolveLockedColumnWidths,
    resizeLockedColumn,
    getResizedTableWidth,
    isUuidColumnType,
    isZebraStripedRow,
    type LockedColumnWidths,
    createDataGridResultCommands,
    type RangeExtendKey,
    FROZEN_COLUMN_BOUNDARY_CLASS,
    getFrozenFieldLayout,
    getRangeCursor,
    getSnappedRevealDelta,
    FROZEN_HEADER_CELL_CLASS,
    focusEditorInput,
    summarizeSelection,
    countSelectionSummaryCandidateCells,
    MAX_SELECTION_SUMMARY_CELLS,
    estimateIdentityValueLength,
    MAX_SELECTION_SUMMARY_IDENTITY_VALUE_LENGTH,
} from '@/utils/dataGrid';
import {isTypingTarget, isTextCompositionKeyEvent, onActivationKey} from '@/utils/keyboardEvents';
import type {JoinEditGridBinding} from '@/utils/columnEditability';
import {getSortButtonAction} from '@/utils/tableToolbar';
import {useSettings} from '@/hooks/useSettings';
import {getNullDisplayLabel} from '@/utils/nullDisplay';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {useJsonEditorActivity} from '@/hooks/useJsonEditorActivity';
import {isGeometricType, formatGeometricValue} from '@/utils/geometry';
import {isBlobColumn, isBlobWireFormat} from '@/utils/blob';
import {isJsonColumn, isJsonContent, isStructuredValue} from '@/utils/json';
import {supportsEmptyString} from '@/utils/text';
import {
    canStageRows,
    isTypedEditUnsupportedColumn,
    planBulkEdit,
    planTypedEdit,
    resolveEditSelection,
    resolveTypeEditTarget,
    type BulkEdit,
    type CellWrite,
    type EditSelection,
    type TypedEditResult,
} from '@/utils/bulkCellEdit';
import {
    formatForeignKeyReference,
    pickPrimaryForeignKeyByColumn,
    getForeignKeyForPreview,
    isNumericColumnType,
} from '@/utils/foreignKeys';
import {
    getCellValueFilterOperators,
    isNumericClipboardValue,
    parseClipboardInList,
    MAX_CLIPBOARD_FILTER_VALUES,
    type CellValueFilterOperator,
} from '@/utils/cellValueFilter';
import {
    getColumnStatsSupport,
    type ColumnStats,
    type ColumnStatsSupport,
} from '@/utils/columnStats';
import {isLinkString} from '@/utils/jsonValueDecorators';
import {getDateInputMode, parseDateTime, formatDateTime} from '@/utils/dateInput';
import {useRightSidebar} from '@/hooks/useRightSidebar';
import {useGridTouch} from '@/hooks/useGridTouch';
import {useDatabase} from '@/hooks/useDatabase';
import {useProductionGuard} from '@/hooks/useProductionGuard';
import {
    columnValuesForCopy,
    columnValuesToInClause,
    formatRowsForCopy,
    getSelectedRows,
    projectColumns,
    copyTextToClipboard,
    rowsToHtmlTable,
    columnNamesAsLines,
    columnNamesAsJson,
    rowsToSqlUpdate,
    sqlUpdateBlocker,
    type CopyFormat,
    type SqlUpdateBlocker,
} from '@/utils/clipboard';
import {formatColumnNamesAsSqlList} from '@/utils/objectNameCopy';
import {isPostgresDialect, quoteIdentifier} from '@/utils/identifiers';
import {buildExportFileName} from '@/utils/exportFileName';
import {exportShortensBlobs, formatRowsForExport} from '@/utils/resultExport';
import {downloadTextFile} from '@/utils/fileDownloads';
import {flattenExtendedRows, storedValue} from '@/utils/extendedJson';
import {useExtendedJsonRows} from '@/hooks/useExtendedJsonRows';
import {useMaskedColumns} from '@/hooks/useMaskedColumns';
import {
    NO_HIDDEN_COLUMNS,
    canHideColumns,
    clampRangeToVisible,
    extendVisibleCellRange,
    getVisibleColumnIndices,
    hideColumns,
    mergeMeasuredColumnWidths,
    moveVisibleCellPosition,
    navigateVisibleCell,
    nearestVisibleColumn,
    pickRenderedColumnWidths,
    projectVisibleColumns,
    withoutKeyColumns,
    toViewColumn,
    visibleColumnsInRange,
    withoutHiddenColumns,
} from '@/utils/hiddenColumns';
import {uniqueColumnLabels} from '@/utils/columnEditability';
import type {PendingInsertion, TableColumn, ForeignKey} from '@/types/editor';
import type {ResultCommands} from '@/types/commands';
import {MemoRow, type EditorOpenReason, type RowCtx} from './DataGridRow';
import {DataGridExpansionRow} from './DataGridCell';
import {
    MemoTransposedRow,
    type TransposedLabelDrag,
    type TransposedRecord,
} from './DataGridTransposedRow';
import {ColumnResizeHandle} from './ColumnResizeHandle';
import {useLockedColumnResize} from '@/hooks/useLockedColumnResize';
import {getFitColumnWidth} from '@/utils/columnResize';
import {resolveResultFontFamily} from '@/utils/settings';
import {JumpToColumnModal} from '@/components/modals/JumpToColumnModal';
import {SetCellsValueModal} from '@/components/modals/SetCellsValueModal';
import {ConditionalFormattingModal} from '@/components/modals/ConditionalFormattingModal';
import {useGridFormatRules} from '@/hooks/useGridFormatRules';
import {compileFormatRules, getRowFormats} from '@/utils/conditionalFormatting';
import {applyLayoutColumnWidths} from '@/utils/tableLayout';
import {KeybindingsContext} from '@/contexts/KeybindingsContext';
import {CellValuePanel, type ViewedCell} from './CellValuePanel';
import {GridFindBar} from './GridFindBar';
import {DuplicateKeysBar} from './DuplicateKeysBar';
import {useGridFind} from '@/hooks/useGridFind';
import {useDuplicateKeys} from '@/hooks/useDuplicateKeys';
import {
    getFindCellText,
    getFindRowTexts,
    getRevealScrollDelta,
    getUniqueReplaceRowKeys,
    planGridReplace,
} from '@/utils/gridFind';

/** Horizontal padding of a grid cell (px-4 on both sides) plus its 1px border. */
const FIT_COLUMN_PADDING = 33;

/** Enough for 10,000 ordinary single-column row keys while bounding serialization work. */
const MAX_SELECTION_SUMMARY_IDENTITY_CHARACTERS = 250_000;

/** Bound pending row records and changed-column entries inspected for the summary. */
const MAX_SELECTION_SUMMARY_PENDING_CHANGE_INSPECTIONS = 10_000;

const COLUMN_DRAG_TYPE = 'application/x-tabularis-column';

type ColumnDragHandlers = {
    draggable?: boolean;
    onMouseDown?: (e: React.MouseEvent) => void;
    onDragStart?: (e: React.DragEvent) => void;
    onDragOver?: (e: React.DragEvent) => void;
    onDrop?: (e: React.DragEvent) => void;
    onDragEnd?: () => void;
};

export interface DataGridCommandTarget {
    getResultCommands: () => ResultCommands;
    isEditing: () => boolean;
    /** Moves focus to the grid (its keyboard focus host). */
    focus: () => void;
    focusSortButton: (columnIndex: number, columnName: string) => boolean;
}

const EMPTY_COLUMN_METADATA: readonly TableColumn[] = [];

interface DataGridProps {
    ref?: React.Ref<DataGridCommandTarget>;
    columns: string[];
    data: unknown[][];
    /**
     * `data` and the pending edits hold BSON types as Extended JSON (`{"$oid": "…"}`). The grid
     * shows and edits them as plain text, and keeps the types in row keys, in "Filter by value",
     * and in the values it gives to the JSON editors and to duplicated rows.
     */
    extendedJson?: boolean;
    tableName?: string | null;
    /**
     * Why each column of a result that spans several tables (a JOIN) can't be
     * edited, by column name: shown as a lock icon in the header with the
     * reason as its tooltip. Columns without an entry show no lock.
     */
    columnLocks?: ReadonlyMap<string, string>;
    /**
     * Set for a result that spans several tables (a JOIN), instead of
     * `tableName`: its editable columns can be edited cell by cell. `pkColumns`
     * then holds the primary key columns of every editable table. Rows can't
     * be inserted, duplicated or deleted.
     */
    joinEdit?: JoinEditGridBinding;
    pkColumns?: string[] | null;
    /** True when pkColumns is a value-based fallback, not a primary key. */
    isKeyless?: boolean;
    autoIncrementColumns?: string[];
    defaultValueColumns?: string[];
    nullableColumns?: string[];
    columnMetadata?: TableColumn[];
    foreignKeys?: ForeignKey[];
    /** Foreign keys by column for a result with no single table (a JOIN). */
    columnForeignKeys?: ReadonlyMap<string, ForeignKey>;
    onForeignKeyNavigate?: (fk: ForeignKey, value: unknown) => void;
    onFilterByValue?: (
        column: string,
        operator: CellValueFilterOperator,
        value: unknown,
        columnType?: string,
        /** The cell as the driver sent it, when `value` comes from one and not from text. */
        cell?: {storedValue: unknown},
    ) => void;
    /**
     * Loads a column's statistics for the header menu's "Column statistics"
     * popover (issue #1001); the entry is hidden without it. Aborting `signal`
     * cancels the query.
     */
    onLoadColumnStats?: (
        column: string,
        support: ColumnStatsSupport,
        signal: AbortSignal,
    ) => Promise<ColumnStats>;
    onForeignKeyShowPanel?: (fk: ForeignKey, value: unknown) => void;
    onForeignKeyHidePanel?: () => void;
    connectionId?: string | null;
    /** The active tab's own schema/database — wins over the connection's
     * globally active schema, which can point at a different tab's selection
     * (see #822 follow-up). */
    schema?: string | null;
    database?: string | null;
    onRefresh?: () => void;
    onEditingChange?: (editing: boolean) => void;
    pendingChanges?: Record<string, {pkOriginalValue: unknown; changes: Record<string, unknown>}>;
    pendingDeletions?: Record<string, unknown>;
    pendingInsertions?: Record<string, PendingInsertion>;
    onPendingChange?: (pkVal: unknown, colName: string, value: unknown) => void;
    onPendingInsertionChange?: (tempId: string, colName: string, value: unknown) => void;
    onDiscardInsertion?: (tempId: string) => void;
    onRevertDeletion?: (pkVal: unknown) => void;
    onMarkForDeletion?: (pkVal: unknown) => void;
    onMarkMultipleForDeletion?: (pkVals: unknown[]) => void;
    onDuplicateRow?: (rowData: Record<string, unknown>) => void;
    selectedRows?: Set<number>;
    onSelectionChange?: (indices: Set<number>) => void;
    onUndo?: () => void;
    onRedo?: () => void;
    canUndo?: boolean;
    canRedo?: boolean;
    onBeginBatchEdit?: () => void;
    onEndBatchEdit?: () => void;
    copyFormat?: CopyFormat;
    csvDelimiter?: string;
    csvIncludeHeaders?: boolean;
    sortClause?: string;
    onSort?: (colName: string, options?: {additive: boolean; keyboardColumnIndex?: number}) => void;
    /**
     * Scrolls to a record and focuses its first visible cell, as when Find lands on it (#1863).
     * A new `id` asks again for the same row.
     */
    revealRowRequest?: {rowIndex: number; id: number} | null;
    /** Called once the request has been carried out, so the parent can drop it. */
    onRevealRowHandled?: () => void;
    readonly?: boolean;
    /**
     * Total rows in the full result set when known (server-side pagination).
     * Null when the user hasn't requested a row count yet.
     */
    totalRows?: number | null;
    /** True when more pages exist beyond the loaded one. */
    hasMore?: boolean;
    /** Fetches and copies every row of the result set (not just the page). */
    onCopyAllRows?: () => void;
    /**
     * Vertical scroll position to restore on mount (#823). The grid is keyed
     * by tab/result identity and remounts on tab switches, so this has to be
     * handed back in rather than surviving on its own.
     */
    initialScrollTop?: number;
    /** Reports the scroll container's scrollTop on every scroll, so the caller can persist it. */
    onScrollTopChange?: (scrollTop: number) => void;
    /** Horizontal scroll position to restore on mount, like `initialScrollTop`. */
    initialScrollLeft?: number;
    /** Reports the scroll container's scrollLeft on every scroll. */
    onScrollLeftChange?: (scrollLeft: number) => void;
    /**
     * True when this mount is caused by a genuine new pending insertion, not
     * just a remount from switching tabs. The caller tracks this itself,
     * since the grid remounts on insertion-count change and can't see the
     * transition from inside. Read once on mount; wins over `initialScrollTop`.
     */
    scrollToNewInsertion?: boolean;
    /**
     * Indices into `columns` of the columns hidden from view (#1299). They stay
     * in the row data: editing and row identity still use every column, while
     * navigation, selection, paste and selection copy/export skip them.
     */
    hiddenColumns?: ReadonlySet<number>;
    /** Changes the hidden columns. The header menu offers hiding only with it. */
    onHiddenColumnsChange?: (hidden: ReadonlySet<number>) => void;
    /**
     * Moves a column one place along the screen (#1709): `colIndex` is an index
     * into `columns`, `delta` -1 for left (up when transposed) or 1 for right
     * (down). The header menu offers moving only with it.
     */
    onMoveColumn?: (colIndex: number, delta: -1 | 1) => void;
    /** Restores the result order of the columns. The header menu offers it only with it. */
    onResetColumnOrder?: () => void;
    /**
     * Moves a column by dragging its header onto another (#1709): `colIndex` is
     * an index into `columns`, `position` the place among the visible columns
     * the column should land at. Headers are draggable only with it.
     */
    onMoveColumnTo?: (colIndex: number, position: number) => void;
    /**
     * Labels of the integer columns shown as date/time (#693).
     * Display only: editing, copy, export and filters keep the raw integer.
     */
    dateTimeColumns?: ReadonlySet<string>;
    /**
     * Unique label of each column in `columns`, which `dateTimeColumns` uses.
     * Needed only when `columns` is not in result order: repeated names are
     * numbered in result order. Made from `columns` by default.
     */
    columnLabels?: readonly string[];
    /** Changes the date/time columns. The header menu offers the toggle only with it. */
    onDateTimeColumnsChange?: (dateTime: ReadonlySet<string>) => void;
    /**
     * Transposed layout (#561): result columns render as rows and records as
     * columns. Display only: selection, editing and copy stay row-based.
     */
    transposed?: boolean;
    /**
     * Conditional formatting (#991): colors rows and cells from the rules saved
     * for `tableName`, and offers their editor in the column header menu. Set on
     * table tabs only.
     */
    conditionalFormatting?: boolean;
    savedColumnWidths?: Readonly<Record<string, number>>;
    onColumnWidthChange?: (columnName: string, width: number) => void;
    onColumnWidthsReset?: () => void;
    onResetLayout?: () => void;
    layoutResetVersion?: number;
}

// Stable empty window for the record virtualizer while it is disabled.
const NO_VIRTUAL_ITEMS: VirtualItem[] = [];
const NO_DATE_TIME_COLUMNS: ReadonlySet<string> = new Set<string>();

// Keys handled by the grid itself when a cell is focused; anything else keeps
// its default behaviour.
const NAVIGATION_KEYS = new Set([
    'ArrowUp',
    'ArrowDown',
    'ArrowLeft',
    'ArrowRight',
    'Home',
    'End',
    'PageUp',
    'PageDown',
    'Enter',
    'F2',
]);

// Arrow keys that, with Shift held, extend the cell range instead of moving
// the focused cell.
const RANGE_EXTEND_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);

// SQL tag shown in the chip next to each "Filter by this value" entry.
const CELL_VALUE_FILTER_BADGES: Record<CellValueFilterOperator, string> = {
    '=': '=',
    '<>': '<>',
    '>': '>',
    '>=': '>=',
    '<': '<',
    '<=': '<=',
    contains: 'LIKE',
    'not contains': 'NOT LIKE',
    'starts with': 'LIKE',
    'ends with': 'LIKE',
    'IS NULL': 'IS',
    'IS NOT NULL': 'IS NOT',
    IN: 'IN',
};

// Value shown next to the column name in the "Filter by this value" submenu.
const formatCellValueFilterHint = (value: unknown): string => {
    if (value === null || value === undefined) return 'NULL';
    const text = String(value).replace(/\s+/g, ' ').trim();
    return text === '' ? "''" : text.length > 80 ? `${text.slice(0, 80)}…` : text;
};

// i18n label per "Filter by this value" operator.
const CELL_VALUE_FILTER_LABEL_KEYS: Record<CellValueFilterOperator, string> = {
    '=': 'dataGrid.filterEquals',
    '<>': 'dataGrid.filterNotEquals',
    '>': 'dataGrid.filterGreaterThan',
    '>=': 'dataGrid.filterGreaterOrEqual',
    '<': 'dataGrid.filterLessThan',
    '<=': 'dataGrid.filterLessOrEqual',
    contains: 'dataGrid.filterContains',
    'not contains': 'dataGrid.filterNotContains',
    'starts with': 'dataGrid.filterStartsWith',
    'ends with': 'dataGrid.filterEndsWith',
    'IS NULL': 'dataGrid.filterIsNull',
    'IS NOT NULL': 'dataGrid.filterIsNotNull',
    IN: 'dataGrid.filterIn',
};

// Why "Copy as SQL UPDATE" is disabled: there is no safe WHERE clause to build.
const SQL_UPDATE_BLOCKER_REASONS: Record<SqlUpdateBlocker, string> = {
    'no-key': 'dataGrid.editSelectionNoKey',
    'key-not-in-result': 'dataGrid.sqlUpdateKeyNotInResult',
    'only-key-columns': 'dataGrid.sqlUpdateOnlyKeyColumns',
    'row-without-key-value': 'dataGrid.sqlUpdateRowWithoutKeyValue',
};

// The "last used" flags of every mounted grid. A grid that takes over without a
// mouse click (a reveal, closing its find bar) clears the others, so a
// document-level shortcut such as Ctrl/Cmd+A or Ctrl/Cmd+V only acts on one grid.
interface GridActivity {
    grid: {current: boolean};
    paste: {current: boolean};
}
const mountedGrids = new Set<GridActivity>();
function claimActiveGrid(own: GridActivity) {
    for (const activity of mountedGrids) {
        activity.grid.current = activity === own;
        activity.paste.current = activity === own;
    }
}

const NO_COLUMN_FOREIGN_KEYS: ReadonlyMap<string, ForeignKey> = new Map();

export const DataGrid = React.memo(function DataGrid({
    ref,
    columns,
    data: dataProp,
    extendedJson = false,
    tableName,
    columnLocks,
    joinEdit,
    pkColumns,
    isKeyless,
    autoIncrementColumns,
    defaultValueColumns,
    nullableColumns,
    columnMetadata,
    foreignKeys,
    columnForeignKeys,
    onForeignKeyNavigate,
    onFilterByValue,
    onLoadColumnStats,
    onForeignKeyShowPanel,
    onForeignKeyHidePanel,
    connectionId,
    schema: schemaProp,
    database,
    onRefresh,
    onEditingChange,
    pendingChanges: pendingChangesProp,
    pendingDeletions,
    pendingInsertions: pendingInsertionsProp,
    onPendingChange,
    onPendingInsertionChange,
    onDiscardInsertion,
    onRevertDeletion,
    onMarkForDeletion,
    onMarkMultipleForDeletion,
    onDuplicateRow,
    selectedRows: externalSelectedRows,
    onSelectionChange,
    onUndo,
    onRedo,
    canUndo,
    canRedo,
    onBeginBatchEdit,
    onEndBatchEdit,
    copyFormat,
    csvDelimiter = ',',
    csvIncludeHeaders = true,
    sortClause,
    onSort,
    revealRowRequest,
    onRevealRowHandled,
    readonly: readonlyProp,
    totalRows,
    hasMore,
    onCopyAllRows,
    initialScrollTop,
    onScrollTopChange,
    initialScrollLeft,
    onScrollLeftChange,
    scrollToNewInsertion,
    hiddenColumns: hiddenColumnsProp,
    onHiddenColumnsChange,
    onMoveColumn,
    onResetColumnOrder,
    onMoveColumnTo,
    dateTimeColumns = NO_DATE_TIME_COLUMNS,
    columnLabels: columnLabelsProp,
    onDateTimeColumnsChange,
    transposed = false,
    conditionalFormatting = false,
    savedColumnWidths,
    onColumnWidthChange,
    onColumnWidthsReset,
    onResetLayout,
    layoutResetVersion = 0,
}: DataGridProps) {
    const {data, pendingChanges, pendingInsertions} = useExtendedJsonRows(extendedJson, {
        data: dataProp,
        pendingChanges: pendingChangesProp,
        pendingInsertions: pendingInsertionsProp,
    });
    const {t} = useTranslation();
    const client = useTabularisClient();
    const platform = usePlatformCapabilities();
    // A result that spans several tables has no `tableName`, but its editable
    // columns can still be edited, one table row at a time.
    const canEditRows = !!tableName || !!joinEdit;
    // The key of a result that is not one table's rows is not a table key, so
    // "Copy as SQL UPDATE" has no WHERE clause to build.
    const copyKeyColumns = joinEdit ? null : pkColumns;
    const keybindings = useContext(KeybindingsContext);
    const {
        activeSchema: globalActiveSchema,
        connections,
        activeDriver,
        activeCapabilities,
        getConnectionData,
    } = useDatabase();
    // Dialect the copied SQL literals follow. Prefers the grid's connection
    // capabilities/driver when available, falling back to the active connection.
    const connectionData = connectionId ? getConnectionData(connectionId) : undefined;
    const copyDriver =
        connectionData?.capabilities ??
        connectionData?.driver ??
        activeCapabilities ??
        activeDriver;
    // Whether the column types come from a PostgreSQL dialect, where `point`
    // and `polygon` are native types and not geometries.
    const postgresDialect = isPostgresDialect(copyDriver);
    const fkDriverId = connectionData?.driver ?? activeDriver;
    const activeSchema = schemaProp ?? globalActiveSchema;
    const guardProductionWrite = useProductionGuard();
    const {showAlert} = useAlert();
    const {showToast} = useToast();
    const {settings} = useSettings();
    const rightSidebar = useRightSidebar();
    const rowEditorOwner = useId();
    const {
        count: jsonEditorCount,
        begin: beginJsonEdit,
        isEditing: isJsonEditing,
    } = useJsonEditorActivity();
    const colorByType = settings.resultColorByType ?? false;
    const stickyColumnHeaders = settings.stickyColumnHeaders ?? true;
    const zebraStripes = settings.resultZebraStripes ?? false;
    // Row density (#339): compact rows follow the font size, comfortable stay 35 px.
    const rowHeight = getDataGridRowHeight(settings.resultGridDensity, settings.fontSize);
    const cellDensityClass = getDataGridCellDensityClass(settings.resultGridDensity);
    // Display only (#1300): copy and export keep their own NULL text.
    const nullLabel = getNullDisplayLabel(settings.nullDisplay, t('dataGrid.null'));
    const defaultSortDirection = settings.defaultSortDirection ?? 'asc';
    const copyNullLabel = settings.copyNullLabel ?? 'null';

    // Sensitive-column masking (#485): display-only — copy/export keep the
    // real values; only the rendered grid masks them.
    const maskedColIndices = useMaskedColumns(columns, tableName, connectionId);

    // Reveal state is grid-local and resets with the result data: eye toggle
    // in the header reveals a whole column, eye on a cell reveals just it.
    const [revealedColIndices, setRevealedColIndices] = useState<Set<number>>(new Set());
    const [revealedCells, setRevealedCells] = useState<Set<string>>(new Set());

    // Hidden columns (#1299) are a view over the result: `colIndex` keeps
    // pointing into `columns` everywhere, and only rendering, navigation,
    // selection, paste and selection copy/export skip the hidden ones.
    // Repeated names such as `id`, `id` have one label each, so the date/time
    // toggle changes one column only (#693).
    const columnLabels = useMemo(
        () => columnLabelsProp ?? uniqueColumnLabels(columns),
        [columnLabelsProp, columns],
    );
    const dateTimeColIndices = useMemo<ReadonlySet<number>>(() => {
        const indices = new Set<number>();
        if (dateTimeColumns.size === 0) return indices;
        columnLabels.forEach((label, index) => {
            if (dateTimeColumns.has(label)) indices.add(index);
        });
        return indices;
    }, [dateTimeColumns, columnLabels]);
    const {hiddenColIndices, visibleColIndices} = useMemo(() => {
        const hidden = hiddenColumnsProp ?? NO_HIDDEN_COLUMNS;
        const visible = getVisibleColumnIndices(columns.length, hidden);
        // Never every column, whatever the host passes.
        if (visible.length > 0 || columns.length === 0) {
            return {hiddenColIndices: hidden, visibleColIndices: visible};
        }
        return {
            hiddenColIndices: NO_HIDDEN_COLUMNS,
            visibleColIndices: getVisibleColumnIndices(columns.length, NO_HIDDEN_COLUMNS),
        };
    }, [hiddenColumnsProp, columns.length]);
    // "Choose columns…" from the header menu: where the column list opens.
    const [columnPicker, setColumnPicker] = useState<{
        x: number;
        y: number;
        colIndex: number;
    } | null>(null);

    const detectJsonInTextColumns = useMemo(() => {
        if (!connectionId) return false;
        return connections.find((c) => c.id === connectionId)?.detect_json_in_text_columns === true;
    }, [connections, connectionId]);

    const [menuTarget, setContextMenu] = useState<{
        x: number;
        y: number;
        rowIndex: number;
        colIndex: number;
        colName: string;
        compact?: boolean;
        trigger?: HTMLButtonElement;
        mergedRow: MergedRow;
    } | null>(null);
    // "View value" in the cell menu docks a panel that follows the focused cell.
    const [isValuePanelOpen, setIsValuePanelOpen] = useState(false);
    const [headerContextMenu, setHeaderContextMenu] = useState<{
        x: number;
        y: number;
        colName: string;
        colIndex: number;
    } | null>(null);
    // Keep a logical endpoint: hiding a frozen field must not pin its successor.
    const [frozenThrough, setFrozenThrough] = useState<number | null>(null);
    // The header being dragged and the one it is over (#1709).
    const [columnDrag, setColumnDrag] = useState<{
        colIndex: number;
        overColIndex: number | null;
    } | null>(null);
    // A mouse press on the resize handle must resize, not start a drag.
    const pressedResizeHandle = useRef(false);
    // Dragging a header onto another moves the column there (#1709): it takes
    // the place of the header it is dropped on, so it lands before it when
    // moving left and after it when moving right.
    const columnDragProps = useMemo(() => {
        if (!onMoveColumnTo) return (): ColumnDragHandlers => ({});
        return (colIndex: number): ColumnDragHandlers => ({
            draggable: true,
            onMouseDown: (e: React.MouseEvent) => {
                pressedResizeHandle.current =
                    e.target instanceof Element && e.target.closest('[role="separator"]') !== null;
            },
            onDragStart: (e: React.DragEvent) => {
                if (pressedResizeHandle.current) {
                    e.preventDefault();
                    return;
                }
                e.dataTransfer.effectAllowed = 'move';
                // Some browsers start no drag without data. A fixed marker under an
                // own type: the column name stays out of reach of any drop target,
                // and the column itself is identified by `columnDrag`, not by this.
                e.dataTransfer.setData(COLUMN_DRAG_TYPE, 'column');
                setColumnDrag({colIndex, overColIndex: null});
            },
            onDragOver: (e: React.DragEvent) => {
                if (!columnDrag) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                if (columnDrag.overColIndex !== colIndex) {
                    setColumnDrag({...columnDrag, overColIndex: colIndex});
                }
            },
            onDrop: (e: React.DragEvent) => {
                if (!columnDrag) return;
                e.preventDefault();
                const position = visibleColIndices.indexOf(colIndex);
                if (colIndex !== columnDrag.colIndex && position >= 0) {
                    onMoveColumnTo(columnDrag.colIndex, position);
                }
                setColumnDrag(null);
            },
            onDragEnd: () => setColumnDrag(null),
        });
    }, [onMoveColumnTo, columnDrag, visibleColIndices]);
    // The transposed rows are memoized, so they get one object that only
    // changes with the drag state.
    const transposedLabelDrag = useMemo<TransposedLabelDrag>(
        () => ({
            onMouseDown: (e, i) => columnDragProps(i).onMouseDown?.(e),
            onDragStart: (e, i) => columnDragProps(i).onDragStart?.(e),
            onDragOver: (e, i) => columnDragProps(i).onDragOver?.(e),
            onDrop: (e, i) => columnDragProps(i).onDrop?.(e),
            onDragEnd: () => columnDragProps(0).onDragEnd?.(),
        }),
        [columnDragProps],
    );
    const [columnStatsTarget, setColumnStatsTarget] = useState<{
        x: number;
        y: number;
        colName: string;
        colIndex: number;
        colType: string;
        support: ColumnStatsSupport;
        masked: boolean;
    } | null>(null);
    const [editingCell, setEditingCell] = useState<{
        rowIndex: number;
        colIndex: number;
        value: unknown;
        isRawSql?: boolean;
        /**
         * The cells a value typed into the grid applies to (#1692). When it is
         * set the editor is a plain text input and the commit writes the whole
         * selection instead of the single cell.
         */
        bulkSelection?: EditSelection;
        /**
         * Why the editor opened. Only a double click selects the value, so
         * typing over it replaces it; Enter and F2 keep the caret where the
         * browser puts it.
         */
        openReason?: EditorOpenReason;
    } | null>(null);
    const [expandedCellState, setExpandedCell] = useState<{
        rowIndex: number;
        colIndex: number;
        kind: 'json' | 'text';
    } | null>(null);
    const expandedCell =
        expandedCellState && hiddenColIndices.has(expandedCellState.colIndex)
            ? null
            : expandedCellState;
    // Cell range selection (DBeaver-style): normalized rectangle between the
    // focused anchor cell and a Shift+clicked cell. Grid-local like column
    // selection, and exclusive with row/column selection.
    const [cellRangeState, setCellRange] = useState<{
        minRow: number;
        maxRow: number;
        minCol: number;
        maxCol: number;
    } | null>(null);
    // A range's edge columns move onto visible columns when an edge is hidden.
    const cellRange = useMemo(
        () => clampRangeToVisible(cellRangeState, hiddenColIndices),
        [cellRangeState, hiddenColIndices],
    );

    useEffect(() => {
        setExpandedCell(null);
        setRevealedColIndices(new Set());
        setRevealedCells(new Set());
        setCellRange(null);
    }, [data]);

    const [internalSelectedRowIndices, setInternalSelectedRowIndices] = useState<Set<number>>(
        new Set(),
    );
    const [lastSelectedRowIndex, setLastSelectedRowIndex] = useState<number | null>(null);
    // Column selection (DBeaver-style): indices into `columns`. Grid-local —
    // unlike row selection it isn't persisted to tab state.
    const [selectedColIndicesState, setSelectedColIndices] = useState<Set<number>>(new Set());
    const selectedColIndices = useMemo(
        () => withoutHiddenColumns(selectedColIndicesState, hiddenColIndices),
        [selectedColIndicesState, hiddenColIndices],
    );
    const [lastSelectedColIndex, setLastSelectedColIndex] = useState<number | null>(null);
    const [focusedCellState, setFocusedCell] = useState<{
        rowIndex: number;
        colIndex: number;
    } | null>(null);
    // Hiding the focused cell's column moves the focus to the nearest visible one.
    const focusedCell = useMemo(
        () =>
            focusedCellState && hiddenColIndices.has(focusedCellState.colIndex)
                ? {
                      rowIndex: focusedCellState.rowIndex,
                      colIndex: nearestVisibleColumn(focusedCellState.colIndex, visibleColIndices),
                  }
                : focusedCellState,
        [focusedCellState, hiddenColIndices, visibleColIndices],
    );
    // Where a pointer last moved the focus to, consumed by the reveal effect so a
    // click can be told apart from keyboard navigation.
    const [pointerClick, setPointerClick] = useState(0);
    const pointerRevealRef = useRef<{rowIndex: number; colIndex: number} | null>(null);
    const [jumpToColumnOpen, setJumpToColumnOpen] = useState(false);
    // The selection "Edit selection → Set to value…" is asking a value for.
    const [valuePromptSelection, setValuePromptSelection] = useState<EditSelection | null>(null);
    const editInputRef = useRef<HTMLInputElement>(null);
    const focusTriggerRef = useRef(0);
    // Mirror of editingCell so the commit/keydown callbacks can read the latest
    // value without listing editingCell in their deps — keeps their identity
    // stable so the memoized rows don't re-render on every keystroke/scroll.
    const editingCellRef = useRef(editingCell);
    useEffect(() => {
        editingCellRef.current = editingCell;
    }, [editingCell]);
    // `applyTypedEdit` is built next to the other bulk-edit code, further
    // down; the ref lets the commit handler reach the current one.
    const applyTypedEditRef = useRef<(text: string, selection: EditSelection) => TypedEditResult>(
        () => ({ok: true, applied: 0}),
    );
    const isGridEditing =
        !!editingCell ||
        !!expandedCell ||
        jsonEditorCount > 0 ||
        (rightSidebar.isOpen && rightSidebar.activePanel === 'row-editor');
    useLayoutEffect(() => {
        onEditingChange?.(isGridEditing);
    }, [onEditingChange, isGridEditing]);
    useLayoutEffect(() => () => onEditingChange?.(false), [onEditingChange]);

    const selectedRowIndices = externalSelectedRows || internalSelectedRowIndices;

    const updateSelection = useCallback(
        (newSelection: Set<number>) => {
            if (onSelectionChange) {
                onSelectionChange(newSelection);
            } else {
                setInternalSelectedRowIndices(newSelection);
            }
        },
        [onSelectionChange],
    );

    // Pre-calculate pkIndex array once for O(1) lookup instead of O(n) in render loop
    const pkIndexMaps = useMemo((): number[] => {
        if (!pkColumns || pkColumns.length === 0) return [];
        const indices = pkColumns.map((col) => columns.indexOf(col));
        // If any PK column is absent from the result set, disable editing entirely
        // to avoid partial WHERE clauses that could match multiple rows.
        if (indices.some((idx) => idx < 0)) return [];
        return indices;
    }, [columns, pkColumns]);

    // Create column type map for O(1) lookup during cell rendering
    const columnTypeMap = useMemo(() => {
        if (!columnMetadata) return null;
        return new Map(columnMetadata.map((col) => [col.name, col.data_type]));
    }, [columnMetadata]);
    // The full type of a column says more than its base type does
    // (`geometry(Point,4326)`), which is what a geometry column takes.
    const columnFullTypeMap = useMemo(() => {
        if (!columnMetadata) return null;
        return new Map(
            columnMetadata.flatMap((col) =>
                col.full_type ? ([[col.name, col.full_type]] as const) : [],
            ),
        );
    }, [columnMetadata]);
    const booleanTypeMap = useMemo(
        () =>
            new Map(
                columnMetadata?.flatMap((col) => {
                    const type = col.full_type ?? col.data_type;
                    return isBooleanColumnType(type, copyDriver) ? [[col.name, type] as const] : [];
                }),
            ),
        [columnMetadata, copyDriver],
    );
    // Jump to column lists the visible columns only (#1299).
    const columnChoices = useMemo(
        () =>
            visibleColIndices.map((index) => ({
                name: columns[index],
                index,
                type: columnTypeMap?.get(columns[index]),
            })),
        [columns, visibleColIndices, columnTypeMap],
    );

    // Create column comment map for O(1) lookup in header tooltips.
    const columnCommentMap = useMemo(() => {
        if (!columnMetadata) return null;
        return new Map(columnMetadata.map((col) => [col.name, col.comment]));
    }, [columnMetadata]);

    const columnHeaderDecorations = usePluginDecorations({
        slot: 'data-grid.column-header.decoration',
        connectionId,
        driver: fkDriverId,
        database,
        schema: activeSchema,
        tableName,
        columns: columnMetadata ?? EMPTY_COLUMN_METADATA,
    });

    // Create column length map for O(1) lookup during blob rendering decisions
    const columnLengthMap = useMemo(() => {
        if (!columnMetadata) return null;
        return new Map(columnMetadata.map((col) => [col.name, col.character_maximum_length]));
    }, [columnMetadata]);

    const generatedColumns = useMemo(() => {
        if (!columnMetadata) return null;
        return new Set(
            columnMetadata.filter((col) => col.is_generated).map((col) => col.name.toLowerCase()),
        );
    }, [columnMetadata]);

    // Physical columns of the underlying table (lowercased). Aliases and
    // computed result columns are absent and must not be staged as updates.
    const physicalColumnSet = useMemo(
        () =>
            columnMetadata && columnMetadata.length > 0
                ? new Set(columnMetadata.map((col) => col.name.toLowerCase()))
                : null,
        [columnMetadata],
    );

    // Primary key columns (lowercased), for guards that must not touch row
    // identity. Real metadata PKs when available — the pkColumns prop is the
    // row-identity fallback, which on keyless tables covers every column.
    const pkColumnSet = useMemo(
        () =>
            new Set(
                columnMetadata
                    ? columnMetadata.filter((col) => col.is_pk).map((col) => col.name.toLowerCase())
                    : (pkColumns ?? []).map((col) => col.toLowerCase()),
            ),
        [columnMetadata, pkColumns],
    );

    // True when the cell is masked and not revealed, at either the column or
    // the individual-cell level.
    const isCellMasked = useCallback(
        (rowIndex: number, colIndex: number) =>
            maskedColIndices.has(colIndex) &&
            !revealedColIndices.has(colIndex) &&
            !revealedCells.has(`${rowIndex}:${colIndex}`),
        [maskedColIndices, revealedColIndices, revealedCells],
    );

    // Precompute the result-coloring class per column once (the type is fixed
    // per column), so rows don't reclassify every cell on each render. `null`
    // when the feature is off, which makes rows skip the wrapper entirely.
    const resultColorClassMap = useMemo(() => {
        if (!colorByType) return null;
        const map = new Map<string, string>();
        for (const colName of columns) {
            const colType = columnTypeMap?.get(colName);
            if (colType) map.set(colName, `rcell-${getResultValueType(undefined, colType)}`);
        }
        return map;
    }, [colorByType, columns, columnTypeMap]);

    const isJsonCellTarget = useCallback(
        (colType: string | undefined, value: unknown): boolean => {
            if (colType && isJsonColumn(colType)) return true;
            if (isStructuredValue(value)) return true;
            if (!detectJsonInTextColumns) return false;
            if (isJsonContent(value)) return true;
            return false;
        },
        [detectJsonInTextColumns],
    );

    const buildRowLabel = useCallback(
        (rowData: unknown[], rowIndex: number, isInsertion: boolean): string => {
            if (isInsertion) return t('dataGrid.newRow', {defaultValue: 'NEW'});
            if (pkColumns && pkColumns.length > 0 && pkIndexMaps.length > 0) {
                const pkVal = rowData[pkIndexMaps[0]];
                if (pkVal !== null && pkVal !== undefined && pkVal !== '') {
                    return `${pkColumns[0]}=${String(pkVal)}`;
                }
            }
            return `Row ${rowIndex + 1}`;
        },
        [pkColumns, pkIndexMaps, t],
    );

    const buildRowDataWithPending = useCallback(
        (rowArray: unknown[], isInsertion: boolean, stored = false): Record<string, unknown> => {
            const rowData = rowToRecord(columns, stored ? storedValue(rowArray) : rowArray);
            if (!isInsertion && pkIndexMaps.length > 0) {
                const pkMapVal = buildPkMap(pkColumns!, rowArray, pkIndexMaps);
                const pending = pendingChanges?.[serializePkKey(pkMapVal)]?.changes;
                if (pending) return {...rowData, ...(stored ? storedValue(pending) : pending)};
            }
            return rowData;
        },
        [columns, pkIndexMaps, pkColumns, pendingChanges],
    );

    const openJsonViewerWindow = useCallback(
        async (
            value: unknown,
            originalValue: unknown,
            colName: string,
            rowData: unknown[],
            rowIndex: number,
            isInsertion: boolean,
            tempId: string | undefined,
            readOnly: boolean,
        ) => {
            const editable = !readOnly && ((isInsertion && !!tempId) || pkIndexMaps.length > 0);
            const end = editable ? beginJsonEdit() : undefined;
            try {
                const rowLabel = buildRowLabel(rowData, rowIndex, isInsertion);
                let cellKey: string | null = null;
                const canSaveBack =
                    (isInsertion && !!tempId) || (!isInsertion && pkIndexMaps.length > 0);
                if (isInsertion && tempId) {
                    cellKey = `ins:${tempId}:${colName}`;
                } else if (!isInsertion && pkIndexMaps.length > 0) {
                    const pkMapVal = buildPkMap(pkColumns!, rowData, pkIndexMaps);
                    const serialized = serializePkKey(pkMapVal);
                    if (serialized !== '' && serialized !== 'null' && serialized !== 'undefined') {
                        cellKey = `pk:${serialized}:${colName}`;
                    }
                }
                await getJsonViewerSessionHost(platform).open(
                    {
                        // The editor works on the stored values, so BSON types survive a save.
                        value: extendedJson
                            ? buildRowDataWithPending(rowData, isInsertion, true)[colName]
                            : value,
                        originalValue: extendedJson
                            ? storedValue(rowData)[columns.indexOf(colName)]
                            : originalValue,
                        columnName: colName,
                        rowLabel,
                        readOnly: readOnly || !canSaveBack,
                        cellKey,
                    },
                    readOnly || !canSaveBack
                        ? undefined
                        : (savedValue) => {
                              if (isInsertion && onPendingInsertionChange && tempId) {
                                  onPendingInsertionChange(tempId, colName, savedValue);
                              } else if (
                                  !isInsertion &&
                                  onPendingChange &&
                                  pkIndexMaps.length > 0
                              ) {
                                  const pkMapVal = buildPkMap(pkColumns!, rowData, pkIndexMaps);
                                  onPendingChange(pkMapVal, colName, savedValue);
                              }
                          },
                    end,
                );
            } catch (e) {
                end?.();
                console.error('Failed to open JSON viewer window:', e);
            }
        },
        [
            buildRowLabel,
            buildRowDataWithPending,
            columns,
            extendedJson,
            onPendingChange,
            onPendingInsertionChange,
            pkIndexMaps,
            pkColumns,
            platform,
            beginJsonEdit,
        ],
    );

    // FKs belong to the source table; ignore stale ones for table-less results,
    // whose columns carry their own source table's keys.
    const fksByColumn = useMemo(
        () =>
            tableName
                ? pickPrimaryForeignKeyByColumn(foreignKeys)
                : (columnForeignKeys ?? NO_COLUMN_FOREIGN_KEYS),
        [foreignKeys, tableName, columnForeignKeys],
    );
    const headerTooltipIdPrefix = useId();

    const insertionOrder = useMemo(() => Object.keys(pendingInsertions ?? {}), [pendingInsertions]);
    const previousInsertionLayout = useRef({order: insertionOrder, storedCount: data.length});
    useLayoutEffect(() => {
        const {order, storedCount} = previousInsertionLayout.current;
        previousInsertionLayout.current = {order: insertionOrder, storedCount: data.length};
        if (!order.length && !insertionOrder.length) return;
        if (
            storedCount === data.length &&
            (order === insertionOrder ||
                (order.length === insertionOrder.length &&
                    order.every((tempId, index) => tempId === insertionOrder[index])))
        )
            return;

        // Preserve stored row selections and resolve pending rows by tempId, not by old index.
        const insertionIndices = new Map(insertionOrder.map((id, i) => [id, data.length + i]));
        const remapped = new Set<number>();
        for (const index of selectedRowIndices) {
            if (index < storedCount) {
                if (index < data.length) remapped.add(index);
            } else {
                const nextIndex = insertionIndices.get(order[index - storedCount]);
                if (nextIndex !== undefined) remapped.add(nextIndex);
            }
        }
        if (
            remapped.size !== selectedRowIndices.size ||
            [...remapped].some((index) => !selectedRowIndices.has(index))
        ) {
            updateSelection(remapped);
        }

        // Other transient UI is index-based and cannot be transferred to another row.
        editingCellRef.current = null;
        setEditingCell(null);
        setExpandedCell(null);
        setFocusedCell(null);
        setCellRange(null);
        setContextMenu(null);
        setValuePromptSelection(null);
        setLastSelectedRowIndex(null);
        setRevealedCells(new Set());
    }, [data.length, insertionOrder, selectedRowIndices, updateSelection]);

    // Merge existing rows with pending insertions
    const mergedRows = useMemo(() => {
        const rows: MergedRow[] = [];

        // Add existing rows first (displayIndex 0, 1, 2, ...)
        data.forEach((rowData, idx) => {
            rows.push({
                type: 'existing',
                rowData,
                displayIndex: idx,
            });
        });

        // Add pending insertions at the end
        if (pendingInsertions) {
            const existingRowCount = data.length;
            let insertionIndex = 0;
            Object.entries(pendingInsertions).forEach(([tempId, insertion]) => {
                const fields = storedValue(insertion.data);
                const storedRow = columns.map((col) => fields[col] ?? null);
                const rowData = extendedJson ? flattenExtendedRows([storedRow])[0] : storedRow;
                rows.push({
                    type: 'insertion',
                    rowData,
                    displayIndex: existingRowCount + insertionIndex,
                    tempId,
                });
                insertionIndex++;
            });
        }

        // Sort by displayIndex (insertions are now at the end)
        return rows.sort((a, b) => a.displayIndex - b.displayIndex);
    }, [data, pendingInsertions, columns, extendedJson]);

    // Conditional formatting (#991): the table's rules are evaluated once per
    // loaded row here, so scrolling only looks the result up. Pending insertions
    // are skipped: their "new row" styling wins anyway.
    const formatRules = useGridFormatRules(
        connectionId,
        database,
        activeSchema,
        conditionalFormatting ? tableName : null,
    );
    const compiledFormatRules = useMemo(
        () => compileFormatRules(formatRules.rules, columns),
        [formatRules.rules, columns],
    );
    const rowFormats = useMemo(
        () =>
            getRowFormats(
                compiledFormatRules,
                mergedRows.map((row) => (row.type === 'existing' ? row.rowData : null)),
            ),
        [compiledFormatRules, mergedRows],
    );
    const [formatEditorColumn, setFormatEditorColumn] = useState<string | null>(null);

    const handleRowClick = useCallback(
        (index: number, event: React.MouseEvent) => {
            let newSelected = new Set(selectedRowIndices);

            if (event.shiftKey && lastSelectedRowIndex !== null) {
                // Range selection
                const range = calculateSelectionRange(lastSelectedRowIndex, index);

                // If NOT Ctrl/Cmd, clear previous selection first (standard OS behavior)
                if (!event.ctrlKey && !event.metaKey) {
                    newSelected.clear();
                }

                range.forEach((i) => newSelected.add(i));
            } else if (event.ctrlKey || event.metaKey) {
                // Toggle selection
                newSelected = toggleSetValue(newSelected, index);
                setLastSelectedRowIndex(index);
            } else {
                // Single selection
                newSelected.clear();
                newSelected.add(index);
                setLastSelectedRowIndex(index);
            }

            updateSelection(newSelected);
            // Row, column and cell-range selection are mutually exclusive (keeps
            // copy semantics unambiguous).
            setSelectedColIndices(new Set());
            setCellRange(null);
        },
        [selectedRowIndices, lastSelectedRowIndex, updateSelection],
    );

    // Column header selection (spreadsheet-style): plain click selects the
    // column, Cmd/Ctrl+click toggles it, Shift+click range-selects from the
    // anchor. Sorting lives on the header's sort button.
    const handleColumnHeaderSelect = useCallback(
        (index: number, event: React.MouseEvent | React.KeyboardEvent) => {
            setFocusedCell(null);
            setCellRange(null);
            onForeignKeyHidePanel?.();
            // Row and column selection are mutually exclusive.
            updateSelection(new Set());
            if (event.shiftKey && lastSelectedColIndex !== null) {
                setSelectedColIndices(
                    new Set(calculateSelectionRange(lastSelectedColIndex, index)),
                );
            } else if (event.ctrlKey || event.metaKey) {
                setSelectedColIndices((prev) => toggleSetValue(prev, index));
                setLastSelectedColIndex(index);
            } else {
                setSelectedColIndices(new Set([index]));
                setLastSelectedColIndex(index);
            }
            // The grid takes the focus back from the header button, so the
            // keyboard model — the arrows, and typing a value over the
            // selected column (#1692) — carries on where the user left off.
            parentRef.current?.focus({preventScroll: true});
        },
        [lastSelectedColIndex, updateSelection, onForeignKeyHidePanel],
    );

    const clearColSelection = useCallback(() => setSelectedColIndices(new Set()), []);

    // Cell click: plain click focuses the cell (the anchor for a later range);
    // Shift+click extends a rectangular range from the anchor. Row, column and
    // cell-range selection are mutually exclusive.
    const handleCellClick = useCallback(
        (rowIndex: number, colIndex: number, event: React.MouseEvent) => {
            if (event.shiftKey && focusedCell) {
                const range = buildCellRange(focusedCell, {rowIndex, colIndex});
                setCellRange(range);
                // A range reveals its far corner, not the clicked cell.
                pointerRevealRef.current = getRangeCursor(focusedCell, range);
            } else {
                pointerRevealRef.current = {rowIndex, colIndex};
                setFocusedCell({rowIndex, colIndex});
                setCellRange(null);
            }
            // The same cell can be clipped again after scrolling away.
            setPointerClick((previous) => previous + 1);
            updateSelection(new Set());
            setSelectedColIndices(new Set());
        },
        [focusedCell, updateSelection],
    );

    // tableColumns is memoized without selection deps (rebuilding column defs
    // on every selection change would churn react-table), so the header click
    // reaches the latest handler through a ref.
    const handleColumnHeaderSelectRef = useRef(handleColumnHeaderSelect);
    useEffect(() => {
        handleColumnHeaderSelectRef.current = handleColumnHeaderSelect;
    });

    // True when the result set continues beyond the loaded page and the parent
    // can fetch and copy it in full. The total may be unknown (user hasn't
    // requested a row count) — has_more is enough to offer the full copy.
    const hasRowsBeyondLoadedPage =
        totalRows != null ? totalRows > mergedRows.length : hasMore === true;
    const hasUnloadedRows = !!onCopyAllRows && hasRowsBeyondLoadedPage;

    // True when the selection covers every loaded row — the toast then says
    // "N of M" so a page-only copy of a larger result is never silent.
    const selectionCoversAllLoaded =
        selectedRowIndices.size > 0 && selectedRowIndices.size === mergedRows.length;

    const rowsCopiedToast = useCallback(
        (count: number) =>
            hasUnloadedRows && selectionCoversAllLoaded && totalRows != null
                ? t('dataGrid.copiedRowsOfTotal', {loaded: count, total: totalRows})
                : t('dataGrid.copiedRows', {count}),
        [hasUnloadedRows, selectionCoversAllLoaded, totalRows, t],
    );

    const handleSelectAll = useCallback(() => {
        setFocusedCell(null);
        setCellRange(null);
        onForeignKeyHidePanel?.();
        if (selectedRowIndices.size === mergedRows.length) {
            updateSelection(new Set());
        } else {
            // Select only — copying is a separate, explicit action (Cmd/Ctrl+C or
            // the context menu), which is where the full-result-set offer appears.
            const allIndices = new Set(mergedRows.map((_, i) => i));
            updateSelection(allIndices);
        }
    }, [selectedRowIndices.size, mergedRows, updateSelection, onForeignKeyHidePanel]);

    // Clear the ref together with the state: a commit later in the same
    // event (e.g. the grid's Enter handler after commitEditWithValue) must
    // see the edit as closed, not commit the value a second time.
    const closeEditor = useCallback(() => {
        editingCellRef.current = null;
        setEditingCell(null);
    }, []);

    // The cell the editor last opened in. It tells a fresh editor from one the
    // user is already typing in, so the text is selected once, not on every
    // keystroke.
    const openedEditorCellRef = useRef('');

    // Only entering or switching the logical edit cell focuses the editor
    // (#1734): a column resize, or any other layout change, must not re-run
    // this, so a resize never closes the editor or takes the focus back.
    const editingRowIndex = editingCell?.rowIndex;
    const editingColIndex = editingCell?.colIndex;
    const editingOpenReason = editingCell?.openReason;
    useEffect(() => {
        if (editingRowIndex === undefined || editingColIndex === undefined) {
            openedEditorCellRef.current = '';
            return;
        }
        const editorCell = `${editingRowIndex}:${editingColIndex}`;
        const isFreshEditor = openedEditorCellRef.current !== editorCell;
        openedEditorCellRef.current = editorCell;
        // The editor may not be mounted yet: a virtualized cell is only
        // rendered once the grid has scrolled to it. The focus follows the
        // input, so the editor never stays open without a focused input.
        return focusEditorInput(() => editInputRef.current, {
            // Only a double click selects the value, so typing over it
            // replaces it. Enter and F2 keep the caret where it was, and a
            // typed value keeps the caret behind the text.
            selection: isFreshEditor
                ? editingOpenReason === 'doubleClick'
                    ? 'all'
                    : editingOpenReason === 'typed'
                      ? 'end'
                      : 'none'
                : 'none',
            // The focus itself never scrolls: the effect that keeps the editing
            // cell visible does it, and it preserves the pinned axis of a
            // frozen cell (#1152, #1734).
            preventScroll: true,
            // An editor whose cell is not rendered at all — a virtualized row
            // that was scrolled away — would stay open without a focused
            // input: close it instead. An editor that is rendered but has no
            // text input (the Boolean checkbox) keeps its editor.
            onGiveUp: () => {
                const parent = parentRef.current;
                const cell = parent?.querySelector(
                    `td[data-row-index="${editingRowIndex}"][data-col-index="${editingColIndex}"]`,
                );
                if (!cell) closeEditor();
            },
        });
    }, [editingRowIndex, editingColIndex, editingOpenReason, closeEditor]);

    const canEditRecord = useCallback(
        (row: MergedRow) => {
            if (readonlyProp || !tableName) return false;
            if (row.type === 'insertion') return !!onPendingInsertionChange && !!row.tempId;
            if (!onPendingChange || !pkColumns || pkIndexMaps.length === 0) return false;
            const pk = buildPkMap(pkColumns, row.rowData, pkIndexMaps);
            return !pendingDeletions?.[serializePkKey(pk)];
        },
        [
            readonlyProp,
            tableName,
            onPendingInsertionChange,
            onPendingChange,
            pkColumns,
            pkIndexMaps,
            pendingDeletions,
        ],
    );

    const resultColumnNames = useMemo(() => new Set(columns), [columns]);
    const canEditRecordField = useCallback(
        (colName: string) =>
            resultColumnNames.has(colName) &&
            !generatedColumns?.has(colName.toLowerCase()) &&
            (!columnMetadata?.length || columnTypeMap?.has(colName)),
        [resultColumnNames, generatedColumns, columnMetadata, columnTypeMap],
    );
    const hasRowEditorExtensionMetadata = useCallback(
        (focusField: string | undefined) =>
            !!columnTypeMap?.size &&
            (focusField === undefined ||
                (resultColumnNames.has(focusField) && !!columnTypeMap.get(focusField))),
        [columnTypeMap, resultColumnNames],
    );

    const recordKey = useCallback(
        (row: MergedRow) =>
            row.type === 'insertion'
                ? row.tempId
                : pkColumns && pkIndexMaps.length
                  ? serializePkKey(buildPkMap(pkColumns, row.rowData, pkIndexMaps))
                  : undefined,
        [pkColumns, pkIndexMaps],
    );

    const contextMenu = useMemo(() => {
        if (!menuTarget || columns[menuTarget.colIndex] !== menuTarget.colName) return null;
        const row = mergedRows[menuTarget.rowIndex];
        if (!row || row.type !== menuTarget.mergedRow.type) return null;
        // A refreshed query can return a different record with the same key.
        const matches =
            row.type === 'insertion'
                ? row.tempId !== undefined && row.tempId === menuTarget.mergedRow.tempId
                : row.rowData === menuTarget.mergedRow.rowData;
        return matches ? {...menuTarget, row: row.rowData, mergedRow: row} : null;
    }, [menuTarget, columns, mergedRows]);
    const currentContextMenu = useRef(contextMenu);
    useLayoutEffect(() => {
        currentContextMenu.current = contextMenu;
        if (menuTarget && !contextMenu) setContextMenu(null);
    }, [contextMenu, menuTarget]);

    const pendingChangeColumnIndex = useMemo(() => {
        const columnNames = new Set<string>();
        let isComplete = true;
        let inspectedEntries = 0;

        if (pendingChanges) {
            for (const pendingKey in pendingChanges) {
                if (!Object.prototype.hasOwnProperty.call(pendingChanges, pendingKey)) continue;
                if (inspectedEntries >= MAX_SELECTION_SUMMARY_PENDING_CHANGE_INSPECTIONS) {
                    isComplete = false;
                    break;
                }
                inspectedEntries++;

                const changes = pendingChanges[pendingKey]?.changes;
                if (!changes) continue;
                for (const columnName in changes) {
                    if (!Object.prototype.hasOwnProperty.call(changes, columnName)) continue;
                    if (inspectedEntries >= MAX_SELECTION_SUMMARY_PENDING_CHANGE_INSPECTIONS) {
                        isComplete = false;
                        break;
                    }
                    inspectedEntries++;
                    if (changes[columnName] !== undefined) columnNames.add(columnName);
                }
                if (!isComplete) break;
            }
        }

        return {columnNames, isComplete};
    }, [pendingChanges]);

    const selectionSummary = useMemo(() => {
        const range =
            cellRange &&
            cellRange.minRow >= 0 &&
            cellRange.maxRow < mergedRows.length &&
            cellRange.minCol >= 0 &&
            cellRange.maxCol < columns.length
                ? cellRange
                : null;
        if (!range && selectedRowIndices.size === 0 && selectedColIndices.size === 0) return null;
        const candidateCellCount = countSelectionSummaryCandidateCells({
            rowCount: mergedRows.length,
            columnCount: columns.length,
            visibleColumnIndices: visibleColIndices,
            hiddenColumnIndices: hiddenColIndices,
            selectedRowIndices,
            selectedColumnIndices: selectedColIndices,
            cellRange: range,
        });
        if (candidateCellCount < 2 || candidateCellCount > MAX_SELECTION_SUMMARY_CELLS) {
            return null;
        }

        const values: unknown[] = [];
        const columnTypes: (string | undefined)[] = [];
        const rowPkValues: (string | null | undefined)[] = [];
        const nullCountExclusions = new Set<number>();
        const selectedRows = Array.from(selectedRowIndices).filter(
            (rowIndex) => rowIndex >= 0 && rowIndex < mergedRows.length,
        );
        const selectedColumns = Array.from(selectedColIndices).filter(
            (colIndex) =>
                colIndex >= 0 && colIndex < columns.length && !hiddenColIndices.has(colIndex),
        );
        const visibleColumnLowerBound = (target: number) => {
            let low = 0;
            let high = visibleColIndices.length;
            while (low < high) {
                const middle = Math.floor((low + high) / 2);
                if (visibleColIndices[middle] < target) low = middle + 1;
                else high = middle;
            }
            return low;
        };
        const rangeStart = range ? visibleColumnLowerBound(range.minCol) : 0;
        const rangeEnd = range ? visibleColumnLowerBound(range.maxCol + 1) : 0;
        const rangeVisibleColumns = range ? visibleColIndices.slice(rangeStart, rangeEnd) : [];
        const selectedColumnNames = new Set<string>();
        if (selectedRows.length > 0) {
            for (const colIndex of visibleColIndices) {
                const columnName = columns[colIndex];
                if (columnName !== undefined) selectedColumnNames.add(columnName);
            }
        }
        for (const colIndex of selectedColumns) {
            const columnName = columns[colIndex];
            if (columnName !== undefined) selectedColumnNames.add(columnName);
        }
        for (const colIndex of rangeVisibleColumns) {
            const columnName = columns[colIndex];
            if (columnName !== undefined) selectedColumnNames.add(columnName);
        }

        const pendingIdentityColumnNames = new Set<string>();
        for (const columnName of selectedColumnNames) {
            if (pendingChangeColumnIndex.columnNames.has(columnName)) {
                pendingIdentityColumnNames.add(columnName);
            } else if (!pendingChangeColumnIndex.isComplete) {
                return null;
            }
        }

        let identityCharacters = 0;
        let identityWorkExceeded = false;
        const estimateRowIdentityLength = (rowData: unknown[]): number | null => {
            if (!pkColumns) return null;
            const remaining = MAX_SELECTION_SUMMARY_IDENTITY_CHARACTERS - identityCharacters;
            const storedRow = storedValue(rowData);
            let length = 2;
            for (let index = 0; index < pkColumns.length; index++) {
                const columnName = pkColumns[index];
                if (columnName.length > MAX_SELECTION_SUMMARY_IDENTITY_VALUE_LENGTH) return null;
                const keyLength = columnName.length * 6 + 2;
                const separatorLength = index === 0 ? 0 : 1;
                const valueBudget = remaining - length - separatorLength - keyLength - 1;
                if (valueBudget < 0) return null;
                const valueLength = estimateIdentityValueLength(
                    storedRow[pkIndexMaps[index]],
                    valueBudget,
                );
                if (valueLength === null) return null;
                length += separatorLength + keyLength + 1 + valueLength;
                if (length > remaining) return null;
            }
            return length;
        };
        const addCell = (rowIndex: number, colIndex: number) => {
            if (identityWorkExceeded) return;
            if (hiddenColIndices.has(colIndex) || isCellMasked(rowIndex, colIndex)) return;
            const mergedRow = mergedRows[rowIndex];
            const columnName = columns[colIndex];
            if (!mergedRow || columnName === undefined) return;

            let value = mergedRow.rowData[colIndex];
            let excludeFromNullCount = false;
            if (
                mergedRow.type === 'existing' &&
                pendingIdentityColumnNames.has(columnName) &&
                pkColumns &&
                pkIndexMaps.length > 0
            ) {
                let pkVal = rowPkValues[rowIndex];
                if (pkVal === undefined) {
                    const identityLength = estimateRowIdentityLength(mergedRow.rowData);
                    if (identityLength === null) {
                        identityWorkExceeded = true;
                        return;
                    }
                    identityCharacters += identityLength;
                    pkVal = serializePkKey(buildPkMap(pkColumns, mergedRow.rowData, pkIndexMaps));
                    rowPkValues[rowIndex] = pkVal;
                }
                if (pkVal) {
                    value = resolveExistingCellDisplay(value, pkVal, pkColumns, pendingChanges, {
                        colName: columnName,
                        autoIncrementColumns,
                        defaultValueColumns,
                        nullableColumns,
                    }).displayValue;
                }
            } else if (mergedRow.type === 'insertion') {
                const resolved = resolveInsertionCellDisplay(value, {
                    colName: columnName,
                    autoIncrementColumns,
                    defaultValueColumns,
                    nullableColumns,
                });
                excludeFromNullCount =
                    resolved.isAutoIncrementPlaceholder || resolved.isDefaultValuePlaceholder;
            }

            const valueIndex = values.length;
            values.push(value);
            columnTypes.push(columnTypeMap?.get(columnName));
            if (excludeFromNullCount) nullCountExclusions.add(valueIndex);
        };

        const hasSelectedRowInRange =
            range &&
            selectedRows.some((rowIndex) => rowIndex >= range.minRow && rowIndex <= range.maxRow);
        const visibleColumnsOutsideRange = !range
            ? visibleColIndices
            : hasSelectedRowInRange
              ? [...visibleColIndices.slice(0, rangeStart), ...visibleColIndices.slice(rangeEnd)]
              : [];

        if (range) {
            for (let rowIndex = range.minRow; rowIndex <= range.maxRow; rowIndex++) {
                for (const colIndex of rangeVisibleColumns) {
                    addCell(rowIndex, colIndex);
                }
            }
        }
        for (const rowIndex of selectedRows) {
            const columnsToVisit =
                range && rowIndex >= range.minRow && rowIndex <= range.maxRow
                    ? visibleColumnsOutsideRange
                    : visibleColIndices;
            for (const colIndex of columnsToVisit) {
                addCell(rowIndex, colIndex);
            }
        }
        if (selectedColumns.length > 0) {
            const unselectedRows: number[] = [];
            const unselectedRowsOutsideRange: number[] = [];
            for (let rowIndex = 0; rowIndex < mergedRows.length; rowIndex++) {
                if (selectedRowIndices.has(rowIndex)) continue;
                unselectedRows.push(rowIndex);
                if (!range || rowIndex < range.minRow || rowIndex > range.maxRow) {
                    unselectedRowsOutsideRange.push(rowIndex);
                }
            }
            for (const colIndex of selectedColumns) {
                const rowsToVisit =
                    range && colIndex >= range.minCol && colIndex <= range.maxCol
                        ? unselectedRowsOutsideRange
                        : unselectedRows;
                for (const rowIndex of rowsToVisit) {
                    addCell(rowIndex, colIndex);
                }
            }
        }

        if (identityWorkExceeded) return null;
        return values.length >= 2
            ? summarizeSelection(values, columnTypes, nullCountExclusions)
            : null;
    }, [
        cellRange,
        selectedRowIndices,
        selectedColIndices,
        mergedRows,
        columns,
        visibleColIndices,
        hiddenColIndices,
        isCellMasked,
        columnTypeMap,
        pkIndexMaps,
        pkColumns,
        pendingChanges,
        autoIncrementColumns,
        defaultValueColumns,
        nullableColumns,
        pendingChangeColumnIndex,
    ]);

    // Recheck the original record on refresh. Update permissions without replacing
    // the opening snapshot (the compact form's draft is tied to that snapshot).
    useLayoutEffect(() => {
        if (!rightSidebar.isOpen || rightSidebar.activePanel !== 'row-editor') return;
        const editorData = rightSidebar.rowEditorData;
        if (!editorData || editorData.owner !== rowEditorOwner) return;

        const matches = (row: MergedRow) =>
            (row.type === 'insertion') === editorData.isInsertion &&
            recordKey(row) === editorData.recordKey;
        // Use the original position only as a fast path: refreshes can move either kind of row.
        const atIndex = mergedRows[editorData.rowIndex];
        const mr =
            editorData.recordKey === undefined
                ? undefined
                : atIndex && matches(atIndex)
                  ? atIndex
                  : mergedRows.find(matches);
        const readOnly = !mr || !canEditRecord(mr);
        const {focusField} = editorData;
        // An untyped field preview must not acquire extensions mid-session, even
        // if other fields had metadata at open time or the missing type arrives later.
        const extensionsEnabled =
            !readOnly &&
            hasRowEditorExtensionMetadata(focusField) &&
            (focusField === undefined ||
                editorData.columns.some(({name, type}) => name === focusField && !!type));
        // A metadata refresh can fail without invalidating an insertion's tempId.
        // Keep known restrictions until current metadata identifies a writable field.
        const editableFields = new Set<string>();
        for (const {name, isGenerated} of editorData.columns) {
            if ((columnMetadata?.length || !isGenerated) && canEditRecordField(name)) {
                editableFields.add(name);
            }
        }
        const fieldPermissionsChanged = editorData.columns.some(
            ({name, isGenerated}) => !!isGenerated !== !editableFields.has(name),
        );
        if (
            readOnly !== editorData.readOnly ||
            extensionsEnabled !== editorData.extensionsEnabled ||
            fieldPermissionsChanged
        ) {
            rightSidebar.updateRowEditorData({
                readOnly,
                extensionsEnabled,
                columns: fieldPermissionsChanged
                    ? editorData.columns.map((column) => ({
                          ...column,
                          isGenerated: !editableFields.has(column.name),
                      }))
                    : editorData.columns,
            });
        }

        rightSidebar.onChangeRef.current = (colName: string, value: unknown) => {
            if (!mr || readOnly || !editableFields.has(colName)) {
                return false;
            }
            if (mr.type === 'insertion' && mr.tempId && onPendingInsertionChange) {
                onPendingInsertionChange(mr.tempId, colName, value);
                return true;
            }
            if (mr.type === 'existing' && pkColumns && onPendingChange) {
                onPendingChange(buildPkMap(pkColumns, mr.rowData, pkIndexMaps), colName, value);
                return true;
            }
            return false;
        };
    }, [
        rightSidebar,
        rowEditorOwner,
        recordKey,
        mergedRows,
        canEditRecord,
        canEditRecordField,
        hasRowEditorExtensionMetadata,
        columnMetadata,
        onPendingInsertionChange,
        onPendingChange,
        pkColumns,
        pkIndexMaps,
    ]);

    // Close sidebar when this DataGrid unmounts (route change, tab switch)
    const rightSidebarRef = useRef(rightSidebar);
    rightSidebarRef.current = rightSidebar;
    useEffect(() => {
        return () => {
            if (
                rightSidebarRef.current.isOpen &&
                rightSidebarRef.current.activePanel === 'row-editor' &&
                rightSidebarRef.current.rowEditorData?.owner === rowEditorOwner
            ) {
                rightSidebarRef.current.close();
            }
        };
    }, [rowEditorOwner]);

    // The row as the sidebar edits it. A field that opens in a JSON editor gets
    // its stored value, so BSON types survive a save; the others get plain text.
    const sidebarRecords = useCallback(
        ({rowData, type}: MergedRow) => {
            const isInsertion = type === 'insertion';
            const original = rowToRecord(columns, rowData);
            const toEditable = (
                shown: Record<string, unknown>,
                stored: Record<string, unknown>,
            ): Record<string, unknown> =>
                Object.fromEntries(
                    Object.entries(shown).map(([name, value]) => {
                        const hasJsonEditor =
                            isStructuredValue(original[name]) ||
                            isJsonColumn(columnTypeMap?.get(name) ?? '');
                        return [name, hasJsonEditor ? stored[name] : storedValue(value)];
                    }),
                );
            return {
                rowData: toEditable(
                    buildRowDataWithPending(rowData, isInsertion),
                    buildRowDataWithPending(rowData, isInsertion, true),
                ),
                originalRowData: isInsertion
                    ? undefined
                    : toEditable(original, rowToRecord(columns, storedValue(rowData))),
            };
        },
        [columns, columnTypeMap, buildRowDataWithPending],
    );

    // Unified handler for opening a row in the right sidebar
    const openInSidebar = useCallback(
        (rowIndex: number, focusField?: string, touchMode?: boolean, trigger?: HTMLElement) => {
            // The row editor writes one table; a join result has several.
            if (joinEdit) return;
            const mergedRow = mergedRows[rowIndex];
            if (!mergedRow) return;
            const isInsertion = mergedRow.type === 'insertion';
            const {rowData, originalRowData} = sidebarRecords(mergedRow);

            const colsMeta = columns.map((colName) => {
                const meta = columnMetadata?.find((c) => c.name === colName);
                return {
                    name: colName,
                    type: meta?.data_type,
                    booleanType: meta?.full_type ?? meta?.data_type,
                    characterMaximumLength: meta?.character_maximum_length,
                    isGenerated: !canEditRecordField(colName),
                };
            });

            const readOnly = !canEditRecord(mergedRow);
            rightSidebar.openRowEditor({
                owner: rowEditorOwner,
                recordKey: recordKey(mergedRow),
                returnFocusTo: () => (trigger?.isConnected ? trigger : parentRef.current),
                touchMode,
                readOnly,
                extensionsEnabled: !readOnly && hasRowEditorExtensionMetadata(focusField),
                rowData,
                originalRowData,
                rowIndex,
                focusField,
                focusTrigger: focusField === undefined ? undefined : ++focusTriggerRef.current,
                isInsertion,
                columns: colsMeta,
                autoIncrementColumns,
                defaultValueColumns,
                nullableColumns,
                detectJsonInTextColumns,
                connectionId,
                tableName,
                pkColumns,
                schema: activeSchema,
                database,
            });
        },
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [
            mergedRows,
            sidebarRecords,
            columns,
            columnMetadata,
            canEditRecordField,
            hasRowEditorExtensionMetadata,
            autoIncrementColumns,
            defaultValueColumns,
            nullableColumns,
            detectJsonInTextColumns,
            connectionId,
            tableName,
            pkColumns,
            joinEdit,
            activeSchema,
            database,
            rightSidebar.openRowEditor,
            rowEditorOwner,
            recordKey,
            canEditRecord,
        ],
    );

    // Follow row selection: update sidebar when a single row is selected
    useEffect(() => {
        if (!rightSidebar.isOpen || rightSidebar.activePanel !== 'row-editor') return;
        if (rightSidebar.rowEditorData?.owner !== rowEditorOwner || rightSidebar.isPinned) return;
        if (rightSidebar.rowEditorData.touchMode || rightSidebar.hasDraft) return;
        if (settings.rowEditorFollowSelection === false) return;
        if (selectedRowIndices.size !== 1) return;

        const rowIndex = selectedRowIndices.values().next().value as number;
        const mergedRow = mergedRows[rowIndex];
        if (!mergedRow) return;

        // Don't update if it's the same row already showing
        if (rightSidebar.rowEditorData?.rowIndex === rowIndex) return;

        const isInsertion = mergedRow.type === 'insertion';
        const {rowData, originalRowData} = sidebarRecords(mergedRow);

        rightSidebar.updateRowEditorData({
            recordKey: recordKey(mergedRow),
            readOnly: !canEditRecord(mergedRow),
            rowData,
            originalRowData,
            rowIndex,
            isInsertion,
            focusField: undefined,
        });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [
        selectedRowIndices,
        rightSidebar.isOpen,
        rightSidebar.activePanel,
        rightSidebar.isPinned,
        rightSidebar.hasDraft,
        rightSidebar.rowEditorData?.rowIndex,
        rightSidebar.rowEditorData?.owner,
        rightSidebar.rowEditorData?.touchMode,
        rowEditorOwner,
        canEditRecord,
        recordKey,
        rightSidebar.updateRowEditorData,
        settings.rowEditorFollowSelection,
        mergedRows,
        sidebarRecords,
    ]);

    // Handle keyboard shortcut toggle: if sidebar is open, close it.
    // If closed and a row is selected, open with that row's data.
    useEffect(() => {
        const handler = () => {
            if (rightSidebar.isOpen) {
                rightSidebar.close();
                return;
            }
            // Don't open if readonly or no table context
            if (readonlyProp || !tableName || joinEdit) return;
            // Find the single selected row to open
            if (selectedRowIndices.size === 1) {
                const rowIndex = selectedRowIndices.values().next().value as number;
                openInSidebar(rowIndex);
            }
        };
        window.addEventListener('tabularis:toggle-right-sidebar', handler);
        return () => {
            window.removeEventListener('tabularis:toggle-right-sidebar', handler);
        };
    }, [rightSidebar, selectedRowIndices, openInSidebar, readonlyProp, tableName, joinEdit]);

    const handleCellDoubleClick = useCallback(
        (
            rowIndex: number,
            colIndex: number,
            value: unknown,
            directValue?: unknown,
            openReason: EditorOpenReason = 'doubleClick',
        ) => {
            const mergedRow = mergedRows[rowIndex];
            if (!mergedRow) return;

            const colName = columns[colIndex];
            // A cell of a join result is locked when its column is, or when its
            // table has no row here (a LEFT JOIN with no match).
            const isGeneratedColumn =
                (generatedColumns?.has(colName.toLowerCase()) ?? false) ||
                (joinEdit?.isCellLocked(rowIndex, colName) ?? false);

            const colType = columnTypeMap?.get(colName);

            // Open the dedicated viewer for structured cells before checking whether
            // the grid is editable, so query and notebook results remain inspectable.
            const rawCellValue = mergedRow.rowData[colIndex];
            if (isJsonCellTarget(colType, rawCellValue) || Array.isArray(rawCellValue)) {
                const isInsertion = mergedRow.type === 'insertion';
                openJsonViewerWindow(
                    value,
                    rawCellValue,
                    colName,
                    mergedRow.rowData,
                    rowIndex,
                    isInsertion,
                    mergedRow.tempId,
                    (readonlyProp ?? false) || isGeneratedColumn,
                );
                return;
            }

            if (isGeneratedColumn) {
                return;
            }

            if (!canEditRows || readonlyProp) return;

            // No usable row identity (no primary key and no safe all-columns
            // fallback, see resolveRowIdentity) → explain instead of silently
            // ignoring the double-click (#598).
            if (mergedRow.type !== 'insertion' && (!pkColumns || pkColumns.length === 0)) {
                showAlert(
                    t('dataGrid.noRowIdentity', {
                        table: tableName,
                        defaultValue:
                            'Rows can\'t be edited: "{{table}}" has no primary key, so editing requires the result to include all table columns. Select all columns (e.g. SELECT *) or add a primary key.',
                    }),
                    {title: t('common.error'), kind: 'warning'},
                );
                return;
            }

            // For existing rows we must be able to build a safe UPDATE. Two guards,
            // each running whenever the data it depends on is available, so they
            // don't silently no-op when a driver omits result metadata:
            //
            // 1. Every primary key column must be present in the result set (needed
            //    for the WHERE clause). Depends only on pkColumns + columns.
            // 2. The edited column must map to a real physical column of the table
            //    (prevents malformed UPDATEs on aliased/computed columns). Requires
            //    columnMetadata; skipped when it's unavailable.
            if (mergedRow.type !== 'insertion') {
                const missingPk = (pkColumns ?? []).filter(
                    (pk) => !columns.some((c) => c.toLowerCase() === pk.toLowerCase()),
                );
                if (missingPk.length > 0) {
                    showAlert(
                        t('dataGrid.pkRequiredToEdit', {
                            pk: missingPk.join(', '),
                            defaultValue:
                                'To edit this result, include the primary key column "{{pk}}" in your SELECT.',
                        }),
                        {title: t('common.error'), kind: 'warning'},
                    );
                    return;
                }

                if (columnMetadata && columnMetadata.length > 0) {
                    const realColumns = new Set(columnMetadata.map((c) => c.name.toLowerCase()));
                    if (!realColumns.has(colName.toLowerCase())) {
                        showAlert(
                            t('dataGrid.columnNotEditable', {
                                column: colName,
                                table: tableName,
                                defaultValue:
                                    'Column "{{column}}" can\'t be edited — it is not a direct column of table "{{table}}" (likely an alias or computed value).',
                            }),
                            {title: t('common.error'), kind: 'warning'},
                        );
                        return;
                    }
                }
            }

            if (
                colType &&
                (isBlobColumn(colType, columnLengthMap?.get(colName)) || isBlobWireFormat(value))
            ) {
                openInSidebar(rowIndex, colName);
                return;
            }

            if (directValue !== undefined) {
                editingCellRef.current = {rowIndex, colIndex, value: directValue, openReason};
                setEditingCell(editingCellRef.current);
                return true;
            }

            let editValue = value;
            if (colType && isGeometricType(colType) && value !== null && value !== undefined) {
                editValue = formatGeometricValue(value);
            } else if (value !== null && typeof value === 'object') {
                editValue = JSON.stringify(value);
            }

            const doubleClickAction = settings.cellDoubleClickAction ?? 'inline';

            // A join result has no row editor, so a sidebar-only preference
            // would leave its cells with no way to edit: they edit inline.
            if (doubleClickAction === 'sidebar' && !joinEdit) {
                openInSidebar(rowIndex, colName);
            } else if (doubleClickAction === 'both') {
                setEditingCell({rowIndex, colIndex, value: editValue, openReason});
                // Don't pass focusField — inline edit keeps focus, sidebar just scrolls
                openInSidebar(rowIndex);
            } else {
                // "inline" — default current behavior
                setEditingCell({rowIndex, colIndex, value: editValue, openReason});
            }
        },
        [
            tableName,
            canEditRows,
            joinEdit,
            readonlyProp,
            mergedRows,
            pkColumns,
            columns,
            columnTypeMap,
            columnLengthMap,
            columnMetadata,
            generatedColumns,
            isJsonCellTarget,
            openInSidebar,
            openJsonViewerWindow,
            showAlert,
            t,
            settings.cellDoubleClickAction,
        ],
    );

    const isCommittingRef = useRef(false);

    /**
     * Submits the value typed into the grid to the whole selection (#1692).
     * With `keepOpenOnError` the editor stays open and focused when the value
     * doesn't fit the column's type, so it can be corrected.
     *
     * Returns whether the editor was closed.
     */
    const commitTypedEdit = useCallback(
        (keepOpenOnError: boolean): boolean => {
            const editingCell = editingCellRef.current;
            if (!editingCell?.bulkSelection) return false;
            const result = applyTypedEditRef.current(
                String(editingCell.value ?? ''),
                editingCell.bulkSelection,
            );
            if (!result.ok) {
                if (!keepOpenOnError) {
                    closeEditor();
                    return true;
                }
                // The value doesn't fit: the editor stays open and focused, so
                // the user can correct it.
                editInputRef.current?.focus({preventScroll: true});
                return false;
            }
            closeEditor();
            return true;
        },
        [closeEditor],
    );

    // The latest `editableCellValue`, for a handler that runs after a commit.
    const editableCellValueRef = useRef<((row: MergedRow, col: number) => unknown) | null>(null);

    const handleEditCommit = useCallback(async () => {
        // Prevent multiple concurrent commits (e.g., from rapid blur events)
        if (isCommittingRef.current) return;
        const editingCell = editingCellRef.current;
        if (!editingCell || !canEditRows) {
            closeEditor();
            return;
        }

        // A value typed into the grid applies to the whole selection (#1692).
        // Leaving the editor submits it; a value that doesn't fit closes the
        // editor with the error.
        if (editingCell.bulkSelection) {
            commitTypedEdit(false);
            return;
        }

        isCommittingRef.current = true;

        try {
            const {rowIndex, colIndex, value} = editingCell;

            // An editor that didn't pass the double-click guard (opened by Tab)
            // must not stage a value the save would drop.
            if (joinEdit?.isCellLocked(rowIndex, columns[colIndex])) {
                closeEditor();
                return;
            }

            // Safety check: ensure mergedRows has data
            if (!mergedRows || rowIndex >= mergedRows.length) {
                console.warn('Invalid rowIndex in handleEditCommit');
                closeEditor();
                return;
            }

            // Check if this is an insertion row
            const mergedRow = mergedRows[rowIndex];
            const isInsertion = mergedRow?.type === 'insertion';

            if (isInsertion) {
                // Handle insertion cell edit
                if (onPendingInsertionChange && mergedRow.tempId) {
                    const colName = columns[colIndex];
                    onPendingInsertionChange(mergedRow.tempId, colName, value);
                }
                closeEditor();
                return;
            }

            // Existing row logic
            const row = mergedRow.rowData;
            if (!row) {
                console.warn('Invalid row data in handleEditCommit');
                closeEditor();
                return;
            }

            // Original value
            const originalValue = row[colIndex];

            // Check if value changed (handling string/number differences)
            const isUnchanged = String(value) === String(originalValue);

            if (isUnchanged && !onPendingChange) {
                closeEditor();
                return;
            }

            // PK Value - check pkIndexMaps is valid
            if (pkIndexMaps.length === 0 || !pkColumns) {
                closeEditor();
                return;
            }
            const pkMapVal = buildPkMap(pkColumns, row, pkIndexMaps);
            const colName = columns[colIndex];

            if (onPendingChange) {
                // If value matches original, pass undefined to remove the pending change
                onPendingChange(pkMapVal, colName, isUnchanged ? undefined : value);
                closeEditor();
                return;
            }

            if (!connectionId || !tableName) return;

            // Production safety: this path writes immediately, without the
            // staged-changes commit (which has its own guard upstream).
            if (!(await guardProductionWrite(connectionId))) {
                closeEditor();
                return;
            }

            // Legacy immediate update
            try {
                const colMeta = columnMetadata?.find((c) => c.name === colName);
                const expectedValues =
                    isOptimisticComparableValue(originalValue, colMeta) && !(colName in pkMapVal)
                        ? {[colName]: originalValue}
                        : undefined;
                const affected = await client.call('update_record', {
                    connectionId,
                    table: tableName,
                    pkMap: pkMapVal,
                    colName,
                    newVal: value,
                    ...(expectedValues ? {expectedValues} : {}),
                    ...(activeSchema ? {schema: activeSchema} : {}),
                    ...(database ? {database} : {}),
                });
                if (affected === 0) {
                    showAlert(t('dataGrid.conflict.immediateZeroAffected'), {
                        title: t('common.error'),
                        kind: 'warning',
                    });
                    closeEditor();
                    return;
                }
                if (onRefresh) onRefresh();
            } catch (e) {
                console.error('Update failed:', e);
                showAlert(t('dataGrid.updateFailed') + e, {
                    title: t('common.error'),
                    kind: 'error',
                });
            }
            closeEditor();
        } finally {
            isCommittingRef.current = false;
        }
    }, [
        tableName,
        canEditRows,
        joinEdit,
        mergedRows,
        columns,
        onPendingInsertionChange,
        onPendingChange,
        pkIndexMaps,
        pkColumns,
        connectionId,
        activeSchema,
        database,
        onRefresh,
        showAlert,
        t,
        guardProductionWrite,
        client,
        columnMetadata,
        closeEditor,
        commitTypedEdit,
    ]);

    const handleKeyDown = useCallback(
        (e: React.KeyboardEvent) => {
            const editingCell = editingCellRef.current;
            if (e.key === 'Enter') {
                // A value typed into the grid applies to a whole selection
                // (#1692): Enter submits it and keeps the editor open when the
                // value doesn't fit, so it can be corrected.
                if (editingCell?.bulkSelection) {
                    // An IME composition is confirmed with Enter, and the text
                    // is not finished then: submitting it would stage the
                    // partial text over the whole selection.
                    if (isTextCompositionKeyEvent(e.nativeEvent)) return;
                    if (commitTypedEdit(true)) {
                        parentRef.current?.focus({preventScroll: true});
                    }
                    return;
                }
                handleEditCommit();
                // The editor unmounts here, dropping focus to <body>. Hand it back to
                // the grid so arrow-key navigation keeps working. Only for keyboard
                // exits — committing via blur must leave focus wherever the user clicked.
                parentRef.current?.focus({preventScroll: true});
            } else if (e.key === 'Escape') {
                // Moving focus fires blur synchronously; cancellation must precede it.
                editingCellRef.current = null;
                setEditingCell(null);
                parentRef.current?.focus({preventScroll: true});
            } else if (e.key === 'Tab') {
                e.preventDefault(); // Prevent default tab behavior

                if (!editingCell) return;

                // A value typed into the grid applies to a whole selection
                // (#1692): Tab submits it and stops there, instead of opening
                // an editor on the next cell.
                if (editingCell.bulkSelection) {
                    if (commitTypedEdit(true)) {
                        parentRef.current?.focus({preventScroll: true});
                    }
                    return;
                }

                // Commit current cell first
                handleEditCommit();

                const {rowIndex, colIndex} = editingCell;
                const totalRows = mergedRows.length;

                // Calculate next position, skipping hidden columns (#1299)
                // and, in a join result, the cells that are locked.
                let nextRowIndex = rowIndex;
                let position = toViewColumn(colIndex, visibleColIndices);
                let nextColIndex = colIndex;
                const maxSteps = Math.max(1, totalRows * visibleColIndices.length);
                for (let step = 0; step < maxSteps; step++) {
                    position += 1;
                    // If we're at the last column, move to next row
                    if (position >= visibleColIndices.length) {
                        position = 0;
                        // At the last row, wrap to the first row
                        nextRowIndex = nextRowIndex + 1 >= totalRows ? 0 : nextRowIndex + 1;
                    }
                    nextColIndex = visibleColIndices[position];
                    if (!joinEdit?.isCellLocked(nextRowIndex, columns[nextColIndex])) break;
                }

                // Get the value of the next cell
                const nextRow = mergedRows[nextRowIndex];
                if (nextRow) {
                    // Set editing on the next cell
                    setTimeout(() => {
                        // As the grid shows it, pending edits included: an editor
                        // seeded with the raw value would, committed unchanged,
                        // roll the staged value back (on every copy of a join row).
                        // Read after the commit above has been applied.
                        const nextValue =
                            editableCellValueRef.current?.(nextRow, nextColIndex) ??
                            nextRow.rowData[nextColIndex];
                        setEditingCell({
                            rowIndex: nextRowIndex,
                            colIndex: nextColIndex,
                            value: nextValue,
                        });
                    }, 0);
                }
            }
        },
        [handleEditCommit, commitTypedEdit, mergedRows, visibleColIndices, joinEdit, columns],
    );

    // Commit a specific value in a single event, bypassing the editingCellRef
    // lag (the ref is synced via a passive effect, so a picker that changes and
    // commits within the same click — e.g. an ENUM dropdown — would otherwise
    // read the stale previous value).
    const commitEditWithValue = useCallback(
        (value: unknown) => {
            if (editingCellRef.current) {
                editingCellRef.current = {...editingCellRef.current, value};
            }
            handleEditCommit();
        },
        [handleEditCommit],
    );

    const changeBooleanCell = useCallback(
        (rowIndex: number, colIndex: number, value: unknown) => {
            if (
                handleCellDoubleClick(
                    rowIndex,
                    colIndex,
                    mergedRows[rowIndex]?.rowData[colIndex],
                    value,
                )
            ) {
                handleEditCommit();
            }
        },
        [handleCellDoubleClick, handleEditCommit, mergedRows],
    );

    const columnHelper = useMemo(() => createColumnHelper<unknown[]>(), []);

    const coreRowModel = useMemo(() => getCoreRowModel(), []);

    const sortClauseInfo = useMemo(
        () => getColumnSortInfo(columns, sortClause, copyDriver),
        [columns, sortClause, copyDriver],
    );

    const tableColumns = React.useMemo(
        () =>
            columns.map((colName, index) => {
                const colLabel = columnLabels[index] ?? colName;
                return columnHelper.accessor((row) => row[index], {
                    // react-table requires a non-empty, unique `id` when an accessorFn is used.
                    // Some drivers (e.g. SQL Server `SELECT @@VERSION`, Postgres `SELECT 1 AS ""`)
                    // return columns with an empty name, and JOINs can return multiple columns
                    // with the same name (e.g. `SELECT a.id, b.id`).
                    id: colLabel !== '' ? colLabel : `__unnamed_${index}__`,
                    header: () => {
                        const columnSortInfo = sortClauseInfo.byColumn.get(colName);
                        const sortState = columnSortInfo?.direction ?? null;
                        const displaySortState: 'none' | 'asc' | 'desc' = sortState ?? 'none';
                        const sortAction = getSortButtonAction(
                            displaySortState,
                            defaultSortDirection,
                        );
                        const sortButtonLabel =
                            sortAction === 'asc'
                                ? t('dataGrid.sortByAsc', {col: colName})
                                : sortAction === 'desc'
                                  ? t('dataGrid.sortByDesc', {col: colName})
                                  : t('dataGrid.clearSort');
                        const sortPriority = columnSortInfo?.priority ?? null;
                        const priorityLabel =
                            sortPriority !== null && sortClauseInfo.termCount >= 2
                                ? t('dataGrid.sortPriority', {priority: sortPriority})
                                : null;
                        const accessibleSortButtonLabel = priorityLabel
                            ? `${sortButtonLabel}, ${priorityLabel}`
                            : sortButtonLabel;
                        // Column data type for the DataGrip-style header hover tooltip.
                        // Only populated when column metadata is present (i.e. table
                        // browse), not for arbitrary query results.
                        const colType = columnTypeMap?.get(colName);
                        const colComment = columnCommentMap?.get(colName);
                        const colFk = fksByColumn.get(colName);
                        const colDecoration = columnHeaderDecorations.get(colName);
                        const colDecorationTooltip = colDecoration?.tooltip;
                        const hasMetadataTooltip = Boolean(
                            colType || colComment || colFk || colDecorationTooltip,
                        );
                        const tooltipAlignment =
                            !transposed && index === visibleColIndices[visibleColIndices.length - 1]
                                ? 'right-0'
                                : 'left-0';

                        return (
                            <div
                                role="button"
                                tabIndex={0}
                                aria-label={t('dataGrid.selectColumn')}
                                className="relative flex min-w-0 items-center gap-2 select-none group/header cursor-pointer"
                                onClick={(e) => {
                                    // Plain click selects the column, Cmd/Ctrl toggles it,
                                    // Shift range-selects from the anchor.
                                    e.preventDefault();
                                    e.stopPropagation();
                                    handleColumnHeaderSelectRef.current(index, e);
                                }}
                                onKeyDown={onActivationKey(
                                    (e: React.KeyboardEvent<HTMLDivElement>) =>
                                        handleColumnHeaderSelectRef.current(index, e),
                                )}
                                title={hasMetadataTooltip ? undefined : t('dataGrid.selectColumn')}
                                aria-describedby={
                                    hasMetadataTooltip
                                        ? `${headerTooltipIdPrefix}-hdr-${index}`
                                        : undefined
                                }
                            >
                                {colDecoration?.secondaryText ? (
                                    <span
                                        className={
                                            transposed
                                                ? colDecoration.badge
                                                    ? 'flex min-w-0 max-w-[65%] overflow-hidden items-baseline gap-1.5'
                                                    : 'flex min-w-0 overflow-hidden items-baseline gap-1.5'
                                                : 'flex flex-col min-w-0 leading-tight'
                                        }
                                    >
                                        <span
                                            className={
                                                transposed
                                                    ? 'shrink-0 max-w-full truncate'
                                                    : 'truncate'
                                            }
                                        >
                                            {colName}
                                        </span>
                                        <span
                                            data-testid="column-header-decoration-secondary"
                                            className="min-w-0 truncate text-[10px] font-normal normal-case tracking-normal text-muted"
                                        >
                                            {colDecoration.secondaryText}
                                        </span>
                                    </span>
                                ) : (
                                    <span
                                        className={
                                            transposed && colDecoration?.badge
                                                ? 'min-w-0 max-w-[65%] truncate'
                                                : 'truncate'
                                        }
                                    >
                                        {colName}
                                    </span>
                                )}
                                {colDecoration?.badge && (
                                    <span
                                        data-testid="column-header-decoration-badge"
                                        className="min-w-0 truncate text-[10px] font-normal normal-case tracking-normal leading-none px-1.5 py-0.5 rounded bg-surface-secondary text-muted border border-default"
                                    >
                                        {colDecoration.badge}
                                    </span>
                                )}
                                {colFk && (
                                    <Link2
                                        size={12}
                                        className="shrink-0 text-muted"
                                        aria-hidden="true"
                                        data-fk-indicator={colName}
                                    />
                                )}
                                {onSort && (
                                    <button
                                        type="button"
                                        data-sort-column-index={index}
                                        data-sort-column-name={colName}
                                        className="flex shrink-0 flex-col items-center justify-center cursor-pointer"
                                        aria-label={accessibleSortButtonLabel}
                                        title={
                                            // Suppress the native sort-hint title while the type
                                            // tooltip is shown, to avoid two overlapping tooltips.
                                            hasMetadataTooltip
                                                ? undefined
                                                : accessibleSortButtonLabel
                                        }
                                        onClick={(e) => {
                                            e.preventDefault();
                                            e.stopPropagation();
                                            onSort(colName, {additive: e.shiftKey});
                                        }}
                                        onKeyDown={(e) => {
                                            if (e.key !== 'Enter' && e.key !== ' ') return;
                                            e.preventDefault();
                                            e.stopPropagation();
                                            onSort(colName, {
                                                additive: e.shiftKey,
                                                ...(e.shiftKey ? {keyboardColumnIndex: index} : {}),
                                            });
                                        }}
                                    >
                                        {displaySortState === 'asc' && (
                                            <ArrowUp size={14} className="text-accent" />
                                        )}
                                        {displaySortState === 'desc' && (
                                            <ArrowDown size={14} className="text-accent" />
                                        )}
                                        {displaySortState === 'none' && (
                                            <ArrowUpDown
                                                size={14}
                                                className="text-secondary/60 opacity-50 group-hover/header:opacity-100 transition-opacity"
                                            />
                                        )}
                                        {priorityLabel && (
                                            <span
                                                aria-hidden="true"
                                                className="text-xs leading-none text-muted"
                                            >
                                                {sortPriority}
                                            </span>
                                        )}
                                    </button>
                                )}
                                {hasMetadataTooltip && (
                                    <span
                                        role="tooltip"
                                        id={`${headerTooltipIdPrefix}-hdr-${index}`}
                                        className={`pointer-events-none absolute ${tooltipAlignment} top-full z-20 mt-1 hidden max-w-sm whitespace-normal rounded-lg border border-strong bg-tooltip px-2 py-1 text-left text-xs font-normal normal-case tracking-normal text-secondary shadow-xl group-hover/header:block group-focus-within/header:block`}
                                    >
                                        {colType && (
                                            <span className="block whitespace-nowrap">
                                                <span className="text-primary">{colName}</span>:{' '}
                                                {colType}
                                            </span>
                                        )}
                                        {colFk && (
                                            <span className="block break-words">
                                                → {formatForeignKeyReference(colFk, fkDriverId)}
                                            </span>
                                        )}
                                        {colComment && (
                                            <span className="mt-1 block whitespace-pre-wrap text-secondary">
                                                {colComment}
                                            </span>
                                        )}
                                        {colDecorationTooltip &&
                                            colDecorationTooltip !== colComment && (
                                                <span
                                                    data-testid="column-header-decoration-tooltip"
                                                    className="mt-1 block whitespace-pre-wrap text-secondary"
                                                >
                                                    {colDecorationTooltip}
                                                </span>
                                            )}
                                    </span>
                                )}
                            </div>
                        );
                    },
                });
            }),
        [
            columns,
            columnLabels,
            columnHelper,
            t,
            sortClauseInfo,
            defaultSortDirection,
            onSort,
            columnTypeMap,
            columnCommentMap,
            columnHeaderDecorations,
            fksByColumn,
            fkDriverId,
            transposed,
            visibleColIndices,
        ],
    );

    const parentRef = useRef<HTMLDivElement>(null);
    const gridActivityRef = useRef<HTMLDivElement>(null);
    const isActiveGridPasteRef = useRef(false);
    // Tracks whether this grid was the last one interacted with, so
    // document-level shortcuts (Cmd/Ctrl+A) only act on the active grid when
    // several grids are mounted (e.g. multi-result panels).
    const isActiveGridRef = useRef(false);
    const gridActivity = useRef<GridActivity>({grid: isActiveGridRef, paste: isActiveGridPasteRef});
    const [parentViewport, setParentViewport] = useState({width: 0, height: 0});
    const {width: parentViewportWidth, height: parentViewportHeight} = parentViewport;
    const gridTouch = useGridTouch(parentViewportWidth);
    // Leave room for records even when a split pane is narrower than the default label.
    const transposedFieldLabelWidth =
        parentViewportWidth > 0
            ? Math.min(TRANSPOSED_FIELD_LABEL_WIDTH, Math.floor(parentViewportWidth * 0.4))
            : TRANSPOSED_FIELD_LABEL_WIDTH;

    // Results can start with no fields (and no scrollport). Observe the node
    // for as long as it is attached, not just on the DataGrid's first mount.
    const bindScrollport = useCallback((el: HTMLDivElement | null) => {
        if (!el) return;
        parentRef.current = el;
        const update = () => {
            if (parentRef.current !== el) return;
            const width = el.clientWidth;
            const height = el.clientHeight;
            setParentViewport((prev) =>
                prev.width === width && prev.height === height ? prev : {width, height},
            );
        };
        update();
        const observer = new ResizeObserver(update);
        observer.observe(el);
        return () => {
            parentRef.current = null;
            observer.disconnect();
            setParentViewport({width: 0, height: 0});
        };
    }, []);

    const handleScroll = useCallback(
        (e: React.UIEvent<HTMLDivElement>) => {
            onScrollTopChange?.(e.currentTarget.scrollTop);
            onScrollLeftChange?.(e.currentTarget.scrollLeft);
        },
        [onScrollTopChange, onScrollLeftChange],
    );

    // Memoize table data to prevent unnecessary re-renders
    const tableData = useMemo(() => mergedRows.map((r) => r.rowData), [mergedRows]);

    const table = useReactTable({
        data: tableData,
        columns: tableColumns,
        getCoreRowModel: coreRowModel,
    });

    const {rows: tableRows} = table.getRowModel();

    const rowVirtualizer = useVirtualizer({
        count: tableRows.length,
        getScrollElement: () => parentRef.current,
        estimateSize: () => rowHeight,
        overscan: 10,
        enabled: !transposed,
    });
    // The virtualizer caches row sizes and does not watch `estimateSize`, so a
    // density or font size change while the grid is mounted re-measures the rows.
    const measuredRowHeightRef = useRef(rowHeight);
    useEffect(() => {
        if (measuredRowHeightRef.current === rowHeight) return;
        measuredRowHeightRef.current = rowHeight;
        rowVirtualizer.measure();
    }, [rowHeight, rowVirtualizer]);

    // Transposed layout (#561): records run horizontally, so they are
    // virtualized on the x axis instead. Fields (visual rows) are few enough
    // to render all of them.
    const recordVirtualizer = useVirtualizer({
        horizontal: true,
        count: tableRows.length,
        getScrollElement: () => parentRef.current,
        estimateSize: () => TRANSPOSED_RECORD_WIDTH,
        overscan: 4,
        enabled: transposed,
        // Records start after the sticky field-label column, and scrolling to
        // one must keep it clear of that column.
        paddingStart: transposedFieldLabelWidth,
        scrollPaddingStart: transposedFieldLabelWidth,
    });
    // The virtualizer that owns the records, i.e. the one to scroll to a row.
    const recordAxisVirtualizer = transposed ? recordVirtualizer : rowVirtualizer;

    // Restore the initial offset once, after the virtualizer can scroll (#823).
    // A new insertion takes precedence, including on an already-mounted grid.
    const hasSetInitialScrollRef = useRef(false);
    const lastInsertionScrollCount = useRef<number | null>(null);
    const hasRenderedRows = recordAxisVirtualizer.getVirtualItems().length > 0;
    useLayoutEffect(() => {
        if (!scrollToNewInsertion) lastInsertionScrollCount.current = null;
        if (!hasRenderedRows) return;
        if (scrollToNewInsertion) {
            hasSetInitialScrollRef.current = true;
            if (lastInsertionScrollCount.current !== tableRows.length && tableRows.length > 0) {
                lastInsertionScrollCount.current = tableRows.length;
                recordAxisVirtualizer.scrollToIndex(tableRows.length - 1, {align: 'end'});
            }
            return;
        }
        if (hasSetInitialScrollRef.current) return;
        hasSetInitialScrollRef.current = true;
        if (initialScrollTop) {
            // Through the virtualizer, not the DOM node directly. Transposed,
            // the vertical axis isn't virtualized, so the node is scrolled.
            if (transposed) {
                parentRef.current?.scrollTo({top: initialScrollTop});
            } else {
                rowVirtualizer.scrollToOffset(initialScrollTop);
            }
        }
        if (initialScrollLeft) parentRef.current?.scrollTo({left: initialScrollLeft});
    }, [
        scrollToNewInsertion,
        initialScrollTop,
        initialScrollLeft,
        tableRows.length,
        rowVirtualizer,
        recordAxisVirtualizer,
        transposed,
        hasRenderedRows,
    ]);

    // Switching layouts starts at the top-left: the previous offsets point at an
    // arbitrary field or record in the other layout. The focus effect then
    // scrolls a focused cell back into view.
    const lastLayoutRef = useRef(transposed);
    useLayoutEffect(() => {
        if (lastLayoutRef.current === transposed) return;
        lastLayoutRef.current = transposed;
        const el = parentRef.current;
        if (!el) return;
        el.scrollTop = 0;
        el.scrollLeft = 0;
    }, [transposed]);

    // Lock the column widths once the first rows are on screen (#844). The
    // table starts in auto layout so the browser sizes each column to its
    // header and the rendered values; those widths are then measured and
    // held with a fixed layout, so scrolling through rows that are wider or
    // narrower no longer reflows the columns. Re-measured only when the
    // column set changes.
    const theadRowRef = useRef<HTMLTableRowElement>(null);
    const [lockedColumnWidths, setLockedColumnWidths] = useState<LockedColumnWidths | null>(null);
    const columnLayoutKey = useMemo(
        () =>
            getColumnLayoutKey(
                tableColumns.map((col) => col.id ?? ''),
                tableRows.length > 0,
            ),
        [tableColumns, tableRows.length],
    );
    const lockedWidths = resolveLockedColumnWidths(
        lockedColumnWidths,
        columnLayoutKey,
        tableColumns.length + 1,
    );
    // The locked widths cover every column (gutter first). The table renders
    // the gutter and the visible columns only (#1299), so everything below
    // works on those, by rendered position.
    const renderedWidthIndices = useMemo(
        () => [0, ...visibleColIndices.map((colIndex) => colIndex + 1)],
        [visibleColIndices],
    );
    const columnWidths = useMemo(
        () => pickRenderedColumnWidths(lockedWidths, renderedWidthIndices),
        [lockedWidths, renderedWidthIndices],
    );
    // Manual resizing (#1151) commits to the locked widths. During a frozen
    // drag the preview also feeds the sticky offsets and the viewport clamp.
    const tableRef = useRef<HTMLTableElement>(null);
    // `index` is a rendered position (gutter first), like the handles'.
    const resizeColumn = useCallback(
        (index: number, width: number) => {
            const slot = renderedWidthIndices[index];
            if (slot === undefined) return;
            setLockedColumnWidths((prev) => (prev ? resizeLockedColumn(prev, slot, width) : prev));
            const colName = columns[slot - 1];
            if (colName !== undefined && onColumnWidthChange) {
                onColumnWidthChange(colName, Math.round(width));
            }
        },
        [renderedWidthIndices, columns, onColumnWidthChange],
    );
    const {startResize, onResizeKeyDown, resizePreview, reconcileLayout} = useLockedColumnResize({
        tableRef,
        widths: transposed ? null : columnWidths,
        minWidth: DATA_GRID_MIN_COLUMN_WIDTH,
        maxWidth: DATA_GRID_MAX_COLUMN_WIDTH,
        previewStickyLayout: frozenThrough !== null,
        onResize: resizeColumn,
    });
    const displayColumnWidths = useMemo(
        () =>
            resizePreview && columnWidths
                ? columnWidths.map((width, index) =>
                      index === resizePreview.index ? resizePreview.width : width,
                  )
                : columnWidths,
        [resizePreview, columnWidths],
    );
    const [transposedHeights, setTransposedHeights] = useState<{
        header: number;
        fields: ReadonlyMap<number, number>;
    }>();
    useLayoutEffect(() => {
        if (!transposed) return;
        const table = parentRef.current?.querySelector('table');
        const header = table?.tHead;
        if (!table || !header) return;
        const fields = Array.from(
            table.querySelectorAll<HTMLTableRowElement>('tr[data-field-index]'),
        )
            .map((row) => ({row, colIndex: Number(row.dataset.fieldIndex)}))
            .filter(({colIndex}) => frozenThrough !== null && colIndex <= frozenThrough);
        const measure = () => {
            const fieldsByIndex = new Map<number, number>();
            for (const {row, colIndex} of fields) {
                const height = row.getBoundingClientRect().height;
                if (height > 0) fieldsByIndex.set(colIndex, height);
            }
            const headerHeight = header.getBoundingClientRect().height || DATA_GRID_ROW_HEIGHT;
            setTransposedHeights((prev) =>
                prev?.header === headerHeight &&
                prev.fields.size === fieldsByIndex.size &&
                Array.from(fieldsByIndex).every(
                    ([index, height]) => prev.fields.get(index) === height,
                )
                    ? prev
                    : {header: headerHeight, fields: fieldsByIndex},
            );
        };
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(header);
        for (const {row} of fields) observer.observe(row);
        return () => observer.disconnect();
    }, [transposed, visibleColIndices, frozenThrough, rowHeight, columns]);
    const frozenLayout = useMemo(
        () =>
            getFrozenFieldLayout({
                visibleColIndices,
                frozenThrough,
                columnWidths: displayColumnWidths,
                transposed,
                stickyColumnHeaders,
                rowHeight,
                transposedHeights,
                viewportSize: transposed ? parentViewportHeight : parentViewportWidth,
            }),
        [
            visibleColIndices,
            frozenThrough,
            displayColumnWidths,
            transposed,
            stickyColumnHeaders,
            rowHeight,
            transposedHeights,
            parentViewportHeight,
            parentViewportWidth,
        ],
    );
    const {offsets: frozenOffsets, boundaryColIndex: frozenBoundaryColIndex} = frozenLayout;

    const scrollCellIntoView = useCallback(
        (
            cell: HTMLElement,
            options: ScrollIntoViewOptions = {block: 'nearest', inline: 'nearest'},
        ) => {
            const parent = parentRef.current;
            if (!parent) return;
            const isFrozen = frozenOffsets.has(Number(cell.dataset.colIndex));
            const {scrollLeft, scrollTop} = parent;
            cell.scrollIntoView(options);
            // Scroll padding is for the moving cells. Preserve the pinned axis
            // when scrolling a frozen cell along the other one.
            if (isFrozen) {
                if (transposed) parent.scrollTop = scrollTop;
                else parent.scrollLeft = scrollLeft;
            }
        },
        [frozenOffsets, transposed],
    );

    const editingCellSelector = editingCell
        ? `td[data-row-index="${editingCell.rowIndex}"][data-col-index="${editingCell.colIndex}"]`
        : null;
    // Layout changes only keep the editor visible; scrollCellIntoView handles the frozen offsets.
    useEffect(() => {
        if (resizePreview || !editingCellSelector) return;
        const cell = parentRef.current?.querySelector<HTMLElement>(editingCellSelector);
        if (cell) scrollCellIntoView(cell);
    }, [editingCellSelector, scrollCellIntoView, resizePreview]);

    // Only entering or switching the logical edit cell moves focus.
    useEffect(() => {
        if (!editingCellSelector) return;
        const cell = parentRef.current?.querySelector<HTMLElement>(editingCellSelector);
        if (!cell) return;
        const input = editInputRef.current ?? cell.querySelector('input');
        input?.focus({preventScroll: true});
    }, [editingCellSelector]);
    useLayoutEffect(() => {
        if (columnWidths) return;
        // Wait until the grid is visible and its rows are rendered: a hidden
        // grid (inactive tab) or a not-yet-virtualized body measures wrong.
        if (parentViewportWidth === 0) return;
        if (tableRows.length > 0 && !hasRenderedRows) return;
        const headerRow = theadRowRef.current;
        if (!headerRow) return;
        const widths = Array.from(headerRow.children).map(
            (cell) => cell.getBoundingClientRect().width,
        );
        // A column hidden while measuring gets its width once it is shown.
        setLockedColumnWidths((prev) =>
            applyLayoutColumnWidths(
                mergeMeasuredColumnWidths(
                    prev,
                    columnLayoutKey,
                    tableColumns.length + 1,
                    renderedWidthIndices,
                    widths,
                ),
                columns,
                savedColumnWidths,
            ),
        );
    }, [
        columnWidths,
        columnLayoutKey,
        parentViewportWidth,
        tableRows.length,
        hasRenderedRows,
        tableColumns.length,
        renderedWidthIndices,
        columns,
        savedColumnWidths,
    ]);

    const prevLayoutResetVersionRef = useRef(layoutResetVersion);
    useEffect(() => {
        if (prevLayoutResetVersionRef.current !== layoutResetVersion) {
            prevLayoutResetVersionRef.current = layoutResetVersion;
            setLockedColumnWidths(null);
        }
    }, [layoutResetVersion]);

    // Double-clicking a resize handle fits that column to its header and the
    // loaded rows (#1295). Cells are measured on a canvas, so the table never
    // reflows; the header is measured at its natural width.
    const fitColumnToContent = useCallback(
        (index: number) => {
            // Widths include the row-number column first.
            const colIndex = (renderedWidthIndices[index] ?? 0) - 1;
            const colName = columns[colIndex];
            if (colName === undefined) return;
            const ctx = document.createElement('canvas').getContext('2d');
            if (!ctx) return;
            // Cell font and padding are rem-based (text-sm, px-4) and follow the
            // font-size setting, so read them from a rendered cell of the column
            // instead of assuming a 16px root.
            const headerCell = theadRowRef.current?.children[index] as HTMLElement | undefined;
            const sampleCell =
                tableRef.current?.querySelector<HTMLElement>(
                    `tbody td[data-col-index="${colIndex}"]`,
                ) ?? null;
            const cellStyle = sampleCell ? getComputedStyle(sampleCell) : null;
            ctx.font = cellStyle?.fontSize
                ? `${cellStyle.fontWeight} ${cellStyle.fontSize} ${cellStyle.fontFamily}`
                : `14px ${resolveResultFontFamily()}`;
            // With no rendered body cell (an empty grid), the header cell has the
            // same rem-based padding, so it still follows the font-size setting.
            const paddingStyle = cellStyle ?? (headerCell ? getComputedStyle(headerCell) : null);
            const padding = paddingStyle?.paddingLeft
                ? parseFloat(paddingStyle.paddingLeft) +
                  parseFloat(paddingStyle.paddingRight) +
                  parseFloat(paddingStyle.borderRightWidth || '0')
                : FIT_COLUMN_PADDING;
            const colType = columnTypeMap?.get(colName);
            const colLength = columnLengthMap?.get(colName);
            const asDateTime = dateTimeColIndices.has(colIndex);
            const textWidths = mergedRows.map((row) => {
                const value = row.rowData[colIndex];
                const text =
                    (asDateTime ? formatEpochDateTime(value) : null) ??
                    formatCellValue(value, nullLabel, colType, colLength);
                return ctx.measureText(text).width;
            });
            const headerContent = headerCell?.firstElementChild as HTMLElement | null | undefined;
            if (headerContent) {
                headerContent.style.width = 'max-content';
                textWidths.push(headerContent.getBoundingClientRect().width);
                headerContent.style.width = '';
            }
            resizeColumn(
                index,
                getFitColumnWidth(
                    textWidths,
                    padding,
                    DATA_GRID_MIN_COLUMN_WIDTH,
                    DATA_GRID_MAX_COLUMN_WIDTH,
                ),
            );
        },
        [
            columns,
            columnTypeMap,
            columnLengthMap,
            mergedRows,
            resizeColumn,
            renderedWidthIndices,
            nullLabel,
            dateTimeColIndices,
        ],
    );
    // Don't let the full-width table distribute extra space across locked
    // columns after hiding a field: sticky offsets use these exact widths.
    const resizedTableWidth =
        !transposed && (resizePreview || frozenOffsets.size > 0) && displayColumnWidths
            ? displayColumnWidths.reduce((total, width) => total + width, 0)
            : getResizedTableWidth(lockedColumnWidths, columnWidths);
    useLayoutEffect(() => {
        reconcileLayout(resizedTableWidth);
    }, [reconcileLayout, resizedTableWidth]);

    const handleContextMenu = useCallback(
        (
            e: React.MouseEvent,
            row: unknown[],
            rowIndex: number,
            colIndex: number,
            colName: string,
        ) => {
            e.preventDefault();
            const mergedRow = mergedRows[rowIndex];
            if (!mergedRow || mergedRow.rowData !== row) return;
            setContextMenu({
                x: e.clientX,
                y: e.clientY,
                rowIndex,
                colIndex,
                colName,
                mergedRow,
            });
        },
        [mergedRows],
    );

    const revertSelectedRow = useCallback(() => {
        if (!contextMenu) return;

        const isInsertion = contextMenu.mergedRow?.type === 'insertion';
        const tempId = contextMenu.mergedRow?.tempId;

        // Handle insertion row revert (discard)
        if (isInsertion && tempId && onDiscardInsertion) {
            onDiscardInsertion(tempId);
            setContextMenu(null);
            return;
        }

        // For existing rows, need pkColumns
        if (!pkColumns || pkIndexMaps.length === 0) return;

        const pkMapVal = buildPkMap(pkColumns, contextMenu.row, pkIndexMaps);
        const pkValStr = serializePkKey(pkMapVal);

        // Handle pending deletion revert
        const isPendingDelete = pendingDeletions?.[pkValStr] !== undefined;
        if (isPendingDelete && onRevertDeletion) {
            onRevertDeletion(pkMapVal);
            setContextMenu(null);
            return;
        }

        // Handle pending changes revert
        const rowPendingChanges = pendingChanges?.[pkValStr];
        if (rowPendingChanges && onPendingChange) {
            // Revert all pending changes for this row by setting them to undefined
            Object.keys(rowPendingChanges.changes).forEach((colName) => {
                onPendingChange(pkMapVal, colName, undefined);
            });
            setContextMenu(null);
            return;
        }

        setContextMenu(null);
    }, [
        contextMenu,
        onPendingChange,
        onRevertDeletion,
        onDiscardInsertion,
        pkColumns,
        pkIndexMaps,
        pendingChanges,
        pendingDeletions,
    ]);

    const deleteRowsByIndices = useCallback(
        (indicesToDelete: number[]) => {
            const shouldBatch =
                indicesToDelete.length > 1 &&
                typeof onBeginBatchEdit === 'function' &&
                typeof onEndBatchEdit === 'function';

            if (shouldBatch) {
                onBeginBatchEdit();
            }

            try {
                const pkVals: unknown[] = [];
                for (const idx of indicesToDelete) {
                    const mergedRow = mergedRows[idx];
                    if (!mergedRow) continue;

                    if (mergedRow.type === 'insertion' && mergedRow.tempId && onDiscardInsertion) {
                        onDiscardInsertion(mergedRow.tempId);
                    } else if (
                        mergedRow.type === 'existing' &&
                        pkColumns &&
                        pkIndexMaps.length > 0
                    ) {
                        pkVals.push(buildPkMap(pkColumns, mergedRow.rowData, pkIndexMaps));
                    }
                }

                // Use batch handler to avoid stale-closure overwrites when called per-row.
                if (pkVals.length > 0) {
                    if (onMarkMultipleForDeletion) {
                        onMarkMultipleForDeletion(pkVals);
                    } else if (onMarkForDeletion) {
                        pkVals.forEach((v) => onMarkForDeletion(v));
                    }
                }
            } finally {
                if (shouldBatch) {
                    onEndBatchEdit();
                }
            }
        },
        [
            mergedRows,
            onDiscardInsertion,
            onMarkForDeletion,
            onMarkMultipleForDeletion,
            pkColumns,
            pkIndexMaps,
            onBeginBatchEdit,
            onEndBatchEdit,
        ],
    );

    const deleteSelectedRow = useCallback(() => {
        if (!contextMenu) return;

        // If the right-clicked row is part of a multi-selection, delete all selected rows.
        // Otherwise fall back to deleting just the right-clicked row.
        const rightClickedIsSelected = selectedRowIndices.has(contextMenu.rowIndex);
        const indicesToDelete =
            rightClickedIsSelected && selectedRowIndices.size > 1
                ? Array.from(selectedRowIndices)
                : [contextMenu.rowIndex];

        deleteRowsByIndices(indicesToDelete);
        setContextMenu(null);
    }, [contextMenu, selectedRowIndices, deleteRowsByIndices]);

    const duplicateSelectedRow = useCallback(() => {
        if (!contextMenu || !onDuplicateRow) return;

        const mergedRow = contextMenu.mergedRow;
        const rowData: Record<string, unknown> = {};

        if (mergedRow?.type === 'insertion' && mergedRow.tempId && pendingInsertionsProp) {
            const insertion = pendingInsertionsProp[mergedRow.tempId];
            if (insertion) {
                Object.assign(rowData, insertion.data);
            }
        } else {
            const storedRow = storedValue(contextMenu.row);
            columns.forEach((col, idx) => {
                rowData[col] = storedRow[idx];
            });
        }

        onDuplicateRow(rowData);
        setContextMenu(null);
    }, [contextMenu, columns, pendingInsertionsProp, onDuplicateRow]);

    const openSidebarEditor = useCallback(() => {
        if (!contextMenu) return;
        openInSidebar(contextMenu.rowIndex);
        setContextMenu(null);
    }, [contextMenu, openInSidebar]);

    // E2E test hooks: expose handlers for tauri-wd tests. tauri-webdriver can't
    // trigger React's onDoubleClick/onContextMenu (the actions API dispatches
    // mousedown/mouseup/click but never dblclick/contextmenu). These hooks let
    // tests call the real handler functions directly via browser.execute().
    // Harmless in production — sets globals nobody reads.
    const w = window as unknown as Record<string, unknown>;
    w.__e2e_dblclickCell = (rowIndex: number, colIndex: number) => {
        const mergedRow = mergedRows[rowIndex];
        if (!mergedRow) return false;
        handleCellDoubleClick(rowIndex, colIndex, mergedRow.rowData[colIndex]);
        return true;
    };
    w.__e2e_contextMenu = (rowIndex: number, colIndex: number) => {
        const mergedRow = mergedRows[rowIndex];
        const row = mergedRow?.rowData ?? [];
        const colName = columns[colIndex] ?? '';
        handleContextMenu(
            {preventDefault: () => {}, clientX: 200, clientY: 200} as unknown as React.MouseEvent,
            row,
            rowIndex,
            colIndex,
            colName,
        );
        return true;
    };
    // Direct FK navigation hook — bypasses the context menu (which uses setState
    // that doesn't re-render from browser.execute). Calls onForeignKeyNavigate
    // directly with a FK object the test provides (fetched with the database
    // override, since the DataGrid's fksByColumn may be empty due to the bug).
    w.__e2e_fkNavigate = (fk: unknown, value: unknown) => {
        if (onForeignKeyNavigate) {
            onForeignKeyNavigate(fk as ForeignKey, value);
            return true;
        }
        return false;
    };
    // Direct pending-change hook — bypasses the textarea edit + Enter commit
    // (the native input event that sets the textarea value doesn't reliably
    // trigger React's onChange in WKWebView, so handleEditCommit sees the
    // value as unchanged and drops the pending change). Mirrors handleEditCommit
    // (buildPkMap + onPendingChange) but with a forced value, so the Submit
    // Changes button appears and the edit is staged against the (buggy) PK.
    w.__e2e_pendingChange = (rowIndex: number, colIndex: number, newValue: unknown) => {
        const mergedRow = mergedRows[rowIndex];
        if (!mergedRow || !onPendingChange || pkIndexMaps.length === 0 || !pkColumns) {
            return false;
        }
        const pkMapVal = buildPkMap(pkColumns, mergedRow.rowData, pkIndexMaps);
        const colName = columns[colIndex];
        onPendingChange(pkMapVal, colName, newValue);
        return true;
    };

    const openJsonEditor = useCallback(() => {
        if (!contextMenu) return;
        const isInsertion = contextMenu.mergedRow?.type === 'insertion';

        openJsonViewerWindow(
            contextMenu.row[contextMenu.colIndex],
            contextMenu.row[contextMenu.colIndex],
            contextMenu.colName,
            contextMenu.row,
            contextMenu.rowIndex,
            isInsertion,
            contextMenu.mergedRow?.tempId,
            !!readonlyProp ||
                !canEditRecordField(contextMenu.colName) ||
                (joinEdit?.isCellLocked(contextMenu.rowIndex, contextMenu.colName) ?? false) ||
                (contextMenu.compact === true &&
                    (!contextMenu.mergedRow || !canEditRecord(contextMenu.mergedRow))),
        );
        setContextMenu(null);
    }, [
        contextMenu,
        openJsonViewerWindow,
        readonlyProp,
        canEditRecordField,
        canEditRecord,
        joinEdit,
    ]);

    // Unified handler for setting cell values from context menu actions
    const setCellValue = useCallback(
        (value: unknown) => {
            if (!contextMenu) return;
            const {colName, mergedRow} = contextMenu;
            const isInsertion = mergedRow?.type === 'insertion';

            if (isInsertion && onPendingInsertionChange && mergedRow.tempId) {
                onPendingInsertionChange(mergedRow.tempId, colName, value);
            } else if (onPendingChange && pkIndexMaps.length > 0) {
                const pkMapVal = buildPkMap(pkColumns!, contextMenu.row, pkIndexMaps);
                onPendingChange(pkMapVal, colName, value);
            }
            setContextMenu(null);
        },
        [contextMenu, onPendingInsertionChange, onPendingChange, pkIndexMaps, pkColumns],
    );

    const setCellGenerate = useCallback(() => setCellValue(null), [setCellValue]);
    const setCellNull = useCallback(() => setCellValue(null), [setCellValue]);
    const setCellRandomUuid = useCallback(() => setCellValue(crypto.randomUUID()), [setCellValue]);
    const setCellDefault = useCallback(() => {
        if (!contextMenu) return;
        const isInsertion = contextMenu.mergedRow?.type === 'insertion';
        // For insertions, null triggers <default> display; for existing rows, use sentinel
        setCellValue(isInsertion ? null : USE_DEFAULT_SENTINEL);
    }, [contextMenu, setCellValue]);
    const setCellEmpty = useCallback(() => setCellValue(''), [setCellValue]);

    const setCellServerNow = useCallback(() => {
        if (!contextMenu || !connectionId) return;
        const {colName, mergedRow, row} = contextMenu;
        const isInsertion = mergedRow?.type === 'insertion';
        const colDataType = columnTypeMap?.get(colName) ?? '';
        const dateMode = getDateInputMode(colDataType);
        if (!dateMode) return;

        setContextMenu(null);
        client
            .call('get_server_now', {connectionId})
            .then((raw) => {
                const formatted = formatDateTime(parseDateTime(raw), dateMode);
                if (isInsertion && onPendingInsertionChange && mergedRow?.tempId) {
                    onPendingInsertionChange(mergedRow.tempId, colName, formatted);
                } else if (onPendingChange && pkIndexMaps.length > 0) {
                    const pkMapVal = buildPkMap(pkColumns!, row, pkIndexMaps);
                    onPendingChange(pkMapVal, colName, formatted);
                }
            })
            .catch((err) => {
                showAlert(String(err), {title: t('general.error'), kind: 'error'});
            });
    }, [
        contextMenu,
        connectionId,
        columnTypeMap,
        onPendingInsertionChange,
        onPendingChange,
        pkIndexMaps,
        pkColumns,
        t,
        showAlert,
        client,
    ]);

    // Runs a clipboard write, then shows the success toast or the error alert.
    const writeToClipboard = useCallback(
        async (write: () => Promise<void>, toastMessage?: string) => {
            try {
                await write();
                if (toastMessage) {
                    showToast(toastMessage, {kind: 'success'});
                }
            } catch (e) {
                console.error('Copy failed:', e);
                showAlert(t('common.error') + ': ' + e, {
                    title: t('common.error'),
                    kind: 'error',
                });
            }
        },
        [t, showAlert, showToast],
    );

    const copyToClipboard = useCallback(
        (text: string, toastMessage?: string) =>
            writeToClipboard(() => copyTextToClipboard(text), toastMessage),
        [writeToClipboard],
    );

    // SQL UPDATE needs the primary key for its WHERE clause, so its row copies keep a
    // hidden key column and leave only the other hidden columns out of SET.
    const hiddenNonKeyColIndices = useMemo(
        () => withoutKeyColumns(hiddenColIndices, columns, copyKeyColumns),
        [hiddenColIndices, columns, copyKeyColumns],
    );
    const rowCopyHiddenColIndices =
        copyFormat === 'sql-update' ? hiddenNonKeyColIndices : hiddenColIndices;

    const formatRows = useCallback(
        (rows: unknown[][], withHeaders = false, rowColumns: string[] = columns) =>
            formatRowsForCopy(rows, rowColumns, copyFormat ?? 'csv', {
                withHeaders,
                csvIncludeHeaders,
                csvDelimiter,
                tableName,
                driver: copyDriver,
                nullLabel: copyNullLabel,
                pkColumns: copyKeyColumns,
            }),
        [
            columns,
            copyFormat,
            csvDelimiter,
            csvIncludeHeaders,
            tableName,
            copyDriver,
            copyNullLabel,
            copyKeyColumns,
        ],
    );

    // SQL UPDATE needs the primary key for its WHERE clause. Without it the copy falls
    // back to SQL INSERT (see formatRowsForCopy), and the toast says so.
    const copiedRowsToast = useCallback(
        (rows: unknown[][], copiedColumns: string[] = columns) =>
            copyFormat === 'sql-update' &&
            sqlUpdateBlocker(copiedColumns, copyKeyColumns, rows) !== null
                ? t('dataGrid.copiedAsInsertNoKey', {count: rows.length})
                : rowsCopiedToast(rows.length),
        [columns, copyFormat, copyKeyColumns, rowsCopiedToast, t],
    );

    // Rows the row context menu acts on: the selected rows (pending insertions
    // included), or just the right-clicked row when nothing is selected.
    const getContextRows = useCallback((): unknown[][] | null => {
        if (!contextMenu) return null;
        if (selectedRowIndices.size === 0) return [contextMenu.row];
        return getSelectedRows(
            mergedRows.map((row) => row.rowData),
            selectedRowIndices,
        );
    }, [contextMenu, selectedRowIndices, mergedRows]);

    // Copies and exports of a selection leave hidden columns out (#1299);
    // "Copy all" and the result export keep every column.
    const copySelectedOrContextRow = useCallback(async () => {
        const rows = getContextRows();
        if (!rows) return;

        const visible = projectVisibleColumns(rows, columns, rowCopyHiddenColIndices);
        await copyToClipboard(
            formatRows(visible.rows, true, visible.columns),
            copiedRowsToast(visible.rows, visible.columns),
        );
    }, [
        getContextRows,
        columns,
        rowCopyHiddenColIndices,
        formatRows,
        copyToClipboard,
        copiedRowsToast,
    ]);

    // Copies the selected rows (or the right-clicked row) as an HTML table, with
    // the regular copy output as the plain-text flavor.
    const copySelectedOrContextRowAsHtml = useCallback(async () => {
        const rows = getContextRows();
        if (!rows) return;

        const visible = projectVisibleColumns(rows, columns, hiddenColIndices);
        // The plain-text flavor follows the copy format, so SQL UPDATE keeps a hidden key.
        const plain = projectVisibleColumns(rows, columns, rowCopyHiddenColIndices);
        await writeToClipboard(
            () =>
                platform.writeClipboardHtml(
                    rowsToHtmlTable(visible.rows, visible.columns, 'null'),
                    formatRows(plain.rows, true, plain.columns),
                ),
            rowsCopiedToast(rows.length),
        );
    }, [
        getContextRows,
        columns,
        hiddenColIndices,
        rowCopyHiddenColIndices,
        formatRows,
        writeToClipboard,
        rowsCopiedToast,
        platform,
    ]);

    // Copies the selected rows (or the right-clicked row) as UPDATE statements, whatever
    // the default copy format is. The menu enables it only when sqlUpdateBlocker allows.
    const copySelectedOrContextRowAsSqlUpdate = useCallback(async () => {
        const contextRows = getContextRows();
        if (!contextRows || !copyKeyColumns) return;
        const {rows, columns: copiedColumns} = projectVisibleColumns(
            contextRows,
            columns,
            hiddenNonKeyColIndices,
        );
        if (sqlUpdateBlocker(copiedColumns, copyKeyColumns, rows) !== null) return;
        await copyToClipboard(
            rowsToSqlUpdate(rows, copiedColumns, tableName ?? 'table', copyKeyColumns, copyDriver),
            rowsCopiedToast(rows.length),
        );
    }, [
        getContextRows,
        copyKeyColumns,
        columns,
        hiddenNonKeyColIndices,
        tableName,
        copyDriver,
        copyToClipboard,
        rowsCopiedToast,
    ]);

    // Writes the rows the row context menu acts on to a file (#1154).
    //
    // The rows are read once, before the download starts: the grid keeps
    // living while the dialog is up (a refresh can replace the rows), and the
    // export has to stay the snapshot the user clicked on. Cancelling the
    // dialog writes nothing, and no query is re-run and no page is fetched —
    // only rows already loaded in the grid are ever exported.
    const exportContextRows = useCallback(
        async (format: 'csv' | 'json' | 'markdown' | 'sql-insert') => {
            const contextRows = getContextRows();
            if (!contextRows || contextRows.length === 0) return;
            setContextMenu(null);
            // JSON keeps the stored values, as in the export of the whole result.
            const rows = format === 'json' ? contextRows.map(storedValue) : contextRows;

            // File-facing details per format: extension, MIME type and the save
            // dialog filter all have to agree with the serialisation below.
            const extension =
                format === 'markdown' ? 'md' : format === 'sql-insert' ? 'sql' : format;
            const mimeType =
                format === 'csv'
                    ? 'text/csv'
                    : format === 'json'
                      ? 'application/json'
                      : format === 'markdown'
                        ? 'text/markdown'
                        : 'application/sql';

            const visible = projectVisibleColumns(rows, columns, hiddenColIndices);
            try {
                const downloaded = await downloadTextFile(platform, {
                    fileName: buildExportFileName({tableName, extension}),
                    contents: formatRowsForExport(
                        visible.rows,
                        visible.columns,
                        format,
                        csvDelimiter,
                        tableName,
                        copyDriver,
                    ),
                    mimeType,
                    filters: [{name: format.toUpperCase(), extensions: [extension]}],
                });
                if (!downloaded) return;

                if (exportShortensBlobs(visible.rows, format)) {
                    showAlert(t('editor.exportShortenedBlobsWarning'), {kind: 'warning'});
                    return;
                }
                showToast(t('dataGrid.exportedRows', {count: rows.length}), {
                    kind: 'success',
                });
            } catch (e) {
                console.error(`${format.toUpperCase()} export failed:`, e);
                showAlert(t('common.error') + ': ' + e, {
                    title: t('common.error'),
                    kind: 'error',
                });
            }
        },
        [
            getContextRows,
            columns,
            hiddenColIndices,
            tableName,
            csvDelimiter,
            copyDriver,
            platform,
            showToast,
            showAlert,
            t,
        ],
    );

    // "Column statistics" (issue #1001). Masked columns only get counts:
    // min / max and top values would show the hidden values.
    const openColumnStats = useCallback(() => {
        if (!headerContextMenu) return;
        const {x, y, colName, colIndex} = headerContextMenu;
        const colType = columnTypeMap?.get(colName) ?? '';
        const masked = maskedColIndices.has(colIndex) && !revealedColIndices.has(colIndex);
        setColumnStatsTarget({
            x,
            y,
            colName,
            colIndex,
            colType,
            masked,
            support: getColumnStatsSupport(colType, {
                characterMaximumLength: columnLengthMap?.get(colName),
                masked,
            }),
        });
        setHeaderContextMenu(null);
    }, [headerContextMenu, columnTypeMap, columnLengthMap, maskedColIndices, revealedColIndices]);

    const closeColumnStats = useCallback(() => setColumnStatsTarget(null), []);

    const closeColumnPicker = useCallback(() => setColumnPicker(null), []);

    // Escape in the column list returns focus to the header it was opened
    // from, or to the grid when that column is now hidden.
    const columnPickerReturnFocus = useCallback((): HTMLElement | null => {
        const grid = parentRef.current;
        if (!grid || !columnPicker) return grid;
        return (
            grid.querySelector<HTMLElement>(
                `th[data-col-index="${columnPicker.colIndex}"] [role="button"]`,
            ) ?? grid
        );
    }, [columnPicker]);

    // Where focus goes back when the popover is closed from inside it
    // (issue #1138): the header's "select column" control, which is where a
    // keyboard user opened the header menu, or the grid if that header is no
    // longer rendered.
    const columnStatsReturnFocus = useCallback((): HTMLElement | null => {
        const grid = parentRef.current;
        if (!grid || !columnStatsTarget) return grid;
        return (
            grid.querySelector<HTMLElement>(
                `th[data-col-index="${columnStatsTarget.colIndex}"] [role="button"]`,
            ) ?? grid
        );
    }, [columnStatsTarget]);

    const loadColumnStatsForTarget = useCallback(
        (signal: AbortSignal) => {
            if (!onLoadColumnStats || !columnStatsTarget) {
                return Promise.reject(new Error('Column statistics are unavailable'));
            }
            return onLoadColumnStats(columnStatsTarget.colName, columnStatsTarget.support, signal);
        },
        [onLoadColumnStats, columnStatsTarget],
    );

    const filterByTopValue = useCallback(
        (value: string) => {
            if (!onFilterByValue || !columnStatsTarget) return;
            // The popover is closing: keep the user in the grid. When the filter
            // remounts the grid, the host focuses the new one (see Editor).
            parentRef.current?.focus({preventScroll: true});
            onFilterByValue(
                columnStatsTarget.colName,
                '=',
                value,
                columnStatsTarget.colType || undefined,
            );
        },
        [onFilterByValue, columnStatsTarget],
    );

    const copyHeaderName = useCallback(async () => {
        if (!headerContextMenu) return;
        await copyToClipboard(headerContextMenu.colName);
        setHeaderContextMenu(null);
    }, [headerContextMenu, copyToClipboard]);

    const copyHeaderNameQuoted = useCallback(async () => {
        if (!headerContextMenu) return;
        await copyToClipboard(quoteIdentifier(headerContextMenu.colName, copyDriver));
        setHeaderContextMenu(null);
    }, [headerContextMenu, copyDriver, copyToClipboard]);

    const copyHeaderNameTable = useCallback(async () => {
        if (!headerContextMenu) return;
        const tName = tableName ? `${tableName}.` : '';
        await copyToClipboard(`${tName}${headerContextMenu.colName}`);
        setHeaderContextMenu(null);
    }, [headerContextMenu, tableName, copyToClipboard]);

    const copyColumnNamesAsLines = useCallback(async () => {
        await copyToClipboard(
            columnNamesAsLines(columns),
            t('dataGrid.copiedColumnNames', {count: columns.length}),
        );
        setHeaderContextMenu(null);
    }, [columns, copyToClipboard, t]);

    const copyColumnNamesAsJson = useCallback(async () => {
        await copyToClipboard(
            columnNamesAsJson(columns),
            t('dataGrid.copiedColumnNames', {count: columns.length}),
        );
        setHeaderContextMenu(null);
    }, [columns, copyToClipboard, t]);

    const copyColumnNamesAsSqlList = useCallback(async () => {
        await copyToClipboard(
            formatColumnNamesAsSqlList(columns, copyDriver),
            t('dataGrid.copiedColumnNames', {count: columns.length}),
        );
        setHeaderContextMenu(null);
    }, [columns, copyDriver, copyToClipboard, t]);

    const copySelectedCells = useCallback(async () => {
        if (selectedRowIndices.size === 0) return;
        const rows = getSelectedRows(
            mergedRows.map((row) => row.rowData),
            selectedRowIndices,
        );
        const visible = projectVisibleColumns(rows, columns, rowCopyHiddenColIndices);
        await copyToClipboard(
            formatRows(visible.rows, true, visible.columns),
            copiedRowsToast(visible.rows, visible.columns),
        );
    }, [
        selectedRowIndices,
        mergedRows,
        columns,
        rowCopyHiddenColIndices,
        formatRows,
        copyToClipboard,
        copiedRowsToast,
    ]);

    // Copies one column for the selected rows, or every visible row when
    // nothing is selected, using the same export format as other copy actions.
    // Copies the selected columns (all loaded rows) in the active copy format.
    const copySelectedColumns = useCallback(async () => {
        if (selectedColIndices.size === 0) return;
        const rows = mergedRows.map((row) => row.rowData);
        const projected = projectColumns(rows, columns, selectedColIndices);
        await copyToClipboard(
            formatRowsForCopy(projected.rows, projected.columns, copyFormat ?? 'csv', {
                withHeaders: true,
                csvIncludeHeaders,
                csvDelimiter,
                tableName,
                driver: copyDriver,
                nullLabel: copyNullLabel,
                pkColumns: copyKeyColumns,
            }),
            copiedRowsToast(projected.rows, projected.columns),
        );
    }, [
        selectedColIndices,
        mergedRows,
        columns,
        copyFormat,
        csvIncludeHeaders,
        csvDelimiter,
        tableName,
        copyDriver,
        copyNullLabel,
        copyKeyColumns,
        copyToClipboard,
        copiedRowsToast,
    ]);

    // Copies the rectangular cell range (anchor..Shift+click target) in the
    // active copy format.
    const copyCellRange = useCallback(async () => {
        if (!cellRange) return;
        const rangeRows = mergedRows
            .slice(cellRange.minRow, cellRange.maxRow + 1)
            .map((r) => r.rowData);
        const rangeColIndices = new Set(
            visibleColumnsInRange(cellRange.minCol, cellRange.maxCol, hiddenColIndices),
        );
        const projected = projectColumns(rangeRows, columns, rangeColIndices);
        await copyToClipboard(
            formatRowsForCopy(projected.rows, projected.columns, copyFormat ?? 'csv', {
                withHeaders: true,
                csvIncludeHeaders,
                csvDelimiter,
                tableName,
                driver: copyDriver,
                nullLabel: copyNullLabel,
                pkColumns: copyKeyColumns,
            }),
            copyFormat === 'sql-update' &&
                sqlUpdateBlocker(projected.columns, copyKeyColumns, projected.rows) !== null
                ? t('dataGrid.copiedAsInsertNoKey', {count: rangeRows.length})
                : t('dataGrid.copiedCells', {
                      count: rangeRows.length * projected.columns.length,
                  }),
        );
    }, [
        cellRange,
        mergedRows,
        columns,
        hiddenColIndices,
        copyFormat,
        csvIncludeHeaders,
        csvDelimiter,
        tableName,
        copyDriver,
        copyNullLabel,
        copyKeyColumns,
        copyToClipboard,
        t,
    ]);

    const copyColumnValues = useCallback(
        async (colIndex: number) => {
            if (colIndex < 0) return;
            const rowsWithInsertions = mergedRows.map((row) => row.rowData);
            const rows =
                selectedRowIndices.size > 0
                    ? getSelectedRows(rowsWithInsertions, selectedRowIndices)
                    : rowsWithInsertions;
            const text = columnValuesForCopy(rows, columns, colIndex, {
                format: copyFormat ?? 'csv',
                delimiter: csvDelimiter,
                includeHeader: csvIncludeHeaders,
                tableName: tableName ?? 'table',
                driver: copyDriver,
                nullLabel: copyNullLabel,
            });
            // One column can't hold both a key and a value, so SQL UPDATE copies it as
            // INSERT (see columnValuesForCopy); the toast says so.
            await copyToClipboard(
                text,
                copyFormat === 'sql-update'
                    ? t('dataGrid.copiedAsInsertNoKey', {count: rows.length})
                    : undefined,
            );
        },
        [
            selectedRowIndices,
            mergedRows,
            columns,
            copyFormat,
            csvDelimiter,
            csvIncludeHeaders,
            tableName,
            copyDriver,
            copyNullLabel,
            copyToClipboard,
            t,
        ],
    );

    const copyColumnValuesAsInClause = useCallback(
        async (colIndex: number) => {
            if (colIndex < 0) return;
            const rowsWithInsertions = mergedRows.map((row) => row.rowData);
            const rows =
                selectedRowIndices.size > 0
                    ? getSelectedRows(rowsWithInsertions, selectedRowIndices)
                    : rowsWithInsertions;
            await copyToClipboard(columnValuesToInClause(rows, colIndex, copyDriver));
        },
        [selectedRowIndices, mergedRows, copyDriver, copyToClipboard],
    );

    const copyCellValue = useCallback(
        async (rowIndex: number, colIndex: number) => {
            const mergedRow = mergedRows[rowIndex];
            if (!mergedRow) return;
            const rawValue = mergedRow.rowData[colIndex];
            const colName = columns[colIndex];
            const colType = columnTypeMap?.get(colName);
            const colLength = columnLengthMap?.get(colName);
            const text = formatCellValue(rawValue, 'null', colType, colLength);
            await copyToClipboard(text);
        },
        [mergedRows, columns, columnTypeMap, columnLengthMap, copyToClipboard],
    );

    const copyAllLoadedRows = useCallback(async () => {
        const rows = mergedRows.map((row) => row.rowData);
        await copyToClipboard(formatRows(rows, true), copiedRowsToast(rows));
    }, [copyToClipboard, formatRows, mergedRows, copiedRowsToast]);

    const getResultCommands = useCallback(
        (): ResultCommands =>
            createDataGridResultCommands({
                cellRange,
                focusedCell,
                selectedRowIndices,
                selectedColIndices,
                columns,
                dataLength: mergedRows.length,
                totalRows,
                hasRowsBeyondLoadedPage,
                onCopyAllRows,
                copyCellRange,
                copyCellValue,
                copySelectedRows: copySelectedCells,
                copySelectedColumns,
                copyColumnValuesAsSqlIn: copyColumnValuesAsInClause,
                copyAllLoadedRows,
                hiddenColIndices,
            }),
        [
            hiddenColIndices,
            cellRange,
            focusedCell,
            selectedRowIndices,
            selectedColIndices,
            onCopyAllRows,
            hasRowsBeyondLoadedPage,
            mergedRows.length,
            totalRows,
            columns,
            copyCellRange,
            copyCellValue,
            copySelectedCells,
            copySelectedColumns,
            copyColumnValuesAsInClause,
            copyAllLoadedRows,
        ],
    );

    useImperativeHandle(
        ref,
        () => ({
            getResultCommands,
            isEditing: () => isGridEditing || !!editingCellRef.current || isJsonEditing(),
            focus: () => parentRef.current?.focus({preventScroll: true}),
            focusSortButton: (columnIndex, columnName) => {
                const button = parentRef.current?.querySelector<HTMLButtonElement>(
                    `button[data-sort-column-index="${columnIndex}"]`,
                );
                if (!button || button.dataset.sortColumnName !== columnName) return false;
                button.focus({preventScroll: true});
                return true;
            },
        }),
        [getResultCommands, isGridEditing, isJsonEditing],
    );

    const copyCellFromContext = useCallback(async () => {
        if (!contextMenu) return;
        await copyCellValue(contextMenu.rowIndex, contextMenu.colIndex);
        setContextMenu(null);
    }, [contextMenu, copyCellValue]);

    // A result without a usable row identity can't be staged, exactly as the
    // context menu reports it.
    const canStageExistingRows = !!onPendingChange && !!pkColumns && pkIndexMaps.length > 0;

    // What the grid can stage: an existing row needs a usable row identity, a
    // pending insertion takes a value without one. The paste, the typed edit
    // and the context menu share this, so they refuse the same rows.
    const stagingCapability = useMemo(
        () => ({
            canStageExistingRows,
            isInsertionRow: (rowIndex: number) => mergedRows[rowIndex]?.type === 'insertion',
        }),
        [canStageExistingRows, mergedRows],
    );

    // Stages writes from a paste, an "Edit selection" action, or Find and
    // Replace, and returns how many were staged. Existing rows can only be
    // staged when the grid can identify them: without a usable key (raw query
    // results, keyless tables) only pending-insertion rows take a value.
    const stageCellWrites = useCallback(
        (
            writes: CellWrite[],
            source: 'paste-or-bulk' | 'fill-down' | 'replace' = 'paste-or-bulk',
        ): number => {
            if (writes.length === 0) return 0;
            const isBatch = source === 'replace' || writes.length > 1;
            if (isBatch) {
                onBeginBatchEdit?.();
            }
            let applied = 0;
            try {
                const canEditExisting = !!onPendingChange && !!pkColumns && pkIndexMaps.length > 0;
                for (const {rowIndex, colIndex, value} of writes) {
                    const mergedRow = mergedRows[rowIndex];
                    if (!mergedRow) continue;
                    const colName = columns[colIndex];
                    // Same guard as inline editing: generated columns are computed by
                    // the database and never accept a value, and masked cells must be
                    // revealed before they take one.
                    if (generatedColumns?.has(colName.toLowerCase())) continue;
                    if (joinEdit?.isCellLocked(rowIndex, colName)) continue;
                    if (isCellMasked(rowIndex, colIndex)) continue;
                    if (mergedRow.type === 'insertion') {
                        if (onPendingInsertionChange && mergedRow.tempId) {
                            onPendingInsertionChange(mergedRow.tempId, colName, value);
                            applied++;
                        }
                    } else if (canEditExisting) {
                        // Same guard as inline editing: aliases and computed result
                        // columns are not physical columns and must not be staged.
                        if (physicalColumnSet && !physicalColumnSet.has(colName.toLowerCase())) {
                            continue;
                        }
                        const pkMapVal = buildPkMap(pkColumns!, mergedRow.rowData, pkIndexMaps);
                        // Replace writes literal text, so e.g. "null" is distinct
                        // from SQL NULL. Keep clipboard/bulk equivalence for other writes.
                        // Typed text is compared with what the cell shows, a stored value with
                        // what it stores: a text id is not the ObjectId that reads the same.
                        const isStoredWrite = extendedJson && source === 'fill-down';
                        const original = (
                            isStoredWrite || isStructuredValue(value)
                                ? storedValue(mergedRow.rowData)
                                : mergedRow.rowData
                        )[colIndex];
                        const isUnchanged =
                            source === 'replace' || isStoredWrite
                                ? value === original
                                : isOriginalCellValue(value, original);
                        onPendingChange!(pkMapVal, colName, isUnchanged ? undefined : value);
                        applied++;
                    }
                }
            } finally {
                if (isBatch) {
                    onEndBatchEdit?.();
                }
            }
            return applied;
        },
        [
            onBeginBatchEdit,
            onEndBatchEdit,
            extendedJson,
            mergedRows,
            columns,
            physicalColumnSet,
            generatedColumns,
            joinEdit,
            isCellMasked,
            onPendingChange,
            onPendingInsertionChange,
            pkColumns,
            pkIndexMaps,
        ],
    );

    // Pastes clipboard text into the grid as staged edits. The paste target,
    // in priority order: the cell range's top-left, the given cell (context
    // menu), the top of the row selection, or the focused cell. A single
    // copied value fills the whole selected range / selected rows.
    const pasteFromClipboard = useCallback(
        async (anchorOverride?: {rowIndex: number; colIndex: number}) => {
            if (readonlyProp) return;
            const pasteOwner = gridActivityRef.current;
            if (!pasteOwner) return;
            const rowSelectionAnchor =
                selectedRowIndices.size > 0
                    ? {rowIndex: Math.min(...selectedRowIndices), colIndex: 0}
                    : null;
            const anchor = cellRange
                ? {rowIndex: cellRange.minRow, colIndex: cellRange.minCol}
                : (anchorOverride ?? rowSelectionAnchor ?? focusedCell);
            if (!anchor) return;

            let text: string | null = null;
            try {
                text = await platform.readClipboard();
            } catch (e) {
                console.error('Failed to read clipboard:', e);
                showToast(t('dataGrid.pasteReadFailed'), {kind: 'error'});
                return;
            }
            if (gridActivityRef.current !== pasteOwner) return;
            if (!text) return;

            // The pasted cells are laid out over the visible columns only, so a
            // paste never writes into a hidden column (#1299). Targets are
            // worked out by visible position and mapped back to `columns`.
            const visibleColumnNames = visibleColIndices.map((colIndex) => columns[colIndex]);
            const viewAnchor = {
                rowIndex: anchor.rowIndex,
                colIndex: toViewColumn(anchor.colIndex, visibleColIndices),
            };
            // Cells that land in a JSON column keep quotes that are part of the
            // value (a pasted JSON string), see parsePasteMatrix.
            const isJsonPasteColumn = (offset: number) => {
                const colType = columnTypeMap?.get(
                    visibleColumnNames[viewAnchor.colIndex + offset],
                );
                return !!colType && isJsonColumn(colType);
            };
            const matrix = stripHeaderRow(
                parsePasteMatrix(text, csvDelimiter, isJsonPasteColumn),
                visibleColumnNames,
                viewAnchor.colIndex,
            );
            let targets: PasteTarget[];
            if (
                matrix.length === 1 &&
                matrix[0].length === 1 &&
                !cellRange &&
                !anchorOverride &&
                rowSelectionAnchor
            ) {
                // Single value + row selection: fill every cell of the selected rows
                // (the row selection is the "range" here, like a spreadsheet).
                // Primary key columns are excluded — a whole-row fill overwriting
                // row identities is never what the user meant; explicit pastes
                // (range / focused cell / a multi-cell matrix) still accept PK
                // values.
                const value = matrix[0][0];
                targets = [];
                for (const rowIndex of selectedRowIndices) {
                    for (const colIndex of visibleColIndices) {
                        if (pkColumnSet.has(columns[colIndex].toLowerCase())) continue;
                        targets.push({rowIndex, colIndex, value});
                    }
                }
            } else {
                const viewRange = cellRange && {
                    ...cellRange,
                    minCol: toViewColumn(cellRange.minCol, visibleColIndices),
                    maxCol: toViewColumn(cellRange.maxCol, visibleColIndices),
                };
                targets = computePasteTargets(
                    matrix,
                    viewAnchor,
                    mergedRows.length,
                    visibleColIndices.length,
                    viewRange,
                ).map((target) => ({...target, colIndex: visibleColIndices[target.colIndex]}));
            }
            if (targets.length === 0) return;

            // A row the grid cannot identify does not take a value: without a
            // usable key only pending insertions do. A paste that reaches such
            // a row is refused, like the other edit paths, instead of writing
            // the rows it can and reporting that as the whole paste.
            const targetRows = [...new Set(targets.map((target) => target.rowIndex))];
            if (!canStageRows(targetRows, stagingCapability)) {
                showToast(t('dataGrid.pasteNotEditable'), {kind: 'info'});
                return;
            }

            const applied = stageCellWrites(targets);
            if (applied > 0) {
                showToast(t('dataGrid.pastedCells', {count: applied}), {
                    kind: 'success',
                });
            } else {
                showToast(t('dataGrid.pasteNotEditable'), {kind: 'info'});
            }
        },
        [
            readonlyProp,
            platform,
            cellRange,
            focusedCell,
            selectedRowIndices,
            mergedRows,
            columns,
            visibleColIndices,
            columnTypeMap,
            pkColumnSet,
            csvDelimiter,
            stageCellWrites,
            stagingCapability,
            showToast,
            t,
        ],
    );

    // Reads the values of the grid (pending edits included) for the bulk edits,
    // one row at a time: as the grid shows them, or as they are stored.
    const createBulkValueReader = useCallback(
        (stored: boolean) => {
            const rowValues = new Map<number, Record<string, unknown>>();
            return (rowIndex: number, colIndex: number) => {
                let row = rowValues.get(rowIndex);
                if (!row) {
                    const mergedRow = mergedRows[rowIndex];
                    row = mergedRow
                        ? buildRowDataWithPending(
                              mergedRow.rowData,
                              mergedRow.type === 'insertion',
                              stored,
                          )
                        : {};
                    rowValues.set(rowIndex, row);
                }
                return row[columns[colIndex]];
            };
        },
        [mergedRows, columns, buildRowDataWithPending],
    );

    // Applies an "Edit selection" action: plans the writes against the stored
    // values (pending edits included), so a filled value keeps its type, and
    // stages them like a paste.
    const applyBulkEdit = useCallback(
        (edit: BulkEdit, selection: EditSelection) => {
            const valueAt = createBulkValueReader(true);
            const writes = planBulkEdit(edit, selection, valueAt);
            const source = edit.kind === 'fillDown' ? 'fill-down' : 'paste-or-bulk';
            const applied = writes.length > 0 ? stageCellWrites(writes, source) : 0;
            if (applied > 0) {
                showToast(t('dataGrid.editedCells', {count: applied}), {
                    kind: 'success',
                });
            } else {
                showToast(
                    t(
                        writes.length > 0
                            ? 'dataGrid.pasteNotEditable'
                            : 'dataGrid.editSelectionNoChange',
                    ),
                    {kind: 'info'},
                );
            }
        },
        [createBulkValueReader, stageCellWrites, showToast, t],
    );

    // Applies a value typed into the grid to every cell of the selection
    // (#1692). The text is coerced to the type of each target column, so a
    // value that doesn't fit is refused instead of being written. The edit is
    // all or nothing: one column that refuses the value refuses the whole
    // edit.
    const applyTypedEdit = useCallback(
        (text: string, selection: EditSelection): TypedEditResult => {
            const valueAt = createBulkValueReader(false);
            const {writes, invalidCols, unsupportedCols} = planTypedEdit(
                text,
                selection,
                valueAt,
                (colIndex) => ({
                    colType: columnTypeMap?.get(columns[colIndex]),
                    fullType: columnFullTypeMap?.get(columns[colIndex]),
                    postgresDialect,
                    isBoolean: booleanTypeMap.has(columns[colIndex]),
                }),
            );
            // A column that cannot take a typed value at all — a spatial
            // column that declares a coordinate system — is refused with its
            // own reason: the value would reach the database without the
            // reference system the column expects.
            if (unsupportedCols.length > 0) {
                showToast(
                    t('dataGrid.typedEditSridColumn', {
                        columns: unsupportedCols.map((colIndex) => columns[colIndex]).join(', '),
                    }),
                    {kind: 'error'},
                );
                return {ok: false, reason: 'unsupported'};
            }
            if (invalidCols.length > 0) {
                showToast(
                    t('dataGrid.typedEditTypeMismatch', {
                        value: text,
                        columns: invalidCols.map((colIndex) => columns[colIndex]).join(', '),
                    }),
                    {kind: 'error'},
                );
                return {ok: false, reason: 'type'};
            }
            const applied = writes.length > 0 ? stageCellWrites(writes) : 0;
            if (applied > 0) {
                showToast(t('dataGrid.editedCells', {count: applied}), {kind: 'success'});
            } else {
                showToast(
                    t(
                        writes.length > 0
                            ? 'dataGrid.pasteNotEditable'
                            : 'dataGrid.editSelectionNoChange',
                    ),
                    {kind: 'info'},
                );
            }
            return {ok: true, applied};
        },
        [
            createBulkValueReader,
            columnTypeMap,
            columnFullTypeMap,
            postgresDialect,
            booleanTypeMap,
            columns,
            stageCellWrites,
            showToast,
            t,
        ],
    );

    useEffect(() => {
        applyTypedEditRef.current = applyTypedEdit;
    }, [applyTypedEdit]);

    // Track the last-interacted grid so document-level shortcuts don't fire in
    // every mounted grid at once.
    useEffect(() => {
        const ownActivity = gridActivity.current;
        mountedGrids.add(ownActivity);
        const handleMouseDown = (e: MouseEvent) => {
            const target = e.target as Node;
            const findBar = target instanceof Element && !!target.closest('[role="search"]');
            isActiveGridRef.current = !!gridActivityRef.current?.contains(target) && !findBar;
            isActiveGridPasteRef.current = !!parentRef.current?.contains(target);
            // A value panel button cancels the click's focus change: the grid keeps the keyboard.
            const inValuePanel =
                !gridActivityRef.current?.contains(target) &&
                gridActivityRef.current?.parentElement?.contains(target);
            if (inValuePanel && e.defaultPrevented) claimActiveGrid(ownActivity);
        };
        document.addEventListener('mousedown', handleMouseDown);
        return () => {
            document.removeEventListener('mousedown', handleMouseDown);
            mountedGrids.delete(ownActivity);
        };
    }, []);

    // The value the mouse path hands to handleCellDoubleClick: pending changes
    // applied and the auto-increment/DEFAULT placeholders normalized to an empty
    // editor, so keyboard editing never exposes the internal sentinel.
    const editableCellValue = useCallback(
        (mergedRow: MergedRow, colIndex: number): unknown => {
            const colName = columns[colIndex];
            const columnInfo: ColumnDisplayInfo = {
                colName,
                autoIncrementColumns,
                defaultValueColumns,
                nullableColumns,
            };
            const cellValue = mergedRow.rowData[colIndex];
            const resolved =
                mergedRow.type === 'insertion'
                    ? resolveInsertionCellDisplay(cellValue, columnInfo)
                    : resolveExistingCellDisplay(
                          cellValue,
                          pkIndexMaps.length > 0 && pkColumns
                              ? serializePkKey(
                                    buildPkMap(pkColumns, mergedRow.rowData, pkIndexMaps),
                                )
                              : null,
                          pkColumns,
                          pendingChanges,
                          columnInfo,
                      );
            return resolved.isAutoIncrementPlaceholder || resolved.isDefaultValuePlaceholder
                ? ''
                : resolved.displayValue;
        },
        [
            columns,
            autoIncrementColumns,
            defaultValueColumns,
            nullableColumns,
            pkIndexMaps,
            pkColumns,
            pendingChanges,
        ],
    );

    useLayoutEffect(() => {
        editableCellValueRef.current = editableCellValue;
    }, [editableCellValue]);

    // The value "View value" shows: a pending edit wins, as in the cell, while a masked
    // cell and the <default> / <generated> placeholders have none.
    const viewedValueAt = (rowIndex: number, colIndex: number): unknown => {
        const mergedRow = mergedRows[rowIndex];
        if (!mergedRow || isCellMasked(rowIndex, colIndex)) return undefined;
        const pkVal =
            mergedRow.type === 'existing' && pkColumns && pkIndexMaps.length > 0
                ? serializePkKey(buildPkMap(pkColumns, mergedRow.rowData, pkIndexMaps))
                : null;
        const display = resolveExistingCellDisplay(
            mergedRow.rowData[colIndex],
            pkVal,
            pkColumns,
            pendingChanges,
            {
                colName: columns[colIndex],
                autoIncrementColumns,
                defaultValueColumns,
                nullableColumns,
            },
        );
        return display.isAutoIncrementPlaceholder || display.isDefaultValuePlaceholder
            ? undefined
            : display.displayValue;
    };
    const focusGrid = useCallback(() => {
        claimActiveGrid(gridActivity.current);
        parentRef.current?.focus({preventScroll: true});
    }, []);
    const viewedCell: ViewedCell | null =
        isValuePanelOpen && focusedCell && mergedRows[focusedCell.rowIndex]
            ? {
                  colName: columns[focusedCell.colIndex],
                  rowIndex: focusedCell.rowIndex,
                  value: viewedValueAt(focusedCell.rowIndex, focusedCell.colIndex),
              }
            : null;

    // Find in results (#1298) searches the loaded rows as the grid shows them,
    // pending edits included; NULLs and masked cells never match.
    const getFindRowTextsAt = useCallback(
        (rowIndex: number) => {
            const mergedRow = mergedRows[rowIndex];
            if (!mergedRow) return [];
            const pending =
                mergedRow.type === 'existing' && pendingChanges && pkIndexMaps.length > 0
                    ? pendingChanges[
                          serializePkKey(buildPkMap(pkColumns!, mergedRow.rowData, pkIndexMaps))
                      ]?.changes
                    : undefined;
            return getFindRowTexts(mergedRow.rowData, columns, {
                pending,
                columnTypes: columnTypeMap,
                columnLengths: columnLengthMap,
                // Hidden columns (#1299) aren't on screen, so they never match.
                isExcluded: (colIndex) =>
                    hiddenColIndices.has(colIndex) || isCellMasked(rowIndex, colIndex),
            });
        },
        [
            mergedRows,
            pendingChanges,
            pkColumns,
            pkIndexMaps,
            columns,
            columnTypeMap,
            columnLengthMap,
            hiddenColIndices,
            isCellMasked,
        ],
    );
    const scrollRowToCenter = useCallback(
        (rowIndex: number) => rowVirtualizer.scrollToIndex(rowIndex, {align: 'center'}),
        [rowVirtualizer],
    );
    // Transposed (#561), a match's record is a virtualized column. As in the
    // normal layout, the record is only centered when its cell is not fully
    // visible beside the sticky field labels; then the scroll padding keeps the
    // field clear of the sticky record header and the frozen field prefix.
    const revealTransposedMatch = useCallback(
        ({rowIndex, colIndex}: {rowIndex: number; colIndex: number}) => {
            const scrollElement = parentRef.current;
            const cellSelector = `td[data-row-index="${rowIndex}"][data-col-index="${colIndex}"]`;
            const cell = scrollElement?.querySelector<HTMLElement>(cellSelector);
            if (scrollElement && cell) {
                const view = scrollElement.getBoundingClientRect();
                const rect = cell.getBoundingClientRect();
                const isRecordInView =
                    getRevealScrollDelta(
                        rect.left,
                        rect.right,
                        view.left + transposedFieldLabelWidth,
                        view.left + scrollElement.clientWidth,
                    ) === 0;
                if (isRecordInView) {
                    const isFieldInView =
                        frozenOffsets.has(colIndex) ||
                        getRevealScrollDelta(
                            rect.top,
                            rect.bottom,
                            view.top + frozenLayout.scrollPadding,
                            view.top + scrollElement.clientHeight,
                        ) === 0;
                    if (!isFieldInView) scrollCellIntoView(cell);
                    return () => {};
                }
            }
            recordVirtualizer.scrollToIndex(rowIndex, {align: 'center'});
            const frame = requestAnimationFrame(() => {
                const mounted = parentRef.current?.querySelector<HTMLElement>(cellSelector);
                if (mounted) scrollCellIntoView(mounted);
            });
            return () => cancelAnimationFrame(frame);
        },
        [
            recordVirtualizer,
            transposedFieldLabelWidth,
            frozenOffsets,
            frozenLayout.scrollPadding,
            scrollCellIntoView,
        ],
    );
    const gridFind = useGridFind({
        rowCount: mergedRows.length,
        getRowTexts: getFindRowTextsAt,
        selectedColumns: selectedColIndices,
        scrollElementRef: parentRef,
        scrollToRow: scrollRowToCenter,
        revealMatch: transposed ? revealTransposedMatch : undefined,
    });
    const {
        isOpen: isFindOpen,
        inputRef: findInputRef,
        open: openFind,
        close: closeFindBar,
    } = gridFind;

    const replaceFindMatches = (replacement: string, all: boolean) => {
        const {pattern, matches, currentMatch, mode, goToNext} = gridFind;
        if (!pattern || !currentMatch) return {replaced: 0, skipped: 0};
        const targets = all ? matches : [currentMatch];
        // A value-based identity can match duplicates outside the loaded page.
        const hasKeylessIdentity =
            isKeyless ?? (!!columnMetadata?.length && !columnMetadata.some((col) => col.is_pk));
        if (
            hasKeylessIdentity ||
            readonlyProp ||
            connections.some(
                (connection) => connection.id === connectionId && connection.params.read_only,
            ) ||
            isGridEditing ||
            !tableName ||
            !onPendingChange ||
            !pkColumns ||
            !pkIndexMaps.length
        ) {
            return {replaced: 0, skipped: targets.length};
        }

        const rowKeys = getUniqueReplaceRowKeys(mergedRows, pkColumns, pkIndexMaps);
        const {writes, skipped} = planGridReplace(
            targets,
            pattern,
            replacement,
            mode.regex,
            ({rowIndex, colIndex}) => {
                const row = mergedRows[rowIndex];
                const colName = columns[colIndex];
                const colKey = colName.toLowerCase();
                if (
                    row?.type !== 'existing' ||
                    generatedColumns?.has(colKey) ||
                    (physicalColumnSet && !physicalColumnSet.has(colKey))
                ) {
                    return null;
                }
                const rowKey = rowKeys[rowIndex];
                if (rowKey == null || pendingDeletions?.[rowKey] !== undefined) return null;
                const changes = pendingChanges?.[rowKey]?.changes;
                const isPending = changes?.[colName] !== undefined;
                const value = isPending ? changes[colName] : row.rowData[colIndex];
                const stored = isPending
                    ? storedValue(changes)[colName]
                    : storedValue(row.rowData)[colIndex];
                const columnType = columnTypeMap?.get(colName);
                const columnLength = columnLengthMap?.get(colName);
                // An ObjectId or a date reads as text here, but text would replace its type.
                if (isStructuredValue(stored)) return null;
                // Never write the grid's formatted representation back to a typed cell.
                if (
                    typeof value !== 'string' ||
                    booleanTypeMap.has(colName) ||
                    isJsonCellTarget(columnType, value) ||
                    value !== getFindCellText(value, columnType, columnLength)
                )
                    return null;
                return value;
            },
        );
        // An explicit action is its own history step, even if only one write survives.
        const replaced = stageCellWrites(writes, 'replace');
        if (!all) goToNext();
        return {replaced, skipped: skipped + writes.length - replaced};
    };

    // A cursor moved by Find, the map or the duplicate key check is where paste goes;
    // an older row selection would otherwise take the paste instead.
    const dropRowSelection = useCallback(() => {
        if (selectedRowIndices.size > 0) updateSelection(new Set());
    }, [selectedRowIndices, updateSelection]);

    // Closing from the bar leaves the grid focused on the match it was on, the
    // way a browser leaves the selection on the text it found.
    const closeFind = useCallback(() => {
        const match = closeFindBar();
        if (match) {
            setCellRange(null);
            setFocusedCell(match);
            dropRowSelection();
        }
        claimActiveGrid(gridActivity.current);
        // The match can already be the selected cell; closing still returns focus.
        parentRef.current?.focus({preventScroll: true});
    }, [closeFindBar, dropRowSelection]);

    // The map view asks for a source row (#1863): scroll to the record, then
    // focus its first visible cell. Both layouts, via the same reveal Find uses.
    const revealRowId = revealRowRequest?.id;
    const revealRowIndex = revealRowRequest?.rowIndex;
    const revealRowCell =
        revealRowId !== undefined &&
        revealRowIndex !== undefined &&
        revealRowIndex >= 0 &&
        revealRowIndex < mergedRows.length
            ? {rowIndex: revealRowIndex, colIndex: visibleColIndices[0] ?? 0}
            : null;
    // A new request moves the grid's cursor while rendering, from the first render on.
    const [focusedRevealId, setFocusedRevealId] = useState<number | undefined>(undefined);
    if (revealRowCell && revealRowId !== focusedRevealId) {
        setFocusedRevealId(revealRowId);
        setCellRange(null);
        setFocusedCell(revealRowCell);
        // The grid's own row selection drops here; a parent that owns it is told below.
        if (!onSelectionChange && internalSelectedRowIndices.size > 0) {
            setInternalSelectedRowIndices(new Set());
        }
    }
    // Then it is scrolled to and focused once: the grid's own scrolling after
    // that, or a new layout, must not be undone.
    const revealedRowIdRef = useRef<number | undefined>(undefined);
    const revealRowCellIndex = revealRowCell?.rowIndex;
    const revealColIndex = revealRowCell?.colIndex;
    // A layout effect declared after the saved-offset restore, so it runs after it.
    useLayoutEffect(() => {
        if (revealRowCellIndex === undefined || revealColIndex === undefined) return;
        // The initial offset is restored once rows render; revealing before it would be undone.
        if (!hasRenderedRows) return;
        if (focusedRevealId !== revealRowId || revealedRowIdRef.current === revealRowId) return;
        revealedRowIdRef.current = revealRowId;
        if (onSelectionChange && selectedRowIndices.size > 0) onSelectionChange(new Set());
        claimActiveGrid(gridActivity.current);
        parentRef.current?.focus({preventScroll: true});
        if (transposed) {
            revealTransposedMatch({rowIndex: revealRowCellIndex, colIndex: revealColIndex});
        } else {
            scrollRowToCenter(revealRowCellIndex);
        }
        onRevealRowHandled?.();
    }, [
        focusedRevealId,
        hasRenderedRows,
        onRevealRowHandled,
        onSelectionChange,
        revealColIndex,
        revealRowCellIndex,
        revealRowId,
        revealTransposedMatch,
        scrollRowToCenter,
        selectedRowIndices,
        transposed,
    ]);

    // Duplicate key check (#1864): moving to a row puts the grid's cursor on
    // it, which scrolls it into view in either layout. It never edits a row.
    // The cursor can already be on that cell after a scroll, so each move asks for a reveal.
    const [duplicateKeyMove, setDuplicateKeyMove] = useState(0);
    const goToDuplicateKeyRow = useCallback(
        (cell: {rowIndex: number; colIndex: number}) => {
            setCellRange(null);
            setFocusedCell(cell);
            dropRowSelection();
            setDuplicateKeyMove((move) => move + 1);
        },
        [dropRowSelection],
    );
    const isRowPendingDelete = useCallback(
        (row: MergedRow) =>
            !!pkColumns &&
            pkIndexMaps.length > 0 &&
            !!pendingDeletions?.[serializePkKey(buildPkMap(pkColumns, row.rowData, pkIndexMaps))],
        [pkColumns, pkIndexMaps, pendingDeletions],
    );
    // The check reads loaded rows only, so they are built from `data` alone: editing a pending
    // insertion does not re-hash them. They lead mergedRows, so row indices match.
    const loadedRows = useMemo<MergedRow[]>(
        () => data.map((rowData, displayIndex) => ({type: 'existing', rowData, displayIndex})),
        [data],
    );
    const duplicateKeys = useDuplicateKeys({
        rows: loadedRows,
        isSkipped: isRowPendingDelete,
        data,
        visibleColIndices,
        maskedColIndices,
        onNavigate: goToDuplicateKeyRow,
    });
    const {isOpen: isDuplicateKeysOpen, close: closeDuplicateKeysCheck} = duplicateKeys;
    // One highlight at a time: Find and the duplicate check close each other.
    const openFindAt = useCallback(
        (cell: Parameters<typeof openFind>[0]) => {
            closeDuplicateKeysCheck();
            openFind(cell);
        },
        [closeDuplicateKeysCheck, openFind],
    );
    // Each check mounts a fresh bar, so focus goes to it even when the same check runs again.
    const [duplicateKeysRun, setDuplicateKeysRun] = useState(0);
    const openDuplicateKeys = (colIndex: number) => {
        // A column in a column selection checks the whole selection, in screen order.
        const keyColumns =
            selectedColIndices.has(colIndex) && selectedColIndices.size > 1
                ? visibleColIndices.filter((index) => selectedColIndices.has(index))
                : [colIndex];
        if (isFindOpen) closeFindBar();
        setDuplicateKeysRun((run) => run + 1);
        duplicateKeys.open(keyColumns);
    };
    const closeDuplicateKeys = useCallback(() => {
        closeDuplicateKeysCheck();
        claimActiveGrid(gridActivity.current);
        parentRef.current?.focus({preventScroll: true});
    }, [closeDuplicateKeysCheck]);
    const formatDuplicateKeyValue = (rowIndex: number, colIndex: number) =>
        formatCellValue(
            mergedRows[rowIndex]?.rowData[colIndex],
            nullLabel,
            columnTypeMap?.get(columns[colIndex]),
            columnLengthMap?.get(columns[colIndex]),
        );
    const duplicateKeysItem = (colIndex: number, closeMenu: () => void): ContextMenuItem => {
        const count =
            selectedColIndices.has(colIndex) && selectedColIndices.size > 1
                ? selectedColIndices.size
                : 1;
        return {
            label:
                count > 1
                    ? t('dataGrid.duplicateKeys.menuColumns', {count})
                    : t('dataGrid.duplicateKeys.menu'),
            icon: KeyRound,
            action: () => {
                closeMenu();
                openDuplicateKeys(colIndex);
            },
        };
    };
    const gridHighlight = isDuplicateKeysOpen ? duplicateKeys : gridFind;

    // The pending scroll into view, so a new scroll replaces it and an
    // unmount cancels it.
    const scrollIntoViewFrameRef = useRef<number | null>(null);

    // Scrolls a cell into view when only its coordinates are known — the anchor
    // of a typed edit, which may still be virtualized away. The record axis is
    // virtualized, so the row is scrolled first and the cell is looked up on
    // the next frame; the cell itself goes through `scrollCellIntoView`, so a
    // frozen anchor keeps its pinned axis (#1734).
    const scrollAnchorIntoView = useCallback(
        (rowIndex: number, colIndex: number) => {
            const parent = parentRef.current;
            if (!parent) return;
            recordAxisVirtualizer.scrollToIndex(rowIndex, {align: 'auto'});
            if (scrollIntoViewFrameRef.current !== null) {
                cancelAnimationFrame(scrollIntoViewFrameRef.current);
            }
            scrollIntoViewFrameRef.current = requestAnimationFrame(() => {
                scrollIntoViewFrameRef.current = null;
                const cell = parent.querySelector<HTMLElement>(
                    `td[data-row-index="${rowIndex}"][data-col-index="${colIndex}"]`,
                );
                if (cell) scrollCellIntoView(cell);
            });
        },
        [recordAxisVirtualizer, scrollCellIntoView],
    );

    useEffect(
        () => () => {
            // The grid is gone: the pending scroll has nothing to scroll.
            if (scrollIntoViewFrameRef.current !== null) {
                cancelAnimationFrame(scrollIntoViewFrameRef.current);
                scrollIntoViewFrameRef.current = null;
            }
        },
        [],
    );

    /**
     * Why a typed value can't be written to `selection`, or null when it can.
     * The same restrictions the double click and the context menu apply.
     */
    const typeEditBlocker = useCallback(
        (selection: EditSelection): string | null => {
            if (!canEditRows) return 'dataGrid.editSelectionNoTable';
            if (readonlyProp) return 'dataGrid.editSelectionReadOnly';
            // A selection that holds an existing row can only be written when
            // the grid can identify that row. A selection of pending
            // insertions alone stays editable: those rows take a value
            // without a key. A selection that mixes both is refused, because
            // the existing rows would be skipped silently and the edit would
            // report success for a part of the selection only.
            if (!canStageRows(selection.rows, stagingCapability)) {
                return 'dataGrid.editSelectionNoKey';
            }
            return null;
        },
        [canEditRows, readonlyProp, stagingCapability],
    );

    // A typed value never writes a primary key: it would change the row's
    // identity. The scope is refused as a whole instead of being applied to
    // the other columns.
    //
    // The guard covers both sources of the row identity: the primary keys the
    // metadata flags, and the `pkColumns` prop the update is built from. A
    // driver that reports the key columns without flagging them in the
    // metadata is protected too.
    const typedEditKeyColumns = useMemo(() => {
        const keyNames = new Set<string>();
        for (const col of pkColumns ?? []) keyNames.add(col.toLowerCase());
        for (const col of columnMetadata ?? []) {
            if (col.is_pk) keyNames.add(col.name.toLowerCase());
        }
        return new Set(
            columns.flatMap((col, idx) => (keyNames.has(col.toLowerCase()) ? [idx] : [])),
        );
    }, [pkColumns, columnMetadata, columns]);

    /**
     * Opens the editor for a value typed into the grid (#1692). The value is
     * applied to the whole selection — a cell range or the selected columns —
     * when the editor closes. A selected row is not a scope: the typed value
     * stays on the focused cell.
     */
    const startTypeEdit = useCallback(
        (firstChar: string) => {
            if (readonlyProp || !canEditRows) return;
            // The anchor is the focused cell. A column header click clears it
            // but keeps the selection, and the selection then names the
            // anchor: the topmost row the grid shows.
            const topmostRow = recordAxisVirtualizer.getVirtualItems()[0]?.index ?? 0;
            const target = resolveTypeEditTarget(
                focusedCell,
                {
                    cellRange,
                    selectedColIndices,
                    selectedRowIndices,
                    rowCount: mergedRows.length,
                    columnCount: columns.length,
                },
                {hiddenCols: hiddenColIndices, fallbackRowIndex: topmostRow},
            );
            if (!target) return;
            const blocker = typeEditBlocker(target.selection);
            if (blocker) {
                showToast(t('dataGrid.typedEditNotEditable', {reason: t(blocker)}), {
                    kind: 'warning',
                });
                return;
            }
            const keyCols = target.selection.cols.filter((col) => typedEditKeyColumns.has(col));
            if (keyCols.length > 0) {
                showToast(
                    t('dataGrid.typedEditPrimaryKey', {
                        columns: keyCols.map((col) => columns[col]).join(', '),
                    }),
                    {kind: 'warning'},
                );
                return;
            }
            // A generated or computed column takes no value: refuse the edit
            // instead of dropping that column silently.
            const notEditableCols = target.selection.cols.filter((colIndex) => {
                const colName = columns[colIndex]?.toLowerCase();
                if (!colName) return true;
                if (generatedColumns?.has(colName)) return true;
                return !!physicalColumnSet && !physicalColumnSet.has(colName);
            });
            if (notEditableCols.length > 0) {
                showToast(
                    t('dataGrid.columnNotEditable', {
                        column: columns[notEditableCols[0]],
                        table: tableName,
                    }),
                    {kind: 'warning'},
                );
                return;
            }
            // A masked cell keeps its value hidden: the typed value would be
            // written over it while the user never saw what was there. The
            // other edit paths refuse a masked cell, so the typed path
            // refuses the whole scope instead of leaving the masked cells
            // out of it.
            const maskedCols = target.selection.cols.filter(
                (colIndex) =>
                    maskedColIndices.has(colIndex) &&
                    target.selection.rows.some((rowIndex) => isCellMasked(rowIndex, colIndex)),
            );
            if (maskedCols.length > 0) {
                showToast(
                    t('dataGrid.typedEditMaskedColumn', {
                        columns: maskedCols.map((colIndex) => columns[colIndex]).join(', '),
                    }),
                    {kind: 'warning'},
                );
                return;
            }
            // A blob holds a value of its own, the wire format the sidebar
            // editor writes: a plain text is not a value it accepts. The
            // double click path opens its own editor for it, so the typed
            // path refuses it. A geometry column takes a plain WKT value,
            // which is checked when the value is submitted.
            const unsupportedCols = target.selection.cols.filter((colIndex) => {
                const colName = columns[colIndex];
                return isTypedEditUnsupportedColumn(
                    columnTypeMap?.get(colName),
                    columnLengthMap?.get(colName),
                );
            });
            if (unsupportedCols.length > 0) {
                showToast(
                    t('dataGrid.typedEditUnsupportedColumn', {
                        columns: unsupportedCols.map((colIndex) => columns[colIndex]).join(', '),
                    }),
                    {kind: 'warning'},
                );
                return;
            }
            // The anchor may still be virtualized away: scroll it into view
            // before the editor opens, so its input is mounted and can take
            // the focus.
            scrollAnchorIntoView(target.anchor.rowIndex, target.anchor.colIndex);
            setFocusedCell(target.anchor);
            editingCellRef.current = {
                rowIndex: target.anchor.rowIndex,
                colIndex: target.anchor.colIndex,
                value: firstChar,
                bulkSelection: target.selection,
                openReason: 'typed',
            };
            setEditingCell(editingCellRef.current);
        },
        [
            readonlyProp,
            tableName,
            canEditRows,
            focusedCell,
            cellRange,
            selectedColIndices,
            selectedRowIndices,
            mergedRows.length,
            columns,
            hiddenColIndices,
            recordAxisVirtualizer,
            scrollAnchorIntoView,
            typeEditBlocker,
            typedEditKeyColumns,
            generatedColumns,
            physicalColumnSet,
            maskedColIndices,
            isCellMasked,
            columnTypeMap,
            columnLengthMap,
            setFocusedCell,
            showToast,
            t,
        ],
    );

    // Arrow-key cell navigation. Bound to the grid container instead of the
    // document so that pages rendering several grids (e.g. a notebook with
    // multiple SQL cells) only move the one the user is actually inside.
    const handleGridKeyDown = useCallback(
        (e: React.KeyboardEvent<HTMLDivElement>) => {
            if (editingCellRef.current) {
                // An editor that never mounted — a virtualized cell that was
                // scrolled away — would leave the grid without a focused
                // input and swallow every key. Escape always closes it.
                if (e.key === 'Escape') {
                    e.preventDefault();
                    closeEditor();
                    parentRef.current?.focus({preventScroll: true});
                }
                return;
            }

            if (
                keybindings?.matchesShortcut(e.nativeEvent, 'jump_to_column') &&
                columns.length > 0
            ) {
                e.preventDefault();
                e.stopPropagation();
                setJumpToColumnOpen(true);
                return;
            }

            // Editors inside the grid (Monaco, text areas) keep their own keys.
            if (!isTypingTarget(e.target)) {
                if (keybindings?.matchesShortcut(e.nativeEvent, 'find_in_grid')) {
                    e.preventDefault();
                    e.stopPropagation();
                    openFindAt(focusedCell);
                    return;
                }
                // Not when a menu inside the grid already took this Escape.
                if (e.key === 'Escape' && isFindOpen && !e.defaultPrevented) {
                    e.preventDefault();
                    closeFindBar();
                    return;
                }
                if (e.key === 'Escape' && isDuplicateKeysOpen && !e.defaultPrevented) {
                    e.preventDefault();
                    closeDuplicateKeys();
                    return;
                }
            }

            // Let anything that handles keys itself keep them: text inputs, and the
            // focusable controls living inside cells and headers (FK/BLOB buttons,
            // sortable column headers) — Enter must still activate those.
            const target = e.target as HTMLElement;
            if (
                isTypingTarget(target) ||
                Boolean(target.closest?.("button, [role='button'], [role='separator']"))
            ) {
                return;
            }

            if (
                target === e.currentTarget &&
                focusedCell &&
                !e.defaultPrevented &&
                !e.altKey &&
                !e.ctrlKey &&
                !e.metaKey &&
                (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10'))
            ) {
                // The scroll host owns DOM focus, not the individual cells. Open
                // the menu for the logical cell in either layout, then suppress
                // the browser's contextmenu for the scroll host itself.
                const {rowIndex, colIndex} = focusedCell;
                const mergedRow = mergedRows[rowIndex];
                if (!mergedRow || !visibleColIndices.includes(colIndex)) return;
                const cell = e.currentTarget.querySelector(
                    `td[data-row-index="${rowIndex}"][data-col-index="${colIndex}"]`,
                );
                const {left, bottom} = (cell ?? e.currentTarget).getBoundingClientRect();
                e.preventDefault();
                e.stopPropagation();
                setContextMenu({
                    x: left,
                    y: bottom,
                    rowIndex,
                    colIndex,
                    colName: columns[colIndex],
                    mergedRow,
                });
                return;
            }

            const totalRows = mergedRows.length;
            if (totalRows === 0) return;
            // Movement skips hidden columns (#1299).
            const firstCol = visibleColIndices[0];
            const lastCol = visibleColIndices[visibleColIndices.length - 1];

            // Spreadsheet-style selection shortcuts, relative to the focused cell
            // (or the current cell range): Shift+Space selects the row(s),
            // Ctrl/Cmd+Space selects the column(s). Ctrl/Cmd+Shift+Space is an
            // alternative for column selection, because plain Ctrl+Space is often
            // swallowed before it reaches the app (IME toggle on Linux, Spotlight
            // on macOS). Both convert the cell range into a row/column selection,
            // since the three are mutually exclusive.
            if (e.key === ' ' && focusedCell && !e.altKey) {
                const isColumnSelect = e.ctrlKey || e.metaKey;
                const isRowSelect = e.shiftKey && !isColumnSelect;
                if (isColumnSelect) {
                    e.preventDefault();
                    const from = cellRange?.minCol ?? focusedCell.colIndex;
                    const to = cellRange?.maxCol ?? focusedCell.colIndex;
                    setSelectedColIndices(new Set(calculateSelectionRange(from, to)));
                    setLastSelectedColIndex(focusedCell.colIndex);
                    updateSelection(new Set());
                    setCellRange(null);
                    return;
                }
                if (isRowSelect) {
                    e.preventDefault();
                    const from = cellRange?.minRow ?? focusedCell.rowIndex;
                    const to = cellRange?.maxRow ?? focusedCell.rowIndex;
                    updateSelection(new Set(calculateSelectionRange(from, to)));
                    setLastSelectedRowIndex(focusedCell.rowIndex);
                    setSelectedColIndices(new Set());
                    setCellRange(null);
                    return;
                }
            }

            // Ctrl/Cmd+Arrow jumps the focused cell to the grid edge, Ctrl/Cmd+
            // Shift+Arrow extends the range to the edge, Ctrl/Cmd+Home/End go to
            // the first/last cell (spreadsheet semantics). The event is stopped so
            // the window-level pagination shortcuts (Ctrl+←/→) don't fire on top;
            // they still work when no cell is focused.
            if ((e.ctrlKey || e.metaKey) && !e.altKey && focusedCell) {
                if (RANGE_EXTEND_KEYS.has(e.key)) {
                    e.preventDefault();
                    e.stopPropagation();
                    const key = toLogicalArrowKey(e.key as RangeExtendKey, transposed);
                    if (e.shiftKey) {
                        const next = extendVisibleCellRange(
                            focusedCell,
                            cellRange,
                            key,
                            totalRows,
                            visibleColIndices,
                            true,
                        );
                        if (next) {
                            setCellRange(next.range);
                            updateSelection(new Set());
                            setSelectedColIndices(new Set());
                        }
                    } else {
                        const next = moveVisibleCellPosition(
                            focusedCell,
                            key,
                            totalRows,
                            visibleColIndices,
                            true,
                        );
                        setCellRange(null);
                        setFocusedCell(next);
                    }
                    return;
                }
                if ((e.key === 'Home' || e.key === 'End') && !e.shiftKey) {
                    e.preventDefault();
                    e.stopPropagation();
                    setCellRange(null);
                    setFocusedCell(
                        e.key === 'Home'
                            ? {rowIndex: 0, colIndex: firstCol}
                            : {rowIndex: totalRows - 1, colIndex: lastCol},
                    );
                    return;
                }
            }

            if (e.metaKey || e.ctrlKey || e.altKey) return;

            // Typing a character starts a value edit over the selection
            // (#1692): the typed text is applied to every selected cell when
            // the editor closes. Space is left to the row and column
            // selection shortcuts, and a key that only produces text (an IME
            // composition) is left to the input that handles it.
            if (!isTextCompositionKeyEvent(e.nativeEvent) && e.key.length === 1 && e.key !== ' ') {
                e.preventDefault();
                startTypeEdit(e.key);
                return;
            }

            if (!NAVIGATION_KEYS.has(e.key)) return;
            e.preventDefault();

            // First keystroke inside an unfocused grid enters at the top-left cell.
            if (!focusedCell) {
                setFocusedCell({rowIndex: 0, colIndex: firstCol});
                return;
            }

            // Shift+Arrow grows/shrinks a rectangular range from the focused
            // anchor, moving the opposite corner one step (Google Sheets style).
            if (e.shiftKey && RANGE_EXTEND_KEYS.has(e.key)) {
                const next = extendVisibleCellRange(
                    focusedCell,
                    cellRange,
                    toLogicalArrowKey(e.key as RangeExtendKey, transposed),
                    totalRows,
                    visibleColIndices,
                );
                if (next) {
                    setCellRange(next.range);
                    updateSelection(new Set());
                    setSelectedColIndices(new Set());
                }
                return;
            }

            const {rowIndex, colIndex} = focusedCell;

            if (e.key === 'Enter' || e.key === 'F2') {
                const mergedRow = mergedRows[rowIndex];
                if (!mergedRow) return;
                // Masked cells must be revealed before editing, same as the
                // double-click path.
                if (
                    maskedColIndices.has(colIndex) &&
                    !revealedColIndices.has(colIndex) &&
                    !revealedCells.has(`${rowIndex}:${colIndex}`)
                ) {
                    return;
                }
                // Enter and F2 open the editor like a double click, but keep
                // the caret where it is: only a double click selects the value.
                handleCellDoubleClick(
                    rowIndex,
                    colIndex,
                    editableCellValue(mergedRow, colIndex),
                    undefined,
                    'keyboard',
                );
                return;
            }

            // PageUp/PageDown cover one viewport worth of visual rows, minus one
            // so the row the user came from stays visible as an anchor.
            const height = parentRef.current?.clientHeight ?? 0;
            const pageStep = Math.max(1, Math.floor(height / rowHeight) - 1);
            const next = navigateVisibleCell(
                e.key,
                focusedCell,
                totalRows,
                visibleColIndices,
                pageStep,
                transposed,
            );

            if (next && (next.rowIndex !== rowIndex || next.colIndex !== colIndex)) {
                // Moving the focus by keyboard abandons any Shift+click range, the
                // same way a plain click does.
                setCellRange(null);
                setFocusedCell(next);
            }
        },
        [
            focusedCell,
            cellRange,
            mergedRows,
            columns,
            visibleColIndices,
            editableCellValue,
            handleCellDoubleClick,
            maskedColIndices,
            revealedColIndices,
            revealedCells,
            updateSelection,
            keybindings,
            openFindAt,
            isFindOpen,
            closeFindBar,
            isDuplicateKeysOpen,
            closeDuplicateKeys,
            transposed,
            startTypeEdit,
            closeEditor,
            rowHeight,
        ],
    );

    const closeJumpToColumn = useCallback(() => {
        setJumpToColumnOpen(false);
        parentRef.current?.focus({preventScroll: true});
    }, []);

    const jumpToColumn = useCallback(
        (colIndex: number) => {
            const rowIndex = Math.min(
                focusedCell?.rowIndex ?? 0,
                Math.max(0, mergedRows.length - 1),
            );
            setCellRange(null);
            setSelectedColIndices(new Set());
            if (mergedRows.length > 0) {
                setFocusedCell({rowIndex, colIndex});
            }
            closeJumpToColumn();
            // The scroll effect keeps cells visible. Center the jumped-to column so
            // it is easy to locate in a wide grid, even if it was just off screen.
            // Transposed, the column is a visual row, so it is centered vertically.
            requestAnimationFrame(() => {
                const parent = parentRef.current;
                const cell =
                    parent?.querySelector<HTMLElement>(
                        `td[data-row-index="${rowIndex}"][data-col-index="${colIndex}"]`,
                    ) ?? parent?.querySelector<HTMLElement>(`th[data-col-index="${colIndex}"]`);
                if (cell)
                    scrollCellIntoView(
                        cell,
                        transposed
                            ? {block: 'center', inline: 'nearest'}
                            : {block: 'nearest', inline: 'center'},
                    );
            });
        },
        [closeJumpToColumn, focusedCell, mergedRows.length, transposed, scrollCellIntoView],
    );

    // Only a change to the logical selection can move focus to the grid.
    // Depend on coordinates, not selection object identity or layout geometry.
    const focusedRowIndex = focusedCell?.rowIndex;
    const focusedColIndex = focusedCell?.colIndex;
    const {minRow, maxRow, minCol, maxCol} = cellRange ?? {};
    useEffect(() => {
        if (focusedRowIndex === undefined) return;
        const parent = parentRef.current;
        const active = document.activeElement;
        if (
            !parent ||
            parent.contains(active) ||
            active?.closest('[role="dialog"], [role="search"]')
        ) {
            return;
        }
        parent.focus({preventScroll: true});
    }, [focusedRowIndex, focusedColIndex, minRow, maxRow, minCol, maxCol]);

    // The visible area of the scrollport, inside its sticky chrome: the header
    // row (both layouts), the row-number gutter and frozen columns (normal), or
    // the field labels and frozen fields (transposed).
    const getRevealBounds = useCallback(
        (parent: HTMLElement, colIndex: number) => {
            const view = parent.getBoundingClientRect();
            const left = view.left + parent.clientLeft;
            const top = view.top + parent.clientTop;
            const pinned = frozenOffsets.has(colIndex);
            const right = left + parent.clientWidth;
            const bottom = top + parent.clientHeight;
            const header = parent.querySelector('thead');
            const headerHeight =
                header && getComputedStyle(header).position === 'sticky'
                    ? header.getBoundingClientRect().height
                    : 0;
            if (transposed) {
                return {
                    pinnedX: false,
                    pinnedY: pinned,
                    left: left + transposedFieldLabelWidth,
                    right,
                    top: top + frozenLayout.scrollPadding,
                    bottom,
                };
            }
            const gutter = parent.querySelector('thead th:first-child');
            return {
                pinnedX: pinned,
                pinnedY: false,
                left:
                    frozenOffsets.size > 0
                        ? left + frozenLayout.scrollPadding
                        : gutter && getComputedStyle(gutter).position === 'sticky'
                          ? gutter.getBoundingClientRect().right
                          : left,
                right,
                top: top + headerHeight,
                bottom,
            };
        },
        [transposed, transposedFieldLabelWidth, frozenLayout.scrollPadding, frozenOffsets],
    );
    // The virtualizer covers the record axis (horizontal in transpose); the
    // cell covers the other. Read the current geometry without reacting to it.
    const isResizePreviewActive = resizePreview !== null;
    const selectionRevealRef = useRef({
        recordAxisVirtualizer,
        scrollCellIntoView,
        isResizePreviewActive,
        getRevealBounds,
    });
    useLayoutEffect(() => {
        selectionRevealRef.current = {
            recordAxisVirtualizer,
            scrollCellIntoView,
            isResizePreviewActive,
            getRevealBounds,
        };
    }, [recordAxisVirtualizer, scrollCellIntoView, isResizePreviewActive, getRevealBounds]);
    const pendingSelectionRevealRef = useRef<{
        rowIndex: number;
        colIndex: number;
        transposed: boolean;
    } | null>(null);
    const isFindBarFocused = useCallback(
        () => findInputRef.current?.closest('[role="search"]')?.contains(document.activeElement),
        [findInputRef],
    );
    const runSelectionReveal = useCallback(
        (rowIndex: number, colIndex: number) => {
            const parent = parentRef.current;
            if (!parent || isFindBarFocused()) return;
            const cellSelector = `td[data-row-index="${rowIndex}"][data-col-index="${colIndex}"]`;
            let frame = 0;
            let mountFrames = 0;
            // The virtualizer only owns rows outside its rendered window. Asking
            // it to scroll to a row that is already mounted is a no-op for the
            // grid but not for TanStack Virtual: `scrollToIndex` starts a
            // reconcile loop that re-issues `scrollTo` for up to five seconds
            // whenever the element cannot sit exactly on the requested offset,
            // and its own model (no sticky header, border-box height) can think a
            // clipped row is visible. The reveal below scrolls the mounted cell
            // itself instead.
            if (!parent.querySelector(cellSelector)) {
                selectionRevealRef.current.recordAxisVirtualizer.scrollToIndex(rowIndex, {
                    align: 'auto',
                });
            }
            const settle = () => {
                frame = 0;
                if (
                    parentRef.current !== parent ||
                    selectionRevealRef.current.isResizePreviewActive ||
                    isFindBarFocused()
                ) {
                    return;
                }
                const cell = parent.querySelector<HTMLElement>(cellSelector);
                if (!cell) {
                    // A virtualized row may mount on the next frame (e.g. after PageDown).
                    if (mountFrames++ < 2) frame = requestAnimationFrame(settle);
                    return;
                }
                // Fall back to the native reveal when layout is unavailable.
                if (!parent.clientWidth || !parent.clientHeight) {
                    selectionRevealRef.current.scrollCellIntoView(cell);
                    return;
                }
                const bounds = selectionRevealRef.current.getRevealBounds(parent, colIndex);
                const rect = cell.getBoundingClientRect();
                const dx = bounds.pinnedX
                    ? 0
                    : getSnappedRevealDelta(
                          rect.left,
                          rect.right,
                          bounds.left,
                          bounds.right,
                          window.devicePixelRatio,
                          parent.scrollLeft,
                      );
                const dy = bounds.pinnedY
                    ? 0
                    : getSnappedRevealDelta(
                          rect.top,
                          rect.bottom,
                          bounds.top,
                          bounds.bottom,
                          window.devicePixelRatio,
                          parent.scrollTop,
                      );
                // WebKitGTK snaps both axes even for scrollBy({left: 0}).
                // Write only the clipped axis, once. A later correction could
                // undo a wheel or scrollbar movement after the click.
                if (dx !== 0) parent.scrollLeft += dx;
                if (dy !== 0) parent.scrollTop += dy;
            };
            frame = requestAnimationFrame(settle);
            return () => {
                if (frame) cancelAnimationFrame(frame);
            };
        },
        [isFindBarFocused],
    );
    const {rowIndex: revealRow, colIndex: revealCol} = focusedCell
        ? getRangeCursor(focusedCell, cellRange)
        : {};
    useEffect(() => {
        pendingSelectionRevealRef.current = null;
        const pointerReveal = pointerRevealRef.current;
        pointerRevealRef.current = null;
        // While using this grid's Find bar, keep its match as the scroll target.
        if (revealRow === undefined || revealCol === undefined || isFindBarFocused()) return;
        // A pointer focus can opt out of moving the grid; keyboard navigation
        // always reveals, so the focused cell never ends up off screen.
        const fromPointer =
            pointerReveal?.rowIndex === revealRow && pointerReveal?.colIndex === revealCol;
        if (fromPointer && settings.scrollToClickedCell === false) return;
        if (selectionRevealRef.current.isResizePreviewActive) {
            pendingSelectionRevealRef.current = {
                rowIndex: revealRow,
                colIndex: revealCol,
                transposed,
            };
            return;
        }
        return runSelectionReveal(revealRow, revealCol);
    }, [
        revealRow,
        revealCol,
        duplicateKeyMove,
        pointerClick,
        transposed,
        isFindBarFocused,
        runSelectionReveal,
        settings.scrollToClickedCell,
    ]);

    // Ending a preview resumes a deferred selection change, not an old selection.
    useEffect(() => {
        if (isResizePreviewActive) return;
        const pending = pendingSelectionRevealRef.current;
        pendingSelectionRevealRef.current = null;
        if (
            pending &&
            pending.rowIndex === revealRow &&
            pending.colIndex === revealCol &&
            pending.transposed === transposed
        ) {
            return runSelectionReveal(pending.rowIndex, pending.colIndex);
        }
    }, [isResizePreviewActive, revealRow, revealCol, transposed, runSelectionReveal]);

    // Handle keyboard shortcuts
    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            const keyTarget = e.target as HTMLElement | null;
            const isEditableTarget = isTypingTarget(keyTarget);

            // CMD/CTRL + C
            if ((e.metaKey || e.ctrlKey) && e.key === 'c') {
                // Keep native copy for text fields, including the column picker.
                if (!editingCell && !isEditableTarget) {
                    if (cellRange) {
                        e.preventDefault();
                        copyCellRange();
                    } else if (focusedCell) {
                        e.preventDefault();
                        copyCellValue(focusedCell.rowIndex, focusedCell.colIndex);
                    } else if (selectedColIndices.size > 0) {
                        e.preventDefault();
                        copySelectedColumns();
                    } else if (selectedRowIndices.size > 0) {
                        e.preventDefault();
                        copySelectedCells();
                    }
                }
            }

            // CMD/CTRL + V — paste clipboard cells into the grid as staged edits
            if ((e.metaKey || e.ctrlKey) && e.key === 'v') {
                if (
                    !editingCell &&
                    !isEditableTarget &&
                    !readonlyProp &&
                    isActiveGridPasteRef.current &&
                    (cellRange || focusedCell || selectedRowIndices.size > 0)
                ) {
                    e.preventDefault();
                    pasteFromClipboard();
                }
            }

            // CMD/CTRL + A — select all loaded rows
            if ((e.metaKey || e.ctrlKey) && e.key === 'a') {
                // Only handle if not editing a cell, focus is not in a text field,
                // and this grid was the last one interacted with.
                if (!editingCell && !isEditableTarget && isActiveGridRef.current) {
                    e.preventDefault();
                    handleSelectAll();
                }
            }

            // CMD/CTRL + Z / CMD/CTRL + SHIFT + Z (and CTRL + Y) — Undo / Redo pending grid edits
            if ((e.metaKey || e.ctrlKey) && (e.key === 'z' || e.key === 'Z' || e.key === 'y')) {
                if (!editingCell && !isEditableTarget && !readonlyProp && isActiveGridRef.current) {
                    const isRedo =
                        e.key === 'y' || (e.shiftKey && (e.key === 'z' || e.key === 'Z'));
                    if (isRedo) {
                        if (onRedo && canRedo) {
                            e.preventDefault();
                            onRedo();
                        }
                    } else {
                        if (onUndo && canUndo) {
                            e.preventDefault();
                            onUndo();
                        }
                    }
                }
            }

            // Delete / Backspace — delete selected rows
            if (
                (e.key === 'Delete' || e.key === 'Backspace') &&
                !editingCell &&
                !isEditableTarget &&
                !readonlyProp &&
                selectedRowIndices.size > 0
            ) {
                const ownsKeyTarget =
                    keyTarget === document.body || keyTarget === document.documentElement
                        ? isActiveGridRef.current
                        : Boolean(keyTarget && gridActivityRef.current?.contains(keyTarget));
                if (!ownsKeyTarget) return;
                e.preventDefault();
                deleteRowsByIndices(Array.from(selectedRowIndices));
            }
        };

        document.addEventListener('keydown', handleKeyDown);
        return () => document.removeEventListener('keydown', handleKeyDown);
    }, [
        editingCell,
        selectedRowIndices,
        selectedColIndices,
        cellRange,
        focusedCell,
        copyCellValue,
        copySelectedCells,
        copySelectedColumns,
        copyCellRange,
        pasteFromClipboard,
        readonlyProp,
        deleteRowsByIndices,
        handleSelectAll,
        onUndo,
        onRedo,
        canUndo,
        canRedo,
    ]);

    // Sensitive-column reveal actions (#485). Column toggling uses
    // toggleSetValue like the other Set-based grid state.
    const toggleRevealColumn = useCallback(
        (index: number) => setRevealedColIndices((prev) => toggleSetValue(prev, index)),
        [],
    );
    const toggleRevealCell = useCallback((rowIndex: number, colIndex: number) => {
        setRevealedCells((prev) => toggleSetValue(prev, `${rowIndex}:${colIndex}`));
    }, []);

    // The BLOB action also opens the row editor and can expose write controls.
    const {shouldOpenDraft} = gridTouch;
    const openCellInSidebar = useCallback(
        (rowIndex: number, focusField?: string) =>
            openInSidebar(rowIndex, focusField, focusField !== undefined && shouldOpenDraft()),
        [shouldOpenDraft, openInSidebar],
    );

    // Stable per-row dependency bundle. Memoizing it lets React.memo on MemoRow
    // skip re-rendering rows that didn't change during scroll.
    const rowCtx: RowCtx = useMemo(
        () => ({
            booleanTypeMap,
            changeBooleanCell,
            tableName,
            joinEdit,
            generatedColumns,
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
            pkIndexMaps,
            parentViewportWidth,
            readonly: readonlyProp,
            updateSelection,
            maskedColIndices,
            revealedColIndices,
            revealedCells,
            toggleRevealCell,
            selectedColIndices,
            clearColSelection,
            cellRange,
            handleCellClick,
            setFocusedCell,
            setExpandedCell,
            setEditingCell,
            openInSidebar: openCellInSidebar,
            handleRowClick,
            handleCellDoubleClick,
            handleContextMenu,
            handleEditCommit,
            commitEditWithValue,
            handleKeyDown,
            onForeignKeyShowPanel,
            onForeignKeyHidePanel,
            onForeignKeyNavigate,
            onPendingChange,
            onPendingInsertionChange,
            openJsonViewerWindow,
            editInputRef,
            zebraStripes,
            rowHeight,
            cellDensityClass,
            nullLabel,
            frozenOffsets,
            frozenBoundaryColIndex,
            visibleColIndices,
            dateTimeColIndices,
        }),
        [
            booleanTypeMap,
            changeBooleanCell,
            tableName,
            joinEdit,
            generatedColumns,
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
            pkIndexMaps,
            parentViewportWidth,
            readonlyProp,
            updateSelection,
            maskedColIndices,
            revealedColIndices,
            revealedCells,
            toggleRevealCell,
            selectedColIndices,
            clearColSelection,
            cellRange,
            handleCellClick,
            setFocusedCell,
            setExpandedCell,
            setEditingCell,
            openCellInSidebar,
            handleRowClick,
            handleCellDoubleClick,
            handleContextMenu,
            handleEditCommit,
            commitEditWithValue,
            handleKeyDown,
            onForeignKeyShowPanel,
            onForeignKeyHidePanel,
            onForeignKeyNavigate,
            onPendingChange,
            onPendingInsertionChange,
            openJsonViewerWindow,
            editInputRef,
            zebraStripes,
            rowHeight,
            cellDensityClass,
            nullLabel,
            frozenOffsets,
            frozenBoundaryColIndex,
            visibleColIndices,
            dateTimeColIndices,
        ],
    );

    // Column header content (name, sort state, type tooltip, mask toggle),
    // shared by the normal header row and the transposed field labels. The
    // header renderers only change with tableColumns (they take no context), so
    // memoizing on it keeps the transposed field rows' React.memo effective.
    const headerLabels = useMemo(() => {
        // `table` is a stable instance; tableColumns is what its headers are built from.
        const headers = table.getHeaderGroups()[0]?.headers ?? [];
        return tableColumns.map((_, colIndex) => {
            const header = headers[colIndex];
            if (!header) return null;
            const lockReason = columnLocks?.get(columns[colIndex]);
            return (
                <div className="flex items-center gap-1">
                    {flexRender(header.column.columnDef.header, header.getContext())}
                    {lockReason && (
                        <span
                            role="img"
                            title={lockReason}
                            aria-label={lockReason}
                            className="shrink-0 text-muted"
                        >
                            <Lock size={12} />
                        </span>
                    )}
                    {maskedColIndices.has(colIndex) && (
                        <button
                            type="button"
                            onClick={(e) => {
                                e.stopPropagation();
                                toggleRevealColumn(colIndex);
                            }}
                            onMouseDown={(e) => e.stopPropagation()}
                            title={
                                revealedColIndices.has(colIndex)
                                    ? t('dataGrid.maskColumn')
                                    : t('dataGrid.revealColumn')
                            }
                            className="shrink-0 text-muted hover:text-primary transition-colors"
                        >
                            {revealedColIndices.has(colIndex) ? (
                                <EyeOff size={13} />
                            ) : (
                                <Eye size={13} />
                            )}
                        </button>
                    )}
                </div>
            );
        });
    }, [
        table,
        tableColumns,
        columns,
        columnLocks,
        maskedColIndices,
        revealedColIndices,
        toggleRevealColumn,
        t,
    ]);

    // Transposed layout (#561): per-record state for the record columns in the
    // horizontal virtual window, shared by every field row. getVirtualItems()
    // returns the same array while the window is unchanged, so scrolling inside
    // it doesn't re-render the field rows.
    const recordVirtualItems = transposed ? recordVirtualizer.getVirtualItems() : NO_VIRTUAL_ITEMS;
    const transposedRecords: TransposedRecord[] = useMemo(
        () =>
            recordVirtualItems.map((item) => {
                const rowIndex = item.index;
                const rowOriginal = tableRows[rowIndex].original as unknown[];
                const isInsertion = mergedRows[rowIndex]?.type === 'insertion';
                const pkVal =
                    pkIndexMaps.length > 0 && pkColumns
                        ? serializePkKey(buildPkMap(pkColumns, rowOriginal, pkIndexMaps))
                        : null;
                return {
                    rowIndex,
                    rowOriginal,
                    isSelected: selectedRowIndices.has(rowIndex),
                    isInsertion,
                    isPendingDelete:
                        !isInsertion && pkVal ? pendingDeletions?.[pkVal] !== undefined : false,
                    pkVal,
                    format: rowFormats.get(rowIndex) ?? null,
                };
            }),
        [
            rowFormats,
            recordVirtualItems,
            tableRows,
            mergedRows,
            selectedRowIndices,
            pkIndexMaps,
            pkColumns,
            pendingDeletions,
        ],
    );

    // Right-click on a column header, or on a field label when transposed.
    const openHeaderContextMenu = useCallback(
        (e: React.MouseEvent, colIndex: number) => {
            e.preventDefault();
            // macOS turns Ctrl+click into a contextmenu event — the user almost
            // certainly meant "toggle this column".
            if (e.ctrlKey) {
                handleColumnHeaderSelectRef.current(colIndex, e);
                return;
            }
            setHeaderContextMenu({
                x: e.clientX,
                y: e.clientY,
                colName: tableColumns[colIndex]?.id ?? columns[colIndex],
                colIndex,
            });
        },
        [tableColumns, columns],
    );

    // Show "no data" if there are no columns (even with pending insertions, we can't render without column info)
    // OR if there are columns but no data and no pending insertions
    if (columns.length === 0) {
        return (
            <div className="h-full flex items-center justify-center text-muted">
                {t('dataGrid.noData')}
            </div>
        );
    }

    const virtualItems = rowVirtualizer.getVirtualItems();
    const virtualPaddingTop = virtualItems.length > 0 ? virtualItems[0].start : 0;
    const virtualPaddingBottom =
        virtualItems.length > 0
            ? rowVirtualizer.getTotalSize() - virtualItems[virtualItems.length - 1].end
            : 0;
    const totalColumnCount = visibleColIndices.length + 1;

    // Header menu entries for hiding columns (#1299), offered when the host
    // keeps the hidden set. A column that is part of a column selection hides
    // the whole selection.
    const columnVisibilityItems = (target: {
        x: number;
        y: number;
        colIndex: number;
    }): ContextMenuItem[] => {
        if (!onHiddenColumnsChange) return [];
        const targets =
            selectedColIndices.has(target.colIndex) && selectedColIndices.size > 1
                ? [...selectedColIndices]
                : [target.colIndex];
        return [
            {
                label:
                    targets.length > 1
                        ? t('dataGrid.columnVisibility.hideColumns', {count: targets.length})
                        : t('dataGrid.columnVisibility.hideColumn'),
                icon: EyeOff,
                // The last visible column stays.
                disabled: !canHideColumns(columns.length, hiddenColIndices, targets),
                action: () => {
                    onHiddenColumnsChange(hideColumns(columns.length, hiddenColIndices, targets));
                    setHeaderContextMenu(null);
                    // The header that held focus is gone: keep the keyboard in the grid.
                    parentRef.current?.focus({preventScroll: true});
                },
            },
            ...(hiddenColIndices.size > 0
                ? [
                      {
                          label: t('dataGrid.columnVisibility.showAllColumns', {
                              count: hiddenColIndices.size,
                          }),
                          icon: Eye,
                          action: () => {
                              onHiddenColumnsChange(NO_HIDDEN_COLUMNS);
                              setHeaderContextMenu(null);
                          },
                      },
                  ]
                : []),
            {
                label: t('dataGrid.columnVisibility.chooseColumns'),
                icon: Columns3,
                action: () => {
                    setColumnPicker(target);
                    setHeaderContextMenu(null);
                },
            },
        ];
    };
    // Moving a column along the screen (#1709): left and right, or up and down
    // for the fields of the transposed layout.
    const columnOrderItems = (target: {colIndex: number}): ContextMenuItem[] => {
        if (!onMoveColumn) return [];
        const position = visibleColIndices.indexOf(target.colIndex);
        const move = (delta: -1 | 1) => () => {
            onMoveColumn(target.colIndex, delta);
            setHeaderContextMenu(null);
        };
        return [
            {
                label: t(
                    transposed ? 'dataGrid.columnOrder.moveUp' : 'dataGrid.columnOrder.moveLeft',
                ),
                icon: transposed ? ArrowUp : ArrowLeft,
                disabled: position <= 0,
                action: move(-1),
            },
            {
                label: t(
                    transposed ? 'dataGrid.columnOrder.moveDown' : 'dataGrid.columnOrder.moveRight',
                ),
                icon: transposed ? ArrowDown : ArrowRight,
                disabled: position < 0 || position >= visibleColIndices.length - 1,
                action: move(1),
            },
            ...(onResetColumnOrder
                ? [
                      {
                          label: t('dataGrid.columnOrder.reset'),
                          icon: RotateCcw,
                          action: () => {
                              onResetColumnOrder();
                              setHeaderContextMenu(null);
                          },
                      },
                  ]
                : []),
        ];
    };
    const columnDragClass = (colIndex: number) => {
        if (!columnDrag) return '';
        if (columnDrag.colIndex === colIndex) return 'opacity-50';
        return columnDrag.overColIndex === colIndex ? 'bg-accent-primary/30' : '';
    };
    // "Show as date/time" toggle (#693), offered when the host keeps the set,
    // for integer columns: by declared type, else by the loaded values. A
    // column already shown as date/time always offers it, to turn it off.
    const dateTimeItems = (colIndex: number, close: () => void): ContextMenuItem[] => {
        if (!onDateTimeColumnsChange) return [];
        const colName = columns[colIndex];
        if (colName === undefined) return [];
        const checked = dateTimeColIndices.has(colIndex);
        const colType = columnTypeMap?.get(colName);
        const isInteger = colType
            ? isIntegerColumnType(colType)
            : hasOnlyIntegerValues(data.map((row) => row[colIndex]));
        if (!checked && !isInteger) return [];
        return [
            {
                label: t('dataGrid.showAsDateTime'),
                icon: Clock,
                checked,
                action: () => {
                    onDateTimeColumnsChange(
                        toggleSetValue(dateTimeColumns, columnLabels[colIndex]),
                    );
                    close();
                },
            },
        ];
    };
    // Header cells of the visible columns (#1299): the header, its index in
    // `columns` and its rendered position among the data columns.
    const shownHeaders = (headerGroup: HeaderGroup<unknown[]>) =>
        visibleColIndices.map(
            (colIndex, position) => [headerGroup.headers[colIndex], colIndex, position] as const,
        );

    // Item offsets include the label column (the virtualizer's paddingStart),
    // which the table already lays out as its own column.
    const transposedPaddingLeft =
        recordVirtualItems.length > 0
            ? Math.max(0, recordVirtualItems[0].start - transposedFieldLabelWidth)
            : 0;
    const transposedPaddingRight =
        recordVirtualItems.length > 0
            ? recordVirtualizer.getTotalSize() -
              recordVirtualItems[recordVirtualItems.length - 1].end
            : 0;

    const rowActionIndex =
        focusedCell?.rowIndex ??
        (selectedRowIndices.size === 1 ? selectedRowIndices.values().next().value : undefined);
    const actionColIndex = focusedCell?.colIndex ?? visibleColIndices[0];
    const actionRow = rowActionIndex === undefined ? undefined : mergedRows[rowActionIndex];
    const cellAction =
        rowActionIndex !== undefined && actionRow && actionColIndex !== undefined
            ? {rowIndex: rowActionIndex, colIndex: actionColIndex, row: actionRow}
            : null;
    const canEditActionRow = cellAction && canEditRecord(cellAction.row);
    const canEditActionCell =
        canEditActionRow &&
        focusedCell &&
        canEditRecordField(columns[focusedCell.colIndex]) &&
        !isCellMasked(focusedCell.rowIndex, focusedCell.colIndex);
    const openTouchRecord = (rowIndex: number, focusField?: string, trigger?: HTMLElement) => {
        // Submit and Rollback operate on selected records by default. Keep this
        // record selected when returning from the form, and pause auto-refresh
        // while its draft is open.
        if (selectedRowIndices.size !== 1 || !selectedRowIndices.has(rowIndex)) {
            setFocusedCell(null);
            setCellRange(null);
            setSelectedColIndices(new Set());
            setLastSelectedRowIndex(rowIndex);
            updateSelection(new Set([rowIndex]));
        }
        openInSidebar(rowIndex, focusField, true, trigger);
    };
    const actionButtonClass =
        'min-h-10 px-2 py-1 rounded text-xs text-secondary hover:text-primary hover:bg-surface-secondary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus';

    const grid = (
        <div
            ref={gridActivityRef}
            className="group/grid h-full min-h-0 min-w-0 max-w-full flex-1 flex flex-col"
            data-compact={gridTouch.compact}
        >
            {gridTouch.compact && (cellAction || onHiddenColumnsChange) && (
                <div className="flex shrink-0 flex-wrap items-center gap-x-1 border-b border-default bg-elevated px-1">
                    {onHiddenColumnsChange && (
                        <button
                            type="button"
                            className={actionButtonClass}
                            onClick={(event) => {
                                const {left, bottom} = event.currentTarget.getBoundingClientRect();
                                setColumnPicker({
                                    x: left,
                                    y: bottom,
                                    colIndex: visibleColIndices[0],
                                });
                            }}
                        >
                            {t('dataGrid.columnVisibility.title')}
                        </button>
                    )}
                    {cellAction && (
                        <>
                            {canEditActionCell && focusedCell && (
                                <button
                                    type="button"
                                    className={actionButtonClass}
                                    onClick={(event) =>
                                        openTouchRecord(
                                            focusedCell.rowIndex,
                                            columns[focusedCell.colIndex],
                                            event.currentTarget,
                                        )
                                    }
                                >
                                    {t('dataGrid.touch.editCell')}
                                </button>
                            )}
                            {canEditActionRow && (
                                <button
                                    type="button"
                                    className={actionButtonClass}
                                    onClick={(event) =>
                                        openTouchRecord(
                                            cellAction.rowIndex,
                                            undefined,
                                            event.currentTarget,
                                        )
                                    }
                                >
                                    {t('rowEditor.title')}
                                </button>
                            )}
                            <button
                                type="button"
                                className={actionButtonClass}
                                onClick={() =>
                                    focusedCell
                                        ? void copyCellValue(
                                              focusedCell.rowIndex,
                                              focusedCell.colIndex,
                                          )
                                        : void copySelectedCells()
                                }
                            >
                                {t(focusedCell ? 'dataGrid.copyCell' : 'dataGrid.copyRow')}
                            </button>
                            <button
                                type="button"
                                className={actionButtonClass}
                                aria-expanded={!!contextMenu?.compact}
                                onMouseDown={(event) => event.stopPropagation()}
                                onClick={(event) =>
                                    setContextMenu(
                                        contextMenu
                                            ? null
                                            : {
                                                  x: 0,
                                                  y: 0,
                                                  compact: true,
                                                  trigger: event.currentTarget,
                                                  rowIndex: cellAction.rowIndex,
                                                  colIndex: cellAction.colIndex,
                                                  mergedRow: cellAction.row,
                                                  colName: columns[cellAction.colIndex],
                                              },
                                    )
                                }
                            >
                                {t('dataGrid.touch.actions')}
                            </button>
                        </>
                    )}
                </div>
            )}
            {jumpToColumnOpen && (
                <JumpToColumnModal
                    isOpen
                    columns={columnChoices}
                    onSelect={jumpToColumn}
                    onClose={closeJumpToColumn}
                />
            )}
            {valuePromptSelection && (
                <SetCellsValueModal
                    isOpen
                    cellCount={valuePromptSelection.rows.length * valuePromptSelection.cols.length}
                    onApply={(value) => {
                        applyBulkEdit({kind: 'setValue', value}, valuePromptSelection);
                        setValuePromptSelection(null);
                    }}
                    onClose={() => setValuePromptSelection(null)}
                />
            )}
            {formatEditorColumn !== null && tableName && (
                <ConditionalFormattingModal
                    isOpen
                    onClose={() => setFormatEditorColumn(null)}
                    tableName={tableName}
                    columns={columns}
                    columnTypes={columnTypeMap}
                    initialColumn={formatEditorColumn}
                    rules={formatRules.rules}
                    onSave={formatRules.saveRules}
                />
            )}
            {isFindOpen && (
                <GridFindBar
                    inputRef={findInputRef}
                    query={gridFind.query}
                    mode={gridFind.mode}
                    invalidPattern={gridFind.invalidPattern}
                    matchCount={gridFind.matchCount}
                    currentIndex={gridFind.currentIndex}
                    hasUnloadedRows={hasRowsBeyondLoadedPage}
                    loadedRowCount={data.length}
                    totalRowCount={totalRows}
                    onQueryChange={gridFind.setQuery}
                    onModeOptionChange={gridFind.setModeOption}
                    onReplace={replaceFindMatches}
                    onNext={gridFind.goToNext}
                    onPrevious={gridFind.goToPrevious}
                    onClose={closeFind}
                />
            )}
            {isDuplicateKeysOpen && (
                <DuplicateKeysBar
                    key={duplicateKeysRun}
                    duplicateKeys={duplicateKeys}
                    columns={columns}
                    formatValue={formatDuplicateKeyValue}
                    loadedRowCount={data.length}
                    totalRowCount={totalRows}
                    onClose={closeDuplicateKeys}
                    onFind={() => openFindAt(focusedCell)}
                />
            )}
            {/* eslint-disable-next-line jsx-a11y/no-static-element-interactions -- focus host for the spreadsheet keyboard model (arrows, ranges, copy); a full ARIA grid needs per-cell roles and activedescendant */}
            <div
                ref={bindScrollport}
                // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- same focus host: must be reachable with Tab to use the keyboard model
                tabIndex={0}
                onKeyDown={handleGridKeyDown}
                onScroll={handleScroll}
                {...gridTouch.handlers}
                className="min-w-0 min-h-0 flex-1 overflow-auto overscroll-x-contain touch-manipulation border border-default rounded bg-elevated relative focus:outline-none focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
                style={
                    transposed
                        ? {
                              scrollPaddingLeft: transposedFieldLabelWidth,
                              // Keeps scrollIntoView from parking a cell under the
                              // sticky record headers or the frozen field prefix.
                              scrollPaddingTop: frozenLayout.scrollPadding || undefined,
                          }
                        : frozenOffsets.size > 0
                          ? {scrollPaddingLeft: frozenLayout.scrollPadding}
                          : undefined
                }
            >
                {transposed ? (
                    <table
                        className="text-left border-collapse"
                        style={{
                            tableLayout: 'fixed',
                            // The total size already includes the label column.
                            width: recordVirtualizer.getTotalSize(),
                        }}
                    >
                        <thead
                            className={`bg-base z-10 shadow-sm ${stickyColumnHeaders ? 'sticky top-0' : ''}`}
                        >
                            {/* Minimum height for the record header. */}
                            <tr style={{height: DATA_GRID_ROW_HEIGHT}}>
                                <th
                                    onClick={handleSelectAll}
                                    title={
                                        selectedRowIndices.size === mergedRows.length
                                            ? t('dataGrid.deselectAll')
                                            : t('dataGrid.selectAll')
                                    }
                                    style={{width: transposedFieldLabelWidth}}
                                    className="px-2 py-2 text-xs font-semibold text-muted border-b border-r border-default bg-base sticky left-0 z-20 text-center select-none cursor-pointer hover:bg-elevated"
                                >
                                    #
                                </th>
                                <th
                                    aria-hidden
                                    style={{
                                        width: transposedPaddingLeft,
                                        padding: 0,
                                        border: 'none',
                                    }}
                                />
                                {transposedRecords.map((record) => (
                                    <th
                                        key={record.rowIndex}
                                        scope="col"
                                        data-record-index={record.rowIndex}
                                        onClick={(e) => {
                                            setFocusedCell(null);
                                            onForeignKeyHidePanel?.();
                                            handleRowClick(record.rowIndex, e);
                                        }}
                                        onDoubleClick={() => {
                                            if (!readonlyProp) {
                                                openInSidebar(record.rowIndex);
                                            }
                                        }}
                                        style={{width: TRANSPOSED_RECORD_WIDTH}}
                                        title={record.format?.names.join(', ')}
                                        className={`px-2 py-2 text-xs text-center border-b border-r border-default cursor-pointer select-none ${
                                            record.isInsertion
                                                ? record.isSelected
                                                    ? 'bg-accent-primary/20 text-accent font-bold'
                                                    : 'bg-semantic-new/15 text-semantic-new font-bold'
                                                : record.isPendingDelete
                                                  ? 'bg-semantic-deleted/25 text-semantic-deleted line-through'
                                                  : record.isSelected
                                                    ? 'bg-accent-primary/20 text-accent font-bold'
                                                    : 'bg-base text-muted hover:bg-surface-secondary'
                                        }`}
                                    >
                                        {record.isInsertion ? 'NEW' : record.rowIndex + 1}
                                        {record.format && (
                                            <span className="sr-only">
                                                {t('dataGrid.conditionalFormatting.matchedRules', {
                                                    names: record.format.names.join(', '),
                                                })}
                                            </span>
                                        )}
                                    </th>
                                ))}
                                <th
                                    aria-hidden
                                    style={{
                                        width: transposedPaddingRight,
                                        padding: 0,
                                        border: 'none',
                                    }}
                                />
                            </tr>
                        </thead>
                        <tbody>
                            {visibleColIndices.map((colIndex, position) => {
                                const colName = columns[colIndex];
                                const isFieldEditing = editingCell?.colIndex === colIndex;
                                const isFieldExpanded = expandedCell?.colIndex === colIndex;
                                return (
                                    <React.Fragment key={`${colIndex}:${colName}`}>
                                        <MemoTransposedRow
                                            ctx={rowCtx}
                                            colIndex={colIndex}
                                            label={headerLabels[colIndex]}
                                            isFieldSelected={selectedColIndices.has(colIndex)}
                                            onLabelContextMenu={openHeaderContextMenu}
                                            fieldLabelWidth={transposedFieldLabelWidth}
                                            labelDrag={
                                                onMoveColumnTo ? transposedLabelDrag : undefined
                                            }
                                            labelDragClass={columnDragClass(colIndex)}
                                            records={transposedRecords}
                                            paddingLeft={transposedPaddingLeft}
                                            paddingRight={transposedPaddingRight}
                                            editingRowIndex={
                                                isFieldEditing ? editingCell!.rowIndex : null
                                            }
                                            editingValue={
                                                isFieldEditing ? editingCell!.value : undefined
                                            }
                                            bulkSelection={
                                                isFieldEditing
                                                    ? editingCell!.bulkSelection
                                                    : undefined
                                            }
                                            focusedRowIndex={
                                                focusedCell?.colIndex === colIndex
                                                    ? focusedCell.rowIndex
                                                    : null
                                            }
                                            expandedRowIndex={
                                                isFieldExpanded ? expandedCell!.rowIndex : null
                                            }
                                            expandedKind={
                                                isFieldExpanded ? expandedCell!.kind : null
                                            }
                                            frozenTop={frozenOffsets.get(colIndex) ?? null}
                                            isFrozenBoundary={colIndex === frozenBoundaryColIndex}
                                            // Striped by screen position, so hidden
                                            // fields don't break the alternation.
                                            isZebra={isZebraStripedRow(position, zebraStripes)}
                                            findMatchesByRow={gridHighlight.matchesByRow}
                                            currentFindRowIndex={
                                                gridHighlight.currentMatch?.colIndex === colIndex
                                                    ? gridHighlight.currentMatch.rowIndex
                                                    : null
                                            }
                                        />
                                        {isFieldExpanded && (
                                            <DataGridExpansionRow
                                                ctx={rowCtx}
                                                rowIndex={expandedCell!.rowIndex}
                                                expandedCell={expandedCell!}
                                                colSpan={transposedRecords.length + 3}
                                            />
                                        )}
                                    </React.Fragment>
                                );
                            })}
                        </tbody>
                    </table>
                ) : (
                    <table
                        ref={tableRef}
                        className="w-full text-left border-collapse"
                        style={
                            displayColumnWidths
                                ? {tableLayout: 'fixed', width: resizedTableWidth}
                                : undefined
                        }
                    >
                        {displayColumnWidths && (
                            <colgroup>
                                {displayColumnWidths.map((width, index) => (
                                    <col key={index} style={{width}} />
                                ))}
                            </colgroup>
                        )}
                        <thead
                            className={`bg-base z-10 shadow-sm ${stickyColumnHeaders ? 'sticky top-0' : ''}`}
                        >
                            {table.getHeaderGroups().map((headerGroup) => (
                                <tr key={headerGroup.id} ref={theadRowRef}>
                                    <th
                                        onClick={handleSelectAll}
                                        title={
                                            selectedRowIndices.size === mergedRows.length
                                                ? t('dataGrid.deselectAll')
                                                : t('dataGrid.selectAll')
                                        }
                                        className="px-2 py-2 text-xs font-semibold text-muted border-b border-r border-default bg-base sticky left-0 z-20 text-center select-none w-[50px] min-w-[50px] cursor-pointer hover:bg-elevated"
                                    >
                                        #
                                    </th>
                                    {shownHeaders(headerGroup).map(
                                        ([header, headerColIndex, pos]) => (
                                            <th
                                                key={header.id}
                                                data-col-index={headerColIndex}
                                                style={
                                                    frozenOffsets.has(headerColIndex)
                                                        ? {left: frozenOffsets.get(headerColIndex)}
                                                        : undefined
                                                }
                                                className={`${
                                                    frozenOffsets.has(headerColIndex)
                                                        ? FROZEN_HEADER_CELL_CLASS
                                                        : 'relative'
                                                } ${headerColIndex === frozenBoundaryColIndex ? FROZEN_COLUMN_BOUNDARY_CLASS : ''} px-4 py-2 text-xs font-semibold tracking-wider border-b border-r border-default last:border-r-0 whitespace-nowrap ${
                                                    selectedColIndices.has(headerColIndex)
                                                        ? 'text-primary bg-accent-primary/20'
                                                        : 'text-secondary'
                                                } ${columnDragClass(headerColIndex)}`}
                                                onContextMenu={(e) =>
                                                    openHeaderContextMenu(e, headerColIndex)
                                                }
                                                {...columnDragProps(headerColIndex)}
                                            >
                                                {headerLabels[headerColIndex]}
                                                {displayColumnWidths && (
                                                    <ColumnResizeHandle
                                                        // Widths include the row-number column first.
                                                        index={pos + 1}
                                                        width={Math.round(
                                                            displayColumnWidths[pos + 1],
                                                        )}
                                                        minWidth={DATA_GRID_MIN_COLUMN_WIDTH}
                                                        maxWidth={DATA_GRID_MAX_COLUMN_WIDTH}
                                                        label={t('dataGrid.resizeColumn', {
                                                            col:
                                                                columns[headerColIndex] ||
                                                                headerColIndex + 1,
                                                        })}
                                                        onMouseDown={startResize}
                                                        onKeyDown={onResizeKeyDown}
                                                        onDoubleClick={fitColumnToContent}
                                                    />
                                                )}
                                            </th>
                                        ),
                                    )}
                                </tr>
                            ))}
                        </thead>
                        <tbody>
                            {virtualPaddingTop > 0 && (
                                <tr>
                                    <td
                                        colSpan={totalColumnCount}
                                        style={{
                                            height: virtualPaddingTop,
                                            padding: 0,
                                            border: 'none',
                                        }}
                                    />
                                </tr>
                            )}
                            {virtualItems.map((virtualRow) => {
                                const rowIndex = virtualRow.index;
                                const row = tableRows[rowIndex];
                                const rowOriginal = row.original as unknown[];
                                const isSelected = selectedRowIndices.has(rowIndex);
                                const mergedRow = mergedRows[rowIndex];
                                const isInsertion = mergedRow?.type === 'insertion';
                                const pkVal =
                                    pkIndexMaps.length > 0 && pkColumns
                                        ? serializePkKey(
                                              buildPkMap(
                                                  pkColumns,
                                                  rowOriginal as unknown[],
                                                  pkIndexMaps,
                                              ),
                                          )
                                        : null;
                                const isPendingDelete =
                                    !isInsertion && pkVal
                                        ? pendingDeletions?.[pkVal] !== undefined
                                        : false;
                                const isRowEditing = editingCell?.rowIndex === rowIndex;
                                const isRowFocused = focusedCell?.rowIndex === rowIndex;
                                const isRowExpanded = expandedCell?.rowIndex === rowIndex;
                                return (
                                    <MemoRow
                                        key={row.id}
                                        ctx={rowCtx}
                                        rowIndex={rowIndex}
                                        rowOriginal={rowOriginal}
                                        isSelected={isSelected}
                                        isInsertion={isInsertion}
                                        isPendingDelete={isPendingDelete}
                                        pkVal={pkVal}
                                        editingColIndex={
                                            isRowEditing ? editingCell!.colIndex : null
                                        }
                                        editingValue={isRowEditing ? editingCell!.value : undefined}
                                        bulkSelection={
                                            isRowEditing ? editingCell!.bulkSelection : undefined
                                        }
                                        focusedColIndex={
                                            isRowFocused ? focusedCell!.colIndex : null
                                        }
                                        expandedColIndex={
                                            isRowExpanded ? expandedCell!.colIndex : null
                                        }
                                        expandedKind={isRowExpanded ? expandedCell!.kind : null}
                                        findMatchColIndices={
                                            gridHighlight.matchesByRow.get(rowIndex) ?? null
                                        }
                                        format={rowFormats.get(rowIndex) ?? null}
                                        currentFindColIndex={
                                            gridHighlight.currentMatch?.rowIndex === rowIndex
                                                ? gridHighlight.currentMatch.colIndex
                                                : null
                                        }
                                    />
                                );
                            })}
                            {virtualPaddingBottom > 0 && (
                                <tr>
                                    <td
                                        colSpan={totalColumnCount}
                                        style={{
                                            height: virtualPaddingBottom,
                                            padding: 0,
                                            border: 'none',
                                        }}
                                    />
                                </tr>
                            )}
                        </tbody>
                    </table>
                )}

                {contextMenu &&
                    (() => {
                        // Check if this row has any pending changes, deletions, or is an insertion
                        const isInsertion = contextMenu.mergedRow?.type === 'insertion';
                        const pkVal =
                            pkIndexMaps.length > 0 && pkColumns
                                ? serializePkKey(
                                      buildPkMap(pkColumns, contextMenu.row, pkIndexMaps),
                                  )
                                : null;
                        const hasPendingChanges =
                            !isInsertion && pkVal && pendingChanges?.[pkVal] !== undefined;
                        const hasPendingDeletion =
                            !isInsertion && pkVal && pendingDeletions?.[pkVal] !== undefined;

                        // Enable revert if there's any pending change, deletion, or insertion
                        const canRevert = isInsertion || hasPendingChanges || hasPendingDeletion;

                        const deleteRowCount = selectedRowIndices.has(contextMenu.rowIndex)
                            ? selectedRowIndices.size
                            : 1;

                        // Determine which cell value options to show based on column properties
                        const {colName} = contextMenu;
                        const isAutoIncrement = autoIncrementColumns?.includes(colName);
                        const isNullable = nullableColumns?.includes(colName);
                        const hasDefault = defaultValueColumns?.includes(colName);
                        const colDataType = columnTypeMap?.get(colName) ?? '';
                        const contextCellValue = contextMenu.row[contextMenu.colIndex];
                        const isReadonlyGrid = Boolean(readonlyProp) || !canEditRows;
                        // A locked cell of a join result takes no value; the row
                        // actions below still apply to the row.
                        const isLockedCell =
                            joinEdit?.isCellLocked(contextMenu.rowIndex, colName) ?? false;

                        // Match the editable cell path when exposing mutations to touch.
                        const canMutateCell =
                            !isReadonlyGrid &&
                            canEditRecordField(colName) &&
                            (!contextMenu.compact ||
                                (contextMenu.mergedRow && canEditRecord(contextMenu.mergedRow)));
                        const menuItems: ContextMenuItem[] = [];

                        if (canMutateCell && !isLockedCell) {
                            // Cell value manipulation options (shown first for cell context)
                            // SET GENERATED only for insertion rows, not for existing rows
                            if (isAutoIncrement && isInsertion) {
                                menuItems.push({
                                    label: t('dataGrid.setGenerate'),
                                    icon: Sparkles,
                                    action: setCellGenerate,
                                });
                            }
                            if (isNullable) {
                                menuItems.push({
                                    label: t('dataGrid.setNull'),
                                    icon: Ban,
                                    action: setCellNull,
                                });
                            }
                            if (hasDefault) {
                                menuItems.push({
                                    label: t('dataGrid.setDefault'),
                                    icon: FileDigit,
                                    action: setCellDefault,
                                });
                            }
                            // Empty string ("") is only a valid value for textual columns.
                            // Strongly-typed columns (uuid, numeric, temporal, …) reject it,
                            // so offer "Set Empty" only where an empty string is assignable.
                            if (supportsEmptyString(colDataType)) {
                                menuItems.push({
                                    label: t('dataGrid.setEmpty'),
                                    icon: Eraser,
                                    action: setCellEmpty,
                                });
                            }
                            if (getDateInputMode(colDataType) !== null) {
                                menuItems.push({
                                    label: t('dataGrid.setServerNow'),
                                    icon: Clock,
                                    action: setCellServerNow,
                                });
                            }
                            if (isUuidColumnType(colDataType)) {
                                menuItems.push({
                                    label: t('dataGrid.setRandomUuid'),
                                    icon: Hash,
                                    action: setCellRandomUuid,
                                });
                            }
                        }

                        if (isJsonCellTarget(colDataType, contextCellValue)) {
                            menuItems.push({
                                label: t('contextMenu.openJsonEditor'),
                                icon: Braces,
                                action: openJsonEditor,
                            });
                        }

                        // Offered on every cell: a value without a known format opens as plain text.
                        menuItems.push({
                            label: t('contextMenu.viewValue'),
                            icon: FileText,
                            checked: isValuePanelOpen,
                            action: () => {
                                const {rowIndex, colIndex} = contextMenu;
                                setContextMenu(null);
                                setIsValuePanelOpen(!isValuePanelOpen);
                                if (isValuePanelOpen) return;
                                // The arrow keys then move on from this cell.
                                setCellRange(null);
                                setFocusedCell({rowIndex, colIndex});
                            },
                        });

                        // "Open link": only for a plain http(s) URL or mailto address, so
                        // other schemes (file:, javascript:, ...) never reach the opener.
                        // A masked cell shows dots, so it never offers its real value.
                        if (
                            isLinkString(contextCellValue) &&
                            !isCellMasked(contextMenu.rowIndex, contextMenu.colIndex)
                        ) {
                            const link = contextCellValue.trim();
                            menuItems.push({
                                label: t('contextMenu.openLink'),
                                icon: ExternalLink,
                                action: () => {
                                    setContextMenu(null);
                                    platform.openExternalUrl(link).catch((e: unknown) => {
                                        console.error('Failed to open link:', e);
                                        showToast(
                                            t('contextMenu.openLinkFailed', {error: String(e)}),
                                            {kind: 'error'},
                                        );
                                    });
                                },
                            });
                        }

                        // "Filter by this value": hidden for blobs/JSON (their wire
                        // formats don't survive a WHERE comparison) and for insertion
                        // rows, which have no stored value to filter on yet. Masking is
                        // display-only, so a masked cell only gets IS NULL / IS NOT NULL
                        // and its real value never reaches the WHERE input. The
                        // operators are grouped in a submenu so the menu stays short.
                        if (onFilterByValue && tableName && !isInsertion) {
                            const isContextCellMasked = isCellMasked(
                                contextMenu.rowIndex,
                                contextMenu.colIndex,
                            );
                            const storedCellValue = storedValue(contextMenu.row)[
                                contextMenu.colIndex
                            ];
                            const isBlobCell =
                                isBlobColumn(colDataType, columnLengthMap?.get(colName)) ||
                                isBlobWireFormat(contextCellValue);
                            if (!isBlobCell && !isJsonCellTarget(colDataType, contextCellValue)) {
                                menuItems.push({
                                    label: t('dataGrid.filterByValue'),
                                    icon: Filter,
                                    submenu: [
                                        {
                                            label: colName,
                                            header: true,
                                            mono: true,
                                            // A masked cell never shows its real value here.
                                            hint: isContextCellMasked
                                                ? undefined
                                                : formatCellValueFilterHint(contextCellValue),
                                        },
                                        ...getCellValueFilterOperators(contextCellValue, {
                                            masked: isContextCellMasked,
                                            columnType: colDataType,
                                            isText:
                                                !extendedJson ||
                                                typeof storedCellValue === 'string',
                                        }).map((op) => ({
                                            label: t(CELL_VALUE_FILTER_LABEL_KEYS[op]),
                                            badge: CELL_VALUE_FILTER_BADGES[op],
                                            action: () => {
                                                onFilterByValue(
                                                    colName,
                                                    op,
                                                    isContextCellMasked ? null : contextCellValue,
                                                    colDataType || undefined,
                                                    isContextCellMasked
                                                        ? undefined
                                                        : {
                                                              storedValue: storedCellValue,
                                                          },
                                                );
                                                setContextMenu(null);
                                            },
                                        })),
                                        {separator: true},
                                        // "Column = clipboard": the whole clipboard text is one
                                        // value. Read the clipboard when the item is clicked (not
                                        // when the menu opens) and trim before comparing; an
                                        // empty clipboard shows a short message instead of a
                                        // filter.
                                        {
                                            label: t('dataGrid.filterEqualsClipboard', {
                                                column: colName,
                                            }),
                                            icon: ClipboardType,
                                            action: async () => {
                                                setContextMenu(null);
                                                try {
                                                    const clipboardText = (
                                                        await platform.readClipboard()
                                                    ).trim();
                                                    if (!clipboardText) {
                                                        showToast(
                                                            t('dataGrid.filterClipboardEmpty'),
                                                            {
                                                                kind: 'error',
                                                            },
                                                        );
                                                        return;
                                                    }
                                                    // A non-numeric clipboard value on a numeric
                                                    // column (e.g. a spreadsheet header) would be
                                                    // silently cast to 0 by MySQL or rejected
                                                    // outright by PostgreSQL.
                                                    if (
                                                        isNumericColumnType(colDataType) &&
                                                        !isNumericClipboardValue(clipboardText)
                                                    ) {
                                                        showToast(
                                                            t('dataGrid.filterClipboardNoNumeric'),
                                                            {
                                                                kind: 'error',
                                                            },
                                                        );
                                                        return;
                                                    }
                                                    onFilterByValue(
                                                        colName,
                                                        '=',
                                                        clipboardText,
                                                        colDataType || undefined,
                                                    );
                                                } catch (e) {
                                                    console.error('Failed to read clipboard:', e);
                                                    showToast(
                                                        t('dataGrid.filterClipboardReadFailed'),
                                                        {
                                                            kind: 'error',
                                                        },
                                                    );
                                                }
                                            },
                                        },
                                        // "Column IN (clipboard)": split clipboard text into
                                        // lines (blank lines and duplicates dropped, values
                                        // capped) and build an IN list typed for the column.
                                        {
                                            label: t('dataGrid.filterInClipboard', {
                                                column: colName,
                                            }),
                                            icon: ClipboardList,
                                            action: async () => {
                                                setContextMenu(null);
                                                try {
                                                    const clipboardText =
                                                        await platform.readClipboard();
                                                    const {values, truncated, nonNumericDropped} =
                                                        parseClipboardInList(clipboardText, {
                                                            columnType: colDataType || undefined,
                                                        });
                                                    if (values.length === 0) {
                                                        // Distinguish "nothing was pasted" from "the
                                                        // clipboard held text but none of it is
                                                        // numeric", otherwise the latter misleadingly
                                                        // says empty.
                                                        showToast(
                                                            t(
                                                                nonNumericDropped > 0
                                                                    ? 'dataGrid.filterClipboardNoNumeric'
                                                                    : 'dataGrid.filterClipboardEmpty',
                                                            ),
                                                            {kind: 'error'},
                                                        );
                                                        return;
                                                    }
                                                    if (nonNumericDropped > 0) {
                                                        showToast(
                                                            t(
                                                                'dataGrid.filterClipboardNonNumericDropped',
                                                                {
                                                                    count: nonNumericDropped,
                                                                },
                                                            ),
                                                            {kind: 'warning'},
                                                        );
                                                    }
                                                    if (truncated) {
                                                        showToast(
                                                            t('dataGrid.filterClipboardTruncated', {
                                                                max: MAX_CLIPBOARD_FILTER_VALUES,
                                                            }),
                                                            {kind: 'warning'},
                                                        );
                                                    }
                                                    onFilterByValue(
                                                        colName,
                                                        'IN',
                                                        values,
                                                        colDataType || undefined,
                                                    );
                                                } catch (e) {
                                                    console.error('Failed to read clipboard:', e);
                                                    showToast(
                                                        t('dataGrid.filterClipboardReadFailed'),
                                                        {
                                                            kind: 'error',
                                                        },
                                                    );
                                                }
                                            },
                                        },
                                    ],
                                });
                            }
                        }

                        // Separator before row actions
                        if (menuItems.length > 0) {
                            menuItems.push({separator: true});
                        }

                        const fkForContextPreview = getForeignKeyForPreview(
                            contextMenu.colName,
                            contextCellValue,
                            fksByColumn,
                            {isInsertion},
                        );
                        if (fkForContextPreview) {
                            if (onForeignKeyShowPanel) {
                                menuItems.push({
                                    label: t('dataGrid.previewReferenced'),
                                    icon: PanelBottomOpen,
                                    action: () => {
                                        setFocusedCell({
                                            rowIndex: contextMenu.rowIndex,
                                            colIndex: contextMenu.colIndex,
                                        });
                                        updateSelection(new Set());
                                        onForeignKeyShowPanel(
                                            fkForContextPreview,
                                            contextCellValue,
                                        );
                                        setContextMenu(null);
                                    },
                                });
                            }
                            if (onForeignKeyNavigate) {
                                menuItems.push({
                                    label: t('dataGrid.openReferenced', {
                                        table: fkForContextPreview.ref_table,
                                    }),
                                    icon: ExternalLink,
                                    action: () => {
                                        onForeignKeyNavigate(fkForContextPreview, contextCellValue);
                                        setContextMenu(null);
                                    },
                                });
                            }
                            if (onForeignKeyShowPanel || onForeignKeyNavigate) {
                                menuItems.push({separator: true});
                            }
                        }

                        menuItems.push({
                            label: t('dataGrid.copyCell'),
                            icon: Copy,
                            action: copyCellFromContext,
                        });

                        if (cellRange) {
                            menuItems.push({
                                label: t('dataGrid.copyRangeN', {
                                    rows: cellRange.maxRow - cellRange.minRow + 1,
                                    cols: visibleColumnsInRange(
                                        cellRange.minCol,
                                        cellRange.maxCol,
                                        hiddenColIndices,
                                    ).length,
                                }),
                                icon: Copy,
                                action: async () => {
                                    await copyCellRange();
                                    setContextMenu(null);
                                },
                            });
                        }

                        menuItems.push({
                            label: t('dataGrid.copySelectedN', {
                                count: selectedRowIndices.size > 0 ? selectedRowIndices.size : 1,
                            }),
                            icon: Copy,
                            action: copySelectedOrContextRow,
                        });

                        menuItems.push({
                            label: t('dataGrid.copyAsHtmlTable'),
                            icon: Table,
                            action: copySelectedOrContextRowAsHtml,
                        });

                        // Shown even when it can't run, with the reason, so the format is
                        // discoverable and it's clear why a safe WHERE can't be built.
                        // Hidden columns stay out of SET, a hidden key still builds the WHERE.
                        const updateTarget = projectVisibleColumns(
                            getContextRows() ?? [],
                            columns,
                            hiddenNonKeyColIndices,
                        );
                        const updateBlocker = sqlUpdateBlocker(
                            updateTarget.columns,
                            copyKeyColumns,
                            updateTarget.rows,
                        );
                        menuItems.push(
                            updateBlocker === null
                                ? {
                                      label: t('dataGrid.copyAsSqlUpdate'),
                                      icon: Braces,
                                      action: copySelectedOrContextRowAsSqlUpdate,
                                  }
                                : {
                                      label: t('dataGrid.copyAsSqlUpdateUnavailable', {
                                          reason: t(SQL_UPDATE_BLOCKER_REASONS[updateBlocker]),
                                      }),
                                      icon: Braces,
                                      disabled: true,
                                  },
                        );

                        // "Export selected rows…" (issue #1154): the same scope as
                        // the copy actions above, written to a file instead.
                        menuItems.push({
                            label: t('dataGrid.exportSelectedRows', {
                                count: selectedRowIndices.size > 0 ? selectedRowIndices.size : 1,
                            }),
                            icon: Download,
                            submenu: [
                                {
                                    label: t('dataGrid.exportSelectedRowsCsv'),
                                    icon: FileText,
                                    action: () => {
                                        void exportContextRows('csv');
                                    },
                                },
                                {
                                    label: t('dataGrid.exportSelectedRowsJson'),
                                    icon: Braces,
                                    action: () => {
                                        void exportContextRows('json');
                                    },
                                },
                                {
                                    label: t('dataGrid.exportSelectedRowsMarkdown'),
                                    icon: FileText,
                                    action: () => {
                                        void exportContextRows('markdown');
                                    },
                                },
                                {
                                    label: t('dataGrid.exportSelectedRowsSqlInsert'),
                                    icon: Braces,
                                    action: () => {
                                        void exportContextRows('sql-insert');
                                    },
                                },
                            ],
                        });

                        // Direct one-click path to copy the entire result set when the
                        // page is only part of it — kept next to "Copy Selected" so the
                        // two copy scopes read as a pair (count explicit when known).
                        if (hasUnloadedRows) {
                            menuItems.push({
                                label:
                                    totalRows != null
                                        ? t('dataGrid.copyAllRows', {count: totalRows})
                                        : t('dataGrid.copyAll'),
                                icon: Copy,
                                action: () => {
                                    onCopyAllRows?.();
                                    setContextMenu(null);
                                },
                            });
                        }

                        menuItems.push({
                            label: t('dataGrid.copyColumnValues'),
                            icon: Copy,
                            action: async () => {
                                await copyColumnValues(contextMenu.colIndex);
                                setContextMenu(null);
                            },
                        });

                        menuItems.push({
                            label: t('dataGrid.copyColumnValuesIn'),
                            icon: Copy,
                            action: async () => {
                                await copyColumnValuesAsInClause(contextMenu.colIndex);
                                setContextMenu(null);
                            },
                        });

                        menuItems.push(
                            duplicateKeysItem(contextMenu.colIndex, () => setContextMenu(null)),
                        );

                        if (!isReadonlyGrid) {
                            menuItems.push({
                                label: t('dataGrid.pasteCells'),
                                icon: ClipboardPaste,
                                action: async () => {
                                    setContextMenu(null);
                                    await pasteFromClipboard({
                                        rowIndex: contextMenu.rowIndex,
                                        colIndex: contextMenu.colIndex,
                                    });
                                },
                            });
                        }

                        // "Edit selection": bulk edits over the range, selected columns
                        // or selected rows the right-clicked cell belongs to. Shown
                        // disabled, with the reason, where the grid cannot stage edits.
                        const resolvedEditSelection = resolveEditSelection(
                            {rowIndex: contextMenu.rowIndex, colIndex: contextMenu.colIndex},
                            {
                                cellRange,
                                selectedColIndices,
                                selectedRowIndices,
                                rowCount: mergedRows.length,
                                columnCount: columns.length,
                                excludedRowSelectionCols: new Set(
                                    columns.flatMap((col, idx) =>
                                        pkColumnSet.has(col.toLowerCase()) ? [idx] : [],
                                    ),
                                ),
                            },
                        );
                        // Bulk edits never write into hidden columns (#1299).
                        const editSelection: EditSelection = {
                            ...resolvedEditSelection,
                            cols: resolvedEditSelection.cols.filter(
                                (col) => !hiddenColIndices.has(col),
                            ),
                        };
                        const editSelectionBlocker = !canEditRows
                            ? 'dataGrid.editSelectionNoTable'
                            : readonlyProp
                              ? 'dataGrid.editSelectionReadOnly'
                              : // A selection that holds an existing row can only
                                // be staged when the grid can identify that row.
                                // A selection of pending insertions alone stays
                                // editable; a selection that mixes both is
                                // refused, because the existing rows would be
                                // skipped silently and the edit would report
                                // success for a part of the selection only.
                                !canStageRows(editSelection.rows, stagingCapability)
                                ? 'dataGrid.editSelectionNoKey'
                                : null;
                        if (editSelectionBlocker) {
                            menuItems.push({
                                label: t('dataGrid.editSelectionUnavailable', {
                                    reason: t(editSelectionBlocker),
                                }),
                                icon: PencilLine,
                                disabled: true,
                            });
                        } else {
                            const runBulkEdit =
                                (edit: BulkEdit, selection: EditSelection = editSelection) =>
                                () => {
                                    applyBulkEdit(edit, selection);
                                    setContextMenu(null);
                                };
                            const nullableCols = editSelection.cols.filter((colIndex) =>
                                nullableColumns?.includes(columns[colIndex]),
                            );
                            menuItems.push({
                                label: t('dataGrid.editSelection'),
                                icon: PencilLine,
                                submenu: [
                                    {
                                        label: t('dataGrid.editSelectionCells', {
                                            count:
                                                editSelection.rows.length *
                                                editSelection.cols.length,
                                        }),
                                        header: true,
                                    },
                                    {
                                        label: t('dataGrid.fillDown'),
                                        icon: ArrowDownToLine,
                                        disabled: editSelection.rows.length < 2,
                                        action: runBulkEdit({kind: 'fillDown'}),
                                    },
                                    {
                                        label: t('dataGrid.setToValue'),
                                        icon: TextCursorInput,
                                        action: () => {
                                            setValuePromptSelection(editSelection);
                                            setContextMenu(null);
                                        },
                                    },
                                    ...(nullableCols.length > 0
                                        ? [
                                              {
                                                  label: t('dataGrid.setNull'),
                                                  icon: Ban,
                                                  action: runBulkEdit(
                                                      {kind: 'setValue', value: null},
                                                      {
                                                          rows: editSelection.rows,
                                                          cols: nullableCols,
                                                      },
                                                  ),
                                              },
                                          ]
                                        : []),
                                    {separator: true},
                                    {
                                        label: t('dataGrid.trimWhitespace'),
                                        icon: Scissors,
                                        action: runBulkEdit({kind: 'trim'}),
                                    },
                                    {
                                        label: t('dataGrid.upperCase'),
                                        icon: CaseUpper,
                                        action: runBulkEdit({
                                            kind: 'changeCase',
                                            mode: 'upper',
                                        }),
                                    },
                                    {
                                        label: t('dataGrid.lowerCase'),
                                        icon: CaseLower,
                                        action: runBulkEdit({
                                            kind: 'changeCase',
                                            mode: 'lower',
                                        }),
                                    },
                                    {
                                        label: t('dataGrid.titleCase'),
                                        icon: CaseSensitive,
                                        action: runBulkEdit({
                                            kind: 'changeCase',
                                            mode: 'title',
                                        }),
                                    },
                                ],
                            });
                        }

                        menuItems.push({separator: true});

                        // Touch has no header menu, so the actions sheet offers the toggle.
                        if (contextMenu.compact) {
                            menuItems.push(
                                ...dateTimeItems(contextMenu.colIndex, () => setContextMenu(null)),
                            );
                        }

                        menuItems.push({
                            label:
                                selectedRowIndices.size === mergedRows.length
                                    ? t('dataGrid.deselectAll')
                                    : t('dataGrid.selectAllN', {count: mergedRows.length}),
                            icon: ListChecks,
                            action: () => {
                                handleSelectAll();
                                setContextMenu(null);
                            },
                        });

                        if (!isReadonlyGrid) {
                            // A join result is edited cell by cell: rows can't be
                            // inserted, duplicated or deleted in several tables at once.
                            if (!joinEdit) {
                                menuItems.push(
                                    {
                                        label: t('contextMenu.openSidebar'),
                                        icon: Edit,
                                        action: contextMenu.compact
                                            ? () =>
                                                  openTouchRecord(
                                                      contextMenu.rowIndex,
                                                      undefined,
                                                      contextMenu.trigger,
                                                  )
                                            : openSidebarEditor,
                                    },
                                    {
                                        label: t('dataGrid.duplicateRow'),
                                        icon: CopyPlus,
                                        action: duplicateSelectedRow,
                                    },
                                    {
                                        label:
                                            deleteRowCount > 1
                                                ? t('dataGrid.deleteRows', {count: deleteRowCount})
                                                : t('dataGrid.deleteRow'),
                                        icon: Trash2,
                                        danger: true,
                                        action: deleteSelectedRow,
                                    },
                                );
                            }
                            menuItems.push({
                                label: t('dataGrid.revertSelected'),
                                icon: Undo,
                                action: revertSelectedRow,
                                disabled: !canRevert,
                            });
                        }

                        const contextMenuRowData = buildRowDataWithPending(
                            contextMenu.row,
                            contextMenu.mergedRow.type === 'insertion',
                        );
                        // Recheck the committed target at dispatch, including nested actions.
                        const guardActions = (items: ContextMenuItem[]): ContextMenuItem[] =>
                            items.map(({action, submenu, ...item}) => ({
                                ...item,
                                action:
                                    action &&
                                    (() => {
                                        if (currentContextMenu.current === contextMenu) action();
                                    }),
                                submenu: submenu && guardActions(submenu),
                            }));

                        return (
                            <ContextMenu
                                x={contextMenu.x}
                                y={contextMenu.y}
                                compact={contextMenu.compact}
                                onClose={() => setContextMenu(null)}
                                onEscape={() => {
                                    const trigger = contextMenu.trigger;
                                    (trigger?.isConnected ? trigger : parentRef.current)?.focus({
                                        preventScroll: true,
                                    });
                                }}
                                items={guardActions(menuItems)}
                            >
                                <SlotAnchor
                                    name="data-grid.context-menu.items"
                                    context={{
                                        connectionId: connectionId ?? null,
                                        tableName: tableName ?? null,
                                        schema: activeSchema,
                                        database,
                                        driver: activeDriver,
                                        columnName: contextMenu.colName,
                                        rowIndex: contextMenu.rowIndex,
                                        rowData: contextMenuRowData,
                                    }}
                                    className="border-t border-default mt-1 pt-1"
                                />
                            </ContextMenu>
                        );
                    })()}

                {headerContextMenu && (
                    <ContextMenu
                        x={headerContextMenu.x}
                        y={headerContextMenu.y}
                        onClose={() => setHeaderContextMenu(null)}
                        items={[
                            {
                                label: selectedColIndices.has(headerContextMenu.colIndex)
                                    ? t('dataGrid.deselectColumn')
                                    : t('dataGrid.selectColumn'),
                                icon: ListChecks,
                                action: () => {
                                    const next = toggleSetValue(
                                        selectedColIndices,
                                        headerContextMenu.colIndex,
                                    );
                                    setSelectedColIndices(next);
                                    // Row, column and cell-range selection are mutually exclusive.
                                    if (next.size > 0) {
                                        updateSelection(new Set());
                                        setCellRange(null);
                                    }
                                    setHeaderContextMenu(null);
                                },
                            },
                            ...(selectedColIndices.size > 0
                                ? [
                                      {
                                          label: t('dataGrid.copySelectedColumns', {
                                              count: selectedColIndices.size,
                                          }),
                                          icon: Copy,
                                          action: async () => {
                                              await copySelectedColumns();
                                              setHeaderContextMenu(null);
                                          },
                                      } as ContextMenuItem,
                                  ]
                                : []),
                            duplicateKeysItem(headerContextMenu.colIndex, () =>
                                setHeaderContextMenu(null),
                            ),
                            ...columnVisibilityItems(headerContextMenu),
                            ...columnOrderItems(headerContextMenu),
                            ...dateTimeItems(headerContextMenu.colIndex, () =>
                                setHeaderContextMenu(null),
                            ),
                            ...(formatRules.available
                                ? [
                                      {
                                          label: t('dataGrid.conditionalFormatting.menu'),
                                          icon: Paintbrush,
                                          action: () => {
                                              setFormatEditorColumn(
                                                  columns[headerContextMenu.colIndex] ?? '',
                                              );
                                              setHeaderContextMenu(null);
                                          },
                                      } as ContextMenuItem,
                                  ]
                                : []),
                            {
                                label: transposed
                                    ? t('dataGrid.freezeThroughRow')
                                    : t('dataGrid.freezeThroughColumn'),
                                icon: Pin,
                                action: () => {
                                    setFrozenThrough(headerContextMenu.colIndex);
                                    setHeaderContextMenu(null);
                                },
                            },
                            ...(frozenThrough !== null
                                ? [
                                      {
                                          label: transposed
                                              ? t('dataGrid.unfreezeRows')
                                              : t('dataGrid.unfreezeColumns'),
                                          icon: PinOff,
                                          action: () => {
                                              setFrozenThrough(null);
                                              setHeaderContextMenu(null);
                                          },
                                      },
                                  ]
                                : []),
                            ...(transposed
                                ? []
                                : [
                                      {
                                          label: t('dataGrid.resetColumnWidths'),
                                          icon: RotateCcw,
                                          action: () => {
                                              // Dropping the locked widths makes the grid fall back
                                              // to the automatic layout and measure it again.
                                              setLockedColumnWidths(null);
                                              onColumnWidthsReset?.();
                                              setHeaderContextMenu(null);
                                          },
                                      } as ContextMenuItem,
                                  ]),
                            ...(onResetLayout
                                ? [
                                      {
                                          label: t('dataGrid.resetLayout'),
                                          icon: RotateCcw,
                                          action: () => {
                                              setLockedColumnWidths(null);
                                              onResetLayout();
                                              setHeaderContextMenu(null);
                                          },
                                      } as ContextMenuItem,
                                  ]
                                : []),
                            {separator: true} as ContextMenuItem,
                            {
                                label: t('dataGrid.copyColumnName'),
                                icon: Copy,
                                action: copyHeaderName,
                            },
                            {
                                label: t('dataGrid.copyColumnNameQuoted'),
                                icon: Copy,
                                action: copyHeaderNameQuoted,
                            },
                            {
                                label: t('dataGrid.copyColumnNameTable'),
                                icon: Copy,
                                action: copyHeaderNameTable,
                            },
                            {
                                label: t('dataGrid.copyColumnNames'),
                                icon: Copy,
                                submenu: [
                                    {
                                        label: t('dataGrid.copyColumnNamesLines'),
                                        icon: Copy,
                                        action: copyColumnNamesAsLines,
                                    },
                                    {
                                        label: t('dataGrid.copyColumnNamesJson'),
                                        icon: Copy,
                                        action: copyColumnNamesAsJson,
                                    },
                                    {
                                        label: t('dataGrid.copyColumnNamesSqlList'),
                                        icon: Copy,
                                        action: copyColumnNamesAsSqlList,
                                    },
                                ],
                            },
                            {
                                label: t('dataGrid.copyColumnValues'),
                                icon: Copy,
                                action: async () => {
                                    await copyColumnValues(
                                        columns.indexOf(headerContextMenu.colName),
                                    );
                                    setHeaderContextMenu(null);
                                },
                            },
                            {
                                label: t('dataGrid.copyColumnValuesIn'),
                                icon: Copy,
                                action: async () => {
                                    await copyColumnValuesAsInClause(
                                        columns.indexOf(headerContextMenu.colName),
                                    );
                                    setHeaderContextMenu(null);
                                },
                            },
                            ...(onLoadColumnStats && tableName
                                ? [
                                      {separator: true} as ContextMenuItem,
                                      {
                                          label: t('dataGrid.columnStatistics'),
                                          icon: ChartColumn,
                                          action: openColumnStats,
                                      },
                                  ]
                                : []),
                        ]}
                    />
                )}

                {columnPicker && onHiddenColumnsChange && (
                    <ColumnVisibilityPopover
                        x={columnPicker.x}
                        y={columnPicker.y}
                        columns={columns}
                        hidden={hiddenColIndices}
                        onChange={onHiddenColumnsChange}
                        returnFocusTo={columnPickerReturnFocus}
                        onClose={closeColumnPicker}
                    />
                )}

                {columnStatsTarget && (
                    <ColumnStatsPopover
                        key={columnStatsTarget.colName}
                        x={columnStatsTarget.x}
                        y={columnStatsTarget.y}
                        column={columnStatsTarget.colName}
                        support={columnStatsTarget.support}
                        masked={columnStatsTarget.masked}
                        load={loadColumnStatsForTarget}
                        onFilterByValue={onFilterByValue ? filterByTopValue : undefined}
                        returnFocusTo={columnStatsReturnFocus}
                        onClose={closeColumnStats}
                    />
                )}

                {/* Row Editor Sidebar is now rendered in the RightSidebar layout component */}
            </div>
            {selectionSummary && (
                <div
                    className="shrink-0 min-h-8 border-t border-default bg-elevated px-2 py-1 flex items-center gap-1 overflow-x-auto text-xs text-secondary"
                    role="group"
                    aria-label={t('dataGrid.selectionSummary')}
                >
                    <button
                        type="button"
                        onClick={() =>
                            void copyToClipboard(
                                String(selectionSummary.count),
                                t('dataGrid.copied'),
                            )
                        }
                        aria-label={t('dataGrid.selectionCopy', {
                            label: t('dataGrid.selectionCount'),
                            value: String(selectionSummary.count),
                        })}
                        className="inline-flex items-center gap-1 shrink-0 rounded px-1.5 py-0.5 hover:bg-surface-secondary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                    >
                        <span>{t('dataGrid.selectionCount')}</span>
                        <span className="font-mono text-primary">{selectionSummary.count}</span>
                    </button>
                    <button
                        type="button"
                        onClick={() =>
                            void copyToClipboard(
                                String(selectionSummary.nullCount),
                                t('dataGrid.copied'),
                            )
                        }
                        aria-label={t('dataGrid.selectionCopy', {
                            label: t('dataGrid.selectionNullCount'),
                            value: String(selectionSummary.nullCount),
                        })}
                        className="inline-flex items-center gap-1 shrink-0 rounded px-1.5 py-0.5 hover:bg-surface-secondary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                    >
                        <span>{t('dataGrid.selectionNullCount')}</span>
                        <span className="font-mono text-primary">{selectionSummary.nullCount}</span>
                    </button>
                    {selectionSummary.sum !== null && (
                        <>
                            {[
                                ['selectionSum', selectionSummary.sum],
                                ['selectionAverage', selectionSummary.average],
                                ['selectionMinimum', selectionSummary.minimum],
                                ['selectionMaximum', selectionSummary.maximum],
                            ].map(([key, value]) =>
                                value ? (
                                    <button
                                        key={key}
                                        type="button"
                                        onClick={() =>
                                            void copyToClipboard(
                                                String(value),
                                                t('dataGrid.copied'),
                                            )
                                        }
                                        aria-label={t('dataGrid.selectionCopy', {
                                            label: t(`dataGrid.${key}`),
                                            value,
                                        })}
                                        className="inline-flex items-center gap-1 shrink-0 rounded px-1.5 py-0.5 hover:bg-surface-secondary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                                    >
                                        <span>{t(`dataGrid.${key}`)}</span>
                                        <span className="font-mono text-primary">{value}</span>
                                    </button>
                                ) : null,
                            )}
                        </>
                    )}
                </div>
            )}
        </div>
    );

    return (
        <div className="relative flex h-full min-h-0 min-w-0 max-w-full">
            {grid}
            {isValuePanelOpen && (
                <CellValuePanel
                    cell={viewedCell}
                    rowCount={mergedRows.length}
                    onStep={(delta) => {
                        if (!focusedCell) return;
                        setCellRange(null);
                        setFocusedCell({...focusedCell, rowIndex: focusedCell.rowIndex + delta});
                    }}
                    onFocusGrid={focusGrid}
                    onCopy={(text) => void copyToClipboard(text, t('dataGrid.copied'))}
                    onClose={() => {
                        setIsValuePanelOpen(false);
                        focusGrid();
                    }}
                />
            )}
        </div>
    );
});
