import {useCallback, useEffect, useMemo, useRef, useState, type ReactNode} from 'react';
import {useTranslation} from 'react-i18next';
import {Select} from './Select';
import {DiagramPanel} from './DiagramPanel';
import {QueryTables, type JoinDraft} from './QueryTables';
import {DiagramVisibilityContext} from '@/contexts/DiagramVisibilityContext';
import {useDiagramDelete} from '@/hooks/useDiagramDelete';
import {useDiagramLayout} from '@/hooks/useDiagramLayout';
import type {Tab} from '@/types/editor';
import {resolveTabQuerySchema, usesMultiDatabaseLayout} from '@/utils/database';
import {
    ReactFlow,
    Background,
    Controls,
    MiniMap,
    useNodesState,
    useEdgesState,
    addEdge,
    type Connection,
    type Edge,
    type Node,
    ReactFlowProvider,
    useReactFlow,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import {TableNodeComponent, type TableNodeData, type ColumnAggregation} from './TableNode';
import {JoinEdge, type JoinType} from './JoinEdge';
import {useDatabase} from '@/hooks/useDatabase';
import {dragState} from '@/utils/dragState';
import {useEditor} from '@/hooks/useEditor';
import {useTheme} from '@/hooks/useTheme';
import {withThemeAlpha} from '@/utils/themeColor';
import {Filter, SortAsc, Group, Hash, X, Plus} from 'lucide-react';
import {generateVisualQuerySQL, type WhereCondition, type OrderByClause} from '@/utils/visualQuery';
import {useTabularisClient} from '@/hooks/useTabularisClient';

const TOOL_BUTTON =
    'min-w-0 truncate rounded-lg border border-strong px-3 py-2 bg-elevated hover:bg-surface-secondary pointer-coarse:min-h-touch focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus';
const OPERATORS = ['=', '!=', '>', '<', '>=', '<=', 'LIKE', 'IN'];
const OPERATOR_LABELS: Record<string, string> = {'>=': '\u2265', '<=': '\u2264'};
const DIRECTION_LABELS: Record<string, string> = {ASC: 'ASC ↑', DESC: 'DESC ↓'};

const nodeTypes = {
    table: TableNodeComponent,
};

const edgeTypes = {
    join: JoinEdge,
};

interface VisualQueryBuilderProps {
    tab: Tab;
    isVisible: boolean;
}

function SettingsPanel({
    compact,
    onClose,
    children,
}: {
    compact: boolean;
    onClose: () => void;
    children: ReactNode;
}) {
    const {t} = useTranslation();
    if (compact)
        return (
            <DiagramPanel title={t('queryBuilder.settings')} onClose={onClose}>
                {children}
            </DiagramPanel>
        );
    return (
        <div className="w-96 shrink-0 bg-elevated border-l border-default flex flex-col overflow-hidden shadow-2xl">
            <div className="px-5 py-4 border-b border-default flex items-center justify-between bg-base">
                <h3 className="font-semibold text-base text-primary">
                    {t('queryBuilder.settings')}
                </h3>
                <button
                    type="button"
                    onClick={onClose}
                    className="text-muted hover:text-primary transition-colors p-1.5 hover:bg-surface-secondary rounded pointer-coarse:min-h-touch pointer-coarse:min-w-touch focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                    aria-label={t('common.close')}
                >
                    <X size={18} />
                </button>
            </div>
            {children}
        </div>
    );
}

const VisualQueryBuilderContent = ({tab, isVisible}: VisualQueryBuilderProps) => {
    const {t} = useTranslation();
    const client = useTabularisClient();
    const {
        activeConnectionId,
        connectionDataMap,
        activeDatabaseName,
        activeDriver,
        activeCapabilities,
        activeSchema,
        tables,
        schemaDataMap,
        databaseDataMap,
        nestedDatabaseDataMap,
        selectedDatabases,
        selectedSchemas,
    } = useDatabase();
    const {updateTab} = useEditor();
    const {ref, compact, visible, ariaLabelConfig} = useDiagramLayout(
        isVisible && activeConnectionId === tab.connectionId,
    );
    const multiDb = usesMultiDatabaseLayout(activeCapabilities, selectedDatabases);
    const [graphDatabase, setGraphDatabase] = useState<string>();
    const database = activeCapabilities?.schemas
        ? (tab.database ?? graphDatabase ?? selectedDatabases[0])
        : undefined;
    const nested = database ? nestedDatabaseDataMap[database] : undefined;
    const schema = resolveTabQuerySchema(
        tab,
        multiDb,
        selectedDatabases,
        nested?.activeSchema ?? activeSchema,
    );
    const tableMap = nested?.schemaDataMap ?? (multiDb ? databaseDataMap : schemaDataMap);
    const sources = multiDb
        ? selectedDatabases
        : activeCapabilities?.schemas && !tab.schema
          ? (nested?.selectedSchemas ?? selectedSchemas)
          : undefined;
    const missingDatabase =
        database && !nested && (selectedDatabases.length > 0 || database !== activeDatabaseName);
    const availableTables = useMemo(() => {
        // List loaded flat databases or selected schemas within this database,
        // not just the default used for execution.
        if (missingDatabase) return [];
        if (sources && sources.length > 1) {
            const loaded = sources.filter((source) => tableMap[source]?.tables.length);
            return loaded.flatMap((source) =>
                tableMap[source].tables.map(({name}) => ({
                    name,
                    schema: source,
                    label: multiDb || loaded.length > 1 ? `${source}.${name}` : name,
                })),
            );
        }
        const scoped = schema ? (tableMap[schema]?.tables ?? tables) : tables;
        return scoped.map((table) => ({
            name: table.name,
            schema: table.schema ?? schema,
            label: table.name,
        }));
    }, [missingDatabase, multiDb, sources, schema, tableMap, tables]);
    const {currentTheme} = useTheme();
    const {screenToFlowPosition} = useReactFlow();

    const [nodes, setNodes, onNodesChange] = useNodesState<Node>(tab.flowState?.nodes || []);
    const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>(tab.flowState?.edges || []);
    const [sidebar, setSidebar] = useState(true);
    const [panel, setPanel] = useState<'settings' | 'sql' | null>(null);
    const [draft, setDraft] = useState<JoinDraft>({});
    const [adding, setAdding] = useState(false);
    const [addFailed, setAddFailed] = useState(false);
    const onCanvasKeyDown = useDiagramDelete(visible && !panel);
    const showSettings = compact ? panel === 'settings' : sidebar;
    if (panel && (!visible || (!compact && panel === 'settings'))) setPanel(null);

    const saved = tab.flowState?.settings;
    const [whereConditions, setWhereConditions] = useState<WhereCondition[]>(
        saved?.whereConditions ?? [],
    );
    const [orderBy, setOrderBy] = useState<OrderByClause[]>(saved?.orderBy ?? []);
    const [groupBy, setGroupBy] = useState<string[]>(saved?.groupBy ?? []);
    const [limit, setLimit] = useState(saved?.limit ?? '');
    const settings = useMemo(
        () => ({whereConditions, orderBy, groupBy, limit}),
        [whereConditions, orderBy, groupBy, limit],
    );

    // SQL clauses use positional aliases. Rebase them before generating SQL
    // when either React Flow or the settings panel removes a table.
    const [tableIds, setTableIds] = useState(() => nodes.map((node) => node.id));
    if (tableIds.length !== nodes.length || nodes.some((node, i) => node.id !== tableIds[i])) {
        const nextIds = nodes.map((node) => node.id);
        setTableIds(nextIds);
        if (tableIds.some((id, i) => id !== nextIds[i])) {
            const rebase = (column: string) => {
                if (!column) return '';
                const dot = column.indexOf('.');
                const id = tableIds[Number(column.slice(1, dot)) - 1];
                const index = nextIds.indexOf(id);
                return index === -1 ? null : `t${index + 1}${column.slice(dot)}`;
            };
            const rebaseClause = <T extends {column: string}>(clause: T) => {
                const column = rebase(clause.column);
                return column === null ? [] : [{...clause, column}];
            };
            setWhereConditions(whereConditions.flatMap(rebaseClause));
            setOrderBy(orderBy.flatMap(rebaseClause));
            setGroupBy(groupBy.flatMap((column) => rebase(column) ?? []));
        }
    }

    // Handle Column Check
    const onColumnCheck = useCallback(
        (nodeId: string, column: string, checked: boolean) => {
            setNodes((nds) =>
                nds.map((node) => {
                    if (node.id === nodeId) {
                        const data = node.data as TableNodeData;
                        return {
                            ...node,
                            data: {
                                ...data,
                                selectedColumns: {
                                    ...data.selectedColumns,
                                    [column]: checked,
                                },
                            },
                        };
                    }
                    return node;
                }),
            );
        },
        [setNodes],
    );

    // Handle Column Aggregation
    const onColumnAggregation = useCallback(
        (nodeId: string, column: string, aggregation: ColumnAggregation) => {
            setNodes((nds) =>
                nds.map((node) => {
                    if (node.id === nodeId) {
                        const data = node.data as TableNodeData;
                        return {
                            ...node,
                            data: {
                                ...data,
                                columnAggregations: {
                                    ...data.columnAggregations,
                                    [column]: aggregation,
                                },
                            },
                        };
                    }
                    return node;
                }),
            );
        },
        [setNodes],
    );

    // Handle Column Alias
    const onColumnAlias = useCallback(
        (nodeId: string, column: string, alias: string, order?: number) => {
            setNodes((nds) =>
                nds.map((node) => {
                    if (node.id === nodeId) {
                        const data = node.data as TableNodeData;
                        return {
                            ...node,
                            data: {
                                ...data,
                                columnAliases: {
                                    ...data.columnAliases,
                                    [column]: {alias, order},
                                },
                            },
                        };
                    }
                    return node;
                }),
            );
        },
        [setNodes],
    );

    // Delete node handler
    const deleteNode = useCallback(
        (nodeId: string) => {
            setNodes((nds) => nds.filter((n) => n.id !== nodeId));
            setEdges((eds) => eds.filter((e) => e.source !== nodeId && e.target !== nodeId));
        },
        [setNodes, setEdges],
    );

    // Restore handlers on mount (if loading from state)
    useEffect(() => {
        setNodes((nds) =>
            !nds.length
                ? nds
                : nds.map((n) => ({
                      ...n,
                      data: {
                          ...(n.data as TableNodeData),
                          onColumnCheck: (col: string, checked: boolean) =>
                              onColumnCheck(n.id, col, checked),
                          onColumnAggregation: (col: string, agg: ColumnAggregation) =>
                              onColumnAggregation(n.id, col, agg),
                          onColumnAlias: (col: string, alias: string, order?: number) =>
                              onColumnAlias(n.id, col, alias, order),
                          onDelete: () => deleteNode(n.id),
                      },
                  })),
        );
    }, [deleteNode, onColumnCheck, onColumnAggregation, onColumnAlias]); // eslint-disable-line react-hooks/exhaustive-deps

    const sql = useMemo(
        () =>
            generateVisualQuerySQL(
                nodes as Node<TableNodeData>[],
                edges.map((edge) => ({
                    id: edge.id,
                    source: edge.source,
                    target: edge.target,
                    sourceHandle: edge.sourceHandle ?? undefined,
                    targetHandle: edge.targetHandle ?? undefined,
                    data: edge.data as {joinType: JoinType} | undefined,
                })),
                whereConditions,
                orderBy,
                groupBy,
                limit,
                activeCapabilities ?? activeDriver,
            ),
        [nodes, edges, whereConditions, orderBy, groupBy, limit, activeDriver, activeCapabilities],
    );

    // A manifest can be provisional until connection discovery overrides it.
    // A successful connection with no metadata uses the manifest as-is.
    const connection = connectionDataMap[tab.connectionId];
    const dialectReady =
        activeConnectionId === tab.connectionId &&
        !!(activeCapabilities || activeDriver) &&
        (!connection?.usesConnectionMetadata || !!connection.metadata || connection.isConnected);

    // A reconnect can change quoting without remounting the builder. Only trust
    // a dialect once the graph reproduces the saved SQL or the user applies it.
    const dialect = activeCapabilities
        ? `${activeCapabilities.sql_dialect}:${activeCapabilities.identifier_quote}`
        : activeDriver;
    const [restoredDialect, setRestoredDialect] = useState<string | null>(null);
    const restoring = !!tab.query && (!dialectReady || restoredDialect !== dialect);
    if (restoring && dialectReady && tab.query === sql) setRestoredDialect(dialect);

    const previous = useRef({nodes, edges, settings, sql: tab.query});
    const saveGraph = useCallback(
        (includeQuery: boolean) => {
            previous.current = {nodes, edges, settings, sql};
            updateTab(tab.id, {
                flowState: {nodes, edges, settings},
                ...(includeQuery && {query: sql}),
                ...(graphDatabase && !tab.database && {database: graphDatabase}),
            });
        },
        [nodes, edges, settings, sql, updateTab, tab.id, graphDatabase, tab.database],
    );
    useEffect(() => {
        if (!dialectReady || restoring) return;
        const graphChanged = nodes !== previous.current.nodes || edges !== previous.current.edges;
        const queryChanged = sql !== previous.current.sql;
        if (
            !queryChanged &&
            settings === previous.current.settings &&
            (!graphChanged || nodes.some((node) => node.dragging))
        )
            return;
        // Save even unfinished filters (which may not change the SQL yet),
        // together with the graph on the owning tab. Skip intermediate drag frames.
        saveGraph(queryChanged);
    }, [dialectReady, restoring, nodes, edges, settings, sql, saveGraph]);

    const onConnect = useCallback(
        (params: Connection, joinType: JoinType = 'INNER') => {
            const newEdge = {
                ...params,
                type: 'join',
                data: {joinType},
                label: joinType,
            };
            setEdges((eds) => addEdge(newEdge, eds));
        },
        [setEdges],
    );

    const addTable = useCallback(
        async (tableName: string, tableSchema?: string | null, position?: Node['position']) => {
            if (!activeConnectionId || !visible || (adding && database && !tab.database)) return;
            setAdding(true);
            setAddFailed(false);
            try {
                const columns = await client.call('get_columns', {
                    connectionId: activeConnectionId,
                    tableName,
                    ...(tableSchema ? {schema: tableSchema} : {}),
                    ...(database ? {database} : {}),
                });
                const newNodeId = `${tableName}-${Date.now()}`;

                const newNode: Node = {
                    id: newNodeId,
                    type: 'table',
                    position: position ?? {x: 16, y: 64},
                    data: {
                        label: tableName,
                        schema: tableSchema,
                        columns: columns.map((c) => ({name: c.name, type: c.data_type})),
                        selectedColumns: {},
                        columnAggregations: {},
                        columnAliases: {},
                        onColumnCheck: (col: string, checked: boolean) =>
                            onColumnCheck(newNodeId, col, checked),
                        onColumnAggregation: (col: string, agg: ColumnAggregation) =>
                            onColumnAggregation(newNodeId, col, agg),
                        onColumnAlias: (col: string, alias: string, order?: number) =>
                            onColumnAlias(newNodeId, col, alias, order),
                        onDelete: () => deleteNode(newNodeId),
                    },
                };

                // Bind the first successful request, not the default database at
                // response time. Persist it with the graph, even on a hidden tab.
                if (database && !tab.database) setGraphDatabase(database);
                setNodes((nds) => {
                    if (position || !nds.length) return nds.concat(newNode);
                    const x =
                        Math.max(...nds.map((n) => n.position.x + (n.measured?.width ?? 220))) + 80;
                    return nds.concat({...newNode, position: {...newNode.position, x}});
                });
            } catch (e) {
                console.error('Failed to fetch columns', e);
                setAddFailed(true);
            } finally {
                setAdding(false);
            }
        },
        [
            client,
            activeConnectionId,
            visible,
            adding,
            tab.database,
            setNodes,
            onColumnCheck,
            onColumnAggregation,
            onColumnAlias,
            deleteNode,
            database,
        ],
    );

    const onPointerUp = (event: React.PointerEvent) => {
        if (!dragState.table) return;
        void addTable(
            dragState.table,
            dragState.schema ?? activeSchema,
            screenToFlowPosition({x: event.clientX, y: event.clientY}),
        );
    };

    // Get all available columns from all nodes
    const getAllColumns = useCallback(() => {
        const cols: string[] = [];
        nodes.forEach((node, index) => {
            const data = node.data as TableNodeData;
            const alias = `t${index + 1}`;
            data.columns.forEach((col) => {
                cols.push(`${alias}.${col.name}`);
            });
        });
        return cols;
    }, [nodes]);

    const preview = panel === 'sql' && (
        <DiagramPanel title={t('modifyColumn.sqlPreview')} onClose={() => setPanel(null)}>
            <pre className="p-4 text-sm text-primary font-mono whitespace-pre-wrap [overflow-wrap:anywhere]">
                {tab.query || sql}
            </pre>
        </DiagramPanel>
    );
    if (restoring) {
        if (!dialectReady) return <div ref={ref}>{t('common.loading')}</div>;
        return (
            <div
                ref={ref}
                className="w-full h-full overflow-auto p-4 space-y-3 text-sm text-primary"
            >
                <h3 className="font-semibold">{t('queryBuilder.settings')}</h3>
                <p role="alert">{t('queryBuilder.restoreMismatch')}</p>
                <div className="flex flex-wrap gap-2">
                    <button type="button" className={TOOL_BUTTON} onClick={() => setPanel('sql')}>
                        {t('modifyColumn.sqlPreview')}
                    </button>
                    <button
                        type="button"
                        className={TOOL_BUTTON}
                        onClick={() => {
                            // The editor may have changed the tab SQL since the last graph save.
                            saveGraph(true);
                            setRestoredDialect(dialect);
                        }}
                    >
                        {t('toolbar.apply')}
                    </button>
                </div>
                {preview}
            </div>
        );
    }

    return (
        <div ref={ref} className="relative flex w-full h-full min-w-0 overflow-hidden">
            <div className="flex-1 min-w-0 relative" onPointerUp={onPointerUp}>
                <DiagramVisibilityContext value={visible}>
                    <ReactFlow
                        className="[&>.react-flow\_\_renderer]:touch-none"
                        ariaLabelConfig={ariaLabelConfig}
                        deleteKeyCode={null}
                        onKeyDown={onCanvasKeyDown}
                        nodes={nodes}
                        edges={edges}
                        onNodesChange={onNodesChange}
                        onEdgesChange={onEdgesChange}
                        onConnect={onConnect}
                        panActivationKeyCode={null}
                        nodeTypes={nodeTypes}
                        edgeTypes={edgeTypes}
                        fitView
                        minZoom={0.1}
                        maxZoom={2}
                        defaultViewport={{x: 0, y: 0, zoom: 1}}
                        zoomOnScroll={true}
                        zoomOnPinch={true}
                        panOnScroll={false}
                        panOnDrag={true}
                        zoomOnDoubleClick={false}
                        preventScrolling={true}
                        defaultEdgeOptions={{
                            animated: true,
                            style: {stroke: 'var(--accent-primary)', strokeWidth: 2},
                        }}
                    >
                        <Controls
                            orientation={compact ? 'horizontal' : 'vertical'}
                            className="!bg-surface-secondary !border-strong !shadow-xl max-lg:!m-1 pointer-coarse:[&_button]:min-w-touch pointer-coarse:[&_button]:min-h-touch"
                            showInteractive={false}
                        />
                        {!compact && (
                            <MiniMap
                                nodeColor={() => currentTheme.colors.accent.primary}
                                maskColor={withThemeAlpha(currentTheme.colors.bg.base, 0.85)}
                                className="!bg-elevated !border !border-strong !shadow-xl"
                                style={{
                                    backgroundColor: currentTheme.colors.bg.elevated,
                                    width: 150,
                                    height: 100,
                                }}
                                zoomable
                                pannable
                            />
                        )}
                        <Background gap={16} size={1} color={currentTheme.colors.border.default} />
                    </ReactFlow>
                </DiagramVisibilityContext>
            </div>

            {visible && showSettings && (
                <SettingsPanel
                    compact={compact}
                    onClose={() => (compact ? setPanel(null) : setSidebar(false))}
                >
                    <div className="flex-1 overflow-y-auto custom-scrollbar pointer-coarse:[&_button]:min-h-touch pointer-coarse:[&_button]:min-w-touch pointer-coarse:[&_input:not([type=checkbox])]:min-h-touch [&_button]:focus-visible:outline [&_button]:focus-visible:outline-2 [&_button]:focus-visible:outline-offset-2 [&_button]:focus-visible:outline-focus">
                        <div className="p-5 border-b border-default space-y-2">
                            <Select
                                variant="surface"
                                value={null}
                                disabled={adding || !activeConnectionId}
                                ariaLabel={t('queryBuilder.addTable')}
                                placeholder={
                                    adding ? t('common.loading') : t('queryBuilder.addTable')
                                }
                                options={availableTables.map((_, index) => String(index))}
                                labels={Object.fromEntries(
                                    availableTables.map(({label}, index) => [index, label]),
                                )}
                                onChange={(index) => {
                                    const table = availableTables[Number(index)];
                                    void addTable(table.name, table.schema);
                                }}
                            />
                            {addFailed && (
                                <p role="alert" className="text-accent-error text-sm">
                                    {t('queryBuilder.addFailed')}
                                </p>
                            )}
                            <QueryTables
                                nodes={nodes as Node<TableNodeData>[]}
                                edges={edges}
                                draft={draft}
                                setDraft={setDraft}
                                onConnect={onConnect}
                                removeJoin={(id) =>
                                    setEdges((current) => current.filter((edge) => edge.id !== id))
                                }
                            />
                        </div>
                        {/* WHERE Conditions */}
                        <div className="p-5 border-b border-default">
                            <div className="flex items-center justify-between mb-4">
                                <div className="flex items-center gap-2 text-sm font-semibold text-primary">
                                    <Filter size={16} className="text-accent" />
                                    WHERE
                                </div>
                                <button
                                    onClick={() =>
                                        setWhereConditions([
                                            ...whereConditions,
                                            {
                                                id: Date.now().toString(),
                                                column: '',
                                                operator: '=',
                                                value: '',
                                                logicalOperator: 'AND',
                                                isAggregate: false,
                                            },
                                        ])
                                    }
                                    className="text-accent transition-colors p-1.5 hover:bg-accent-primary/10 rounded"
                                    aria-label={t('toolbar.addFilter')}
                                    title={t('toolbar.addFilter')}
                                >
                                    <Plus size={16} />
                                </button>
                            </div>
                            {whereConditions.map((condition, idx) => (
                                <div
                                    key={condition.id}
                                    className="flex flex-col gap-2 mb-3 p-3 bg-surface-secondary/50 rounded-lg border border-strong/50"
                                >
                                    {/* Logical Operator (AND/OR) - only show for 2nd+ conditions */}
                                    {idx > 0 && (
                                        <div className="flex gap-2 mb-1">
                                            <button
                                                aria-pressed={condition.logicalOperator === 'AND'}
                                                onClick={() =>
                                                    setWhereConditions(
                                                        whereConditions.map((c) =>
                                                            c.id === condition.id
                                                                ? {...c, logicalOperator: 'AND'}
                                                                : c,
                                                        ),
                                                    )
                                                }
                                                className={`flex-1 px-3 py-1 text-xs font-medium rounded transition-colors ${
                                                    condition.logicalOperator === 'AND'
                                                        ? 'bg-accent-primary text-inverse'
                                                        : 'bg-surface-tertiary text-secondary hover:bg-surface-tertiary'
                                                }`}
                                            >
                                                AND
                                            </button>
                                            <button
                                                aria-pressed={condition.logicalOperator === 'OR'}
                                                onClick={() =>
                                                    setWhereConditions(
                                                        whereConditions.map((c) =>
                                                            c.id === condition.id
                                                                ? {...c, logicalOperator: 'OR'}
                                                                : c,
                                                        ),
                                                    )
                                                }
                                                className={`flex-1 px-3 py-1 text-xs font-medium rounded transition-colors ${
                                                    condition.logicalOperator === 'OR'
                                                        ? 'bg-accent-secondary text-on-accent-secondary'
                                                        : 'bg-surface-tertiary text-secondary hover:bg-surface-tertiary'
                                                }`}
                                            >
                                                OR
                                            </button>
                                        </div>
                                    )}

                                    {/* Column Selection */}
                                    <Select
                                        variant="surface"
                                        ariaLabel="WHERE"
                                        placeholder={t('dataGrid.selectColumn')}
                                        value={condition.column}
                                        options={getAllColumns()}
                                        onChange={(column) =>
                                            setWhereConditions(
                                                whereConditions.map((c) =>
                                                    c.id === condition.id ? {...c, column} : c,
                                                ),
                                            )
                                        }
                                    />

                                    {/* Aggregate Toggle */}
                                    <div className="flex items-center gap-2">
                                        <input
                                            type="checkbox"
                                            id={`agg-${tab.id}-${condition.id}`}
                                            checked={condition.isAggregate}
                                            onChange={(e) =>
                                                setWhereConditions(
                                                    whereConditions.map((c) =>
                                                        c.id === condition.id
                                                            ? {...c, isAggregate: e.target.checked}
                                                            : c,
                                                    ),
                                                )
                                            }
                                            className="rounded border-strong bg-surface-tertiary text-accent-secondary focus:ring-0 w-4 h-4"
                                        />
                                        <label
                                            htmlFor={`agg-${tab.id}-${condition.id}`}
                                            className="text-xs text-secondary select-none cursor-pointer flex items-center pointer-coarse:min-h-touch"
                                        >
                                            HAVING
                                        </label>
                                    </div>

                                    {/* Operator and Value */}
                                    <div className="flex gap-2 items-center">
                                        <Select
                                            variant="surface"
                                            ariaLabel={t('queryBuilder.operator')}
                                            className="w-24 shrink-0"
                                            value={condition.operator}
                                            searchable={false}
                                            options={OPERATORS}
                                            labels={OPERATOR_LABELS}
                                            onChange={(operator) =>
                                                setWhereConditions(
                                                    whereConditions.map((c) =>
                                                        c.id === condition.id
                                                            ? {...c, operator}
                                                            : c,
                                                    ),
                                                )
                                            }
                                        />
                                        <div className="flex-1 min-w-0 relative">
                                            <input
                                                autoCorrect="off"
                                                autoCapitalize="off"
                                                autoComplete="off"
                                                spellCheck={false}
                                                type="text"
                                                value={condition.value}
                                                onChange={(e) =>
                                                    setWhereConditions(
                                                        whereConditions.map((c) =>
                                                            c.id === condition.id
                                                                ? {...c, value: e.target.value}
                                                                : c,
                                                        ),
                                                    )
                                                }
                                                aria-label={t('dataGrid.setToValueLabel')}
                                                placeholder={t('dataGrid.setToValueLabel')}
                                                className="w-full bg-surface-secondary border border-strong rounded-md pl-3 pr-12 py-2.5 text-sm text-primary placeholder:text-muted focus:border-focus focus:ring-1 focus:ring-focus transition-colors"
                                            />
                                            <button
                                                onClick={() =>
                                                    setWhereConditions(
                                                        whereConditions.filter(
                                                            (c) => c.id !== condition.id,
                                                        ),
                                                    )
                                                }
                                                className="absolute right-0 flex justify-center items-center min-w-8 top-1/2 -translate-y-1/2 text-muted hover:text-accent-error transition-colors"
                                                aria-label={t('toolbar.removeFilter')}
                                                title={t('toolbar.removeFilter')}
                                            >
                                                <X size={16} />
                                            </button>
                                        </div>
                                    </div>
                                </div>
                            ))}
                        </div>

                        {/* GROUP BY */}
                        <div className="p-5 border-b border-default">
                            <div className="flex items-center justify-between mb-4">
                                <div className="flex items-center gap-2 text-sm font-semibold text-primary">
                                    <Group size={16} className="text-accent-secondary" />
                                    GROUP BY
                                </div>
                                <button
                                    onClick={() => setGroupBy([...groupBy, ''])}
                                    className="text-accent transition-colors p-1.5 hover:bg-accent-primary/10 rounded"
                                    aria-label={t('queryBuilder.addGrouping')}
                                    title={t('queryBuilder.addGrouping')}
                                >
                                    <Plus size={16} />
                                </button>
                            </div>
                            {groupBy.map((col, idx) => (
                                <div
                                    key={idx}
                                    className="flex gap-2 mb-3 items-center max-md:flex-wrap"
                                >
                                    <Select
                                        variant="surface"
                                        ariaLabel="GROUP BY"
                                        placeholder={t('dataGrid.selectColumn')}
                                        className="flex-1 min-w-0"
                                        value={col}
                                        options={getAllColumns()}
                                        onChange={(next) =>
                                            setGroupBy(
                                                groupBy.map((c, i) => (i === idx ? next : c)),
                                            )
                                        }
                                    />
                                    <button
                                        onClick={() =>
                                            setGroupBy(groupBy.filter((_, i) => i !== idx))
                                        }
                                        className="text-accent-error hover:bg-accent-error/10 p-2.5 rounded transition-colors shrink-0"
                                        aria-label={t('queryBuilder.removeGrouping')}
                                        title={t('queryBuilder.removeGrouping')}
                                    >
                                        <X size={16} />
                                    </button>
                                </div>
                            ))}
                        </div>

                        {/* ORDER BY */}
                        <div className="p-5 border-b border-default">
                            <div className="flex items-center justify-between mb-4">
                                <div className="flex items-center gap-2 text-sm font-semibold text-primary">
                                    <SortAsc size={16} className="text-accent-success" />
                                    ORDER BY
                                </div>
                                <button
                                    onClick={() =>
                                        setOrderBy([
                                            ...orderBy,
                                            {
                                                id: Date.now().toString(),
                                                column: '',
                                                direction: 'ASC',
                                            },
                                        ])
                                    }
                                    className="text-accent transition-colors p-1.5 hover:bg-accent-primary/10 rounded"
                                    aria-label={t('queryBuilder.addSorting')}
                                    title={t('queryBuilder.addSorting')}
                                >
                                    <Plus size={16} />
                                </button>
                            </div>
                            {orderBy.map((order) => (
                                <div
                                    key={order.id}
                                    className="flex gap-2 mb-3 items-center max-md:flex-wrap"
                                >
                                    <Select
                                        variant="surface"
                                        ariaLabel="ORDER BY"
                                        placeholder={t('dataGrid.selectColumn')}
                                        className="flex-1 min-w-0"
                                        value={order.column}
                                        options={getAllColumns()}
                                        onChange={(column) =>
                                            setOrderBy(
                                                orderBy.map((o) =>
                                                    o.id === order.id ? {...o, column} : o,
                                                ),
                                            )
                                        }
                                    />
                                    <Select
                                        variant="surface"
                                        ariaLabel={t('queryBuilder.sortDirection')}
                                        className="w-28 shrink-0 max-md:w-24"
                                        value={order.direction}
                                        searchable={false}
                                        options={['ASC', 'DESC']}
                                        labels={DIRECTION_LABELS}
                                        onChange={(direction) =>
                                            setOrderBy(
                                                orderBy.map((o) =>
                                                    o.id === order.id
                                                        ? {
                                                              ...o,
                                                              direction: direction as
                                                                  'ASC' | 'DESC',
                                                          }
                                                        : o,
                                                ),
                                            )
                                        }
                                    />
                                    <button
                                        onClick={() =>
                                            setOrderBy(orderBy.filter((o) => o.id !== order.id))
                                        }
                                        className="text-accent-error hover:bg-accent-error/10 p-2.5 rounded transition-colors shrink-0"
                                        aria-label={t('queryBuilder.removeSorting')}
                                        title={t('queryBuilder.removeSorting')}
                                    >
                                        <X size={16} />
                                    </button>
                                </div>
                            ))}
                        </div>

                        {/* LIMIT */}
                        <div className="p-5">
                            <div className="flex items-center gap-2 text-sm font-semibold text-primary mb-4">
                                <Hash size={16} className="text-accent-warning" />
                                LIMIT
                            </div>
                            <input
                                autoCorrect="off"
                                autoCapitalize="off"
                                autoComplete="off"
                                spellCheck={false}
                                type="number"
                                value={limit}
                                onChange={(e) => setLimit(e.target.value)}
                                aria-label="LIMIT"
                                placeholder="100"
                                min="1"
                                className="w-full bg-surface-secondary border border-strong rounded-md px-3 py-2.5 text-sm text-primary placeholder:text-muted focus:border-focus focus:ring-1 focus:ring-focus transition-colors"
                            />
                        </div>
                    </div>
                </SettingsPanel>
            )}

            {visible && (
                <div className="absolute top-1 left-1 z-10 flex gap-2 max-w-[calc(100%-0.5rem)] text-sm text-primary">
                    {(compact || !showSettings) && (
                        <button
                            type="button"
                            className={TOOL_BUTTON}
                            onClick={() => (compact ? setPanel('settings') : setSidebar(true))}
                        >
                            {t('queryBuilder.settings')}
                        </button>
                    )}
                    <button type="button" className={TOOL_BUTTON} onClick={() => setPanel('sql')}>
                        {t('modifyColumn.sqlPreview')}
                    </button>
                </div>
            )}
            {preview}
        </div>
    );
};

export const VisualQueryBuilder = (props: VisualQueryBuilderProps) => (
    <ReactFlowProvider>
        <VisualQueryBuilderContent {...props} />
    </ReactFlowProvider>
);
