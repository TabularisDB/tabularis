import type {ColumnSource} from '@/types/plugins';
import type {ForeignKey} from '@/types/schema';
import {
    countTableReferences,
    getSourceTableKey,
    listsTableAs,
    stripSqlNoise,
} from './columnEditability';
import {pickPrimaryForeignKeyByColumn} from './foreignKeys';
import {optionsFor, type DialectInput} from './sqlSplitter';
import {maskSqlComments} from './sqlSplitter/comments';

/**
 * The column sources a plain SELECT can follow, with null for a source whose
 * table the statement doesn't list under the reported alias and schema (an
 * unqualified table is in `defaultSchema`): MySQL reports a view column by its
 * base table, even after a rename. Undefined for any other
 * statement, as a subquery or CTE column is reported the same way. `dialect`
 * gives the comment rules, so a table in a MySQL `#` comment isn't listed.
 */
export function followableSources(
    sql: string,
    sources: readonly (ColumnSource | null)[] | undefined,
    defaultSchema?: string | null,
    dialect?: DialectInput,
): (ColumnSource | null)[] | undefined {
    if (!sources || !isPlainSelect(sql, dialect)) return undefined;
    return sources.map((source) =>
        source && isListedSource(sql, source, defaultSchema, dialect) ? source : null,
    );
}

/**
 * One SELECT with no set operation, counted on the raw text so no comment hides
 * one. Only comments may come before it.
 */
function isPlainSelect(sql: string, dialect: DialectInput): boolean {
    return (
        /^[\s(]*SELECT\b/i.test(stripSqlNoise(blankComments(sql, dialect))) &&
        (sql.match(/\bSELECT\b/gi) ?? []).length === 1 &&
        !/\b(?:UNION|INTERSECT|EXCEPT|TABLE)\b/i.test(sql)
    );
}

function isListedSource(
    sql: string,
    source: ColumnSource,
    defaultSchema: string | null | undefined,
    dialect: DialectInput,
): boolean {
    const {table, table_alias: alias, schema} = source;
    return alias
        ? listsTableAs(sql, {table, alias, schema}, defaultSchema, dialect)
        : [sql, blankComments(sql, dialect)].every((text) => countTableReferences(text, table) > 0);
}

/** The statement with the dialect's own comments (MySQL `#`) blanked. */
function blankComments(sql: string, dialect: DialectInput): string {
    return maskSqlComments(sql, optionsFor(dialect)).text;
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
    // The grid finds a column's key by its label, so a label two columns share gets none.
    const sharedLabels = findSharedLabels(labels);
    labels.forEach((label, index) => {
        const source = sources[index];
        if (!source || sharedLabels.has(label)) return;
        const fk = tableKeysByColumn(keysByTable, source, foreignKeys).get(source.column);
        if (fk) result.set(label, fk);
    });
    return result;
}

/** A source table's single-column foreign keys by column name, built once. */
function tableKeysByColumn(
    keysByTable: Map<string, Map<string, ForeignKey>>,
    source: ColumnSource,
    foreignKeys: ReadonlyMap<string, ForeignKey[]>,
): Map<string, ForeignKey> {
    const tableKey = getSourceTableKey(source);
    let byColumn = keysByTable.get(tableKey);
    if (!byColumn) {
        byColumn = pickPrimaryForeignKeyByColumn(foreignKeys.get(tableKey));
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
