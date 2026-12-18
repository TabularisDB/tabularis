import type {Index, TableColumn} from '@/types/schema';

/** What an import into an existing table does with each row (#1716). */
export type ImportRowMode = 'insert' | 'update' | 'upsert' | 'skip';

export const IMPORT_ROW_MODES: ImportRowMode[] = ['insert', 'update', 'upsert', 'skip'];

/**
 * Whether two keys list the same columns, in any order. Names are compared
 * exactly: `"id"` and `"ID"` can be two columns of one table.
 */
export const sameKeyColumns = (a: string[], b: string[]) =>
    a.length === b.length && a.every((x) => b.includes(x));

/**
 * The keys an import can match rows by: the primary key, then each unique
 * index that lists only columns and is not partial. Mirrors `unique_keys` in
 * `src-tauri/src/application/import_row_modes.rs`, which checks the key again.
 */
export function importKeys(columns: TableColumn[], indexes: Index[]): string[][] {
    const keys: string[][] = [];
    const primary = columns.filter((c) => c.is_pk).map((c) => c.name);
    const primaryIndexIneligible = indexes.some(
        (i) => i.is_primary && (i.is_expression || i.is_partial || i.prefix_length != null),
    );
    if (primary.length > 0 && !primaryIndexIneligible) keys.push(primary);
    const names = [
        ...new Set(indexes.filter((i) => i.is_unique || i.is_primary).map((i) => i.name)),
    ];
    for (const name of names) {
        const parts = indexes.filter((i) => i.name === name);
        if (parts.some((i) => i.is_expression || i.is_partial || i.prefix_length != null)) continue;
        const key = [...parts]
            .sort((a, b) => (a.seq_in_index ?? 0) - (b.seq_in_index ?? 0))
            .map((i) => i.column_name);
        if (!keys.some((k) => sameKeyColumns(k, key))) keys.push(key);
    }
    return keys;
}

/** The key columns that no imported column is mapped to. */
export function unmappedKeyColumns(key: string[], mapped: string[]): string[] {
    return key.filter((k) => !mapped.includes(k));
}

/**
 * The target column each source column maps to by name, or `null` (#1918).
 * An exact name wins. Otherwise a case-insensitive match is used only when it
 * is unambiguous: one target column with that name in any case, not already
 * matched exactly by another source column. `"id"` and `"ID"` can be two
 * columns of one table, so neither may stand in for the other.
 */
export function autoMapColumns(sources: string[], targets: string[]): (string | null)[] {
    const exact = new Set(targets.filter((t) => sources.includes(t)));
    const byLower = new Map<string, string[]>();
    for (const t of targets) {
        const lower = t.toLowerCase();
        byLower.set(lower, [...(byLower.get(lower) ?? []), t]);
    }
    return sources.map((s) => {
        if (targets.includes(s)) return s;
        const candidates = byLower.get(s.toLowerCase()) ?? [];
        return candidates.length === 1 && !exact.has(candidates[0]) ? candidates[0] : null;
    });
}
