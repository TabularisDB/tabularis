import type {Edge, Node} from '@xyflow/react';

const DIMMED_OPACITY = 0.15;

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

    // With onToggle every edge becomes a toggle button (aria-pressed) that
    // Enter and Space activate, like a click does.
    const a11y = (e: Edge, pressed: boolean): Partial<Edge> =>
        onToggle
            ? {
                  ariaRole: 'button',
                  domAttributes: {
                      'aria-pressed': pressed,
                      onKeyDown: (event) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault();
                              onToggle(e.id);
                          }
                      },
                  },
              }
            : {};

    if (!selected) {
        return {nodes, edges: edges.map((e) => ({...e, ...a11y(e, false)}))};
    }

    const fkName = selected.data?.fkName;
    const isSame = (e: Edge) =>
        e.id === selected.id ||
        (fkName !== undefined &&
            e.data?.fkName === fkName &&
            e.source === selected.source &&
            e.target === selected.target);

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
                ...a11y(e, false),
                animated: false,
                style: {...e.style, opacity: DIMMED_OPACITY},
            };
        }
        add(e.source, e.sourceHandle);
        add(e.target, e.targetHandle);
        return {
            ...e,
            ...a11y(e, true),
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
