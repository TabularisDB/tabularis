import {
    buildPkMap,
    formatCellValue,
    serializePkKey,
    USE_DEFAULT_SENTINEL,
    type MergedRow,
} from './dataGrid';
import type {CellWrite} from './bulkCellEdit';

/**
 * "Find in results" for the data grid (#1298): searches the rows already
 * loaded in the grid, never the database.
 */

/** A cell of the grid's row model: the displayed row and the index in `columns`. */
export interface GridCellPosition {
    rowIndex: number;
    colIndex: number;
}

/** How a cell takes part in the search: the current match, another match, or neither. */
export type FindMatchState = 'current' | 'match';

/**
 * The text a cell offers to the search: what the grid shows for it. NULL and
 * the DEFAULT placeholder return null, so they never match (searching "null"
 * would otherwise light up every empty cell).
 */
export function getFindCellText(
    value: unknown,
    columnType?: string,
    characterMaximumLength?: number,
): string | null {
    if (value === null || value === undefined || value === USE_DEFAULT_SENTINEL) return null;
    return formatCellValue(value, '', columnType, characterMaximumLength);
}

export interface FindRowTextOptions {
    /** Pending edits of the row by column name; the grid shows them instead of the loaded value. */
    pending?: Record<string, unknown>;
    columnTypes?: ReadonlyMap<string, string> | null;
    columnLengths?: ReadonlyMap<string, number | undefined> | null;
    /** Cells the search must skip, such as masked cells (#485). */
    isExcluded?: (colIndex: number) => boolean;
}

/** The searchable text of every cell in a row, null for cells that never match. */
export function getFindRowTexts(
    rowData: readonly unknown[],
    columns: readonly string[],
    {pending, columnTypes, columnLengths, isExcluded}: FindRowTextOptions = {},
): (string | null)[] {
    return columns.map((colName, colIndex) => {
        if (isExcluded?.(colIndex)) return null;
        const pendingValue = pending?.[colName];
        return getFindCellText(
            pendingValue !== undefined ? pendingValue : rowData[colIndex],
            columnTypes?.get(colName),
            columnLengths?.get(colName),
        );
    });
}

/** Cell texts prepared once per result, so each keystroke only compares strings. */
export type GridFindIndex = ReadonlyArray<ReadonlyArray<string | null>>;

export function buildGridFindIndex(
    rowCount: number,
    getRowTexts: (rowIndex: number) => ReadonlyArray<string | null>,
): GridFindIndex {
    return Array.from({length: rowCount}, (_, rowIndex) => getRowTexts(rowIndex));
}

export interface GridFindOptions {
    caseSensitive?: boolean;
    wholeCell?: boolean;
    regex?: boolean;
}

/** An empty query matches nothing. A malformed expression is reported without throwing. */
export function compileGridFindPattern(
    query: string,
    {caseSensitive = false, wholeCell = false, regex = false}: GridFindOptions = {},
): {pattern: RegExp | null; invalid: boolean} {
    if (query === '') return {pattern: null, invalid: false};
    const source = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    try {
        const flags = `${caseSensitive ? '' : 'i'}${regex ? '' : 'u'}`;
        const pattern = new RegExp(source, flags);
        // Validate the user expression before wrapping; keep its capture indexes intact.
        return {
            pattern: wholeCell ? new RegExp(`^(?:${pattern.source})(?![\\s\\S])`, flags) : pattern,
            invalid: false,
        };
    } catch {
        return {pattern: null, invalid: true};
    }
}

/** Matching logical cells in reading order. Undefined scope means all searchable columns. */
export function searchGridFindIndex(
    index: GridFindIndex,
    pattern: RegExp | null,
    columnScope?: ReadonlySet<number>,
): GridCellPosition[] {
    if (!pattern) return [];
    const matches: GridCellPosition[] = [];
    index.forEach((texts, rowIndex) => {
        texts.forEach((text, colIndex) => {
            if (
                text !== null &&
                (!columnScope || columnScope.has(colIndex)) &&
                pattern.test(text)
            ) {
                matches.push({rowIndex, colIndex});
            }
        });
    });
    return matches;
}

/**
 * Keys by logical row index for replacement. Count all loaded records, not
 * just matches, because edits are staged by identity rather than by position.
 */
export function getUniqueReplaceRowKeys(
    rows: readonly MergedRow[],
    pkColumns: string[],
    pkIndices: number[],
    allowsNullIdentity: boolean,
): (string | null)[] {
    const counts = new Map<string, number>();
    const keys = rows.map(({type, rowData}) => {
        if (
            type !== 'existing' ||
            pkIndices.some((index) => {
                const value = rowData[index];
                return value === undefined || (value === null && !allowsNullIdentity);
            })
        ) {
            return null;
        }
        const key = serializePkKey(buildPkMap(pkColumns, rowData, pkIndices));
        counts.set(key, (counts.get(key) ?? 0) + 1);
        return key;
    });
    return keys.map((key) => (key !== null && counts.get(key) === 1 ? key : null));
}

