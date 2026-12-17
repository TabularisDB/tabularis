import {useCallback, useMemo, useState} from 'react';
import type {MergedRow} from '@/utils/dataGrid';
import {
    findDuplicateKeys,
    getDuplicateKeyOccurrences,
    type DuplicateKeyReport,
} from '@/utils/duplicateKeys';
import {groupMatchesByRow, stepMatchIndex, type GridCellPosition} from '@/utils/gridFind';

const NO_OCCURRENCES: readonly GridCellPosition[] = [];

interface UseDuplicateKeysOptions {
    /** The grid's row model; groups are recomputed from it, so they follow its order. */
    rows: readonly MergedRow[];
    /** The loaded result: a new one ends the check, as its columns may mean something else. */
    data: unknown;
    /** Columns in screen order; an occurrence is shown in the first visible key column. */
    visibleColIndices: readonly number[];
    maskedColIndices: ReadonlySet<number>;
    /** Rows the check leaves out, such as rows waiting to be deleted. */
    isSkipped?: (row: MergedRow) => boolean;
    /** Moves the grid's cursor to an occurrence, which scrolls it into view in either layout. */
    onNavigate: (cell: GridCellPosition) => void;
}

export interface DuplicateKeys {
    isOpen: boolean;
    /** Key columns as indices into the result columns, in screen order. */
    keyColumns: readonly number[];
    /** Key columns that are masked: the check refuses to run on them. */
    maskedKeyColumns: readonly number[];
    report: DuplicateKeyReport | null;
    occurrences: readonly GridCellPosition[];
    /** Zero-based position among the occurrences, -1 before the first move. */
    currentIndex: number;
    currentMatch: GridCellPosition | null;
    /** The key cells of every duplicate row, for the grid's match highlight. */
    matchesByRow: ReadonlyMap<number, ReadonlySet<number>>;
    open: (keyColumns: readonly number[]) => void;
    close: () => void;
    goToNext: () => void;
    goToPrevious: () => void;
}

/**
 * State of the duplicate key check (#1864). Read-only: it only highlights the
 * rows that share a key and moves the cursor between them.
 */
export function useDuplicateKeys({
    rows,
    data,
    visibleColIndices,
    maskedColIndices,
    isSkipped,
    onNavigate,
}: UseDuplicateKeysOptions): DuplicateKeys {
    const [check, setCheck] = useState<{
        keyColumns: readonly number[];
        data: unknown;
    } | null>(null);
    // The current occurrence is kept by row, so staging a deletion neither moves it to
    // another row nor leaves it out of range; a row that drops out clears it.
    const [currentRow, setCurrentRow] = useState<number | null>(null);
    // The check belongs to the result it was opened on: a replaced result ends
    // it instead of keeping stale matches.
    const keyColumns = check && check.data === data ? check.keyColumns : null;

    const maskedKeyColumns = useMemo(
        () => (keyColumns ?? []).filter((colIndex) => maskedColIndices.has(colIndex)),
        [keyColumns, maskedColIndices],
    );
    const report = useMemo(
        () =>
            keyColumns && maskedKeyColumns.length === 0
                ? findDuplicateKeys(rows, keyColumns, isSkipped)
                : null,
        [rows, keyColumns, maskedKeyColumns, isSkipped],
    );
    // With every key column hidden, the cursor goes to the row's first visible cell.
    const shownColumn = keyColumns
        ? (keyColumns.find((colIndex) => visibleColIndices.includes(colIndex)) ??
          visibleColIndices[0] ??
          keyColumns[0])
        : -1;
    const occurrences = useMemo(
        () => (report ? getDuplicateKeyOccurrences(report, shownColumn) : NO_OCCURRENCES),
        [report, shownColumn],
    );
    const matchesByRow = useMemo(() => {
        // With every key column hidden, each duplicate row marks the cell the cursor goes to.
        const highlightColumns =
            keyColumns && !keyColumns.includes(shownColumn) ? [shownColumn] : (keyColumns ?? []);
        return groupMatchesByRow(
            occurrences.flatMap(({rowIndex}) =>
                highlightColumns.map((colIndex) => ({rowIndex, colIndex})),
            ),
        );
    }, [occurrences, keyColumns, shownColumn]);
    const currentIndex = occurrences.findIndex(({rowIndex}) => rowIndex === currentRow);
    const currentMatch = occurrences[currentIndex] ?? null;

    const open = useCallback(
        (next: readonly number[]) => {
            setCheck({keyColumns: next, data});
            setCurrentRow(null);
        },
        [data],
    );
    const close = useCallback(() => setCheck(null), []);
    const goTo = useCallback(
        (direction: 1 | -1) => {
            const next = stepMatchIndex(currentIndex, occurrences.length, direction);
            if (next < 0) return;
            setCurrentRow(occurrences[next].rowIndex);
            onNavigate(occurrences[next]);
        },
        [currentIndex, occurrences, onNavigate],
    );
    const goToNext = useCallback(() => goTo(1), [goTo]);
    const goToPrevious = useCallback(() => goTo(-1), [goTo]);

    return {
        isOpen: keyColumns !== null,
        keyColumns: keyColumns ?? [],
        maskedKeyColumns,
        report,
        occurrences,
        currentIndex,
        currentMatch,
        matchesByRow,
        open,
        close,
        goToNext,
        goToPrevious,
    };
}
