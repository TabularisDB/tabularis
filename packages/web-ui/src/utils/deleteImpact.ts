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
 * rows, or the check could not run to the end (including a check that stopped
 * at a limit, or could not read every schema, before finding any rows). With nothing to report the delete goes
 * on as it did before the check existed.
 */
export function needsImpactConfirmation(impact: DeleteImpact): boolean {
    switch (impact.status) {
        case 'unsupported':
            return false;
        case 'checked':
            return impact.entries.length > 0 || impact.limitReached || impact.incomplete;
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

/** The pending edits of a tab that a grid submit writes. */
export interface PendingEdits {
    pendingChanges?: unknown;
    pendingDeletions?: unknown;
    pendingInsertions?: unknown;
    selectedRows?: unknown;
}

/**
 * Whether a tab, read again after the impact check, is still the active tab
 * and still holds the pending edits a submit collected before it (each is
 * replaced, never changed in place, when the user edits, undoes or rolls
 * back). A submit whose tab is gone, no longer active or changed meanwhile is
 * dropped rather than write stale edits or clean up and refresh another tab.
 */
export function pendingEditsUnchanged(
    before: PendingEdits,
    after: PendingEdits | undefined,
    stillActive: boolean,
): boolean {
    return (
        stillActive &&
        !!after &&
        after.pendingChanges === before.pendingChanges &&
        after.pendingDeletions === before.pendingDeletions &&
        after.pendingInsertions === before.pendingInsertions &&
        after.selectedRows === before.selectedRows
    );
}
