import type {DeleteImpact, DeleteImpactAction, DeleteImpactEntry} from '@/api/contract';
import type {DriverCapabilities} from '@/types/plugins';

/** How long a check may run before the dialog shows its loading state. */
export const DELETE_IMPACT_LOADING_DELAY_MS = 300;

/**
 * Whether to ask the backend for the delete impact. Matches the backend, which
 * needs a SQL dialect and then reports `unsupported` itself when the driver
 * can't list incoming foreign keys or their `ON DELETE` rule. A read-only
 * driver never deletes.
 */
export function supportsDeleteImpact(capabilities?: DriverCapabilities | null): boolean {
    return !!capabilities?.sql_dialect && !capabilities.readonly;
}

/**
 * Whether the delete stops at the impact dialog: something references the
 * rows, or the check could not run to the end. With nothing to report the
 * delete goes on as it did before the check existed.
 */
export function needsImpactConfirmation(impact: DeleteImpact): boolean {
    switch (impact.status) {
        case 'unsupported':
            return false;
        case 'checked':
            return impact.entries.length > 0;
        case 'tooManyRows':
        case 'timedOut':
            return true;
    }
}

const ACTION_ORDER: DeleteImpactAction[] = ['block', 'cascade', 'setNull', 'setDefault', 'unknown'];

/** Entries ordered for the dialog: blocking first, then by depth and table. */
export function sortImpactEntries(entries: DeleteImpactEntry[]): DeleteImpactEntry[] {
    return [...entries].sort(
        (a, b) =>
            ACTION_ORDER.indexOf(a.action) - ACTION_ORDER.indexOf(b.action) ||
            a.depth - b.depth ||
            a.table.localeCompare(b.table) ||
            a.constraint.localeCompare(b.constraint),
    );
}

/** Total rows per action, in dialog order, leaving out actions without rows. */
export function totalsByAction(
    entries: DeleteImpactEntry[],
): {action: DeleteImpactAction; rows: number}[] {
    return ACTION_ORDER.map((action) => ({
        action,
        rows: entries
            .filter((entry) => entry.action === action)
            .reduce((sum, entry) => sum + entry.rows, 0),
    })).filter((total) => total.rows > 0);
}

/** `schema.table` when the entry names a schema, else the table. */
export function impactTableName(entry: Pick<DeleteImpactEntry, 'schema' | 'table'>): string {
    return entry.schema ? `${entry.schema}.${entry.table}` : entry.table;
}
