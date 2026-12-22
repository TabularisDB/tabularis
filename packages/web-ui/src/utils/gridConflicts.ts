import type {TableColumn} from '@/types/editor';
import type {DriverCapabilities} from '@/types/plugins';
import {isBlobWireFormat} from './blob';
import {buildPkMap, serializePkKey, USE_DEFAULT_SENTINEL} from './dataGrid';
import {speaksGenericSql} from './driverCapabilities';
import {quoteIdentifier, quoteTableRef} from './identifiers';
import {buildKeylessUpdatePlan, isComparableColumn} from './rowIdentity';
import {quoteSqlString, sqlBooleanLiteral} from './sqlLiteral';
import type {PendingOriginalValuesMap} from './gridUndo';

export interface CellEditConflict {
    colName: string;
    originalValue: unknown;
    editedValue: unknown;
    serverValue: unknown;
}

export type RowConflictResolution = 'overwrite' | 'discard' | 'skip';

export interface RowEditConflict {
    rowKey: string;
    /** The table of the row, set when the save covers rows of several tables. */
    table?: string;
    pkVal: Record<string, unknown>;
    kind: 'modified' | 'deleted' | 'unknown';
    cells: CellEditConflict[];
    allChanges: Record<string, unknown>;
}

export interface OptimisticUpdateStep {
    colName: string;
    newVal: unknown;
    expectedValues?: Record<string, unknown>;
}

export interface PendingRowSaveInput {
    rowKey: string;
    pkVal: Record<string, unknown>;
    changes: Record<string, unknown>;
    originalValues: Record<string, unknown>;
}

export interface InspectedServerRow {
    deleted: boolean;
    row: Record<string, unknown> | null;
}

export interface RowSaveError {
    rowKey: string;
    message: string;
}

export interface SaveGridEditsBatchResult {
    savedRowKeys: string[];
    conflicts: RowEditConflict[];
    errors: RowSaveError[];
}

function findColumnMeta(
    columnsMeta: readonly TableColumn[] | null | undefined,
    colName: string,
): TableColumn | undefined {
    if (!columnsMeta || columnsMeta.length === 0) return undefined;
    const exact = columnsMeta.find((c) => c.name === colName);
    if (exact) return exact;
    const lower = colName.toLowerCase();
    return columnsMeta.find((c) => c.name.toLowerCase() === lower);
}

/**
 * Returns true when `value` and its column metadata can be safely compared for
 * equality in a SQL `WHERE` predicate (`col = value` or `col IS NULL`).
 *
 * Non-comparable types (JSON/JSONB, BLOB/binary, geometric, hstore, composite
 * structured types, float/double) and structured wire objects/arrays fall back
 * safely to PK-only updates so drivers never error or trigger false conflicts.
 */
export function isOptimisticComparableValue(
    value: unknown,
    column?: Pick<TableColumn, 'data_type' | 'character_maximum_length'>,
): boolean {
    if (value === undefined) return false;
    if (column && !isComparableColumn(column as TableColumn)) return false;
    if (value === null) return true;
    if (typeof value === 'object') return false;
    if (typeof value === 'string' && isBlobWireFormat(value)) return false;
    return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

/**
 * Reads the loaded grid values for `colNames` from one result row.
 * Falls back to case-insensitive column name lookup if exact case misses.
 */
export function buildRowOriginalValues(
    resultColumns: readonly string[],
    row: readonly unknown[],
    colNames: readonly string[],
): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const colName of colNames) {
        let idx = resultColumns.indexOf(colName);
        if (idx === -1) {
            const lower = colName.toLowerCase();
            idx = resultColumns.findIndex((c) => c.toLowerCase() === lower);
        }
        if (idx !== -1) {
            out[colName] = row[idx];
        }
    }
    return out;
}

/**
 * Captures a cell's loaded value at edit-staging time so subsequent grid
 * refreshes (e.g. after Skip or mixed-success dismissal) cannot overwrite the
 * expected original value with newer server state. Existing captured columns
 * are never overwritten until explicitly released.
 */
