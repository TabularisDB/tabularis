import {isBlobColumn, isBlobWireFormat} from './blob';
import {booleanEditValue, parseBooleanValue} from './boolean';
import {
    isEnumType,
    isSetType,
    parseEnumValues,
    parseSetMembers,
    parseSetValues,
    serializeSetMembers,
} from './columnTypes';
import {isOriginalCellValue, USE_DEFAULT_SENTINEL} from './dataGrid';
import {isJsonColumn} from './json';
import {geometryColumnConstraint, parseWkt} from './wkt';

export type CaseMode = 'upper' | 'lower' | 'title';

/** One "Edit selection" action, applied to every cell of an {@link EditSelection}. */
export type BulkEdit =
    | {kind: 'fillDown'}
    | {kind: 'setValue'; value: unknown}
    | {kind: 'trim'}
    | {kind: 'changeCase'; mode: CaseMode};

/** The cells an edit applies to: every listed row crossed with every listed column, both ascending. */
export interface EditSelection {
    rows: number[];
    cols: number[];
}

export interface CellWrite {
    rowIndex: number;
    colIndex: number;
    value: unknown;
}

/**
 * The selection state a typed value is scoped by.
 */
export interface TypeEditSelectionState {
    cellRange: {
        minRow: number;
        maxRow: number;
        minCol: number;
        maxCol: number;
    } | null;
    selectedColIndices: ReadonlySet<number>;
    /** The selected rows. A typed value never fans out over them. */
    selectedRowIndices: ReadonlySet<number>;
    rowCount: number;
    columnCount: number;
}

/**
 * The selection state the grid keeps. A whole-row selection also edits the
 * row's columns, except the primary keys.
 */
export interface GridSelectionState extends TypeEditSelectionState {
    /** Columns a whole-row selection never edits (primary keys), as with a single-value paste. */
    excludedRowSelectionCols: ReadonlySet<number>;
}

/**
 * The cells a typed value applies to, and the cell its editor opens in.
 */
export interface TypeEditTarget {
    selection: EditSelection;
    anchor: {rowIndex: number; colIndex: number};
}

/**
 * What the typed edit may reach beyond the focused cell.
 */
export interface TypeEditOptions {
    /** Columns that are hidden and never take part in the edit. */
    hiddenCols?: ReadonlySet<number>;
    /**
     * The row the editor opens in when the selection names the anchor itself,
     * as a column header click does. It keeps the editor on a row the grid
     * shows.
     */
    fallbackRowIndex?: number;
}

/**
 * What the grid knows about the column a typed value goes into.
 */
export interface TypedColumnTarget {
    /** The column's declared type, when the grid knows it. */
    colType?: string;
    /**
     * The column's full declared type, when it says more than its base type
     * (`geometry(Point,4326)`). A geometry column takes only the type it
     * declares.
     */
    fullType?: string;
    /**
     * Whether the column's dialect is PostgreSQL's, where `point` and
     * `polygon` are native types and not geometries.
     */
    postgresDialect?: boolean;
    /** Whether the column holds booleans, from the grid's boolean type map. */
    isBoolean?: boolean;
}

/**
 * The value a typed text becomes in a column. A text that doesn't fit the
 * column's type is refused instead of being written.
 */
export type TypedValue = {ok: true; value: unknown} | {ok: false};

/**
 * The outcome of applying a typed value to a selection. A refused edit keeps
 * the editor open, so the value can be corrected.
 */
export type TypedEditResult =
    {ok: true; applied: number} | {ok: false; reason: 'type' | 'unsupported'};

const range = (from: number, to: number) => Array.from({length: to - from + 1}, (_, i) => from + i);

const ascending = (values: Iterable<number>) => [...values].sort((a, b) => a - b);

/** The shape of the cells a selection resolved to. */
export type EditSelectionKind = 'range' | 'columns' | 'rows' | 'cell';

interface ResolvedEditSelection {
    kind: EditSelectionKind;
    selection: EditSelection;
}

/** Whether a cell lies inside a cell range. */
const rangeHoldsCell = (
    cellRange: {minRow: number; maxRow: number; minCol: number; maxCol: number},
    cell: {rowIndex: number; colIndex: number},
): boolean =>
    cell.rowIndex >= cellRange.minRow &&
    cell.rowIndex <= cellRange.maxRow &&
    cell.colIndex >= cellRange.minCol &&
    cell.colIndex <= cellRange.maxCol;

/**
 * The selection a cell belongs to, and the shape it resolved to. The
 * containment is what keeps a stale selection from capturing an edit: the
 * cell range only counts when it holds the cell, the selected columns only
 * when they hold its column, the selected rows only when they hold its row.
 */
