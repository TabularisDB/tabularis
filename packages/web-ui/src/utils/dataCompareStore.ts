/**
 * The running and finished comparison of each compare tab. It lives outside
 * the components: a tab unmounts when another connection becomes active, and
 * its comparison goes on.
 */
import type {
    TypedCommandCaller,
    CompareSelection,
    DataCompareResult,
    DiffKind,
} from '@/api/contract';
import type {EventPayload} from '@/api/events';
import {buildCompareRequest, defaultSelection, DIFF_KINDS, type CompareConfig} from './dataCompare';
import {toErrorMessage} from './errors';

/** Comparing large tables takes minutes. The user can always cancel. */
const COMPARE_DEADLINE_MS = 6 * 60 * 60 * 1_000;

export type CompareProgress = EventPayload<'data_compare_progress'>;

export interface CompareSession {
    run: {compareId: string; progress: CompareProgress | null; cancelling: boolean} | null;
    /** With the config it was made from, which the tab may have left behind. */
    result: {value: DataCompareResult; config: CompareConfig} | null;
    error: string | null;
    /** The last run was stopped by the user. */
    cancelled: boolean;
    kinds: readonly DiffKind[];
    selection: CompareSelection;
}

const IDLE: CompareSession = {
    run: null,
    result: null,
    error: null,
    cancelled: false,
    kinds: DIFF_KINDS,
    selection: defaultSelection(),
};

const sessions = new Map<string, CompareSession>();
const listeners = new Set<() => void>();

export function getCompareSession(tabId: string): CompareSession {
    return sessions.get(tabId) ?? IDLE;
}

export function subscribeCompareSessions(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function updateCompareSession(tabId: string, change: Partial<CompareSession>): void {
    sessions.set(tabId, {...getCompareSession(tabId), ...change});
    listeners.forEach((listener) => listener());
}

function release(client: TypedCommandCaller, compareId: string | undefined): void {
    if (!compareId) return;
    client.call('release_data_compare', {compareId}).catch(() => {
        // The backend drops old comparisons by itself.
    });
}

export function reportCompareProgress(progress: CompareProgress): void {
    for (const [tabId, session] of sessions) {
        if (session.run?.compareId !== progress.compare_id) continue;
        updateCompareSession(tabId, {run: {...session.run, progress}});
        return;
    }
}

export async function startCompare(
    client: TypedCommandCaller,
    tabId: string,
    config: CompareConfig,
): Promise<void> {
    const before = getCompareSession(tabId);
    if (before.run) return;
    const compareId = crypto.randomUUID();
    updateCompareSession(tabId, {
        run: {compareId, progress: null, cancelling: false},
        error: null,
        cancelled: false,
    });
    let change: Partial<CompareSession>;
    let kept = false;
    try {
        const value = await client.call(
            'run_data_compare',
            {request: {...buildCompareRequest(config), compareId}},
            {deadlineMs: COMPARE_DEADLINE_MS},
        );
        kept = value.status === 'completed';
        change = kept
            ? {
                  result: {value, config},
                  selection: defaultSelection(),
                  // With nothing to show of a kind, showing it would only hide the others.
                  kinds: DIFF_KINDS,
              }
            : {cancelled: true};
    } catch (failure) {
        change = {error: toErrorMessage(failure)};
    }
    // The tab was closed, or started over, while this ran.
    if (getCompareSession(tabId).run?.compareId !== compareId) {
        if (kept) release(client, compareId);
        return;
    }
    if (kept) release(client, before.result?.value.reference.compareId);
    updateCompareSession(tabId, {...change, run: null});
}

export async function cancelCompare(client: TypedCommandCaller, tabId: string): Promise<void> {
    const {run} = getCompareSession(tabId);
    if (!run || run.cancelling) return;
    updateCompareSession(tabId, {run: {...run, cancelling: true}});
    try {
        await client.call('cancel_data_compare', {compareId: run.compareId});
    } catch {
        // It ended in the meantime; `startCompare` reports how.
        const now = getCompareSession(tabId).run;
        if (now?.compareId === run.compareId) {
            updateCompareSession(tabId, {run: {...now, cancelling: false}});
        }
    }
}

/** For tabs that were closed: stops what runs and frees what was kept. */
export function forgetCompareSessions(client: TypedCommandCaller, tabIds: string[]): void {
    for (const tabId of tabIds) {
        const session = sessions.get(tabId);
        if (!session) continue;
        sessions.delete(tabId);
        if (session.run) {
            client.call('cancel_data_compare', {compareId: session.run.compareId}).catch(() => {});
        }
        release(client, session.result?.value.reference.compareId);
    }
}