/** Plan one write per changed cell. Only regex mode expands JS replacement tokens. */
export function planGridReplace(
    matches: readonly GridCellPosition[],
    pattern: RegExp,
    replacement: string,
    regex: boolean,
    valueAt: (match: GridCellPosition) => unknown,
): {writes: CellWrite[]; skipped: number} {
    const globalPattern = new RegExp(pattern.source, `${pattern.flags}g`);
    const writes: CellWrite[] = [];
    let skipped = 0;
    for (const match of matches) {
        const value = valueAt(match);
        if (typeof value !== 'string' || value === USE_DEFAULT_SENTINEL) {
            skipped++;
            continue;
        }
        const next = regex
            ? value.replace(globalPattern, replacement)
            : value.replace(globalPattern, () => replacement);
        // The pending-edit protocol interprets this exact value as an operation, not text.
        if (next === USE_DEFAULT_SENTINEL) {
            skipped++;
            continue;
        }
        if (next !== value) writes.push({...match, value: next});
    }
    return {writes, skipped};
}

/** Orders cells in reading order. */
export function compareCellPositions(a: GridCellPosition, b: GridCellPosition): number {
    return a.rowIndex - b.rowIndex || a.colIndex - b.colIndex;
}

/**
 * Index of the first match at or after `from` in reading order, wrapping around
 * to the first match; -1 when there are no matches. Starting from a position
 * instead of keeping an index lets the current match survive typing and result
 * refreshes: it stays on the same cell while that cell still matches.
 */
export function findMatchIndexFrom(
    matches: readonly GridCellPosition[],
    from: GridCellPosition | null,
): number {
    if (matches.length === 0) return -1;
    if (!from) return 0;
    let low = 0;
    let high = matches.length;
    while (low < high) {
        const mid = (low + high) >>> 1;
        if (compareCellPositions(matches[mid], from) < 0) low = mid + 1;
        else high = mid;
    }
    return low === matches.length ? 0 : low;
}

/** The next (1) or previous (-1) match index, wrapping around at both ends. */
export function stepMatchIndex(index: number, count: number, direction: 1 | -1): number {
    if (count === 0) return -1;
    if (index < 0) return direction === 1 ? 0 : count - 1;
    return (index + direction + count) % count;
}

/** Matched column indices by row, so each rendered row looks up only its own cells. */
export function groupMatchesByRow(
    matches: readonly GridCellPosition[],
): Map<number, ReadonlySet<number>> {
    const byRow = new Map<number, Set<number>>();
    for (const {rowIndex, colIndex} of matches) {
        const cols = byRow.get(rowIndex);
        if (cols) cols.add(colIndex);
        else byRow.set(rowIndex, new Set([colIndex]));
    }
    return byRow;
}

/** The find state of one cell, for its `data-find-match` attribute. */
export function getFindMatchState(
    colIndex: number,
    matchedColIndices: ReadonlySet<number> | null,
    currentColIndex: number | null,
): FindMatchState | undefined {
    if (currentColIndex === colIndex) return 'current';
    return matchedColIndices?.has(colIndex) ? 'match' : undefined;
}

/**
 * Scroll offset change that brings the span [start, end] into the visible span
 * [viewStart, viewEnd]: 0 when it is already fully visible, otherwise the change
 * that centres it, or that aligns its start when it is larger than the view.
 */
export function getRevealScrollDelta(
    start: number,
    end: number,
    viewStart: number,
    viewEnd: number,
): number {
    if (start >= viewStart && end <= viewEnd) return 0;
    if (end - start >= viewEnd - viewStart) return start - viewStart;
    return Math.round((start + end) / 2 - (viewStart + viewEnd) / 2);
}

/**
 * Paints a cell from its `data-find-match` attribute. The attribute variants
 * outrank the cell's own selection and edit tints, and a frozen cell repaints
 * the tint through its `bg-inherit` layer. The current match is outlined, as a
 * ring would sit under that layer.
 */
export const FIND_MATCH_CELL_CLASS =
    'data-[find-match=match]:bg-accent-warning/20 data-[find-match=current]:bg-accent-warning/35 data-[find-match=current]:outline data-[find-match=current]:outline-2 data-[find-match=current]:-outline-offset-2 data-[find-match=current]:outline-accent-warning';
