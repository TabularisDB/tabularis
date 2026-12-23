import type {ForeignKey} from '@/types/schema';
import type {DriverCapabilities, PluginManifest} from '@/types/plugins';
import {isMysqlDialect, isPostgresDialect, quoteIdentifier} from './identifiers';
import {quoteSqlStringWithStyle, sqlBooleanLiteral, stringEscapeStyle} from './sqlLiteral';

const NUMERIC_TYPE_KEYWORDS = [
    'int',
    'decimal',
    'numeric',
    'real',
    'double',
    'float',
    'serial',
    'number',
    'money',
    'bit',
];

/**
 * Returns a map of column name → primary foreign key.
 *
 * V1 limitation: only single-column FKs are included. FKs that share a
 * `name` (constraint name) with one or more other entries are treated as
 * composite and skipped. When the same source column is referenced by
 * multiple distinct single-column FKs, the first occurrence wins so the
 * mapping stays deterministic across renders.
 */
export function pickPrimaryForeignKeyByColumn(
    fks: ForeignKey[] | undefined | null,
): Map<string, ForeignKey> {
    const result = new Map<string, ForeignKey>();
    if (!fks || fks.length === 0) return result;

    const byConstraint = new Map<string, ForeignKey[]>();
    for (const fk of fks) {
        const list = byConstraint.get(fk.name) ?? [];
        list.push(fk);
        byConstraint.set(fk.name, list);
    }

    for (const [, group] of byConstraint) {
        if (group.length !== 1) continue;
        const fk = group[0];
        if (!result.has(fk.column_name)) {
            result.set(fk.column_name, fk);
        }
    }
    return result;
}

/**
 * Returns true when the cell value can be used to navigate to a referenced row.
 * Null, undefined, and empty strings are not navigable.
 */
export function isForeignKeyValueNavigable(value: unknown): boolean {
    return value !== null && value !== undefined && value !== '';
}

/**
 * Schema that holds the FK's referenced table: the driver-reported
 * `ref_schema` when present, otherwise the source table's schema (drivers and
 * plugins that don't report it, or same-schema FKs).
 */
export function getReferencedSchema(
    fk: Pick<ForeignKey, 'ref_schema'>,
    sourceSchema?: string | null,
): string | undefined {
    return fk.ref_schema || sourceSchema || undefined;
}

/** Whether the FK points to a table outside the source table's schema or database. */
export function isCrossSchemaForeignKey(
    fk: Pick<ForeignKey, 'ref_schema'>,
    sourceSchema?: string | null,
): boolean {
    return !!fk.ref_schema && fk.ref_schema !== sourceSchema;
}

/**
 * Text for the column header tooltip: `schema.table.column`, with the schema
 * only when the driver reports one, followed by the constraint name.
 */
export function formatForeignKeyReference(fk: ForeignKey, driver?: string | null): string {
    const target = [fk.ref_schema, fk.ref_table, fk.ref_column].filter(Boolean).join('.');
    // SQLite has no constraint names; the driver synthesizes `fk_<id>_<table>`.
    // Only hidden for SQLite so a real constraint with that shape elsewhere stays.
    const generated =
        driver === 'sqlite' &&
        /^fk_\d+_/.test(fk.name ?? '') &&
        fk.name === `fk_${fk.name.split('_')[1]}_${fk.ref_table}`;
    return fk.name && !generated ? `${target} (${fk.name})` : target;
}

export interface ForeignKeyPreviewOptions {
    isPendingDelete?: boolean;
    isInsertion?: boolean;
}

/**
 * Returns the FK for a cell when preview/navigation should be offered.
 * Returns null when the related-record panel should close or no FK action applies.
 */
export function getForeignKeyForPreview(
    columnName: string,
    value: unknown,
    fksByColumn: Map<string, ForeignKey>,
    options?: ForeignKeyPreviewOptions,
): ForeignKey | null {
    if (options?.isPendingDelete || options?.isInsertion) {
        return null;
    }
    const fk = fksByColumn.get(columnName);
    if (!fk || !isForeignKeyValueNavigable(value)) {
        return null;
    }
    return fk;
}

/**
 * Build a WHERE-clause fragment that filters the referenced table by the FK value.
 * Output: `"ref_col" = 42` or `"ref_col" = 'escaped''value'`.
 *
 * `sourceColumnType` is the data type of the *source* column the user clicked on.
 * In well-formed schemas it matches the referenced column type, so we use it to
 * decide whether to emit the value unquoted (numeric) or quoted (string).
 */
export function buildForeignKeyFilterClause(
    fk: ForeignKey,
    value: unknown,
    driver: string | PluginManifest | DriverCapabilities | null | undefined,
    sourceColumnType?: string,
): string {
    const col = quoteIdentifier(fk.ref_column, driver);
    return `${col} = ${formatSqlValueForColumnComparison(value, driver, sourceColumnType)}`;
}

export function isNumericColumnType(type: string | undefined): boolean {
    if (!type) return false;
    const lower = type.toLowerCase();
    return NUMERIC_TYPE_KEYWORDS.some((kw) => lower.includes(kw));
}

export function formatSqlValueForFilter(
    value: unknown,
    columnType?: string,
    driver?: string | PluginManifest | DriverCapabilities | null,
): string {
    if (typeof value === 'number' || typeof value === 'bigint') {
        return String(value);
    }
    if (typeof value === 'boolean') {
        // TRUE/FALSE unless the driver declares `sql_syntax.boolean_literals`.
        return sqlBooleanLiteral(value, driver);
    }
    const str = String(value);
    if (isNumericColumnType(columnType) && /^-?\d+(\.\d+)?$/.test(str)) {
        return str;
    }
    const style = stringEscapeStyle(driver);
    if (style === 'mysql' && (str.includes('\\') || str.includes('\0'))) {
        // MySQL changes the meaning of backslash escapes with sql_mode.
        // A UTF-8 hexadecimal text literal has the same bytes in both modes.
        const hex = Array.from(new TextEncoder().encode(str), (byte) =>
            byte.toString(16).padStart(2, '0'),
        ).join('');
        return `_utf8mb4 X'${hex}'`;
    }
    return quoteSqlStringWithStyle(str, style === 'backslash' ? style : 'standard');
}

export function isMysqlFloatColumn(
    driver: string | PluginManifest | DriverCapabilities | null | undefined,
    columnType?: string,
): boolean {
    return isMysqlDialect(driver) && /^float(?:\s+unsigned)?$/i.test(columnType?.trim() ?? '');
}

/** Formats a filter literal at the column's comparison precision. */
export function formatSqlValueForColumnComparison(
    value: unknown,
    driver: string | PluginManifest | DriverCapabilities | null | undefined,
    columnType?: string,
): string {
    if (
        isMysqlFloatColumn(driver, columnType) &&
        typeof value === 'number' &&
        Number.isFinite(value)
    ) {
        // MySQL compares FLOAT as DOUBLE, so the shortest decimal misses the
        // stored value. CAST(? AS FLOAT) needs MySQL 8.0.17+.
        const widened = Math.fround(value);
        if (Number.isFinite(widened)) return String(widened);
    }
    const literal = formatSqlValueForFilter(value, columnType, driver);
    const isPostgresReal =
        isPostgresDialect(driver) && /^(real|float4)$/i.test(columnType?.trim() ?? '');
    return isPostgresReal ? `CAST(${literal} AS real)` : literal;
}