function resolveColumnOriginalValue(params: {
    rowKey: string;
    pkVal: Record<string, unknown>;
    colName: string;
    result?: {columns: string[]; rows: unknown[][]} | null;
    keyColumns?: string[] | null;
}): {found: boolean; value: unknown} {
    const {rowKey, pkVal, colName, result, keyColumns} = params;
    if (!result) return {found: false, value: undefined};

    const keyCols = keyColumns && keyColumns.length > 0 ? keyColumns : Object.keys(pkVal);
    if (keyCols.length === 0) return {found: false, value: undefined};

    const keyIndices = keyCols.map((c) => result.columns.indexOf(c));
    if (keyIndices.some((i) => i === -1)) return {found: false, value: undefined};

    const loadedRow = result.rows.find(
        (row) => serializePkKey(buildPkMap(keyCols, row, keyIndices)) === rowKey,
    );
    if (!loadedRow) return {found: false, value: undefined};

    const values = buildRowOriginalValues(result.columns, loadedRow, [colName]);
    if (!Object.prototype.hasOwnProperty.call(values, colName)) {
        return {found: false, value: undefined};
    }
    return {found: true, value: values[colName]};
}

export function captureStagedOriginalValue(params: {
    tabOriginals: Map<string, Record<string, unknown>>;
    rowKey: string;
    pkVal: Record<string, unknown>;
    colName: string;
    result?: {columns: string[]; rows: unknown[][]} | null;
    keyColumns?: string[] | null;
}): void {
    const {tabOriginals, rowKey, colName} = params;
    let rowOrig = tabOriginals.get(rowKey);
    if (rowOrig && Object.prototype.hasOwnProperty.call(rowOrig, colName)) {
        return;
    }
    const resolved = resolveColumnOriginalValue(params);
    if (!resolved.found) return;

    if (!rowOrig) {
        rowOrig = {};
        tabOriginals.set(rowKey, rowOrig);
    }
    rowOrig[colName] = resolved.value;
}

/**
 * Releases cached original value(s) for a row or column when a staged edit is
 * discarded, saved, or overwritten.
 */
export function releaseStagedOriginalValue(
    tabOriginals: Map<string, Record<string, unknown>> | undefined,
    rowKey: string,
    colName?: string,
): void {
    if (!tabOriginals) return;
    if (colName === undefined) {
        tabOriginals.delete(rowKey);
        return;
    }
    const rowOrig = tabOriginals.get(rowKey);
    if (!rowOrig) return;
    delete rowOrig[colName];
    if (Object.keys(rowOrig).length === 0) {
        tabOriginals.delete(rowKey);
    }
}

/**
 * Immutable helper to capture a pre-edit column value into a tab's
 * provider-owned `pendingOriginalValues` map on first stage.
 */
export function capturePendingOriginalValue(
    current: PendingOriginalValuesMap | undefined,
    params: {
        rowKey: string;
        pkVal: Record<string, unknown>;
        colName: string;
        result?: {columns: string[]; rows: unknown[][]} | null;
        keyColumns?: string[] | null;
    },
): PendingOriginalValuesMap | undefined {
    const existingRow = current?.[params.rowKey];
    if (existingRow && Object.prototype.hasOwnProperty.call(existingRow, params.colName)) {
        return current;
    }
    const resolved = resolveColumnOriginalValue(params);
    if (!resolved.found) return current;
    return {
        ...(current ?? {}),
        [params.rowKey]: {
            ...(existingRow ?? {}),
            [params.colName]: resolved.value,
        },
    };
}

/**
 * Immutable helper to release a row or column from a tab's
 * `pendingOriginalValues` map when staged edits are reverted or resolved.
 */
export function releasePendingOriginalValue(
    current: PendingOriginalValuesMap | undefined,
    rowKey: string,
    colName?: string,
): PendingOriginalValuesMap | undefined {
    if (!current || !Object.prototype.hasOwnProperty.call(current, rowKey)) {
        return current;
    }
    if (colName === undefined) {
        const next = {...current};
        delete next[rowKey];
        return Object.keys(next).length > 0 ? next : undefined;
    }
    const existingRow = current[rowKey];
    if (!existingRow || !Object.prototype.hasOwnProperty.call(existingRow, colName)) {
        return current;
    }
    const nextRow = {...existingRow};
    delete nextRow[colName];
    const next = {...current};
    if (Object.keys(nextRow).length === 0) {
        delete next[rowKey];
    } else {
        next[rowKey] = nextRow;
    }
    return Object.keys(next).length > 0 ? next : undefined;
}

