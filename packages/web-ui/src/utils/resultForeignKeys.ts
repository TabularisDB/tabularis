import type {ColumnSource} from '@/types/plugins';
import type {ForeignKey} from '@/types/schema';
import {getSourceTableKey, stripSqlNoise} from './columnEditability';
import {pickPrimaryForeignKeyByColumn} from './foreignKeys';

/**
 * True for a SELECT of named columns from tables and joins. MySQL reports a
 * subquery, CTE or `view.*` column by its base table, even after a rename.
 * Checked on the raw text, so no comment or string can hide those.
 */
export function canFollowResultForeignKeys(sql: string): boolean {
    return (
        /^[\s(]*SELECT\b/i.test(stripSqlNoise(sql)) &&
        (sql.match(/\bSELECT\b/gi) ?? []).length === 1 &&
        !/\b(?:UNION|INTERSECT|EXCEPT|TABLE)\b/i.test(sql) &&
        !hasWildcard(sql)
    );
}

/** A `*` other than `COUNT(*)`. */
function hasWildcard(sql: string): boolean {
    return sql.replace(/\(\s*\*\s*\)/g, '()').includes('*');
}

/**
 * Each result column's single-column foreign key, by grid label. Computed
 * columns, unloaded tables and labels used twice get none.
 */
export function pickResultForeignKeys(
    labels: readonly string[],
    sources: readonly (ColumnSource | null)[] | undefined,
    foreignKeys: ReadonlyMap<string, ForeignKey[]>,
): Map<string, ForeignKey> {
    const keysByTable = new Map<string, Map<string, ForeignKey>>();
    const result = new Map<string, ForeignKey>();
    if (sources?.length !== labels.length) return result;
    const sharedLabels = findSharedLabels(labels);
    labels.forEach((label, index) => {
        const source = sources[index];
        if (!source || sharedLabels.has(label)) return;
        const fk = tableKeysByColumn(keysByTable, source, foreignKeys).get(
            source.column.toLowerCase(),
        );
        if (fk) result.set(label, fk);
    });
    return result;
}

/** A source table's single-column foreign keys by lowercased column name, built once. */
function tableKeysByColumn(
    keysByTable: Map<string, Map<string, ForeignKey>>,
    source: ColumnSource,
    foreignKeys: ReadonlyMap<string, ForeignKey[]>,
): Map<string, ForeignKey> {
    const tableKey = getSourceTableKey(source);
    let byColumn = keysByTable.get(tableKey);
    if (!byColumn) {
        const picked = pickPrimaryForeignKeyByColumn(foreignKeys.get(tableKey));
        byColumn = new Map([...picked].map(([column, fk]) => [column.toLowerCase(), fk]));
        keysByTable.set(tableKey, byColumn);
    }
    return byColumn;
}

/** Labels that more than one column uses; the grid matches names case-insensitively. */
function findSharedLabels(labels: readonly string[]): Set<string> {
    const counts = new Map<string, number>();
    for (const label of labels) {
        const key = label.toLowerCase();
        counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return new Set(labels.filter((label) => (counts.get(label.toLowerCase()) ?? 0) > 1));
}
