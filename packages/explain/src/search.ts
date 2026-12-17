/**
 * Plan search: which nodes of a parsed plan match a piece of text.
 *
 * Pure and synchronous. It only reads the parsed plan, so searching never
 * re-runs the statement and never reaches an AI service.
 */
import type {ExplainNode} from './types';
import {flattenExplainNodes} from './plan';

/** The parsed fields a search looks at, in the order the node shows them. */
function searchableFields(node: ExplainNode): Array<string | null> {
    return [node.node_type, node.relation, node.index_condition];
}

/**
 * Ids of the nodes whose operator name, relation or index condition contains
 * `query` as literal text, ignoring case. The ids follow the plan's own
 * (depth-first) order, so a repeated name yields one id per occurrence.
 *
 * Surrounding whitespace in `query` is ignored and an empty query matches
 * nothing. Fields a node does not have are skipped.
 */
export function findExplainSearchMatches(root: ExplainNode, query: string): string[] {
    const needle = query.trim().toLowerCase();
    if (!needle) return [];

    return flattenExplainNodes(root)
        .filter((node) =>
            searchableFields(node).some(
                (field) => field != null && field.toLowerCase().includes(needle),
            ),
        )
        .map((node) => node.id);
}