/**
 * `capturePendingOriginalValue` for a cell that several result rows show (a
 * 1:N JOIN repeats the parent row): every copy gets the same original value.
 * One already captured on any copy wins over the loaded value, because a
 * refresh may have loaded a newer one since. `rowKeys[0]` is the edited row.
 */
export function capturePendingOriginalValueCopies(
    current: PendingOriginalValuesMap | undefined,
    params: {
        rowKeys: readonly string[];
        pkVal: Record<string, unknown>;
        colName: string;
        result?: {columns: string[]; rows: unknown[][]} | null;
        keyColumns?: string[] | null;
    },
): PendingOriginalValuesMap | undefined {
    const {rowKeys, colName} = params;
    const isCaptured = (rowKey: string) => {
        const row = current?.[rowKey];
        return !!row && hasOwn(row, colName);
    };
    const missing = rowKeys.filter((rowKey) => !isCaptured(rowKey));
    if (missing.length === 0) return current;

    const captured = rowKeys.find(isCaptured);
    const original =
        captured !== undefined
            ? {found: true, value: current![captured][colName]}
            : resolveColumnOriginalValue({...params, rowKey: rowKeys[0]});
    if (!original.found) return current;

    const next = {...current};
    for (const rowKey of missing) {
        next[rowKey] = {...next[rowKey], [colName]: original.value};
    }
    return next;
}

/** `current` without the original values of cells that are no longer pending. */
export function keepPendingOriginalValues(
    current: PendingOriginalValuesMap | undefined,
    pending: Readonly<Record<string, {changes: Record<string, unknown>}>> | undefined,
): PendingOriginalValuesMap | undefined {
    if (!current) return current;
    const next: PendingOriginalValuesMap = {};
    for (const [rowKey, originals] of Object.entries(current)) {
        const changes = pending?.[rowKey]?.changes;
        if (!changes) continue;
        const kept = Object.entries(originals).filter(([colName]) => hasOwn(changes, colName));
        if (kept.length > 0) next[rowKey] = Object.fromEntries(kept);
    }
    return Object.keys(next).length > 0 ? next : undefined;
}

/**
 * Preserves pre-edit cell originals from detected conflicts inside
 * `pendingOriginalValues` when Skip leaves conflicted edits pending.
 */