function resolveEditSelectionKind(
    cell: {rowIndex: number; colIndex: number},
    state: TypeEditSelectionState & {
        /** The columns a whole-row selection never edits, when the caller has them. */
        excludedRowSelectionCols?: ReadonlySet<number>;
    },
): ResolvedEditSelection {
    const {cellRange} = state;
    if (cellRange && rangeHoldsCell(cellRange, cell)) {
        return {
            kind: 'range',
            selection: {
                rows: range(cellRange.minRow, cellRange.maxRow),
                cols: range(cellRange.minCol, cellRange.maxCol),
            },
        };
    }
    if (state.selectedColIndices.has(cell.colIndex)) {
        return {
            kind: 'columns',
            selection: {
                rows: range(0, state.rowCount - 1),
                cols: ascending(state.selectedColIndices),
            },
        };
    }
    if (state.selectedRowIndices.has(cell.rowIndex)) {
        return {
            kind: 'rows',
            selection: {
                rows: ascending(state.selectedRowIndices),
                cols: range(0, state.columnCount - 1).filter(
                    (col) => !state.excludedRowSelectionCols?.has(col),
                ),
            },
        };
    }
    return {kind: 'cell', selection: {rows: [cell.rowIndex], cols: [cell.colIndex]}};
}

/**
 * The selection a right-click on `cell` edits: the cell range, the selected
 * columns or the selected rows when the clicked cell belongs to them,
 * otherwise the clicked cell alone.
 */
export function resolveEditSelection(
    cell: {rowIndex: number; colIndex: number},
    state: GridSelectionState,
): EditSelection {
    return resolveEditSelectionKind(cell, state).selection;
}

/**
 * What the grid can stage.
 */
export interface StagingCapability {
    /** Whether an existing row takes a write, which needs a usable row identity. */
    canStageExistingRows: boolean;
    /** Whether the row is a pending insertion, which takes a value without a key. */
    isInsertionRow: (rowIndex: number) => boolean;
}

/**
 * Whether every row of a selection takes the write.
 *
 * An existing row can only be staged when the grid can identify it: without a
 * usable key (raw query results, keyless tables) only pending insertions take
 * a value. A selection that mixes both is refused, because the existing rows
 * would be skipped silently and the edit would report success for a part of
 * the selection only.
 */
export function canStageRows(rows: number[], capability: StagingCapability): boolean {
    if (capability.canStageExistingRows) return true;
    return rows.every((rowIndex) => capability.isInsertionRow(rowIndex));
}

const isPlainText = (value: unknown): value is string =>
    typeof value === 'string' && value !== USE_DEFAULT_SENTINEL && !isBlobWireFormat(value);

const toTitleCase = (text: string) =>
    text
        .toLocaleLowerCase()
        .replace(
            /(^|\s)(\p{L})/gu,
            (_, space: string, letter: string) => space + letter.toLocaleUpperCase(),
        );

const CASE_TRANSFORMS: Record<CaseMode, (text: string) => string> = {
    upper: (text) => text.toLocaleUpperCase(),
    lower: (text) => text.toLocaleLowerCase(),
    title: toTitleCase,
};

const transformText = (
    edit: Extract<BulkEdit, {kind: 'trim' | 'changeCase'}>,
): ((text: string) => string) =>
    edit.kind === 'trim' ? (text) => text.trim() : CASE_TRANSFORMS[edit.mode];

/**
 * The cell writes an edit makes on a selection, column by column and top to
 * bottom. Cells the edit would leave as they are produce no write, so a
 * re-applied edit stages nothing. Trim and case changes only touch plain
 * text: numbers, booleans, NULL, JSON values, BLOB wire values and the
 * DEFAULT marker are left alone.
 */
export function planBulkEdit(
    edit: BulkEdit,
    selection: EditSelection,
    valueAt: (rowIndex: number, colIndex: number) => unknown,
): CellWrite[] {
    const writes: CellWrite[] = [];
    for (const colIndex of selection.cols) {
        const fillValue =
            edit.kind === 'fillDown' && selection.rows.length > 0
                ? valueAt(selection.rows[0], colIndex)
                : undefined;
        for (const rowIndex of selection.rows) {
            const current = valueAt(rowIndex, colIndex);
            let next: unknown;
            switch (edit.kind) {
                case 'fillDown':
                    next = fillValue;
                    break;
                case 'setValue':
                    next = edit.value;
                    break;
                case 'trim':
                case 'changeCase':
                    next = isPlainText(current) ? transformText(edit)(current) : current;
                    break;
            }
            if (!Object.is(next, current)) {
                writes.push({rowIndex, colIndex, value: next});
            }
        }
    }
    return writes;
}

