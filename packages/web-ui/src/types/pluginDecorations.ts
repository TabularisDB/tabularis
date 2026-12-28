/**
 * Host-side types for declarative plugin decoration extension points.
 * Kept in sync with `packages/plugin-api/src/decorations.ts`.
 */

export type ColumnDecorationSlotName =
    'explorer.column.decoration' | 'data-grid.column-header.decoration';

export type DecorationSlotName = 'explorer.table.decoration' | ColumnDecorationSlotName;

export const DECORATION_SLOTS: ReadonlySet<string> = new Set<DecorationSlotName>([
    'explorer.table.decoration',
    'explorer.column.decoration',
    'data-grid.column-header.decoration',
]);

export function isDecorationSlot(slot: string): slot is DecorationSlotName {
    return DECORATION_SLOTS.has(slot);
}

export interface TableDecorationContext {
    connectionId: string;
    driver: string;
    schema: string | null;
    database: string | null;
    table: {
        name: string;
        comment?: string | null;
    };
}

export interface ColumnDecorationContext {
    connectionId: string;
    driver: string;
    schema: string | null;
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

export interface DecorationResult {
    secondaryText?: string;
    badge?: string;
    tooltip?: string;
}
