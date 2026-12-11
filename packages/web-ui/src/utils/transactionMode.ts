/** How an editor tab commits its statements (#1745). */
import type {DriverCapabilities} from '@/types/plugins';
import type {Tab} from '@/types/editor';
import type {ConnectionEnvironment} from './environment';

export type TransactionMode = 'auto' | 'manual';

/**
 * Whether the editor offers Manual commit on a connection: only when the
 * driver declares `manual_commit`, and never on a read-only connection,
 * which runs every statement read-only and has nothing to commit.
 */
export type ManualCommitSupport = 'supported' | 'unsupported' | 'read-only';

export function manualCommitSupport(
    capabilities: DriverCapabilities | null | undefined,
): ManualCommitSupport {
    if (capabilities?.readonly) return 'read-only';
    return capabilities?.manual_commit ? 'supported' : 'unsupported';
}

/**
 * The mode of a connection that never chose one. Every environment starts in
 * auto-commit, production included, until #1745 settles whether production
 * connections should default to Manual commit as in DBeaver. Kept as the
 * single place to change that default.
 */
export function defaultTransactionMode(environment?: ConnectionEnvironment): TransactionMode {
    void environment;
    return 'auto';
}

/** The tab's own choice first, then the connection's, then the default. */
export function resolveTransactionMode(
    tabMode: TransactionMode | undefined,
    connectionMode: TransactionMode | undefined,
    environment: ConnectionEnvironment | undefined,
): TransactionMode {
    return tabMode ?? connectionMode ?? defaultTransactionMode(environment);
}

/** Only SQL consoles run in Manual commit, and only on a driver that supports it. */
export function runsInManualCommit(
    tabType: string,
    mode: TransactionMode,
    support: ManualCommitSupport,
): boolean {
    return tabType === 'console' && support === 'supported' && mode === 'manual';
}

/**
 * Whether a statement of the tab is in flight, which locks its mode: the
 * tab's own run, or the rerun of one of its result entries.
 */
export function tabIsRunning(tab: Pick<Tab, 'isLoading' | 'results'>): boolean {
    return !!tab.isLoading || !!tab.results?.some((entry) => entry.isLoading);
}
