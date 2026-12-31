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
 * index that lists only columns and is neither partial nor deferrable. Mirrors
 * `unique_keys` in `src-tauri/src/application/import_row_modes.rs`, which checks
 * the key again.
 */
export function importKeys(columns: TableColumn[], indexes: Index[]): string[][] {
    const keys: string[][] = [];
    const primary = columns.filter((c) => c.is_pk).map((c) => c.name);
    const primaryIndexIneligible = indexes.some(
        (i) =>
            i.is_primary &&
            (i.is_expression || i.is_partial || i.is_deferrable || i.prefix_length != null),
    );
    if (primary.length > 0 && !primaryIndexIneligible) keys.push(primary);
    const names = [
        ...new Set(indexes.filter((i) => i.is_unique || i.is_primary).map((i) => i.name)),
    ];
    for (const name of names) {
        const parts = indexes.filter((i) => i.name === name);
        if (
            parts.some(
                (i) =>
                    i.is_expression || i.is_partial || i.is_deferrable || i.prefix_length != null,
            )
        )
            continue;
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
 *
 * `sources[i]` lists the names to try for column `i`: the header as the
 * source wrote it, then other forms of it (its sanitized name); an empty list
 * leaves the column unmapped. `taken` holds targets other columns already
 * use. Each target goes to one column at most.
 *
 * Every column's first name is tried exactly before any name is tried
 * ignoring case, so a column named `ID` gets the target `ID` even if another
 * column named `Id` comes first. The other forms are only tried ignoring case,
 * since a sanitized name is lowercased anyway. A case-insensitive match counts
 * only when it is unambiguous: `"id"` and `"ID"` can be two columns of one
 * table, so a source `Id` maps to neither of them.
 */
export function autoMapColumns(
    sources: string[][],
    targets: string[],
    taken: string[] = [],
): (string | null)[] {
    const used = new Set(taken);
    const byLower = new Map<string, string[]>();
    for (const t of targets) {
        const lower = t.toLowerCase();
        byLower.set(lower, [...(byLower.get(lower) ?? []), t]);
    }
    const exact = (name: string) => (targets.includes(name) ? name : undefined);
    const ignoringCase = (name: string) => {
        const candidates = byLower.get(name.toLowerCase()) ?? [];
        return candidates.length === 1 ? candidates[0] : undefined;
    };

    const result: (string | null)[] = sources.map(() => null);
    const claim = (i: number, target: string | undefined) => {
        if (result[i] !== null || target === undefined || used.has(target)) return;
        result[i] = target;
        used.add(target);
    };
    sources.forEach((names, i) => {
        if (names.length > 0) claim(i, exact(names[0]));
    });
    const depth = Math.max(0, ...sources.map((names) => names.length));
    for (let level = 0; level < depth; level++) {
        sources.forEach((names, i) => {
            if (level < names.length) claim(i, ignoringCase(names[level]));
        });
    }
    return result;
}
