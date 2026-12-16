import {describe, it, expect} from 'vitest';
import {
    findExplainNode,
    flattenExplainNodes,
    getNodeCostStyle,
    formatCost,
    formatRatio,
    formatTime,
    formatRows,
    getExplainDriverLegend,
    getExplainPlanSummary,
    getHeatBarClass,
    getMaxCost,
    getMaxTime,
    getRowEstimateRatio,
    getRowEstimateGap,
    getExplainTableRow,
    getExplainTableRows,
} from '../src/plan';
import {computeExplainMetrics} from '../src/metrics';
import type {ExplainNode, ExplainPlan} from '../src/types';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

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

function makePlan(overrides: Partial<ExplainPlan> = {}): ExplainPlan {
    return {
        root: makeNode(),
        planning_time_ms: null,
        execution_time_ms: null,
        original_query: 'SELECT 1',
        driver: 'postgres',
        has_analyze_data: false,
        raw_output: null,
        ...overrides,
    };
}

describe('plan', () => {
    describe('getNodeCostStyle', () => {
        it('should return green for low cost', () => {
            const style = getNodeCostStyle(10, 100);
            expect(style.border).toBe('border-l-accent-success');
            expect(style.headerBg).toBe('bg-accent-success/10');
        });

        it('should return yellow for medium cost', () => {
            const style = getNodeCostStyle(40, 100);
            expect(style.border).toBe('border-l-accent-warning');
            expect(style.headerBg).toBe('bg-accent-warning/10');
        });

        it('should return red for high cost', () => {
            const style = getNodeCostStyle(80, 100);
            expect(style.border).toBe('border-l-accent-error');
            expect(style.headerBg).toBe('bg-accent-error/10');
        });

        it('should handle zero maxCost', () => {
            expect(getNodeCostStyle(0, 0).border).toBe('border-l-accent-success');
        });

        it('should handle cost equal to maxCost', () => {
            expect(getNodeCostStyle(100, 100).border).toBe('border-l-accent-error');
        });

        it('should return green at exactly 19%', () => {
            expect(getNodeCostStyle(19, 100).border).toBe('border-l-accent-success');
        });

        it('should return yellow at exactly 20%', () => {
            expect(getNodeCostStyle(20, 100).border).toBe('border-l-accent-warning');
        });

        it('should return red at exactly 60%', () => {
            expect(getNodeCostStyle(60, 100).border).toBe('border-l-accent-error');
        });
    });

    // ---------------------------------------------------------------------------
    // formatCost
    // ---------------------------------------------------------------------------

    describe('formatCost', () => {
        it('should format small numbers with 2 decimals', () => {
            expect(formatCost(0.05)).toBe('0.05');
        });

        it('should format numbers >= 1 with 1 decimal', () => {
            expect(formatCost(3.14)).toBe('3.1');
        });

        it('should format numbers >= 100 with no decimals', () => {
            expect(formatCost(123.456)).toBe('123');
        });

        it('should format thousands with K suffix', () => {
            expect(formatCost(1500)).toBe('1.5K');
        });

        it('should format millions with M suffix', () => {
            expect(formatCost(2500000)).toBe('2.5M');
        });
    });

    // ---------------------------------------------------------------------------
    // formatTime
    // ---------------------------------------------------------------------------

    describe('formatTime', () => {
        it('should show ms for values >= 1ms', () => {
            expect(formatTime(5.67)).toBe('5.67 ms');
        });

        it('should show s for values >= 1000ms', () => {
            expect(formatTime(1500)).toBe('1.50 s');
        });

        it('should show us for sub-millisecond values', () => {
            expect(formatTime(0.05)).toBe('50 us');
        });
    });

    // ---------------------------------------------------------------------------
    // formatRows
    // ---------------------------------------------------------------------------

    describe('formatRows', () => {
        it('should show K suffix for thousands', () => {
            expect(formatRows(1500)).toBe('1.5K');
        });

        it('should show M suffix for millions', () => {
            expect(formatRows(3400000)).toBe('3.4M');
        });

        it('should show plain number for small values', () => {
            expect(formatRows(42)).toBe('42');
        });

        it('should show zero', () => {
            expect(formatRows(0)).toBe('0');
        });
    });

    describe('formatRatio', () => {
        it('should format small ratios with 2 decimals', () => {
            expect(formatRatio(2.345)).toBe('2.35x');
        });

        it('should format large ratios with 1 decimal or integer precision', () => {
            expect(formatRatio(12.34)).toBe('12.3x');
            expect(formatRatio(120.34)).toBe('120x');
        });
    });

    // ---------------------------------------------------------------------------
    // getMaxCost
    // ---------------------------------------------------------------------------

    describe('getMaxCost', () => {
        it('should return root cost for leaf node', () => {
            expect(getMaxCost(makeNode({total_cost: 50}))).toBe(50);
        });

        it('should find max cost across tree', () => {
            const child = makeNode({id: 'node_1', total_cost: 100});
            const root = makeNode({id: 'node_0', total_cost: 50, children: [child]});
            expect(getMaxCost(root)).toBe(100);
        });

        it('should return 0 when no costs are set', () => {
            expect(getMaxCost(makeNode())).toBe(0);
        });

        it('should handle nested children with varying costs', () => {
            const grandchild = makeNode({id: 'node_2', total_cost: 200});
            const child = makeNode({id: 'node_1', total_cost: 50, children: [grandchild]});
            const root = makeNode({id: 'node_0', total_cost: 10, children: [child]});
            expect(getMaxCost(root)).toBe(200);
        });
    });

    // ---------------------------------------------------------------------------
    // getMaxTime
    // ---------------------------------------------------------------------------

    describe('getMaxTime', () => {
        it('should return root time for leaf node', () => {
            expect(getMaxTime(makeNode({actual_time_ms: 10}))).toBe(10);
        });

        it('should find max time across tree', () => {
            const child = makeNode({id: 'node_1', actual_time_ms: 50});
            const root = makeNode({id: 'node_0', actual_time_ms: 5, children: [child]});
            expect(getMaxTime(root)).toBe(50);
        });

        it('should return 0 when no times are set', () => {
            expect(getMaxTime(makeNode())).toBe(0);
        });
    });

    describe('flattenExplainNodes', () => {
        it('should flatten a tree in traversal order', () => {
            const grandchild = makeNode({id: 'node_2'});
            const child = makeNode({id: 'node_1', children: [grandchild]});
            const root = makeNode({id: 'node_0', children: [child]});

            expect(flattenExplainNodes(root).map((node) => node.id)).toEqual([
                'node_0',
                'node_1',
                'node_2',
            ]);
        });
    });

    describe('findExplainNode', () => {
        it('should find a node recursively', () => {
            const grandchild = makeNode({id: 'node_2'});
            const child = makeNode({id: 'node_1', children: [grandchild]});
            const root = makeNode({id: 'node_0', children: [child]});

            expect(findExplainNode(root, 'node_2')?.id).toBe('node_2');
            expect(findExplainNode(root, 'missing')).toBeNull();
        });
    });

    describe('getRowEstimateRatio', () => {
        it('should return actual to estimated ratio', () => {
            expect(getRowEstimateRatio(makeNode({plan_rows: 100, actual_rows: 500}))).toBe(5);
        });

        it('should return null when data is missing or zero', () => {
            expect(getRowEstimateRatio(makeNode({plan_rows: 0, actual_rows: 10}))).toBeNull();
            expect(getRowEstimateRatio(makeNode({plan_rows: 10, actual_rows: null}))).toBeNull();
        });
    });

    describe('getRowEstimateGap', () => {
        it('should return the ratio when more rows came back than estimated', () => {
            expect(getRowEstimateGap(makeNode({plan_rows: 10, actual_rows: 40}))).toBe(4);
        });

        it('should return the inverse ratio when fewer rows came back than estimated', () => {
            expect(getRowEstimateGap(makeNode({plan_rows: 40, actual_rows: 10}))).toBe(4);
        });

        it('should return null when either side is missing or zero', () => {
            expect(getRowEstimateGap(makeNode({plan_rows: null, actual_rows: 10}))).toBeNull();
            expect(getRowEstimateGap(makeNode({plan_rows: 10, actual_rows: null}))).toBeNull();
            expect(getRowEstimateGap(makeNode({plan_rows: 10, actual_rows: 0}))).toBeNull();
        });
    });

    describe('getExplainPlanSummary', () => {
        it('should compute highest cost, slowest node, mismatch, and operation counts', () => {
            const child = makeNode({
                id: 'node_1',
                node_type: 'Sort',
                total_cost: 400,
                actual_time_ms: 25,
                plan_rows: 10,
                actual_rows: 200,
                extra: {using: 'Using filesort'},
            });
            const root = makeNode({
                id: 'node_0',
                node_type: 'Seq Scan',
                total_cost: 100,
                actual_time_ms: 5,
                children: [child],
            });
            const plan = makePlan({root, has_analyze_data: true});

            const summary = getExplainPlanSummary(plan);

            expect(summary.highestCostNode?.nodeId).toBe('node_1');
            expect(summary.slowestNode?.nodeId).toBe('node_1');
            expect(summary.largestRowMismatchNode?.nodeId).toBe('node_1');
            expect(summary.sequentialScans).toBe(1);
            expect(summary.tempOperations).toBe(1);
        });

        it("should rank cost and time on each node's own contribution", () => {
            // The root's reported figures cover the whole subtree, so ranking on them
            // would always crown the root. The child does the actual work here.
            const child = makeNode({
                id: 'node_1',
                node_type: 'Sort',
                total_cost: 900,
                actual_time_ms: 90,
            });
            const root = makeNode({
                id: 'node_0',
                node_type: 'Limit',
                total_cost: 1000,
                actual_time_ms: 100,
                children: [child],
            });
            const plan = makePlan({root, has_analyze_data: true});

            const summary = getExplainPlanSummary(plan);

            expect(summary.highestCostNode?.nodeId).toBe('node_1');
            expect(summary.highestCostNode?.value).toBe(900);
            expect(summary.slowestNode?.nodeId).toBe('node_1');
            expect(summary.slowestNode?.value).toBe(90);
        });
    });

    describe('getHeatBarClass', () => {
        it('should return green for a small share', () => {
            expect(getHeatBarClass(10, 100)).toBe('bg-accent-success/70');
        });

        it('should return yellow for a middling share', () => {
            expect(getHeatBarClass(40, 100)).toBe('bg-accent-warning/70');
        });

        it('should return red for a dominant share', () => {
            expect(getHeatBarClass(80, 100)).toBe('bg-accent-error/70');
        });

        it('should handle a zero maximum', () => {
            expect(getHeatBarClass(0, 0)).toBe('bg-accent-success/70');
        });
    });

    describe('getExplainDriverLegend', () => {
        it('should return postgres notes', () => {
            const legend = getExplainDriverLegend(
                makePlan({driver: 'postgres', has_analyze_data: true}),
            );

            expect(legend).toHaveLength(2);
            expect(legend[0]).toBe('editor.visualExplain.postgresAnalyzeLegend1');
        });

        it('should return sqlite notes', () => {
            const legend = getExplainDriverLegend(makePlan({driver: 'sqlite'}));
            expect(legend[0]).toBe('editor.visualExplain.sqliteLegend1');
        });
    });

    describe('getExplainTableRows', () => {
        it('should preserve tree order and compute depths across full hierarchy', () => {
            const leafA = makeNode({id: 'leaf_a', node_type: 'Index Scan', relation: 'users'});
            const leafB = makeNode({id: 'leaf_b', node_type: 'Seq Scan', relation: 'orders'});
            const branch = makeNode({
                id: 'branch',
                node_type: 'Nested Loop',
                children: [leafA, leafB],
            });
            const root = makeNode({id: 'root', node_type: 'Sort', children: [branch]});
            const plan = makePlan({root});

            const rows = getExplainTableRows(plan);

            expect(rows.map((r) => r.index)).toEqual([1, 2, 3, 4]);
            expect(rows.map((r) => r.nodeType)).toEqual([
                'Sort',
                'Nested Loop',
                'Index Scan',
                'Seq Scan',
            ]);
            expect(rows.map((r) => r.depth)).toEqual([0, 1, 2, 2]);
            expect(rows.map((r) => r.relation)).toEqual([null, null, 'users', 'orders']);
        });

        it('should leave unavailable metrics as null rather than converting to zero for estimates-only plans', () => {
            const root = makeNode({
                id: 'root',
                node_type: 'Seq Scan',
                relation: 'items',
                startup_cost: 10.5,
                total_cost: 25.0,
                plan_rows: 1000,
                actual_rows: null,
                actual_time_ms: null,
            });
            const plan = makePlan({root, has_analyze_data: false});

            const rows = getExplainTableRows(plan);
            expect(rows).toHaveLength(1);
            const row = rows[0];

            expect(row.startupCost).toBe(10.5);
            expect(row.totalCost).toBe(25);
            expect(row.planRows).toBe(1000);
            expect(row.actualRows).toBeNull();
            expect(row.exclusiveTimeMs).toBeNull();
            expect(row.estimateGap).toBeNull();
        });

        it('should extract execution metrics and estimate gap for analyzed plans', () => {
            const child = makeNode({
                id: 'child',
                node_type: 'Seq Scan',
                relation: 'items',
                total_cost: 100,
                plan_rows: 50,
                actual_rows: 250,
                actual_time_ms: 10,
                actual_loops: 2,
            });
            const root = makeNode({
                id: 'root',
                node_type: 'Limit',
                total_cost: 120,
                plan_rows: 10,
                actual_rows: 10,
                actual_time_ms: 12,
                actual_loops: 2,
                children: [child],
            });
            const plan = makePlan({root, has_analyze_data: true});

            const rows = getExplainTableRows(plan);
            expect(rows).toHaveLength(2);

            // Root
            expect(rows[0].nodeType).toBe('Limit');
            expect(rows[0].actualRows).toBe(10);
            expect(rows[0].planRows).toBe(10);
            expect(rows[0].estimateGap).toBe(1);

            // Child: 250 actual rows / 50 estimated rows = 5x gap
            expect(rows[1].nodeType).toBe('Seq Scan');
            expect(rows[1].actualRows).toBe(250);
            expect(rows[1].planRows).toBe(50);
            expect(rows[1].estimateGap).toBe(5);
        });
    });
    describe('getExplainTableRow', () => {
        it('should keep costs as raw numbers, null when not reported', () => {
            const row = getExplainTableRow(
                makeNode({startup_cost: null, total_cost: 12.75}),
                false,
            );

            expect(row.startupCost).toBeNull();
            expect(row.totalCost).toBe(12.75);
        });

        it('should hide measured values when the plan has no ANALYZE data', () => {
            const node = makeNode({actual_rows: 5, actual_time_ms: 3, actual_loops: 1});
            const plan = makePlan({root: node, has_analyze_data: true});
            const nodeMetrics = computeExplainMetrics(plan).byId.get(node.id);

            const estimated = getExplainTableRow(node, false, nodeMetrics);
            const analyzed = getExplainTableRow(node, true, nodeMetrics);

            expect(estimated.actualRows).toBeNull();
            expect(estimated.exclusiveTimeMs).toBeNull();
            expect(analyzed.actualRows).toBe(5);
            expect(analyzed.exclusiveTimeMs).toBe(3);
        });

        it('should report how often the node ran, only with ANALYZE data', () => {
            const node = makeNode({actual_rows: 25, actual_time_ms: 0.01, actual_loops: 331603});

            expect(getExplainTableRow(node, true).actualLoops).toBe(331603);
            expect(getExplainTableRow(node, false).actualLoops).toBeNull();
        });

        it('should keep a loop count of zero and leave a missing one empty', () => {
            expect(getExplainTableRow(makeNode({actual_loops: 0}), true).actualLoops).toBe(0);
            expect(getExplainTableRow(makeNode({actual_loops: null}), true).actualLoops).toBeNull();
        });

        it('should take index and depth from metrics and fall back without them', () => {
            const child = makeNode({id: 'child'});
            const plan = makePlan({root: makeNode({id: 'root', children: [child]})});
            const nodeMetrics = computeExplainMetrics(plan).byId.get('child');

            expect(getExplainTableRow(child, false, nodeMetrics)).toMatchObject({
                index: 2,
                depth: 1,
            });
            expect(getExplainTableRow(child, false, undefined, 7)).toMatchObject({
                index: 7,
                depth: 0,
            });
        });

        it('should match the row getExplainTableRows builds for the same node', () => {
            const child = makeNode({
                id: 'child',
                plan_rows: 50,
                actual_rows: 10,
                total_cost: 4,
                filter: 'id > 1',
            });
            const plan = makePlan({
                root: makeNode({id: 'root', children: [child]}),
                has_analyze_data: true,
            });
            const metrics = computeExplainMetrics(plan);

            expect(getExplainTableRows(plan, metrics)[1]).toEqual(
                getExplainTableRow(child, true, metrics.byId.get('child')),
            );
        });
    });
});
