import type {ExplainNode, ExplainPlan} from './types';

/**
 * Version of the `actual_time_ms` convention. Version 2: a per-loop time for
 * every engine, which `computeExplainMetrics` multiplies by the loop count.
 * Before it, the MySQL parsers stored the total across loops.
 */
export const EXPLAIN_TIMING_VERSION = 2;

function perLoopNode(node: ExplainNode): ExplainNode {
    const loops = node.actual_loops;
    return {
        ...node,
        actual_time_ms:
            node.actual_time_ms != null && loops != null && loops > 0
                ? node.actual_time_ms / loops
                : node.actual_time_ms,
        children: node.children.map(perLoopNode),
    };
}

/**
 * Bring a plan built before `EXPLAIN_TIMING_VERSION` onto the current
 * convention: a saved snapshot, or a plan handed over by a window running an
 * older build. The MySQL parsers (MySQL text and MariaDB JSON alike, both under
 * the `mysql` engine) stored per-loop time x loops, so each node is divided by
 * its loop count. Plans of other engines already used per-loop times and are
 * only stamped. A stamped plan is returned unchanged, so this runs once.
 */
export function normalizePlanTimings(plan: ExplainPlan): ExplainPlan {
    if ((plan.timing_version ?? 1) >= EXPLAIN_TIMING_VERSION) return plan;
    if (plan.driver !== 'mysql' || !plan.root) {
        return {...plan, timing_version: EXPLAIN_TIMING_VERSION};
    }
    return {...plan, root: perLoopNode(plan.root), timing_version: EXPLAIN_TIMING_VERSION};
}
