import {useEffect, useState, type ReactNode} from 'react';
import {fireEvent, render, screen} from '@testing-library/react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {Edge, Node} from '@xyflow/react';
import {computeExplainMetrics, getPlanDiagnostics, type ExplainPlan} from '@tabularis/explain';
import {ExplainGraph} from '@tabularis/explain/react';
import {useEscapeKey} from '@/hooks/useEscapeKey';
import {Modal} from '@/components/ui/Modal';

const mocks = vi.hoisted(() => {
    const fitView = vi.fn();
    // The hook result keeps its identity across renders, as React Flow's does.
    // The nodes the graph last handed to React Flow.
    const flow = {nodes: [] as Node[]};
    return {fitView, flow, reactFlow: {fitView}};
});

vi.mock('lucide-react', () => vi.importActual('lucide-react'));
vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string, options?: Record<string, unknown>) =>
            options ? `${key} ${JSON.stringify(options)}` : key,
    }),
}));

// React Flow measures the DOM, which jsdom cannot. The stand-in calls onInit
// from a 1 ms timer that it does not cancel on unmount, as React Flow does when
// its viewport is ready.
vi.mock('@xyflow/react', () => ({
    ReactFlowProvider: ({children}: {children: ReactNode}) => <>{children}</>,
    ReactFlow: ({
        onInit,
        children,
        nodes,
    }: {
        onInit?: () => void;
        children?: ReactNode;
        nodes?: Node[];
    }) => {
        mocks.flow.nodes = nodes ?? [];
        useEffect(() => {
            setTimeout(() => onInit?.(), 1);
        }, [onInit]);
        return <div>{children}</div>;
    },
    Background: () => null,
    Controls: () => null,
    MiniMap: () => null,
    useNodesState: (initial: Node[]) => {
        const [nodes, setNodes] = useState(initial);
        return [nodes, setNodes, () => {}];
    },
    useEdgesState: (initial: Edge[]) => {
        const [edges, setEdges] = useState(initial);
        return [edges, setEdges, () => {}];
    },
    useReactFlow: () => mocks.reactFlow,
}));

const plan: ExplainPlan = {
    root: {
        id: 'root',
        node_type: 'Seq Scan',
        relation: 'users',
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
    },
    planning_time_ms: null,
    execution_time_ms: null,
    original_query: 'SELECT 1',
    driver: 'postgres',
    has_analyze_data: false,
    raw_output: null,
};

function renderGraph() {
    const metrics = computeExplainMetrics(plan);
    return render(
        <ExplainGraph
            plan={plan}
            metrics={metrics}
            diagnostics={getPlanDiagnostics(plan, metrics)}
            selectedNodeId={null}
            onSelectNode={vi.fn()}
        />,
    );
}

