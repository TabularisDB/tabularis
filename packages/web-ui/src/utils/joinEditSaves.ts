import type {TableColumn} from '@/types/editor';
import {
    getJoinCellKey,
    getJoinRowKey,
    planJoinUpdates,
    resolveJoinChange,
    type JoinEditModel,
    type JoinStagedChange,
} from './columnEditability';
import type {PendingRowSaveInput} from './gridConflicts';

/**
 * Turns the staged edits of a JOIN result into what the conflict-checked save
 * takes: rows of one table, named the way the table names its columns. The
 * grid addresses them by result row and column label instead, and one result
 * row holds rows of several tables.
 */

export interface JoinStagedEdit extends JoinStagedChange {
    /** The value loaded before the edit, undefined when it isn't known. */
    originalValue: unknown;
}

export interface TableRowSaves {
    table: string;
    /** The structure of the edited columns, under their names in the table. */
    columnsMeta: TableColumn[] | undefined;
    rows: PendingRowSaveInput[];
}

/** The editable columns of `table`, under the names the table gives them. */
function getSourceColumns(model: JoinEditModel, tableTargets: ReadonlySet<string>): TableColumn[] {
    return model.columnStates.flatMap((state, index) =>
        state.editable && state.sourceColumn && tableTargets.has(state.targetId ?? '')
            ? [{...model.columnMetadata[index], name: state.sourceColumn}]
            : [],
    );
}

/**
 * Groups the staged edits per table, with one entry per table row: the copies
 * a 1:N join shows, and the same row under two aliases, are saved once. The
 * `rowKey` of an entry identifies the table row, not a result row. Throws
 * `JoinUpdateConflictError` when two edits give one cell different values.
 */
export function planJoinTableSaves(
    model: JoinEditModel,
    edits: readonly JoinStagedEdit[],
): TableRowSaves[] {
    const originals = new Map<string, unknown>();
    for (const edit of edits) {
        const update = resolveJoinChange(model, edit);
        if (!update || edit.originalValue === undefined) continue;
        const key = getJoinCellKey(getJoinRowKey(update), update.column);
        if (!originals.has(key)) originals.set(key, edit.originalValue);
    }

    const tables = new Map<
        string,
        {
            table: string;
            targetIds: Set<string>;
            rows: Map<
                string,
                {
                    pkVal: Record<string, unknown>;
                    changes: [string, unknown][];
                    originalValues: [string, unknown][];
                }
            >;
        }
    >();
    for (const update of planJoinUpdates(model, edits)) {
        const {target, pkMap, column, newVal} = update;
        const tableKey = JSON.stringify([target.schema ?? '', target.table]);
        const entry = tables.get(tableKey) ?? {
            table: target.table,
            targetIds: new Set<string>(),
            rows: new Map(),
        };
        tables.set(tableKey, entry);
        entry.targetIds.add(target.id);

        const rowKey = getJoinRowKey(update);
        const row = entry.rows.get(rowKey) ?? {pkVal: pkMap, changes: [], originalValues: []};
        entry.rows.set(rowKey, row);
        row.changes.push([column, newVal]);
        const cellKey = getJoinCellKey(rowKey, column);
        if (originals.has(cellKey)) row.originalValues.push([column, originals.get(cellKey)]);
    }

    return [...tables.values()].map(({table, targetIds, rows}) => ({
        table,
        columnsMeta: getSourceColumns(model, targetIds),
        // Entries, not object literals: a column called `__proto__` is a key.
        rows: [...rows].map(([rowKey, row]) => ({
            rowKey,
            pkVal: row.pkVal,
            changes: Object.fromEntries(row.changes),
            originalValues: Object.fromEntries(row.originalValues),
        })),
    }));
}

/**
 * The cells of the given table rows, in the form `removeJoinCellCopies` takes
 * to clear them from every result row that shows them.
 */
export function getJoinRowCells(
    rows: Iterable<{rowKey: string; changes: Record<string, unknown>}>,
): Map<string, unknown[]> {
    const cells = new Map<string, unknown[]>();
    for (const {rowKey, changes} of rows) {
        for (const [column, value] of Object.entries(changes)) {
            cells.set(getJoinCellKey(rowKey, column), [value]);
        }
    }
    return cells;
}
