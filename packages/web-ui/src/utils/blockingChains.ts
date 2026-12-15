import type {ServerSession, ServerSessionWait} from '@/api/contract';
import type {DriverCapabilities} from '@/types/plugins';

export interface BlockingIndex {
    sessionsById: Map<string, ServerSession>;
    /** Direct blocker session IDs for each waiting session (deduplicated, sorted). */
    blockersBySession: Map<string, string[]>;
    /** Direct waiting session IDs blocked by each blocker session (deduplicated, sorted). */
    blockingBySession: Map<string, string[]>;
}

export interface BlockingChainNode {
    sessionId: string;
    session: ServerSession | null;
    /** Direct blockers reported for this node. */
    directBlockers: string[];
    /** True when this node is not present in the current session snapshot. */
    isMissing: boolean;
    /** True when this node participates in a wait cycle. */
    isCycleMember: boolean;
    /**
     * True when this visible node is reached upstream from the starting session,
     * has no reported blockers of its own, and is not part of a cycle.
     */
    isHead: boolean;
}

export interface BlockingChainTrace {
    startSessionId: string;
    /** Direct blockers of `startSessionId`. */
    directBlockers: string[];
    /** Direct sessions waiting on `startSessionId`. */
    directBlocked: string[];
    /** Upstream traversal nodes starting at `startSessionId` (breadth-first order). */
    nodes: BlockingChainNode[];
    /** Visible upstream sessions with no reported blockers and not in a cycle. */
    headIds: string[];
    /** Session IDs participating in any cycle reachable from `startSessionId`. */
    cycleSessionIds: string[];
    /** Referenced blocker IDs absent from the current session list. */
    missingBlockerIds: string[];
    hasCycle: boolean;
}

export function supportsServerSessionBlockingChains(
    capabilities: DriverCapabilities | null | undefined,
): boolean {
    return capabilities?.server_session_blocking_chains === true;
}

function compareSessionIds(a: string, b: string): number {
    return a.localeCompare(b, undefined, {numeric: true, sensitivity: 'base'});
}

/**
 * Build a read-only wait relationship index strictly from reported wait edges.
 * Ignores blank IDs and self-edges without inventing any relationships.
 */
export function buildBlockingIndex(
    sessions: readonly ServerSession[],
    waits: readonly ServerSessionWait[],
): BlockingIndex {
    const sessionsById = new Map<string, ServerSession>();
    for (const session of sessions) {
        sessionsById.set(session.id, session);
    }

    const blockersSets = new Map<string, Set<string>>();
    const blockingSets = new Map<string, Set<string>>();

    for (const wait of waits) {
        const waiting = wait.waiting_session_id.trim();
        const blocking = wait.blocking_session_id.trim();
        if (!waiting || !blocking || waiting === blocking) continue;

        let blockers = blockersSets.get(waiting);
        if (!blockers) {
            blockers = new Set<string>();
            blockersSets.set(waiting, blockers);
        }
        blockers.add(blocking);

        let blocked = blockingSets.get(blocking);
        if (!blocked) {
            blocked = new Set<string>();
            blockingSets.set(blocking, blocked);
        }
        blocked.add(waiting);
    }

    const blockersBySession = new Map<string, string[]>();
    for (const [id, set] of blockersSets) {
        blockersBySession.set(id, Array.from(set).sort(compareSessionIds));
    }

    const blockingBySession = new Map<string, string[]>();
    for (const [id, set] of blockingSets) {
        blockingBySession.set(id, Array.from(set).sort(compareSessionIds));
    }

    return {sessionsById, blockersBySession, blockingBySession};
}

/**
 * Trace upstream blocking chains from `startSessionId` using only reported wait
 * relationships. Handles multiple blockers, cycles, and missing sessions without
 * inventing a root.
 */
export function traceBlockingChain(
    startSessionId: string,
    index: BlockingIndex,
): BlockingChainTrace {
    const directBlockers = index.blockersBySession.get(startSessionId) ?? [];
    const directBlocked = index.blockingBySession.get(startSessionId) ?? [];

    const visited = new Set<string>();
    const path: string[] = [];
    const pathIndex = new Map<string, number>();
    const cycleSet = new Set<string>();
    const missingSet = new Set<string>();
    const headSet = new Set<string>();

    const dfs = (id: string) => {
        const existingIdx = pathIndex.get(id);
        if (existingIdx !== undefined) {
            for (let i = existingIdx; i < path.length; i += 1) {
                cycleSet.add(path[i]);
            }
            return;
        }
        if (visited.has(id)) return;
        visited.add(id);

        const session = index.sessionsById.get(id);
        if (!session) {
            missingSet.add(id);
            return;
        }

        const blockers = index.blockersBySession.get(id) ?? [];
        if (blockers.length === 0) {
            if (id !== startSessionId) {
                headSet.add(id);
            }
            return;
        }

        pathIndex.set(id, path.length);
        path.push(id);
        for (const blockerId of blockers) {
            dfs(blockerId);
        }
        path.pop();
        pathIndex.delete(id);
    };

    dfs(startSessionId);

    // Never nominate a cycle member as a root/head.
    for (const cycleId of cycleSet) {
        headSet.delete(cycleId);
    }

    // Build deterministic BFS node order starting from `startSessionId` for display.
    const nodes: BlockingChainNode[] = [];
    const seen = new Set<string>([startSessionId]);
    const queue: string[] = [startSessionId];
    while (queue.length > 0) {
        const id = queue.shift()!;
        const session = index.sessionsById.get(id) ?? null;
        const blockers = session ? (index.blockersBySession.get(id) ?? []) : [];
        nodes.push({
            sessionId: id,
            session,
            directBlockers: blockers,
            isMissing: session === null,
            isCycleMember: cycleSet.has(id),
            isHead: headSet.has(id),
        });
        for (const blockerId of blockers) {
            if (!seen.has(blockerId)) {
                seen.add(blockerId);
                queue.push(blockerId);
            }
        }
    }

    return {
        startSessionId,
        directBlockers,
        directBlocked,
        nodes,
        headIds: Array.from(headSet).sort(compareSessionIds),
        cycleSessionIds: Array.from(cycleSet).sort(compareSessionIds),
        missingBlockerIds: Array.from(missingSet).sort(compareSessionIds),
        hasCycle: cycleSet.size > 0,
    };
}
