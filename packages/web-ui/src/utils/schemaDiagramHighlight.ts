import type {Edge, Node} from '@xyflow/react';

const DIMMED_OPACITY = 0.15;

/** True when both edges are column pairs of the same foreign key. */
export function isSameRelationship(a: Edge, b: Edge): boolean {
    if (a.id === b.id) return true;
    const fkName = b.data?.fkName;
    return (
        fkName !== undefined &&
        a.data?.fkName === fkName &&
        a.source === b.source &&
        a.target === b.target
    );
}

/**
 * Highlights the relationship of the selected edge. An edge is one column
 * pair, so every edge of the same foreign key (same data.fkName between the
 * same tables) is highlighted together, which covers composite keys. The
 * other edges are dimmed and the matching columns are listed on each node
 * in data.highlightedColumns.
 */
export function applyEdgeHighlight(
    nodes: Node[],
    edges: Edge[],
    selectedEdgeId: string | null,
    onToggle?: (edgeId: string) => void,
): {nodes: Node[]; edges: Edge[]} {
    const selected = selectedEdgeId ? edges.find((e) => e.id === selectedEdgeId) : undefined;
    if (!selected && !onToggle) return {nodes, edges};

    // With onToggle every edge becomes a toggle button (aria-pressed). Enter
    // and Space are handled by the caller (the onKeyDown on ReactFlow in SchemaDiagram) so React Flow's
    // own keyboard selection keeps running.
    const a11y = (pressed: boolean): Partial<Edge> =>
        onToggle
            ? {
                  ariaRole: 'button',
                  domAttributes: {
                      'aria-pressed': pressed,
                  },
              }
            : {};

    if (!selected) {
        return {nodes, edges: edges.map((e) => ({...e, ...a11y(false)}))};
    }

    const isSame = (e: Edge) => isSameRelationship(e, selected);

    const columns = new Map<string, Set<string>>();
    const add = (table: string, column?: string | null) => {
        if (!column) return;
        if (!columns.has(table)) columns.set(table, new Set());
        columns.get(table)!.add(column);
    };

    const newEdges = edges.map((e) => {
        if (!isSame(e)) {
            return {
                ...e,
                ...a11y(false),
                animated: false,
                style: {...e.style, opacity: DIMMED_OPACITY},
            };
        }
        add(e.source, e.sourceHandle);
        add(e.target, e.targetHandle);
        return {
            ...e,
            ...a11y(true),
            animated: false,
            style: {...e.style, strokeWidth: 3, opacity: 1},
            zIndex: 1000,
        };
    });

    const newNodes = nodes.map((n) => {
        const cols = columns.get(n.id);
        return cols ? {...n, data: {...n.data, highlightedColumns: [...cols]}} : n;
    });

    return {nodes: newNodes, edges: newEdges};
}
