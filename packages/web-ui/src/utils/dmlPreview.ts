import type {DriverCapabilities} from '@/types/plugins';
import {leadingKeyword} from './sqlSplitter/classify';

export type DmlPreviewKind = 'update' | 'delete';

export function supportsDmlPreview(capabilities?: DriverCapabilities | null): boolean {
    // Matches the backend, which checks `sql_dialect` only.
    return capabilities?.sql_dialect === 'postgres';
}

export function previewableStatementKind(sql: string): DmlPreviewKind | null {
    // DML preview is PostgreSQL-only (`supportsDmlPreview`), where block
    // comments nest.
    const keyword = leadingKeyword(sql, {nestedBlockComments: true});
    if (keyword === 'UPDATE') return 'update';
    if (keyword === 'DELETE') return 'delete';
    return null;
}

/** An exact row count, grouped the way the interface language writes numbers. */
export function formatRowCount(rows: number, language: string): string {
    return new Intl.NumberFormat(language).format(rows);
}

export function canShowPreviewAction(
    capabilities: DriverCapabilities | null | undefined,
    sql: string,
): boolean {
    return supportsDmlPreview(capabilities) && previewableStatementKind(sql) !== null;
}
