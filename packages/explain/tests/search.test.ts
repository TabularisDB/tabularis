import {describe, it, expect} from 'vitest';
import {findExplainSearchMatches} from '../src/search';
import {explainPlanToFlow, withExplainSearch, type ExplainPlanNodeData} from '../src/flow';
import type {ExplainNode, ExplainPlan} from '../src/types';

function makeNode(overrides: Partial<ExplainNode> = {}): ExplainNode {
    return {
        id: 'node_0',
        node_type: 'Seq Scan',
        relation: null,
        startup_cost: null,
        total_cost: null,
        plan_rows: null,
        actual_rows: null,
        actual_time_ms: null,
        actual_loops: null,
        buffers_hit: null,
        buffers_read: null,
        filter: null,
        index_condition: null,
        join_type: null,
        hash_condition: null,
        extra: {},
        children: [],
        ...overrides,
    };
}

// Two scans of order_items on separate branches, one reached through an index.
const root = makeNode({
    id: 'join',
    node_type: 'Hash Join',
    children: [
        makeNode({id: 'scan_a', node_type: 'Seq Scan', relation: 'order_items'}),
        makeNode({
            id: 'sort',
            node_type: 'Sort',
            children: [
                makeNode({
                    id: 'scan_b',
                    node_type: 'Index Scan',
                    relation: 'order_items',
                    index_condition: '(order_id = o.id)',
                }),
                makeNode({id: 'scan_c', node_type: 'Seq Scan', relation: 'orders'}),
            ],
        }),
    ],
});

describe('findExplainSearchMatches', () => {
    it('finds every occurrence of a repeated relation, in plan order', () => {
        expect(findExplainSearchMatches(root, 'order_items')).toEqual(['scan_a', 'scan_b']);
    });

    it('matches case-insensitively', () => {
        expect(findExplainSearchMatches(root, 'ORDER_ITEMS')).toEqual(['scan_a', 'scan_b']);
        expect(findExplainSearchMatches(root, 'hash join')).toEqual(['join']);
    });

    it('matches operator names, relations and index conditions', () => {
        expect(findExplainSearchMatches(root, 'Index Scan')).toEqual(['scan_b']);
        expect(findExplainSearchMatches(root, 'orders')).toEqual(['scan_c']);
        expect(findExplainSearchMatches(root, 'order')).toEqual(['scan_a', 'scan_b', 'scan_c']);
        expect(findExplainSearchMatches(root, 'order_id =')).toEqual(['scan_b']);
    });

    it('treats the query as literal text, not a pattern', () => {
        expect(findExplainSearchMatches(root, '(order_id = o.id)')).toEqual(['scan_b']);
        expect(findExplainSearchMatches(root, '.*')).toEqual([]);
        expect(findExplainSearchMatches(root, 'o.id')).toEqual(['scan_b']);
        expect(findExplainSearchMatches(root, 'o?id')).toEqual([]);
    });

    it('returns nothing for an empty, blank or unmatched query', () => {
        expect(findExplainSearchMatches(root, '')).toEqual([]);
        expect(findExplainSearchMatches(root, '   ')).toEqual([]);
        expect(findExplainSearchMatches(root, 'customers')).toEqual([]);
    });

    it('ignores surrounding whitespace in the query', () => {
        expect(findExplainSearchMatches(root, '  sort  ')).toEqual(['sort']);
    });

    it('skips fields a node does not have', () => {
        const bare = makeNode({node_type: 'Result'});
        expect(findExplainSearchMatches(bare, 'null')).toEqual([]);
        expect(findExplainSearchMatches(bare, 'result')).toEqual(['node_0']);
    });

    it('does not search fields it was not asked to', () => {
        const filtered = makeNode({filter: 'status = 99', extra: {note: 'status'}});
        expect(findExplainSearchMatches(filtered, 'status')).toEqual([]);
    });
});

describe('withExplainSearch', () => {
    const plan: ExplainPlan = {
        root,
        planning_time_ms: null,
        execution_time_ms: null,
        original_query: 'SELECT 1',
        driver: 'postgres',
        has_analyze_data: false,
        raw_output: null,
    };
    const stateOf = (nodes: ReturnType<typeof explainPlanToFlow>['nodes']) =>
        Object.fromEntries(nodes.map((n) => [n.id, (n.data as ExplainPlanNodeData).searchMatch]));

    it('starts with no node marked', () => {
        const {nodes} = explainPlanToFlow(plan);
        expect(Object.values(stateOf(nodes)).every((s) => s === null)).toBe(true);
    });

    it('marks matches, and the current one apart from the others', () => {
        const {nodes} = explainPlanToFlow(plan);
        const marked = withExplainSearch(nodes, {
            matchIds: new Set(['scan_a', 'scan_b']),
            currentId: 'scan_b',
        });
        expect(stateOf(marked)).toEqual({
            join: null,
            scan_a: 'match',
            sort: null,
            scan_b: 'current',
            scan_c: null,
        });
    });

    it('keeps the positions of nodes that were moved, and every node', () => {
        const {nodes} = explainPlanToFlow(plan);
        const dragged = nodes.map((n) => ({...n, position: {x: 1234, y: 5678}}));

        const marked = withExplainSearch(dragged, {
            matchIds: new Set(['scan_a']),
            currentId: 'scan_a',
        });

        expect(marked.map((n) => n.id)).toEqual(nodes.map((n) => n.id));
        expect(marked.every((n) => n.position.x === 1234 && n.position.y === 5678)).toBe(true);
    });

    it('returns an unchanged node as it was, and clears marks when the search is empty', () => {
        const {nodes} = explainPlanToFlow(plan);
        const marked = withExplainSearch(nodes, {
            matchIds: new Set(['scan_a']),
            currentId: 'scan_a',
        });
        expect(marked.find((n) => n.id === 'join')).toBe(nodes.find((n) => n.id === 'join'));

        const cleared = withExplainSearch(marked, {matchIds: new Set(), currentId: null});
        expect(Object.values(stateOf(cleared)).every((s) => s === null)).toBe(true);
    });
});