/**
 * The cells a typed value applies to and the cell its editor opens in.
 *
 * The scope is an explicit cell range or a selected column, and only when it
 * holds the anchor: a selection somewhere else never captures the typing. A
 * selected row never fans out over the row's columns — the typed value stays
 * on the anchor cell. With nothing selected the typed value edits that cell
 * alone. Hidden columns never take part in the edit.
 */
export function resolveTypeEditTarget(
    cell: {rowIndex: number; colIndex: number} | null,
    state: TypeEditSelectionState,
    options: TypeEditOptions = {},
): TypeEditTarget | null {
    const {hiddenCols = new Set<number>(), fallbackRowIndex = 0} = options;
    const {cellRange, selectedColIndices} = state;

    // The anchor is the cell the editor opens in. A column header click clears
    // the focused cell but keeps the selection, so the selection names the
    // anchor itself in that case.
    const anchorCell =
        cell ??
        (selectedColIndices.size > 0
            ? {rowIndex: fallbackRowIndex, colIndex: ascending(selectedColIndices)[0]}
            : cellRange
              ? {rowIndex: cellRange.minRow, colIndex: cellRange.minCol}
              : null);
    if (!anchorCell) return null;

    // The scope follows the selection the anchor belongs to. A selected row is
    // not a scope for a typed value: the anchor cell alone is edited.
    const resolved = resolveEditSelectionKind(anchorCell, state);
    const scope: EditSelection =
        resolved.kind === 'rows'
            ? {rows: [anchorCell.rowIndex], cols: [anchorCell.colIndex]}
            : resolved.selection;

    const visibleCols = scope.cols.filter((col) => !hiddenCols.has(col));
    if (visibleCols.length === 0 || scope.rows.length === 0) return null;

    return {
        selection: {rows: scope.rows, cols: visibleCols},
        anchor: {
            rowIndex: anchorCell.rowIndex,
            colIndex: visibleCols.includes(anchorCell.colIndex)
                ? anchorCell.colIndex
                : visibleCols[0],
        },
    };
}

/** The type name without its length or modifiers: `varchar(255)` → `varchar`. */
const baseTypeName = (colType: string): string =>
    colType
        .replace(/\(.*\)/, '')
        .trim()
        .toLowerCase()
        .replace(/\s+(?:unsigned|zerofill)$/, '');

const INTEGER_TYPES = new Set([
    'int',
    'int2',
    'int4',
    'int8',
    'integer',
    'smallint',
    'mediumint',
    'bigint',
    'tinyint',
    'serial',
    'serial2',
    'serial4',
    'serial8',
    'smallserial',
    'bigserial',
    'year',
]);

const NUMERIC_TYPES = new Set([
    'numeric',
    'decimal',
    'dec',
    'float',
    'float4',
    'float8',
    'double',
    'double precision',
    'real',
    'money',
    'number',
]);

const INTEGER_LITERAL = /^[+-]?\d+$/;
const NUMBER_LITERAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/**
 * Whether a column refuses a typed value.
 *
 * A blob holds a value of its own — the wire format the sidebar editor
 * writes — so a plain text is not a value it accepts. The double click path
 * sends a blob to its own editor, and a typed value refuses it instead of
 * writing text into it.
 *
 * A geometry column takes a plain WKT value, which is checked against the
 * column's own type before it is written. Every other type takes a text: a
 * number, a boolean, a date and a JSON document are text, and an ENUM or a
 * SET member is checked against the column's own list before it is written.
 */
export function isTypedEditUnsupportedColumn(
    colType: string | undefined,
    maxLength?: number,
): boolean {
    if (!colType) return false;
    return isBlobColumn(colType, maxLength);
}

/**
 * Coerces the text typed into a cell to the column's type.
 *
 * A boolean column takes `1`/`0`/`true`/`false` and keeps the wire form the
 * cell already uses; an integer column takes a signed integer and a numeric
 * column a number. A column with a constrained editor — a geometry, JSON,
 * ENUM or SET column — only takes a value that editor accepts. Every other
 * column takes the text as typed. A text that doesn't fit the column's type
 * is refused, so a bulk edit never sends the database a value it will
 * reject.
 */
