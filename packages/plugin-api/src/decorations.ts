/**
 * Declarative decoration extension points.
 *
 * Unlike UI slots (which render React inside a sandboxed iframe), decoration
 * providers return plain data (secondary text, badge, tooltip) and the host
 * renders it with its own components.
 */

export interface TableDecorationContext {
    connectionId: string;
    driver: string;
    /**
     * Schema name for schema-based drivers (e.g. PostgreSQL `"public"`), or the
     * selected database name for flat multi-database drivers without schemas
     * (e.g. MySQL `"shop"`), matching Explorer pin and filter scopes.
     */
    schema: string | null;
    /**
     * Database name for nested multi-database trees (e.g. PostgreSQL multi-DB).
     * `null` for single-database connections and flat multi-database drivers
     * whose database name is carried in `schema`.
     */
    database: string | null;
    table: {
        name: string;
        comment?: string | null;
    };
}

export interface ColumnDecorationContext {
    connectionId: string;
    driver: string;
    /**
     * Schema name for schema-based drivers (e.g. PostgreSQL `"public"`), or the
     * selected database name for flat multi-database drivers without schemas
     * (e.g. MySQL `"shop"`).
     */
    schema: string | null;
    /**
     * Database name for nested multi-database trees (e.g. PostgreSQL multi-DB).
     * `null` for single-database connections and flat multi-database drivers
     * whose database name is carried in `schema`.
     */
    database: string | null;
    tableName: string;
    column: {
        name: string;
        data_type: string;
        is_pk: boolean;
        is_nullable: boolean;
        comment?: string | null;
    };
}

export type DecorationContextMap = {
    'explorer.table.decoration': TableDecorationContext;
    'explorer.column.decoration': ColumnDecorationContext;
    'data-grid.column-header.decoration': ColumnDecorationContext;
};

export type ColumnDecorationSlotName =
    'explorer.column.decoration' | 'data-grid.column-header.decoration';

export type DecorationSlotName = keyof DecorationContextMap;

export interface DecorationResult {
    secondaryText?: string;
    badge?: string;
    tooltip?: string;
}

export type DecorationResolver<S extends DecorationSlotName> = (
    context: DecorationContextMap[S],
) => DecorationResult | null | undefined | Promise<DecorationResult | null | undefined>;

export interface DecorationDefinition<S extends DecorationSlotName = DecorationSlotName> {
    readonly __decorationSlot: S;
    readonly resolve: DecorationResolver<S>;
}

/**
 * Declare a declarative decoration provider for a supported host extension point.
 *
 * ```ts
 * import {defineDecoration} from '@tabularis/plugin-api';
 *
 * export default defineDecoration('explorer.table.decoration', ({table}) =>
 *     table.comment ? {secondaryText: table.comment, tooltip: table.comment} : null,
 * );
 * ```
 */
export function defineDecoration<S extends DecorationSlotName>(
    slot: S,
    resolve: DecorationResolver<S>,
): DecorationDefinition<S> {
    return {__decorationSlot: slot, resolve} as const;
}
