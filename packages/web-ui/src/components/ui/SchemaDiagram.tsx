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
} from 'lucide-react';
import {
    generateMermaidErDiagram,
    generateDbml,
    generateMarkdownSchema,
    generateGraphvizDot,
    generateHtmlSchema,
} from '@/utils/schemaExport';
import type {TableSchema} from '@/types/editor';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {applyEdgeHighlight, isSameRelationship} from '@/utils/schemaDiagramHighlight';
import {formatColumnType} from '@/utils/columnType';
import {isCrossSchemaForeignKey} from '@/utils/foreignKeys';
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
import {startEdge} from '@/utils/direction';
import {exportDiagramImage, type DiagramImageFormat} from '@/utils/schemaDiagramImageExport';

const nodeTypes = {
    schemaTable: SchemaTableNodeComponent,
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
}

const SchemaDiagramContent = ({
    connectionId,
    refreshTrigger,
    schema,
    database,
}: SchemaDiagramContentProps) => {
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
    const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
    const [exportingImage, setExportingImage] = useState(false);
    const [nodesLocked, setNodesLocked] = useState(true);
    const [allNodes, setAllNodes] = useState<Node[]>([]);
    const [allEdges, setAllEdges] = useState<Edge[]>([]);
    // The full metadata (nullability, defaults, comments, every foreign key),
    // which the diagram nodes leave out; the HTML data dictionary needs it.
    const [allTables, setAllTables] = useState<TableSchema[]>([]);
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
    // Bumped whenever a schema load starts, so a stale export restore can be skipped.
    const graphGenerationRef = useRef(0);

    // Callback per gestire il click su una tabella
    const handleTableClick = useCallback((tableId: string) => {
        setSelectedTable((prev) => (prev === tableId ? null : tableId));
    }, []);

    const toggleEdge = useCallback(
        (edgeId: string) => {
            setSelectedEdgeId((prev) => {
                const all = edges;
                const next = all.find((e) => e.id === edgeId);
                const cur = prev ? all.find((e) => e.id === prev) : undefined;
                return prev === edgeId || (next && cur && isSameRelationship(next, cur))
                    ? null
                    : edgeId;
            });
        },
        [edges],
    );
    const onEdgeClick = useCallback(
        (_event: React.MouseEvent, edge: Edge) => toggleEdge(edge.id),
        [toggleEdge],
    );
    const onPaneClick = useCallback(() => setSelectedEdgeId(null), []);

    // Gestione click sui nodi tramite React Flow
    const onNodeClick = useCallback(
        (_event: React.MouseEvent, node: Node) => {
            setSelectedEdgeId(null);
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
            // The relationship highlight is transient: keep it out of the image.
            setExportingImage(true);
            const renderedNodes = nodes;
            const renderedEdges = edges;
            const exportGeneration = graphGenerationRef.current;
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
                // Skip the restore if a schema load started meanwhile.
                if (graphGenerationRef.current === exportGeneration) {
                    setNodes(renderedNodes);
                    setEdges(renderedEdges);
                }
                setExportingImage(false);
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
    // Main effect to load schema from backend
    useEffect(() => {
        let isMounted = true;

        const loadSchema = async () => {
            if (!connectionId) return;
            graphGenerationRef.current += 1;
            setLoading(true);

            try {
                const fetchedSchema = await getSchema(connectionId, undefined, schema, database);
                if (!isMounted) return;

                // Build nodes and edges with optimizations
                const initialNodes: Node[] = [];
                const initialEdges: Edge[] = [];
                const tableSet = new Set(fetchedSchema.map((t) => t.name));

                fetchedSchema.forEach((table) => {
                    // Build FK lookup Set ONCE per table for O(1) lookups
                    const fkColumnNames = new Set(table.foreign_keys.map((fk) => fk.column_name));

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
                                isFk: fkColumnNames.has(c.name), // O(1) lookup
                            })),
                        },
                    });

                    table.foreign_keys.forEach((fk) => {
                        // A same-named table here is not the target of a cross-schema key.
                        if (tableSet.has(fk.ref_table) && !isCrossSchemaForeignKey(fk, schema)) {
                            initialEdges.push({
                                id: `e-${table.name}-${fk.column_name}-${fk.ref_table}-${fk.ref_column}`,
                                source: table.name,
                                target: fk.ref_table,
                                sourceHandle: fk.column_name,
                                targetHandle: fk.ref_column,
                                animated: initialEdges.length < ANIMATION_THRESHOLD, // Conditional animation
                                style: {stroke: 'var(--accent-primary)', strokeWidth: 1.5},
                                type: 'smoothstep',
                                data: {fkName: fk.name},
                            });
                        }
                    });
                });

                // Calculate layout
                const {nodes: layoutedNodes, edges: layoutedEdges} = getLayoutedElements(
                    initialNodes,
                    initialEdges,
                    layoutDirection,
                );

                if (isMounted) {
                    // A table focused in the previous schema may not exist here.
                    setSelectedTable((prev) => (prev && tableSet.has(prev) ? prev : null));
                    // An edge selected in the previous schema must not carry over.
                    setSelectedEdgeId(null);
                    setAllTables(fetchedSchema);
                    setAllNodes(layoutedNodes);
                    setAllEdges(layoutedEdges);
                    setNodes(layoutedNodes);
                    setEdges(layoutedEdges);

                    // Fit view after rendering
                    setTimeout(() => {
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
                    setSelectedEdgeId(null);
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
        };
    }, [
        connectionId,
        refreshTrigger,
        getSchema,
        fitView,
        setNodes,
        setEdges,
        layoutDirection,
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

    const highlighted = useMemo(
        () => applyEdgeHighlight(nodes, edges, exportingImage ? null : selectedEdgeId, toggleEdge),
        [nodes, edges, selectedEdgeId, exportingImage, toggleEdge],
    );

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

            <div className="absolute top-4 start-4 end-4 z-10 flex w-fit max-w-full items-start gap-2 max-lg:top-2 max-lg:start-2 max-lg:end-2 [&_button]:justify-center pointer-coarse:[&_button]:min-h-touch pointer-coarse:[&_button]:min-w-touch [&_button]:focus-visible:outline [&_button]:focus-visible:outline-2 [&_button]:focus-visible:outline-offset-2 [&_button]:focus-visible:outline-focus">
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
                        setExportMenu({x: startEdge(rect), y: rect.bottom + 4});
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
                                        <bdi>{formatColumnType(column)}</bdi>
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
                className="[&>.react-flow\_\_renderer]:touch-none [&_.react-flow\_\_edge:focus-visible]:outline [&_.react-flow\_\_edge:focus-visible]:outline-2 [&_.react-flow\_\_edge:focus-visible]:outline-focus"
                ariaLabelConfig={ariaLabelConfig}
                deleteKeyCode={null}
                onKeyDown={(event) => {
                    onCanvasKeyDown(event);
                    // Runs after React Flow's own edge handler (selection, Escape).
                    if (
                        event.key === 'Escape' &&
                        event.target instanceof Element &&
                        event.target.matches('.react-flow__edge')
                    ) {
                        setSelectedEdgeId(null);
                    }
                    if (
                        (event.key === 'Enter' || event.key === ' ') &&
                        event.target instanceof Element &&
                        event.target.matches('.react-flow__edge')
                    ) {
                        const id = event.target.getAttribute('data-id');
                        if (id) {
                            event.preventDefault();
                            toggleEdge(id);
                        }
                    }
                }}
                nodes={highlighted.nodes}
                edges={highlighted.edges}
                onNodesChange={onNodesChange}
                onEdgesChange={onEdgesChange}
                onEdgeClick={onEdgeClick}
                onPaneClick={onPaneClick}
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
        </div>
    );
};

interface SchemaDiagramProps {
    connectionId: string;
    refreshTrigger: number;
    schema?: string;
    database?: string;
}

export const SchemaDiagram = ({
    connectionId,
    refreshTrigger,
    schema,
    database,
}: SchemaDiagramProps) => (
    <ReactFlowProvider>
        <SchemaDiagramContent
            connectionId={connectionId}
            refreshTrigger={refreshTrigger}
            schema={schema}
            database={database}
        />
    </ReactFlowProvider>
);