export function coerceTypedValue(
    text: string,
    target: TypedColumnTarget,
    original: unknown,
): TypedValue {
    const trimmed = text.trim();
    if (target.isBoolean) {
        const parsed = parseBooleanValue(trimmed);
        if (parsed === undefined || parsed === null) return {ok: false};
        return {ok: true, value: booleanEditValue(parsed, original, target.colType)};
    }
    const colType = target.colType;
    // A spatial column takes a plain WKT value, in the form the drivers write,
    // and only the shape the column declares. A column that declares a
    // coordinate system takes no typed value at all: the write path builds the
    // value without one, so the database would refuse it.
    const constraint = geometryColumnConstraint(colType, target.fullType, target.postgresDialect);
    if (constraint.kind === 'refused') {
        return {ok: false};
    }
    if (constraint.kind === 'wkt') {
        const parsed = parseWkt(text);
        if (!parsed.ok) return {ok: false};
        if (!constraint.types.includes(parsed.value.type)) return {ok: false};
        return {ok: true, value: parsed.value.text};
    }
    // Constrained editors: the value has to be one the editor accepts, or the
    // database rejects it later.
    if (colType && isEnumType(colType)) {
        const allowed = parseEnumValues(colType);
        // A member may carry spaces of its own ("' pending'"), so the text as
        // it was typed is checked first: trimming it first would match a
        // different member, or no member at all.
        if (allowed.includes(text)) return {ok: true, value: text};
        if (allowed.includes(trimmed)) return {ok: true, value: trimmed};
        return {ok: false};
    }
    if (colType && isSetType(colType)) {
        const allowed = parseSetValues(colType);
        // The same as for an ENUM: the members of the text as it was typed
        // come first, so a member with spaces of its own survives.
        const exact = parseSetMembers(text);
        if (exact.every((member) => allowed.includes(member))) {
            return {ok: true, value: serializeSetMembers(exact, allowed)};
        }
        const members = parseSetMembers(trimmed);
        if (members.some((member) => !allowed.includes(member))) return {ok: false};
        return {ok: true, value: serializeSetMembers(members, allowed)};
    }
    if (colType && isJsonColumn(colType)) {
        try {
            JSON.parse(trimmed);
        } catch {
            return {ok: false};
        }
        return {ok: true, value: trimmed};
    }
    const base = colType ? baseTypeName(colType) : '';
    if (base && INTEGER_TYPES.has(base)) {
        if (!INTEGER_LITERAL.test(trimmed)) return {ok: false};
        const parsed = Number(trimmed);
        // A big integer beyond the safe range keeps its text, so no digits are lost.
        return {ok: true, value: Number.isSafeInteger(parsed) ? parsed : trimmed};
    }
    if (base && NUMERIC_TYPES.has(base)) {
        if (!NUMBER_LITERAL.test(trimmed)) return {ok: false};
        const parsed = Number(trimmed);
        // A value that doesn't survive the round trip keeps its text, so no
        // precision is lost on the way to the database.
        return {
            ok: true,
            value: Number.isFinite(parsed) && String(parsed) === trimmed ? parsed : trimmed,
        };
    }
    return {ok: true, value: text};
}

/**
 * The writes a typed value makes on a selection, and the columns that stand
 * in the way.
 */
export interface TypedEditPlan {
    /** The cell writes the value makes. */
    writes: CellWrite[];
    /** The columns whose type the text does not fit. */
    invalidCols: number[];
    /**
     * The columns that cannot take a typed value at all, e.g. a spatial
     * column that declares a coordinate system.
     */
    unsupportedCols: number[];
}

/**
 * Plans the writes a typed value makes on a selection: every cell takes the
 * value its column's type accepts. Columns whose type the text doesn't fit
 * are reported, and the whole edit is then refused.
 *
 * A cell that already holds the value produces no write, with the same
 * equality the staging helper uses: "5" over 5 is no change.
 */
export function planTypedEdit(
    text: string,
    selection: EditSelection,
    valueAt: (rowIndex: number, colIndex: number) => unknown,
    targetAt: (colIndex: number) => TypedColumnTarget,
): TypedEditPlan {
    const writes: CellWrite[] = [];
    const invalidCols: number[] = [];
    const unsupportedCols: number[] = [];
    for (const colIndex of selection.cols) {
        const target = targetAt(colIndex);
        // A column that cannot take a typed value at all is reported on its
        // own, so the grid can say why instead of reporting a type mismatch.
        const constraint = geometryColumnConstraint(
            target.colType,
            target.fullType,
            target.postgresDialect,
        );
        if (constraint.kind === 'refused') {
            if (
                constraint.reason === 'srid' ||
                constraint.reason === 'geography' ||
                constraint.reason === 'unknownSrid'
            ) {
                // The column declares a coordinate system: the value would
                // reach the database without it.
                unsupportedCols.push(colIndex);
            } else {
                // The column is not a geometry this path can write.
                invalidCols.push(colIndex);
            }
            continue;
        }
        for (const rowIndex of selection.rows) {
            const current = valueAt(rowIndex, colIndex);
            const coerced = coerceTypedValue(text, target, current);
            if (!coerced.ok) {
                invalidCols.push(colIndex);
                break;
            }
            if (!isOriginalCellValue(coerced.value, current)) {
                writes.push({rowIndex, colIndex, value: coerced.value});
            }
        }
    }
    return {writes, invalidCols, unsupportedCols};
}
