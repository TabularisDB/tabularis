import {describe, expect, it} from 'vitest';
import {EXPLAIN_TIMING_VERSION, normalizePlanTimings} from '../src/timing';
import {parseMysqlJson, parseMysqlText} from '../src/parsers/mysql';
import {createExplainNode} from '../src/parsers/node';
import type {ExplainPlan} from '../src/types';

function legacyPlan(driver: string): ExplainPlan {
    return {
        root: createExplainNode('n1', {
            node_type: 'Nested Loop',
            actual_time_ms: 190,
            actual_loops: 1,
            children: [
                createExplainNode('n2', {
                    node_type: 'Index Lookup',
                    actual_time_ms: 178,
                    actual_loops: 2000,
                }),
            ],
        }),
        planning_time_ms: null,
        execution_time_ms: 190,
        original_query: 'SELECT 1',
        driver,
        has_analyze_data: true,
        raw_output: null,
    };
}

describe('normalizePlanTimings', () => {
    it('converts an unstamped MySQL plan to per-loop times once', () => {
        const plan = normalizePlanTimings(legacyPlan('mysql'));
        expect(plan.timing_version).toBe(EXPLAIN_TIMING_VERSION);
        expect(plan.root.actual_time_ms).toBe(190);
        expect(plan.root.children[0].actual_time_ms).toBeCloseTo(0.089, 9);
        expect(normalizePlanTimings(plan)).toBe(plan);
    });

    it('only stamps unstamped plans of other engines', () => {
        const plan = normalizePlanTimings(legacyPlan('postgres'));
        expect(plan.timing_version).toBe(EXPLAIN_TIMING_VERSION);
        expect(plan.root.children[0].actual_time_ms).toBe(178);
    });

    it('leaves plans from the current MySQL parsers unchanged', () => {
        const text = parseMysqlText(
            '-> Index lookup on p2 using idx (category_id=1) (cost=33.8 rows=96.5) (actual time=0.00972..0.089 rows=101 loops=2000)',
        );
        const json = parseMysqlJson(
            '{"query_block": {"select_id": 1, "r_loops": 4, "r_total_time_ms": 8}}',
        );
        for (const plan of [text, json]) {
            expect(plan.timing_version).toBe(EXPLAIN_TIMING_VERSION);
            expect(normalizePlanTimings(plan)).toBe(plan);
        }
    });
});