describe('ExplainGraph', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        mocks.fitView.mockClear();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('fits the view shortly after React Flow is ready', () => {
        renderGraph();
        vi.advanceTimersByTime(1);
        expect(mocks.fitView).not.toHaveBeenCalled();

        vi.advanceTimersByTime(50);

        expect(mocks.fitView).toHaveBeenCalledTimes(1);
        expect(mocks.fitView).toHaveBeenCalledWith({padding: 0.2});
    });

    it('does not fit the view after the graph has unmounted', () => {
        const {unmount} = renderGraph();
        vi.advanceTimersByTime(1);
        unmount();

        vi.advanceTimersByTime(50);

        expect(mocks.fitView).not.toHaveBeenCalled();
    });

    it('does not fit the view when React Flow becomes ready after the unmount', () => {
        const {unmount} = renderGraph();
        unmount();

        vi.advanceTimersByTime(51);

        expect(mocks.fitView).not.toHaveBeenCalled();
    });

    describe('plan search', () => {
        const node = (id: string, node_type: string, relation: string | null, children = []) => ({
            ...plan.root,
            id,
            node_type,
            relation,
            children,
        });
        const searchPlan: ExplainPlan = {
            ...plan,
            root: node('join', 'Hash Join', null, [
                node('scan_a', 'Seq Scan', 'order_items'),
                node('scan_b', 'Index Scan', 'order_items'),
                node('scan_c', 'Seq Scan', 'orders'),
            ] as never),
        };

        function renderSearch(
            onSelectNode = vi.fn(),
            p: ExplainPlan = searchPlan,
            onParentKeyDown?: () => void,
        ) {
            const metrics = computeExplainMetrics(p);
            const view = (planArg: ExplainPlan) => (
                // The parent stands in for a host that closes on Escape.
                <div onKeyDown={onParentKeyDown}>
                    <ExplainGraph
                        plan={planArg}
                        metrics={metrics}
                        diagnostics={getPlanDiagnostics(planArg, metrics)}
                        selectedNodeId={null}
                        onSelectNode={onSelectNode}
                    />
                </div>
            );
            const result = render(view(p));
            return {
                ...result,
                onSelectNode,
                replacePlan: (next: ExplainPlan) => result.rerender(view(next)),
            };
        }

        const box = () => screen.getByRole('textbox', {name: 'editor.visualExplain.search.label'});
        const status = () => screen.getByRole('status');
        const typeQuery = (value: string) => fireEvent.change(box(), {target: {value}});

        it('jumps to the first match, selects it and shows the count', () => {
            const {onSelectNode} = renderSearch();
            mocks.fitView.mockClear();

            typeQuery('order_items');

            expect(status().textContent).toContain('"current":1,"total":2');
            expect(onSelectNode).toHaveBeenLastCalledWith('scan_a');
            expect(mocks.fitView).toHaveBeenLastCalledWith(
                expect.objectContaining({nodes: [{id: 'scan_a'}]}),
            );
        });

        it('cycles through matches with Enter and Shift+Enter, wrapping around', () => {
            const {onSelectNode} = renderSearch();
            typeQuery('order_items');

            fireEvent.keyDown(box(), {key: 'Enter'});
            expect(onSelectNode).toHaveBeenLastCalledWith('scan_b');
            expect(status().textContent).toContain('"current":2');

            fireEvent.keyDown(box(), {key: 'Enter'});
            expect(onSelectNode).toHaveBeenLastCalledWith('scan_a');

            fireEvent.keyDown(box(), {key: 'Enter', shiftKey: true});
            expect(onSelectNode).toHaveBeenLastCalledWith('scan_b');
        });

        it('steps with the previous and next buttons', () => {
            const {onSelectNode} = renderSearch();
            typeQuery('order_items');

            fireEvent.click(screen.getByRole('button', {name: 'editor.visualExplain.search.next'}));
            expect(onSelectNode).toHaveBeenLastCalledWith('scan_b');

            fireEvent.click(
                screen.getByRole('button', {name: 'editor.visualExplain.search.previous'}),
            );
            expect(onSelectNode).toHaveBeenLastCalledWith('scan_a');
        });

        it('says so when nothing matches, and does not select or move', () => {
            const {onSelectNode} = renderSearch();
            mocks.fitView.mockClear();

            typeQuery('customers');

            expect(status().textContent).toBe('editor.visualExplain.search.noMatches');
            expect(onSelectNode).not.toHaveBeenCalled();
            expect(mocks.fitView).not.toHaveBeenCalled();
            expect(
                screen.getByRole('button', {name: 'editor.visualExplain.search.next'}),
            ).toBeDisabled();
            fireEvent.keyDown(box(), {key: 'Enter'});
            expect(onSelectNode).not.toHaveBeenCalled();
        });

        it('clears with Escape or the clear button', () => {
            renderSearch();
            typeQuery('orders');
            fireEvent.keyDown(box(), {key: 'Escape'});
            expect(box()).toHaveValue('');
            expect(status().textContent).toBe('');

            typeQuery('orders');
            fireEvent.click(
                screen.getByRole('button', {name: 'editor.visualExplain.search.clear'}),
            );
            expect(box()).toHaveValue('');
        });

        it('keeps focus in the search box after the clear button is used', () => {
            renderSearch();
            typeQuery('orders');

            const clear = screen.getByRole('button', {name: 'editor.visualExplain.search.clear'});
            clear.focus();
            fireEvent.click(clear);

            expect(box()).toHaveValue('');
            expect(clear).toBeDisabled();
            expect(document.activeElement).toBe(box());
        });

        it('lets Escape reach the host when there is nothing to clear, and keeps it when clearing', () => {
            const onParentKeyDown = vi.fn();
            renderSearch(vi.fn(), searchPlan, onParentKeyDown);

            fireEvent.keyDown(box(), {key: 'Escape'});
            expect(onParentKeyDown).toHaveBeenCalledTimes(1);

            typeQuery('orders');
            onParentKeyDown.mockClear();
            fireEvent.keyDown(box(), {key: 'Escape'});
            expect(onParentKeyDown).not.toHaveBeenCalled();
            expect(box()).toHaveValue('');
        });

        it('clears the search on Escape before the modal behind it closes', () => {
            const onClose = vi.fn();
            const metrics = computeExplainMetrics(searchPlan);
            const diagnostics = getPlanDiagnostics(searchPlan, metrics);
            // The app's own Modal, which closes on Escape from a capture listener on window.
            render(
                <Modal isOpen onClose={onClose}>
                    <ExplainGraph
                        plan={searchPlan}
                        metrics={metrics}
                        diagnostics={diagnostics}
                        selectedNodeId={null}
                        onSelectNode={vi.fn()}
                        useEscapeLayer={useEscapeKey}
                    />
                </Modal>,
            );

            typeQuery('order_items');
            fireEvent.keyDown(box(), {key: 'Escape'});
            expect(box()).toHaveValue('');
            expect(onClose).not.toHaveBeenCalled();

            // With nothing left to clear, the next Escape belongs to the modal.
            fireEvent.keyDown(box(), {key: 'Escape'});
            expect(onClose).toHaveBeenCalledTimes(1);
        });

        it('asks the host for an Escape layer only while a query is set', () => {
            const layer = vi.fn();
            const metrics = computeExplainMetrics(searchPlan);
            render(
                <ExplainGraph
                    plan={searchPlan}
                    metrics={metrics}
                    diagnostics={getPlanDiagnostics(searchPlan, metrics)}
                    selectedNodeId={null}
                    onSelectNode={vi.fn()}
                    useEscapeLayer={layer}
                />,
            );
            expect(layer).toHaveBeenLastCalledWith(false, expect.any(Function));

            typeQuery('orders');
            expect(layer).toHaveBeenLastCalledWith(true, expect.any(Function));
        });

        it('marks the matches on the nodes it hands to the graph, without moving any', () => {
            renderSearch();
            const before = mocks.flow.nodes.map((n) => n.position);
            const marks = () =>
                Object.fromEntries(
                    mocks.flow.nodes.map((n) => [
                        n.id,
                        (n.data as {searchMatch: string | null}).searchMatch,
                    ]),
                );

            typeQuery('order_items');
            expect(marks()).toEqual({
                join: null,
                scan_a: 'current',
                scan_b: 'match',
                scan_c: null,
            });

            fireEvent.keyDown(box(), {key: 'Enter'});
            expect(marks().scan_b).toBe('current');
            expect(marks().scan_a).toBe('match');

            typeQuery('customers');
            expect(Object.values(marks()).every((m) => m === null)).toBe(true);
            expect(mocks.flow.nodes.map((n) => n.position)).toEqual(before);
        });

        it('drops the search when the plan is replaced', () => {
            const {replacePlan} = renderSearch();
            typeQuery('order_items');
            expect(status().textContent).toContain('"total":2');

            replacePlan({...searchPlan, root: {...searchPlan.root, id: 'other'}});

            expect(box()).toHaveValue('');
            expect(status().textContent).toBe('');
        });

        it("does not bring an earlier plan's search back when that plan returns", () => {
            const {replacePlan} = renderSearch();
            typeQuery('order_items');

            replacePlan({...searchPlan, root: {...searchPlan.root, id: 'other'}});
            replacePlan(searchPlan);

            expect(box()).toHaveValue('');
            expect(status().textContent).toBe('');
        });

        it('ignores the Enter that confirms an IME candidate (keyCode 229, as Safari sends it)', () => {
            const {onSelectNode} = renderSearch();
            typeQuery('order_items');
            onSelectNode.mockClear();

            fireEvent.keyDown(box(), {key: 'Enter', keyCode: 229});
            expect(onSelectNode).not.toHaveBeenCalled();
            expect(status().textContent).toContain('"current":1');

            fireEvent.keyDown(box(), {key: 'Enter'});
            expect(onSelectNode).toHaveBeenCalledWith('scan_b');
        });

        it('keeps the search across a re-render of the same plan', () => {
            const {replacePlan} = renderSearch();
            typeQuery('order_items');

            replacePlan(searchPlan);

            expect(box()).toHaveValue('order_items');
        });
    });
});
