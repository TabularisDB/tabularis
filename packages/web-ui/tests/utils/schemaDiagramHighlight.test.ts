import {describe, it, expect} from 'vitest';
import type {Edge, Node} from '@xyflow/react';
import {applyEdgeHighlight} from '../../src/utils/schemaDiagramHighlight';

const node = (id: string): Node => ({id, position: {x: 0, y: 0}, data: {label: id}});
const edge = (
    id: string,
    source: string,
    target: string,
    sh: string,
    th: string,
    fk = 'fk',
): Edge => ({
    id,
    source,
    target,
    sourceHandle: sh,
    targetHandle: th,
    style: {strokeWidth: 1.5},
    data: {fkName: fk},
});

describe('applyEdgeHighlight', () => {
    const nodes = [node('orders'), node('users'), node('items')];
    const edges = [
        edge('a', 'orders', 'users', 'user_id', 'id', 'fk_user'),
        edge('b', 'items', 'orders', 'order_id', 'id', 'fk_order'),
    ];

    it('returns the inputs untouched without a selection', () => {
        expect(applyEdgeHighlight(nodes, edges, null)).toEqual({nodes, edges});
        expect(applyEdgeHighlight(nodes, edges, 'missing')).toEqual({nodes, edges});
    });

    it('highlights the edge, dims the others and marks both columns', () => {
        const out = applyEdgeHighlight(nodes, edges, 'a');
        expect(out.edges[0].style?.strokeWidth).toBe(3);
        expect(out.edges[1].style?.opacity).toBeLessThan(1);
        expect(out.nodes[0].data.highlightedColumns).toEqual(['user_id']);
        expect(out.nodes[1].data.highlightedColumns).toEqual(['id']);
        expect(out.nodes[2].data.highlightedColumns).toBeUndefined();
    });

    it('highlights every column pair of a composite foreign key', () => {
        const composite = [
            edge('c1', 'orders', 'users', 'a', 'x', 'fk_c'),
            edge('c2', 'orders', 'users', 'b', 'y', 'fk_c'),
            edge('d', 'orders', 'users', 'c', 'z', 'other'),
        ];
        const out = applyEdgeHighlight(nodes, composite, 'c1');
        expect(out.nodes[0].data.highlightedColumns).toEqual(['a', 'b']);
        expect(out.nodes[1].data.highlightedColumns).toEqual(['x', 'y']);
        expect(out.edges[2].style?.opacity).toBeLessThan(1);
    });

    it('exposes a pressed state and keyboard toggle on every edge', () => {
        const calls: string[] = [];
        const out = applyEdgeHighlight(nodes, edges, 'a', (id) => calls.push(id));
        expect(out.edges.map((e) => e.ariaRole)).toEqual(['button', 'button']);
        expect(out.edges[0].domAttributes?.['aria-pressed']).toBe(true);
        expect(out.edges[1].domAttributes?.['aria-pressed']).toBe(false);
        const key = (k: string) =>
            ({key: k, preventDefault: () => {}}) as unknown as React.KeyboardEvent<SVGGElement>;
        out.edges[1].domAttributes?.onKeyDown?.(key('Enter'));
        out.edges[0].domAttributes?.onKeyDown?.(key(' '));
        out.edges[0].domAttributes?.onKeyDown?.(key('a'));
        expect(calls).toEqual(['b', 'a']);
        const none = applyEdgeHighlight(nodes, edges, null, () => {});
        expect(none.edges[0].domAttributes?.['aria-pressed']).toBe(false);
    });
});
