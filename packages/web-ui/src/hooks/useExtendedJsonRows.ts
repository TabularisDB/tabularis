import {useMemo} from 'react';
import type {PendingInsertion} from '@/types/editor';
import {flattenExtendedRows, flattenFields} from '@/utils/extendedJson';

type PendingChanges = Record<string, {pkOriginalValue: unknown; changes: Record<string, unknown>}>;

interface GridRows {
    data: unknown[][];
    pendingChanges: PendingChanges | undefined;
    pendingInsertions: Record<string, PendingInsertion> | undefined;
}

function mapValues<T>(record: Record<string, T>, change: (value: T) => T): Record<string, T> {
    return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, change(value)]));
}

/**
 * The rows and pending edits of a grid as it shows them: with `enabled`, Extended JSON becomes
 * plain text. `storedValue` gives the original of a row, a record of changes, an object or an
 * array back.
 */
export function useExtendedJsonRows(
    enabled: boolean,
    {data, pendingChanges, pendingInsertions}: GridRows,
): GridRows {
    const shownData = useMemo(() => (enabled ? flattenExtendedRows(data) : data), [enabled, data]);
    const shownChanges = useMemo(
        () =>
            enabled && pendingChanges
                ? mapValues(pendingChanges, (row) => ({
                      ...row,
                      changes: flattenFields(row.changes),
                  }))
                : pendingChanges,
        [enabled, pendingChanges],
    );
    const shownInsertions = useMemo(
        () =>
            enabled && pendingInsertions
                ? mapValues(pendingInsertions, (row) => ({...row, data: flattenFields(row.data)}))
                : pendingInsertions,
        [enabled, pendingInsertions],
    );
    return {data: shownData, pendingChanges: shownChanges, pendingInsertions: shownInsertions};
}
