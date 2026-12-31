import {useEffect, useMemo, useCallback, useRef, useState} from 'react';
import {useTranslation} from 'react-i18next';
import {ChevronDown, ChevronUp, Search, X} from 'lucide-react';
import {
    ReactFlow,
    Background,
    Controls,
    MiniMap,
    useNodesState,
    useEdgesState,
    useReactFlow,
    ReactFlowProvider,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import type {ExplainPlan} from '../types';
import type {ExplainMetrics} from '../metrics';
import type {ExplainDiagnostic} from '../diagnostics';
import {explainPlanToFlow, withExplainSearch} from '../flow';
import {findExplainSearchMatches} from '../search';
import {ExplainPlanNodeComponent} from './ExplainPlanNode';

const nodeTypes = {
    explainPlan: ExplainPlanNodeComponent,
};

/** The search box state; it is reset whenever the plan is replaced. */
interface PlanSearch {
    query: string;
    index: number;
}

/**
 * A host's Escape stack, in the shape of a hook: while `isActive`, Escape calls
 * `onEscape` and nothing underneath it (a modal, say) reacts to that press.
 */
export type ExplainEscapeLayer = (isActive: boolean, onEscape: () => void) => void;

/** Used when the host has no Escape stack of its own. */
const noEscapeLayer: ExplainEscapeLayer = () => {};

interface ExplainGraphInnerProps {
    plan: ExplainPlan;
    metrics: ExplainMetrics;
    diagnostics: Map<string, ExplainDiagnostic[]>;
    selectedNodeId: string | null;
    onSelectNode: (nodeId: string) => void;
    useEscapeLayer: ExplainEscapeLayer;
}

function ExplainGraphInner({
    plan,
    metrics,
    diagnostics,
    selectedNodeId,
    onSelectNode,
    useEscapeLayer,
}: ExplainGraphInnerProps) {
    const {t} = useTranslation();
    const {fitView} = useReactFlow();

    const [search, setSearch] = useState<PlanSearch | null>(null);
    // A search made on an earlier plan is ignored, never carried over.
    // A replaced plan starts with a clean search. It is reset during render, so the
    // old query is never shown for the new plan, and an earlier plan coming back
    // does not bring its search back with it.
    const [searchedPlan, setSearchedPlan] = useState(plan);
    if (searchedPlan !== plan) {
        setSearchedPlan(plan);
        setSearch(null);
    }
    const activeSearch = searchedPlan === plan ? search : null;
    const query = activeSearch?.query ?? '';
    const matches = useMemo(() => findExplainSearchMatches(plan.root, query), [plan, query]);
    const currentIndex =
        matches.length > 0 ? Math.min(activeSearch?.index ?? 0, matches.length - 1) : -1;
    const currentMatchId = currentIndex >= 0 ? matches[currentIndex] : null;
    const hasQuery = query.trim() !== '';
    const inputRef = useRef<HTMLInputElement>(null);
    const clearSearch = useCallback(() => setSearch(null), []);
    // While a query is set, Escape clears it before anything underneath can react.
    useEscapeLayer(query !== '', clearSearch);

    const flowSearch = useMemo(
        () => ({matchIds: new Set(matches), currentId: currentMatchId}),
        [matches, currentMatchId],
    );

    const {nodes: initialNodes, edges: initialEdges} = useMemo(
        () => explainPlanToFlow(plan, selectedNodeId, metrics, diagnostics),
        [plan, selectedNodeId, metrics, diagnostics],
    );

    const [nodes, setNodes, onNodesChange] = useNodesState(initialNodes);
    const [edges, setEdges, onEdgesChange] = useEdgesState(initialEdges);

    useEffect(() => {
        setNodes(initialNodes);
        setEdges(initialEdges);
    }, [initialNodes, initialEdges, setNodes, setEdges]);

    // Search marks are layered over the live nodes, so changing the search does
    // not re-lay-out the graph. Selecting a match still goes through the host's
    // selection, which lays the graph out again, as clicking a node does.
    const searchedNodes = useMemo(() => withExplainSearch(nodes, flowSearch), [nodes, flowSearch]);

    const fitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const unmountedRef = useRef(false);

    useEffect(() => {
        unmountedRef.current = false;
        return () => {
            unmountedRef.current = true;
            if (fitTimerRef.current) {
                clearTimeout(fitTimerRef.current);
            }
        };
    }, []);

    const handleInit = useCallback(() => {
        // React Flow calls onInit from a timer it never cancels, so this can still
        // run after the cleanup above, when nothing would clear a new timer.
        if (unmountedRef.current) return;
        if (fitTimerRef.current) {
            clearTimeout(fitTimerRef.current);
        }
        fitTimerRef.current = setTimeout(() => fitView({padding: 0.2}), 50);
    }, [fitView]);

    // Selecting reuses the host's own selection, so the details panel follows.
    const showMatch = useCallback(
        (nextQuery: string, ids: string[], index: number) => {
            setSearch({query: nextQuery, index});
            const id = ids[index];
            if (!id) return;
            onSelectNode(id);
            void fitView({nodes: [{id}], padding: 0.5, maxZoom: 1.2, duration: 250});
        },
        [onSelectNode, fitView],
    );

    const step = (delta: number) => {
        if (matches.length === 0) return;
        showMatch(query, matches, (currentIndex + delta + matches.length) % matches.length);
    };

    const searchBox = (
        <div
            role="search"
            aria-label={t('editor.visualExplain.search.label')}
            className="absolute left-2 top-2 z-10 flex items-center gap-1 rounded border border-strong bg-elevated px-1.5 py-1 shadow-lg"
        >
            <Search size={12} className="shrink-0 text-muted" aria-hidden="true" />
            <input
                ref={inputRef}
                type="text"
                autoCorrect="off"
                autoCapitalize="off"
                autoComplete="off"
                spellCheck={false}
                value={query}
                onChange={(e) =>
                    showMatch(
                        e.target.value,
                        findExplainSearchMatches(plan.root, e.target.value),
                        0,
                    )
                }
                onKeyDown={(e) => {
                    // Enter that confirms an input method's text is not a step.
                    // Safari reports that Enter with isComposing false and keyCode 229.
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === 'Enter') {
                        e.preventDefault();
                        step(e.shiftKey ? -1 : 1);
                    }
                    if (e.key === 'Escape' && query) {
                        e.stopPropagation();
                        clearSearch();
                    }
                }}
                aria-label={t('editor.visualExplain.search.label')}
                placeholder={t('editor.visualExplain.search.placeholder')}
                className="w-44 rounded border border-strong bg-base px-1.5 py-0.5 text-xs text-primary outline-none focus:border-focus focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
            />
            <span
                role="status"
                aria-live="polite"
                className="min-w-[3.5rem] text-center font-mono text-[10px] text-muted"
            >
                {hasQuery &&
                    (matches.length > 0
                        ? t('editor.visualExplain.search.count', {
                              current: currentIndex + 1,
                              total: matches.length,
                          })
                        : t('editor.visualExplain.search.noMatches'))}
            </span>
            <button
                type="button"
                onClick={() => step(-1)}
                disabled={matches.length === 0}
                title={t('editor.visualExplain.search.previous')}
                aria-label={t('editor.visualExplain.search.previous')}
                className="rounded p-0.5 text-muted transition-colors hover:text-primary disabled:opacity-40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
            >
                <ChevronUp size={14} />
            </button>
            <button
                type="button"
                onClick={() => step(1)}
                disabled={matches.length === 0}
                title={t('editor.visualExplain.search.next')}
                aria-label={t('editor.visualExplain.search.next')}
                className="rounded p-0.5 text-muted transition-colors hover:text-primary disabled:opacity-40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
            >
                <ChevronDown size={14} />
            </button>
            <button
                type="button"
                onClick={() => {
                    clearSearch();
                    // The button disables once the search is empty; keep focus in the box.
                    inputRef.current?.focus();
                }}
                disabled={!query}
                title={t('editor.visualExplain.search.clear')}
                aria-label={t('editor.visualExplain.search.clear')}
                className="rounded p-0.5 text-muted transition-colors hover:text-primary disabled:opacity-40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
            >
                <X size={14} />
            </button>
        </div>
    );

    return (
        <>
            {searchBox}
            <ReactFlow
                nodes={searchedNodes}
                edges={edges}
                onNodesChange={onNodesChange}
                onEdgesChange={onEdgesChange}
                nodeTypes={nodeTypes}
                onInit={handleInit}
                onNodeClick={(_, node) => onSelectNode(node.id)}
                fitView
                proOptions={{hideAttribution: true}}
                minZoom={0.1}
                maxZoom={2}
            >
                <Background />
                <Controls />
                {nodes.length > 10 && (
                    <MiniMap nodeStrokeWidth={3} className="!bg-base !border-default" />
                )}
            </ReactFlow>
        </>
    );
}

interface ExplainGraphProps {
    plan: ExplainPlan;
    metrics: ExplainMetrics;
    diagnostics: Map<string, ExplainDiagnostic[]>;
    selectedNodeId: string | null;
    onSelectNode: (nodeId: string) => void;
    /**
     * Hook into the host's Escape stack (for instance the modal's own). Pass a
     * stable hook, not an inline one. Without it, Escape in the search box still
     * clears the search, but a host listening on `window` gets there first.
     */
    useEscapeLayer?: ExplainEscapeLayer;
}

export const ExplainGraph = ({
    plan,
    metrics,
    diagnostics,
    selectedNodeId,
    onSelectNode,
    useEscapeLayer = noEscapeLayer,
}: ExplainGraphProps) => {
    return (
        <div className="relative h-full w-full">
            <ReactFlowProvider>
                <ExplainGraphInner
                    plan={plan}
                    metrics={metrics}
                    diagnostics={diagnostics}
                    selectedNodeId={selectedNodeId}
                    onSelectNode={onSelectNode}
                    useEscapeLayer={useEscapeLayer}
                />
            </ReactFlowProvider>
        </div>
    );
};