export function mergeConflictOriginals(
    current: PendingOriginalValuesMap | undefined,
    conflicts: readonly RowEditConflict[],
): PendingOriginalValuesMap | undefined {
    if (conflicts.length === 0) return current;
    let next: PendingOriginalValuesMap | undefined = current;
    for (const conflict of conflicts) {
        const existingRow = next?.[conflict.rowKey];
        let nextRow: Record<string, unknown> | undefined;
        for (const cell of conflict.cells) {
            if (existingRow && Object.prototype.hasOwnProperty.call(existingRow, cell.colName)) {
                continue;
            }
            if (!nextRow) nextRow = {...(existingRow ?? {})};
            if (!Object.prototype.hasOwnProperty.call(nextRow, cell.colName)) {
                nextRow[cell.colName] = cell.originalValue;
            }
        }
        if (nextRow) {
            next = {...(next ?? {}), [conflict.rowKey]: nextRow};
        }
    }
    return next;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(obj: object, key: string): boolean {
    return Object.prototype.hasOwnProperty.call(obj, key);
}

/**
 * Builds sequential optimistic `update_record` steps for one row, threading
 * already-written comparable values across multi-column edits in that row.
 */
export function planOptimisticRowUpdates(
    pkVal: Record<string, unknown>,
    originalValues: Record<string, unknown>,
    changes: Record<string, unknown>,
    columnsMeta?: readonly TableColumn[] | null,
): OptimisticUpdateStep[] {
    const hasPkRecord = isPlainRecord(pkVal);
    const currentExpected: Record<string, unknown> = {};
    for (const colName of Object.keys(changes)) {
        if (hasPkRecord && hasOwn(pkVal, colName)) continue;
        const origVal = originalValues[colName];
        const colMeta = findColumnMeta(columnsMeta, colName);
        if (isOptimisticComparableValue(origVal, colMeta)) {
            currentExpected[colName] = origVal;
        }
    }

    const isOpaque = (value: unknown) => value === USE_DEFAULT_SENTINEL;
    const entries = Object.entries(changes).sort(
        (a, b) => Number(isOpaque(a[1])) - Number(isOpaque(b[1])),
    );

    return entries.map(([colName, newVal]) => {
        const expectedValues =
            Object.keys(currentExpected).length > 0 ? {...currentExpected} : undefined;
        const step: OptimisticUpdateStep = {colName, newVal, expectedValues};
        if (hasOwn(currentExpected, colName)) {
            const colMeta = findColumnMeta(columnsMeta, colName);
            if (isOpaque(newVal) || !isOptimisticComparableValue(newVal, colMeta)) {
                delete currentExpected[colName];
            } else {
                currentExpected[colName] = newVal;
            }
        }
        return step;
    });
}

function formatPkSqlCondition(
    colName: string,
    value: unknown,
    driver?: string | DriverCapabilities | null,
): string | null {
    const quotedCol = quoteIdentifier(colName, driver);
    if (value === null) return `${quotedCol} IS NULL`;
    if (typeof value === 'boolean') return `${quotedCol} = ${sqlBooleanLiteral(value, driver)}`;
    if (typeof value === 'number') {
        return Number.isFinite(value) ? `${quotedCol} = ${value}` : null;
    }
    if (typeof value === 'string') return `${quotedCol} = ${quoteSqlString(value, driver)}`;
    return null;
}

/**
 * Builds a single-row `SELECT *` statement for SQL drivers to inspect current
 * server values when a save conflict occurs (or preflighting plugins that lack
 * native `optimistic_concurrency`). Returns null when `pkMap` is empty or
 * contains non-literal values.
 */
export function buildSelectRowByPkSql(
    tableName: string,
    pkMap: Record<string, unknown>,
    driver?: string | DriverCapabilities | null,
    schema?: string | null,
): string | null {
    if (!isPlainRecord(pkMap)) return null;
    const entries = Object.entries(pkMap).sort(([a], [b]) => a.localeCompare(b));
    if (entries.length === 0) return null;

    const conditions: string[] = [];
    for (const [colName, val] of entries) {
        const cond = formatPkSqlCondition(colName, val, driver);
        if (!cond) return null;
        conditions.push(cond);
    }

    const tableRef = quoteTableRef(tableName, driver, schema);
    return `SELECT * FROM ${tableRef} WHERE ${conditions.join(' AND ')} LIMIT 1`;
}

/**
 * Compares a loaded grid cell value against a freshly fetched server cell
 * value when preflighting drivers without native `optimistic_concurrency`.
 */
export function valuesEqualForConflictCheck(
    loadedVal: unknown,
    serverVal: unknown,
    column?: Pick<TableColumn, 'data_type' | 'character_maximum_length'>,
): boolean {
    if (!isOptimisticComparableValue(loadedVal, column)) return true;
    if (loadedVal === serverVal) return true;
    if (loadedVal === null || serverVal === null) return false;
    if (
        (typeof loadedVal === 'number' || typeof loadedVal === 'string') &&
        (typeof serverVal === 'number' || typeof serverVal === 'string')
    ) {
        return String(loadedVal) === String(serverVal);
    }
    return false;
}

export function buildRowEditConflict(params: {
    rowKey: string;
    pkVal: Record<string, unknown>;
    changes: Record<string, unknown>;
    originalValues: Record<string, unknown>;
    inspected: InspectedServerRow | null;
}): RowEditConflict {
    const {rowKey, pkVal, changes, originalValues, inspected} = params;
    const kind: RowEditConflict['kind'] = inspected
        ? inspected.deleted
            ? 'deleted'
            : 'modified'
        : 'unknown';

    const cells: CellEditConflict[] = Object.entries(changes).map(([colName, editedValue]) => {
        const originalValue = originalValues[colName];
        const serverValue =
            inspected && !inspected.deleted && inspected.row ? inspected.row[colName] : undefined;
        return {colName, originalValue, editedValue, serverValue};
    });

    return {
        rowKey,
        pkVal,
        kind,
        cells,
        allChanges: {...changes},
    };
}

/**
 * Executes a batch of pending row updates with optimistic concurrency checks.
 *
 * Non-conflicting rows commit immediately and are listed in `savedRowKeys`; any
 * row whose update affects 0 rows (or preflight detects a change/deletion on a
 * driver without native `optimistic_concurrency`) is inspected and returned in
 * `conflicts` so it is never silently treated as saved.
 */
export async function saveGridEditsWithConflictHandling(params: {
    rows: readonly PendingRowSaveInput[];
    isKeyless: boolean;
    capabilities?: DriverCapabilities | null;
    columnsMeta?: readonly TableColumn[] | null;
    runUpdate: (step: {
        pkMap: Record<string, unknown>;
        colName: string;
        newVal: unknown;
        expectedValues?: Record<string, unknown>;
    }) => Promise<number>;
    inspectRow?: (pkVal: Record<string, unknown>) => Promise<InspectedServerRow | null>;
}): Promise<SaveGridEditsBatchResult> {
    const {rows, isKeyless, capabilities, columnsMeta, runUpdate, inspectRow} = params;
    const nativeOptimistic = capabilities?.optimistic_concurrency === true;
    const canSqlInspect = speaksGenericSql(capabilities);

    const savedRowKeys: string[] = [];
    const conflicts: RowEditConflict[] = [];
    const errors: RowSaveError[] = [];

    for (const row of rows) {
        try {
            // For SQL plugins without native optimistic_concurrency support, inspect the
            // server row up front before issuing unguarded UPDATE statements.
            if (!nativeOptimistic && !isKeyless && canSqlInspect && inspectRow) {
                const inspected = await inspectRow(row.pkVal);
                if (!inspected) {
                    errors.push({
                        rowKey: row.rowKey,
                        message: 'Unable to inspect server row state before saving',
                    });
                    continue;
                }
                if (inspected.deleted) {
                    conflicts.push(
                        buildRowEditConflict({
                            rowKey: row.rowKey,
                            pkVal: row.pkVal,
                            changes: row.changes,
                            originalValues: row.originalValues,
                            inspected,
                        }),
                    );
                    continue;
                }
                if (inspected.row) {
                    const changedOnServer = Object.keys(row.changes).some((colName) => {
                        const colMeta = findColumnMeta(columnsMeta, colName);
                        return !valuesEqualForConflictCheck(
                            row.originalValues[colName],
                            inspected.row![colName],
                            colMeta,
                        );
                    });
                    if (changedOnServer) {
                        conflicts.push(
                            buildRowEditConflict({
                                rowKey: row.rowKey,
                                pkVal: row.pkVal,
                                changes: row.changes,
                                originalValues: row.originalValues,
                                inspected,
                            }),
                        );
                        continue;
                    }
                }
            }

            const steps = isKeyless
                ? buildKeylessUpdatePlan(row.pkVal, row.changes).map((step) => ({
                      pkMap: step.pkMap,
                      colName: step.colName,
                      newVal: step.newVal,
                      expectedValues: undefined,
                  }))
                : planOptimisticRowUpdates(
                      row.pkVal,
                      row.originalValues,
                      row.changes,
                      columnsMeta,
                  ).map((step) => ({
                      pkMap: row.pkVal,
                      colName: step.colName,
                      newVal: step.newVal,
                      expectedValues: step.expectedValues,
                  }));

            let zeroAffected = false;
            for (const step of steps) {
                const affected = await runUpdate(step);
                if (affected === 0) {
                    zeroAffected = true;
                    break;
                }
            }

            if (zeroAffected) {
                const inspected = inspectRow ? await inspectRow(row.pkVal) : null;
                conflicts.push(
                    buildRowEditConflict({
                        rowKey: row.rowKey,
                        pkVal: row.pkVal,
                        changes: row.changes,
                        originalValues: row.originalValues,
                        inspected,
                    }),
                );
            } else {
                savedRowKeys.push(row.rowKey);
            }
        } catch (error) {
            errors.push({
                rowKey: row.rowKey,
                message: error instanceof Error ? error.message : String(error),
            });
        }
    }

    return {savedRowKeys, conflicts, errors};
}
