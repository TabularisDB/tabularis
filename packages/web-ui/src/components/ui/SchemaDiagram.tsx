import {useEffect, useState, useMemo, useCallback, useRef} from 'react';
import {
    ReactFlow,
    Background,
    Controls,
    MiniMap,
    useNodesState,
    useEdgesState,
    type Node,
    type Edge,
    Position,
    useReactFlow,
    ReactFlowProvider,
    ControlButton,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import dagre from 'dagre';
import {DiagramPanel} from './DiagramPanel';
import {Select} from './Select';
import {useDiagramDelete} from '@/hooks/useDiagramDelete';
import {useDiagramLayout} from '@/hooks/useDiagramLayout';
import {isTypingTarget} from '@/utils/keyboardEvents';
import {useEditor} from '@/hooks/useEditor';
import {SchemaTableNodeComponent} from './SchemaTableNode';
import {SchemaDiagramLegend} from './SchemaDiagramLegend';
import {
    Loader2,
    ArrowLeftRight,
    ArrowUpDown,
    Maximize2,
    Focus,
    Download,
    ChevronDown,
    Lock,
    LockOpen,
    GitFork,
} from 'lucide-react';
import {LocalRelationshipsModal} from '@/components/modals/LocalRelationshipsModal';
import type {LocalRelationship} from '@/types/localRelationships';
import {
    filterLocalRelationshipsForDiagram,
    filterLocalRelationshipsForDiagramRender,
} from '@/utils/localRelationships';
import {
    generateMermaidErDiagram,
    generateDbml,
    generateMarkdownSchema,
    generateGraphvizDot,
    generateHtmlSchema,
} from '@/utils/schemaExport';
import type {TableSchema} from '@/types/editor';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {formatColumnType} from '@/utils/columnType';
import {useAlert} from '@/hooks/useAlert';
import {toErrorMessage} from '@/utils/errors';
import {useTranslation} from 'react-i18next';
import {ContextMenu} from './ContextMenu';
import {useSearchParams} from 'react-router-dom';
import {useSettings} from '@/hooks/useSettings';
import {useTheme} from '@/hooks/useTheme';
import {withThemeAlpha} from '@/utils/themeColor';
import {DEFAULT_SETTINGS} from '@/contexts/SettingsContext';
import {usePlatformCapabilities} from '@/hooks/usePlatformCapabilities';
import {downloadTextFile} from '@/utils/fileDownloads';
import {exportDiagramImage, type DiagramImageFormat} from '@/utils/schemaDiagramImageExport';

const nodeTypes = {
    schemaTable: SchemaTableNodeComponent,
};

const normalizeLocalRelationships = (response: unknown): LocalRelationship[] => {
    if (
        response &&
        typeof response === 'object' &&
        'relationships' in response &&
        Array.isArray((response as {relationships?: unknown}).relationships)
    ) {
        return (response as {relationships: LocalRelationship[]}).relationships;
    }
    return [];
};

const ANIMATION_THRESHOLD = 50;

type SchemaExportFormat = 'mermaid' | 'dbml' | 'markdown' | 'dot' | 'html';

const EXPORT_FILE_TYPES: Record<
    SchemaExportFormat,
    {extension: string; filterName: string; mimeType: string}
> = {
    mermaid: {extension: 'mmd', filterName: 'Mermaid', mimeType: 'text/plain'},
    dbml: {extension: 'dbml', filterName: 'DBML', mimeType: 'text/plain'},
    markdown: {extension: 'md', filterName: 'Markdown', mimeType: 'text/markdown'},
    dot: {extension: 'dot', filterName: 'Graphviz DOT', mimeType: 'text/vnd.graphviz'},
    html: {extension: 'html', filterName: 'HTML', mimeType: 'text/html'},
};

// The table node grows with its content (min-w-[220px], no max width), so the
// layout must estimate the rendered size per node: a fixed width lets wide
// nodes (long column names or types) overlap their neighbors.
const estimateNodeSize = (node: Node) => {
    const nodeData = node.data as {
        label?: string;
        columns?: {name: string; type: string}[];
    };
    const columns = nodeData.columns ?? [];

    // Header: px-3 padding (24) + status dot with gap (16) + text-sm bold label
    const headerWidth = 40 + (nodeData.label?.length ?? 0) * 8.5;
    // Row: px-3 padding (24) + icon with gap (18) + mono text-xs name
    // + ml-2 (8) + mono text-[10px] type (shrink-0, never truncated)
    const widestRow = columns.reduce(
        (max, col) => Math.max(max, 50 + col.name.length * 7.5 + col.type.length * 6.5),
        0,
    );
    const width = Math.max(220, Math.ceil(Math.max(headerWidth, widestRow)));

    // Header ~38px (py-2 + text-sm + border), rows ~29px (py-1.5 + text-xs + border)
    const height = 38 + columns.length * 29;

    return {width, height};
};

const getLayoutedElements = (
    nodes: Node[],
    edges: Edge[],
    direction = 'TB', // Changed default
) => {
    const dagreGraph = new dagre.graphlib.Graph();
    dagreGraph.setDefaultEdgeLabel(() => ({}));

    // FIX: Swap LR<->TB to correct the inversion bug
    const dagreDirection = direction === 'LR' ? 'TB' : 'LR';
    dagreGraph.setGraph({rankdir: dagreDirection, ranksep: 150, nodesep: 60});

    nodes.forEach((node) => {
        const {width, height} = estimateNodeSize(node);
        dagreGraph.setNode(node.id, {width, height});
    });

    edges.forEach((edge) => {
        dagreGraph.setEdge(edge.source, edge.target);
    });

    dagre.layout(dagreGraph);

    const newNodes = nodes.map((node) => {
        const nodeWithPosition = dagreGraph.node(node.id);
        return {
            ...node,
            // FIX: Swap positions to match inverted direction
            targetPosition: direction === 'LR' ? Position.Top : Position.Left,
            sourcePosition: direction === 'LR' ? Position.Bottom : Position.Right,
            position: {
                x: nodeWithPosition.x - nodeWithPosition.width / 2,
                y: nodeWithPosition.y - nodeWithPosition.height / 2,
            },
        };
    });

    return {nodes: newNodes, edges};
};

interface SchemaDiagramContentProps {
    connectionId: string;
    refreshTrigger: number;
    schema?: string;
    database?: string;
    relationshipDatabase?: string;
    relationshipSchema?: string | null;
}

const SchemaDiagramContent = ({
    connectionId,
    refreshTrigger,
    schema,
    database,
    relationshipDatabase,
    relationshipSchema,
}: SchemaDiagramContentProps) => {
    const effectiveRelationshipDatabase = relationshipDatabase ?? database;
    const effectiveRelationshipSchema =
        relationshipSchema === undefined ? schema : (relationshipSchema ?? undefined);
    const {t} = useTranslation();
    const {getSchema} = useEditor();
    const {showAlert} = useAlert();
    const {settings} = useSettings();
    const platform = usePlatformCapabilities();
    const client = useTabularisClient();
    const {currentTheme} = useTheme();
    const [nodes, setNodes, onNodesChange] = useNodesState<Node>([]);
    const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
    const {fitView, zoomIn, zoomOut} = useReactFlow();
    const [loading, setLoading] = useState(false);

    // Use settings value directly, with fallback to default
    const layoutDirectionFromSettings = (settings.erDiagramDefaultLayout ??
        DEFAULT_SETTINGS.erDiagramDefaultLayout) as 'LR' | 'TB';
    // Track user override - null means use settings, otherwise use user's manual selection
    const [layoutDirectionOverride, setLayoutDirectionOverride] = useState<'LR' | 'TB' | null>(
        null,
    );

    // Use user override if set, otherwise use settings
    const layoutDirection = layoutDirectionOverride ?? layoutDirectionFromSettings;

    const [selectedTable, setSelectedTable] = useState<string | null>(null);
    const [nodesLocked, setNodesLocked] = useState(true);
    const [allNodes, setAllNodes] = useState<Node[]>([]);
    const [allEdges, setAllEdges] = useState<Edge[]>([]);
    // The full metadata (nullability, defaults, comments, every foreign key),
    // which the diagram nodes leave out; the HTML data dictionary needs it.
    const [allTables, setAllTables] = useState<TableSchema[]>([]);
    const [localRelationships, setLocalRelationships] = useState<LocalRelationship[]>([]);
    const allTablesRef = useRef<TableSchema[]>([]);
    const localRelationshipsRef = useRef<LocalRelationship[]>([]);
    const relationshipsGenerationRef = useRef(0);
    const [relationshipsModal, setRelationshipsModal] = useState<{
        open: boolean;
        initialSourceTable?: string;
    }>({open: false});
    const [contextMenu, setContextMenu] = useState<{
        x: number;
        y: number;
        tableId: string;
    } | null>(null);
    const [exportMenu, setExportMenu] = useState<{x: number; y: number} | null>(null);
    const [searchParams] = useSearchParams();
    const {ref: flowWrapperRef, compact, visible, ariaLabelConfig} = useDiagramLayout();
    const [inspect, setInspect] = useState(false);
    // Never promote a desktop card above an already open picker or dialog.
    const [legend, setLegend] = useState<'card' | 'sheet' | null>(null);
    const legendMode = compact ? 'sheet' : 'card';
    const legendOpen = legend === legendMode;
    if (legend && (!visible || !legendOpen)) setLegend(null);
    const sheetOpen = inspect || (compact && legendOpen);
    const onCanvasKeyDown = useDiagramDelete(visible && !sheetOpen && !contextMenu && !exportMenu);
    const focused = allTables.find((table) => table.name === selectedTable);
    if (!visible) {
        if (inspect) setInspect(false);
        if (contextMenu) setContextMenu(null);
        if (exportMenu) setExportMenu(null);
    }
    const imageExportInFlight = useRef(false);

    // Callback per gestire il click su una tabella
    const handleTableClick = useCallback((tableId: string) => {
        setSelectedTable((prev) => (prev === tableId ? null : tableId));
    }, []);

    // Gestione click sui nodi tramite React Flow
    const onNodeClick = useCallback(
        (_event: React.MouseEvent, node: Node) => {
            handleTableClick(node.id);
        },
        [handleTableClick],
    );

    // Gestione context menu sui nodi tramite React Flow
    const onNodeContextMenu = useCallback((event: React.MouseEvent, node: Node) => {
        event.preventDefault();
        setContextMenu({x: event.clientX, y: event.clientY, tableId: node.id});
    }, []);

    // Callback per cambiare la direzione del layout
    const toggleLayoutDirection = useCallback(() => {
        setLayoutDirectionOverride((prev) => {
            const current = prev ?? layoutDirectionFromSettings;
            return current === 'LR' ? 'TB' : 'LR';
        });
    }, [layoutDirectionFromSettings]);

    // Export the full schema. Uses allNodes/allEdges rather than the rendered
    // nodes so the export stays complete even while a single table is focused.
    const handleExport = useCallback(
        async (format: SchemaExportFormat) => {
            if (allNodes.length === 0) return;

            const {extension, filterName, mimeType} = EXPORT_FILE_TYPES[format];

            try {
                let content: string;
                if (format === 'mermaid') {
                    content = generateMermaidErDiagram(allNodes, allEdges);
                } else if (format === 'dbml') {
                    content = generateDbml(allNodes, allEdges);
                } else if (format === 'dot') {
                    content = generateGraphvizDot(allNodes, allEdges);
                } else if (format === 'markdown') {
                    const scope = [database, schema].filter(Boolean).join('.');
                    content = generateMarkdownSchema(allNodes, allEdges, {scope});
                } else {
                    // Notes and table comments enrich the document; it is still
                    // worth exporting when either cannot be loaded.
                    const metadataScope = {
                        connectionId,
                        ...(database ? {database} : {}),
                        ...(schema ? {schema} : {}),
                    };
                    const [notes, tableInfos] = await Promise.allSettled([
                        client.call('get_schema_notes', {connectionId}),
                        client.call('get_tables', metadataScope),
                    ]);
                    content = generateHtmlSchema(allTables, {
                        scope: [database, schema].filter(Boolean).join('.'),
                        database,
                        schema,
                        notes: notes.status === 'fulfilled' ? notes.value : null,
                        tableComments:
                            tableInfos.status === 'fulfilled'
                                ? new Map(
                                      tableInfos.value.map((table) => [table.name, table.comment]),
                                  )
                                : undefined,
                    });
                }
                const downloaded = await downloadTextFile(platform, {
                    fileName: `schema_${new Date().toISOString().slice(0, 10)}.${extension}`,
                    contents: content,
                    mimeType,
                    filters: [{name: filterName, extensions: [extension]}],
                });
                if (downloaded) {
                    showAlert(t('erDiagram.exportSuccess'), {kind: 'info'});
                }
            } catch (err) {
                showAlert(String(err), {kind: 'error'});
            }
        },
        [
            allNodes,
            allEdges,
            allTables,
            client,
            connectionId,
            database,
            schema,
            platform,
            showAlert,
            t,
        ],
    );

    // Export the diagram as an image (SVG / PNG). The full diagram is rendered
    // for the capture (even while a single table is focused on screen), the
    // bounds are measured from the rendered nodes, and the previously rendered
    // nodes are restored afterwards.
    const handleImageExport = useCallback(
        async (format: DiagramImageFormat) => {
            if (allNodes.length === 0 || imageExportInFlight.current) return;

            const flowElement = flowWrapperRef.current?.querySelector<HTMLElement>('.react-flow');
            if (!flowElement) return;

            imageExportInFlight.current = true;
            const renderedNodes = nodes;
            const renderedEdges = edges;
            try {
                // Render every node for the capture: while a table is focused,
                // `nodes` holds only the filtered subgraph.
                setNodes(allNodes);
                setEdges(allEdges);
                await new Promise<void>((resolve) =>
                    requestAnimationFrame(() => {
                        requestAnimationFrame(() => resolve());
                    }),
                );

                const contents = await exportDiagramImage({
                    flowElement,
                    background: currentTheme.colors.bg.base,
                    format,
                });
                const extension = format === 'svg' ? 'svg' : 'png';
                const mimeType = format === 'svg' ? 'image/svg+xml' : 'image/png';
                const downloaded = await platform.downloadFile({
                    fileName: `schema_${new Date().toISOString().slice(0, 10)}.${extension}`,
                    contents,
                    mimeType,
                    filters: [{name: format.toUpperCase(), extensions: [extension]}],
                });
                if (downloaded) {
                    showAlert(t('erDiagram.exportSuccess'), {kind: 'info'});
                }
            } catch (err) {
                showAlert(String(err), {kind: 'error'});
            } finally {
                setNodes(renderedNodes);
                setEdges(renderedEdges);
                imageExportInFlight.current = false;
            }
        },
        [
            allNodes,
            allEdges,
            flowWrapperRef,
            nodes,
            edges,
            setNodes,
            setEdges,
            currentTheme,
            platform,
            showAlert,
            t,
        ],
    );

    // Callback per tornare alla vista completa
    const handleResetView = useCallback(() => {
        setSelectedTable(null);
    }, []);

    // Effetto per impostare il focus iniziale dalla URL
    useEffect(() => {
        const focusTable = searchParams.get('focusTable');
        if (focusTable && allNodes.length > 0) {
            // Verifica che la tabella esista
            const tableExists = allNodes.some((node) => node.id === focusTable);
            if (tableExists) {
                setSelectedTable(focusTable);
            }
        }
    }, [searchParams, allNodes]);

    // Keyboard shortcuts for zoom
    useEffect(() => {
        if (!visible || sheetOpen) return;
        const handleKeyDown = (e: KeyboardEvent) => {
            if (
                e.defaultPrevented ||
                e.ctrlKey ||
                e.metaKey ||
                e.altKey ||
                isTypingTarget(e.target) ||
                (e.target instanceof Element &&
                    e.target.closest('[role="dialog"], [role="listbox"]'))
            ) {
                return;
            }
            if (e.key === '+' || e.key === '=') {
                e.preventDefault();
                zoomIn();
            } else if (e.key === '-' || e.key === '_') {
                e.preventDefault();
                zoomOut();
            }
        };

        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [zoomIn, zoomOut, visible, sheetOpen]);
    const buildGraph = useCallback(
        (fetchedSchema: TableSchema[], relationships: readonly LocalRelationship[]) => {
            const initialNodes: Node[] = [];
            const initialEdges: Edge[] = [];
            const tableSet = new Set(fetchedSchema.map((t) => t.name));
            const activeLocal = filterLocalRelationshipsForDiagramRender(
                relationships,
                fetchedSchema,
                {
                    database: effectiveRelationshipDatabase,
                    schema: effectiveRelationshipSchema,
                },
            );

            const localColumnsByTable = new Map<string, Set<string>>();
            for (const rel of activeLocal) {
                const set = localColumnsByTable.get(rel.sourceTable) ?? new Set<string>();
                set.add(rel.sourceColumn);
                localColumnsByTable.set(rel.sourceTable, set);
            }

            fetchedSchema.forEach((table) => {
                const fkColumnNames = new Set(table.foreign_keys.map((fk) => fk.column_name));
                const localFkColumnNames = localColumnsByTable.get(table.name);

                initialNodes.push({
                    id: table.name,
                    type: 'schemaTable',
                    position: {x: 0, y: 0},
                    data: {
                        label: table.name,
                        columns: table.columns.map((c) => ({
                            name: c.name,
                            type: formatColumnType(c),
                            isPk: c.is_pk,
                            isFk: fkColumnNames.has(c.name),
                            isLocalFk: localFkColumnNames?.has(c.name) ?? false,
                        })),
                    },
                });

                table.foreign_keys.forEach((fk) => {
                    if (tableSet.has(fk.ref_table)) {
                        initialEdges.push({
                            id: `e-${table.name}-${fk.column_name}-${fk.ref_table}-${fk.ref_column}`,
                            source: table.name,
                            target: fk.ref_table,
                            sourceHandle: fk.column_name,
                            targetHandle: fk.ref_column,
                            animated: initialEdges.length < ANIMATION_THRESHOLD,
                            style: {stroke: 'var(--accent-primary)', strokeWidth: 1.5},
                            type: 'smoothstep',
                        });
                    }
                });
            });

            activeLocal.forEach((rel) => {
                initialEdges.push({
                    id: `local-${rel.id}`,
                    source: rel.sourceTable,
                    target: rel.targetTable,
                    sourceHandle: rel.sourceColumn,
                    targetHandle: rel.targetColumn,
                    animated: false,
                    ...(rel.name ? {label: rel.name} : {}),
                    data: {isLocal: true, localRelationshipId: rel.id},
                    style: {
                        stroke: 'var(--accent-secondary)',
                        strokeWidth: 1.5,
                        strokeDasharray: '6 4',
                    },
                    type: 'smoothstep',
                });
            });

            return getLayoutedElements(initialNodes, initialEdges, layoutDirection);
        },
        [effectiveRelationshipDatabase, effectiveRelationshipSchema, layoutDirection],
    );

    const handleRelationshipsChange = useCallback(
        (next: LocalRelationship[]) => {
            relationshipsGenerationRef.current += 1;
            localRelationshipsRef.current = next;
            setLocalRelationships(next);
            const tables = allTablesRef.current;
            if (tables.length === 0) return;
            const {nodes: layoutedNodes, edges: layoutedEdges} = buildGraph(tables, next);
            setAllNodes(layoutedNodes);
            setAllEdges(layoutedEdges);
            setNodes(layoutedNodes);
            setEdges(layoutedEdges);
        },
        [buildGraph, setNodes, setEdges],
    );

    useEffect(() => {
        if (!connectionId || typeof platform.subscribeRouteEvent !== 'function') return;
        let cancelled = false;
        let unsubscribe: (() => void) | undefined;
        void platform
            .subscribeRouteEvent<{connectionId?: string}>(
                'tabularis:local-relationships-changed',
                (payload) => {
                    if (cancelled) return;
                    if (payload?.connectionId && payload.connectionId !== connectionId) return;
                    const requestGen = ++relationshipsGenerationRef.current;
                    void Promise.resolve(client.call('get_local_relationships', {connectionId}))
                        .then((state) => {
                            if (
                                cancelled ||
                                relationshipsGenerationRef.current !== requestGen ||
                                !state
                            ) {
                                return;
                            }
                            const nextRelationships = normalizeLocalRelationships(state);
                            localRelationshipsRef.current = nextRelationships;
                            setLocalRelationships(nextRelationships);
                            const tables = allTablesRef.current;
                            if (tables.length === 0) return;
                            const {nodes: layoutedNodes, edges: layoutedEdges} = buildGraph(
                                tables,
                                nextRelationships,
                            );
                            setAllNodes(layoutedNodes);
                            setAllEdges(layoutedEdges);
                            setNodes(layoutedNodes);
                            setEdges(layoutedEdges);
                        })
                        .catch(() => {});
                },
            )
            .then((unsub) => {
                if (cancelled) {
                    unsub();
                } else {
                    unsubscribe = unsub;
                }
            });
        return () => {
            cancelled = true;
            unsubscribe?.();
        };
    }, [connectionId, client, platform, buildGraph, setNodes, setEdges]);

    // Main effect to load schema from backend
    useEffect(() => {
        let isMounted = true;
        let fitTimeoutId: ReturnType<typeof setTimeout> | undefined;

        const loadSchema = async () => {
            if (!connectionId) return;
            setLoading(true);
            const requestGen = ++relationshipsGenerationRef.current;

            try {
                const [fetchedSchema, localRelList] = await Promise.all([
                    getSchema(connectionId, undefined, schema, database),
                    Promise.resolve(client.call('get_local_relationships', {connectionId}))
                        .then((res) => normalizeLocalRelationships(res))
                        .catch(() => [] as LocalRelationship[]),
                ]);
                if (!isMounted) return;

                const relationships =
                    relationshipsGenerationRef.current === requestGen
                        ? localRelList
                        : localRelationshipsRef.current;

                if (relationshipsGenerationRef.current === requestGen) {
                    localRelationshipsRef.current = relationships;
                    setLocalRelationships(relationships);
                }

                const tableSet = new Set(fetchedSchema.map((t) => t.name));
                const {nodes: layoutedNodes, edges: layoutedEdges} = buildGraph(
                    fetchedSchema,
                    relationships,
                );

                if (isMounted) {
                    // A table focused in the previous schema may not exist here.
                    setSelectedTable((prev) => (prev && tableSet.has(prev) ? prev : null));
                    allTablesRef.current = fetchedSchema;
                    setAllTables(fetchedSchema);
                    setAllNodes(layoutedNodes);
                    setAllEdges(layoutedEdges);
                    setNodes(layoutedNodes);
                    setEdges(layoutedEdges);

                    // Fit view after rendering
                    fitTimeoutId = setTimeout(() => {
                        if (isMounted) {
                            fitView({padding: 0.2});
                        }
                    }, 100);
                }
            } catch (e) {
                console.error('Failed to load schema diagram', e);
                // Was silent otherwise — an empty canvas with no explanation reads
                // as "this schema has no tables" rather than "the fetch failed",
                // which is exactly what happened live against a plugin driver
                // missing an optional batch RPC before the RpcDriver-level fallback
                // for it existed.
                if (isMounted) {
                    // Drop the previously loaded schema, so the canvas and every
                    // export never show it under the newly selected scope.
                    allTablesRef.current = [];
                    setAllTables([]);
                    setAllNodes([]);
                    setAllEdges([]);
                    setNodes([]);
                    setEdges([]);
                    showAlert(t('erDiagram.loadError', {message: toErrorMessage(e)}), {
                        kind: 'error',
                    });
                }
            } finally {
                if (isMounted) {
                    setLoading(false);
                }
            }
        };

        loadSchema();

        return () => {
            isMounted = false;
            if (fitTimeoutId !== undefined) {
                clearTimeout(fitTimeoutId);
            }
        };
    }, [
        connectionId,
        refreshTrigger,
        getSchema,
        buildGraph,
        client,
        fitView,
        setNodes,
        setEdges,
        schema,
        database,
        showAlert,
        t,
    ]);

    // Effetto per filtrare i nodi quando una tabella è selezionata
    useEffect(() => {
        if (!selectedTable || allNodes.length === 0) {
            // Mostra tutti i nodi
            setNodes(allNodes);
            setEdges(allEdges);
            setTimeout(() => fitView({padding: 0.2}), 100);
            return;
        }

        // Trova tutte le tabelle correlate
        const relatedTables = new Set<string>([selectedTable]);

        // Trova tutte le tabelle che hanno FK verso la tabella selezionata o viceversa
        allEdges.forEach((edge) => {
            if (edge.source === selectedTable) {
                relatedTables.add(edge.target);
            }
            if (edge.target === selectedTable) {
                relatedTables.add(edge.source);
            }
        });

        // Filtra i nodi per mostrare solo la tabella selezionata e le sue relazioni
        const filteredNodes = allNodes.filter((node) => relatedTables.has(node.id));

        // Filtra gli edge per mostrare solo quelli tra le tabelle filtrate
        const filteredEdges = allEdges.filter(
            (edge) => relatedTables.has(edge.source) && relatedTables.has(edge.target),
        );

        // Ricalcola il layout per i nodi filtrati
        const {nodes: layoutedNodes, edges: layoutedEdges} = getLayoutedElements(
            filteredNodes,
            filteredEdges,
            layoutDirection,
        );

        setNodes(layoutedNodes);
        setEdges(layoutedEdges);

        setTimeout(() => fitView({padding: 0.2}), 100);
    }, [selectedTable, allNodes, allEdges, setNodes, setEdges, fitView, layoutDirection]);

    // Conditionally show MiniMap only for medium-sized schemas
    const shouldShowMiniMap = useMemo(() => {
        const nodeCount = nodes.length;
        return nodeCount >= 10 && nodeCount <= 100;
    }, [nodes.length]);

    return (
        <div
            ref={flowWrapperRef}
            className="w-full h-full min-w-0 overflow-hidden relative bg-base"
        >
            {loading && (
                <div className="absolute inset-0 z-50 flex items-center justify-center bg-base/80 backdrop-blur-sm">
                    <div className="flex flex-col items-center gap-3 text-secondary">
                        <Loader2 size={32} className="animate-spin text-accent" />
                        <span>{t('common.loading')}</span>
                    </div>
                </div>
            )}

            <div className="absolute top-4 left-4 right-4 z-10 flex w-fit max-w-full items-start gap-2 max-lg:top-2 max-lg:left-2 max-lg:right-2 [&_button]:justify-center pointer-coarse:[&_button]:min-h-touch pointer-coarse:[&_button]:min-w-touch [&_button]:focus-visible:outline [&_button]:focus-visible:outline-2 [&_button]:focus-visible:outline-offset-2 [&_button]:focus-visible:outline-focus">
                {visible && (
                    <SchemaDiagramLegend
                        compact={compact}
                        open={legendOpen}
                        onOpenChange={(open) => setLegend(open ? legendMode : null)}
                    />
                )}
                <button
                    type="button"
                    aria-label={t('erDiagram.focusOnTable')}
                    title={t('erDiagram.focusOnTable')}
                    disabled={!allTables.length}
                    onClick={() => setInspect(true)}
                    className="flex items-center gap-2 px-3 py-2 bg-elevated hover:bg-surface-secondary text-primary rounded-lg border border-strong shadow-lg text-sm font-medium disabled:opacity-50"
                >
                    <Focus size={16} />
                    {!compact && <span>{t('sidebar.tables')}</span>}
                </button>

                <button
                    onClick={toggleLayoutDirection}
                    aria-label={t(
                        layoutDirection === 'LR'
                            ? 'erDiagram.switchToVertical'
                            : 'erDiagram.switchToHorizontal',
                    )}
                    className="flex items-center gap-2 px-3 py-2 bg-elevated hover:bg-surface-secondary text-primary rounded-lg border border-strong transition-colors shadow-lg text-sm font-medium"
                    title={
                        layoutDirection === 'LR'
                            ? t('erDiagram.switchToVertical')
                            : t('erDiagram.switchToHorizontal')
                    }
                >
                    {layoutDirection === 'LR' ? (
                        <>
                            <ArrowLeftRight size={16} />
                            {!compact && <span>{t('erDiagram.horizontal')}</span>}
                        </>
                    ) : (
                        <>
                            <ArrowUpDown size={16} />
                            {!compact && <span>{t('erDiagram.vertical')}</span>}
                        </>
                    )}
                </button>

                <button
                    onClick={(event) => {
                        const rect = event.currentTarget.getBoundingClientRect();
                        setExportMenu({x: rect.left, y: rect.bottom + 4});
                    }}
                    disabled={allNodes.length === 0}
                    className="flex items-center gap-2 px-3 py-2 bg-elevated hover:bg-surface-secondary text-primary rounded-lg border border-strong transition-colors shadow-lg text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed"
                    aria-label={t('erDiagram.export')}
                    title={t('erDiagram.export')}
                >
                    <Download size={16} />
                    {!compact && <span>{t('erDiagram.export')}</span>}
                    {!compact && <ChevronDown size={14} />}
                </button>

                <button
                    type="button"
                    aria-label={t('localRelationships.manage')}
                    title={t('localRelationships.manage')}
                    disabled={!allTables.length}
                    onClick={() =>
                        setRelationshipsModal({
                            open: true,
                            initialSourceTable: selectedTable ?? undefined,
                        })
                    }
                    className="flex items-center gap-2 px-3 py-2 bg-elevated hover:bg-surface-secondary text-primary rounded-lg border border-strong shadow-lg text-sm font-medium disabled:opacity-50"
                >
                    <GitFork size={16} className="text-accent-secondary" />
                    {!compact && <span>{t('localRelationships.toolbarButton')}</span>}
                </button>

                {selectedTable && (
                    <button
                        onClick={handleResetView}
                        className="flex items-center gap-2 px-3 py-2 bg-accent-primary hover:bg-accent-primary/90 text-inverse rounded-lg border border-accent-primary transition-colors shadow-lg text-sm font-medium"
                        aria-label={t('erDiagram.showAllTables')}
                        title={t('erDiagram.showAllTables')}
                    >
                        <Maximize2 size={16} />
                        {!compact && <span>{t('erDiagram.showAll')}</span>}
                    </button>
                )}
            </div>

            {inspect && (
                <DiagramPanel title={t('erDiagram.focusOnTable')} onClose={() => setInspect(false)}>
                    <div className="p-4 space-y-4">
                        <Select
                            ariaLabel={t('sidebar.tables')}
                            placeholder={t('sidebar.tables')}
                            options={allTables.map((table) => table.name)}
                            value={focused?.name ?? null}
                            triggerClassName="pointer-coarse:min-h-touch"
                            onChange={setSelectedTable}
                        />
                        {focused && (
                            <ul className="divide-y divide-default text-sm text-secondary [overflow-wrap:anywhere]">
                                {focused.columns.map((column) => (
                                    <li key={column.name} className="py-2">
                                        <span className="font-mono text-primary">
                                            {column.name}
                                        </span>{' '}
                                        {formatColumnType(column)}
                                        {column.is_pk && (
                                            <div className="text-semantic-pk">
                                                {t('erDiagram.primaryKey')}
                                            </div>
                                        )}
                                        {focused.foreign_keys
                                            .filter((fk) => fk.column_name === column.name)
                                            .map((fk) => (
                                                <div key={fk.name} className="text-semantic-fk">
                                                    {t('erDiagram.foreignKey')}:{' '}
                                                    {fk.ref_schema && `${fk.ref_schema}.`}
                                                    {fk.ref_table}.{fk.ref_column}
                                                </div>
                                            ))}
                                        {filterLocalRelationshipsForDiagram(localRelationships, {
                                            database: effectiveRelationshipDatabase,
                                            schema: effectiveRelationshipSchema,
                                        })
                                            .filter(
                                                (rel) =>
                                                    rel.sourceTable === focused.name &&
                                                    rel.sourceColumn === column.name,
                                            )
                                            .map((rel) => (
                                                <div key={rel.id} className="text-accent-secondary">
                                                    {t('erDiagram.localRelationship')}:{' '}
                                                    {rel.targetSchema && `${rel.targetSchema}.`}
                                                    {rel.targetTable}.{rel.targetColumn}
                                                </div>
                                            ))}
                                    </li>
                                ))}
                            </ul>
                        )}
                    </div>
                </DiagramPanel>
            )}

            {selectedTable && !compact && (
                <div className="absolute bottom-4 left-1/2 -translate-x-1/2 max-w-[40%] truncate z-10 px-4 py-2 bg-accent-primary text-inverse rounded-lg border border-accent-primary shadow-lg text-sm font-medium">
                    {t('erDiagram.focusedOn')}: {selectedTable}
                </div>
            )}

            <ReactFlow
                className="[&>.react-flow\_\_renderer]:touch-none"
                ariaLabelConfig={ariaLabelConfig}
                deleteKeyCode={null}
                onKeyDown={onCanvasKeyDown}
                nodes={nodes}
                edges={edges}
                onNodesChange={onNodesChange}
                onEdgesChange={onEdgesChange}
                onNodeClick={onNodeClick}
                onNodeContextMenu={onNodeContextMenu}
                nodeTypes={nodeTypes}
                fitView
                minZoom={0.05}
                maxZoom={2}
                defaultEdgeOptions={{type: 'smoothstep'}}
                nodesDraggable={!nodesLocked}
                nodesConnectable={false}
                elementsSelectable={true}
                panOnScroll={false}
                zoomOnScroll={true}
                zoomOnPinch={true}
                zoomOnDoubleClick={false}
                panOnDrag={true}
            >
                <Background gap={20} size={1} color={currentTheme.colors.border.default} />
                <Controls
                    orientation={compact ? 'horizontal' : 'vertical'}
                    className="!bg-surface-secondary !border-strong !shadow-xl pointer-coarse:[&_button]:min-w-touch pointer-coarse:[&_button]:min-h-touch"
                    showInteractive={false}
                >
                    <ControlButton
                        onClick={() => setNodesLocked((prev) => !prev)}
                        aria-label={
                            nodesLocked ? t('erDiagram.unlockNodes') : t('erDiagram.lockNodes')
                        }
                        title={nodesLocked ? t('erDiagram.unlockNodes') : t('erDiagram.lockNodes')}
                    >
                        {nodesLocked ? <Lock size={14} /> : <LockOpen size={14} />}
                    </ControlButton>
                </Controls>
                {!compact && shouldShowMiniMap && (
                    <MiniMap
                        nodeColor={() => currentTheme.colors.accent.primary}
                        maskColor={withThemeAlpha(currentTheme.colors.bg.base, 0.9)}
                        className="!bg-elevated !border !border-default !shadow-xl"
                        style={{height: 120, width: 200}}
                    />
                )}
            </ReactFlow>

            {/* Context Menu */}
            {exportMenu && (
                <ContextMenu
                    compact={compact}
                    x={exportMenu.x}
                    y={exportMenu.y}
                    onClose={() => setExportMenu(null)}
                    items={[
                        {
                            label: t('erDiagram.exportMermaid'),
                            icon: Download,
                            action: () => handleExport('mermaid'),
                        },
                        {
                            label: t('erDiagram.exportDbml'),
                            icon: Download,
                            action: () => handleExport('dbml'),
                        },
                        {
                            label: t('erDiagram.exportMarkdown'),
                            icon: Download,
                            action: () => handleExport('markdown'),
                        },
                        {
                            label: t('erDiagram.exportSvg'),
                            icon: Download,
                            action: () => handleImageExport('svg'),
                        },
                        {
                            label: t('erDiagram.exportPng'),
                            icon: Download,
                            action: () => handleImageExport('png'),
                        },
                        {
                            label: t('erDiagram.exportDot'),
                            icon: Download,
                            action: () => handleExport('dot'),
                        },
                        {
                            label: t('erDiagram.exportHtml'),
                            icon: Download,
                            action: () => handleExport('html'),
                        },
                    ]}
                />
            )}

            {contextMenu && (
                <ContextMenu
                    compact={compact}
                    x={contextMenu.x}
                    y={contextMenu.y}
                    onClose={() => setContextMenu(null)}
                    items={[
                        {
                            label: t('erDiagram.focusOnTable'),
                            icon: Focus,
                            action: () => {
                                setSelectedTable(contextMenu.tableId);
                            },
                        },
                        {
                            label: t('localRelationships.manage'),
                            icon: GitFork,
                            action: () => {
                                setRelationshipsModal({
                                    open: true,
                                    initialSourceTable: contextMenu.tableId,
                                });
                            },
                        },
                        ...(selectedTable
                            ? [
                                  {
                                      label: t('erDiagram.showAll'),
                                      icon: Maximize2,
                                      action: () => {
                                          setSelectedTable(null);
                                      },
                                  },
                              ]
                            : []),
                    ]}
                />
            )}

            {relationshipsModal.open && (
                <LocalRelationshipsModal
                    isOpen={relationshipsModal.open}
                    onClose={() => setRelationshipsModal({open: false})}
                    connectionId={connectionId}
                    database={effectiveRelationshipDatabase}
                    snapshotDatabase={database}
                    schema={effectiveRelationshipSchema}
                    snapshotSchema={schema}
                    initialSourceTable={relationshipsModal.initialSourceTable}
                    tables={allTables}
                    relationships={localRelationships}
                    onRelationshipsChange={handleRelationshipsChange}
                />
            )}
        </div>
    );
};

interface SchemaDiagramProps {
    connectionId: string;
    refreshTrigger: number;
    schema?: string;
    database?: string;
    relationshipDatabase?: string;
    relationshipSchema?: string | null;
}

export const SchemaDiagram = ({
    connectionId,
    refreshTrigger,
    schema,
    database,
    relationshipDatabase,
    relationshipSchema,
}: SchemaDiagramProps) => (
    <ReactFlowProvider>
        <SchemaDiagramContent
            connectionId={connectionId}
            refreshTrigger={refreshTrigger}
            schema={schema}
            database={database}
            relationshipDatabase={relationshipDatabase}
            relationshipSchema={relationshipSchema}
        />
    </ReactFlowProvider>
);
