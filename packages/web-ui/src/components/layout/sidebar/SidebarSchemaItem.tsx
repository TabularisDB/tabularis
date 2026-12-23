import React, {useEffect, useRef, useState} from 'react';
import {useTranslation} from 'react-i18next';
import {
    Loader2,
    ChevronDown,
    ChevronRight,
    Layers,
    Plus,
    RefreshCw,
    Search,
    FileCode,
    X,
} from 'lucide-react';
import {Accordion} from './Accordion';
import {DefaultDatabaseButton} from './DefaultDatabaseButton';
import {defaultDatabaseNameClass} from './defaultDatabaseName';
import {MetadataErrorIndicator} from './MetadataErrorIndicator';
import {SidebarTableItem} from './SidebarTableItem';
import {TableFilterInput} from './TableFilterInput';
import {SidebarViewItem} from './SidebarViewItem';
import {SidebarPinnedGroup} from './SidebarPinnedGroup';
import {SidebarRoutineItem} from './SidebarRoutineItem';
import {SidebarRoutineGroupHeader} from './SidebarRoutineGroupHeader';
import {SidebarTriggerItem} from './SidebarTriggerItem';
import type {SchemaData, RoutineInfo, TriggerInfo} from '@/contexts/DatabaseContext';
import type {TableColumn} from '@/types/schema';
import type {ContextMenuData} from '@/types/sidebar';
import {groupRoutinesByType, routineLabel} from '@/utils/routines';
import {formatObjectCount} from '@/utils/schema';
import {fuzzyFilter} from '@/utils/fuzzy';
import {resolvePins} from '@/utils/explorerPins';
import {useExplorerPins} from '@/hooks/useExplorerPins';
import {useExplorerExpanded} from '@/hooks/useExplorerExpanded';
import {useTableDecorations} from '@/hooks/useTableDecorations';
import {expansionKey} from '@/utils/explorerExpansion';
import {onActivationKey} from '@/utils/keyboardEvents';

interface SidebarSchemaItemProps {
    schemaName: string;
    schemaData: SchemaData | undefined;
    activeTable: string | null;
    activeSchema: string | null;
    connectionId: string;
    driver: string;
    schemaVersion: number;
    /** Database name for a schema-based multi-db driver (PostgreSQL browsing
     * several databases on one connection) — distinct from `schemaName`,
     * forwarded to every child action alongside it so table/view/routine/
     * trigger operations route to the right connection pool. Undefined for
     * a plain single-database connection. */
    database?: string;
    onLoadSchema: (schema: string) => void;
    onRefreshSchema: (schema: string) => void;
    /** Opens a new, empty console scoped to this schema (and its database,
     * for the nested multi-db tree). The nested tree has no other way to
     * open an ad-hoc console against a database with no existing table/
     * routine to anchor a context-menu action on (#822 follow-up) — the
     * flat schema-less multi-db path already has this via the console's own
     * database-selector dropdown, which is deliberately hidden for a
     * schema-based driver like PostgreSQL. */
    onNewConsole: (schema: string, database?: string) => void;
    onTableClick: (name: string, schema: string) => void;
    onTableDoubleClick: (name: string, schema: string) => void;
    onViewClick: (name: string) => void;
    onViewDoubleClick: (name: string, schema: string, materialized?: boolean) => void;
    onRoutineDoubleClick: (routine: RoutineInfo, schema: string) => void;
    onTriggerDoubleClick: (trigger: TriggerInfo, schema: string) => void;
    onContextMenu: (
        e: React.MouseEvent,
        type: string,
        id: string,
        label: string,
        data?: ContextMenuData,
    ) => void;
    onAddColumn: (tableName: string) => void;
    onEditColumn: (tableName: string, col: TableColumn) => void;
    onAddIndex: (tableName: string) => void;
    onDropIndex: (tableName: string, indexName: string) => void;
    onAddForeignKey: (tableName: string) => void;
    onDropForeignKey: (tableName: string, fkName: string) => void;
    onCreateTable: () => void;
    onCreateView: () => void;
    onCreateTrigger: (schema: string) => void;
    /** Omitted when the driver cannot manage routines. */
    onCreateRoutine?: (e: React.MouseEvent, schema: string) => void;
    /** Sets or clears this schema as the default for its database. */
    onSetDefaultSchema?: (schema: string | null) => void;
    showTriggers?: boolean;
    refreshingMatView?: string | null;
}

export const SidebarSchemaItem = ({
    schemaName,
    schemaData,
    activeTable,
    activeSchema,
    connectionId,
    driver,
    schemaVersion,
    database,
    onLoadSchema,
    onRefreshSchema,
    onNewConsole,
    onTableClick,
    onTableDoubleClick,
    onViewClick,
    onViewDoubleClick,
    onRoutineDoubleClick,
    onTriggerDoubleClick,
    onContextMenu,
    onAddColumn,
    onEditColumn,
    onAddIndex,
    onDropIndex,
    onAddForeignKey,
    onDropForeignKey,
    onCreateTable,
    onCreateView,
    onCreateTrigger,
    onCreateRoutine,
    onSetDefaultSchema,
    showTriggers = false,
    refreshingMatView = null,
}: SidebarSchemaItemProps) => {
    const {t} = useTranslation();

    // Saved across restarts; the active schema still opens on mount.
    const {isExpanded, setExpanded, reveal} = useExplorerExpanded(
        expansionKey(connectionId, ['schema', database, schemaName]),
        false,
        {revealed: activeSchema === schemaName},
    );
    const [prevActiveSchema, setPrevActiveSchema] = useState(activeSchema);
    const [tablesOpen, setTablesOpen] = useState(true);
    const [viewsOpen, setViewsOpen] = useState(true);
    const [materializedViewsOpen, setMaterializedViewsOpen] = useState(false);
    const [routinesOpen, setRoutinesOpen] = useState(false);
    const [triggersOpen, setTriggersOpen] = useState(false);
    const [functionsOpen, setFunctionsOpen] = useState(true);
    const [proceduresOpen, setProceduresOpen] = useState(true);
    const [tableFilter, setTableFilter] = useState('');
    const [triggerFilter, setTriggerFilter] = useState('');

    // Adjust isExpanded during render when activeSchema changes (avoids useEffect)
    if (activeSchema !== prevActiveSchema) {
        setPrevActiveSchema(activeSchema);
        if (activeSchema === schemaName) {
            reveal();
        }
    }

    const tables = schemaData?.tables ?? [];
    const filteredTables = fuzzyFilter(tables, tableFilter, (t) => t.name);
    const views = schemaData?.views ?? [];
    const materializedViews = schemaData?.materializedViews ?? [];
    const routines = schemaData?.routines ?? [];
    const routineError = schemaData?.routineError;
    const routineErrorIndicator = routineError ? (
        <MetadataErrorIndicator
            error={routineError}
            title={t('sidebar.routineMetadataErrorTitle')}
        />
    ) : undefined;
    const triggers = schemaData?.triggers ?? [];
    const filteredTriggers = fuzzyFilter(triggers, triggerFilter, (tr) => tr.name);
    const isLoading = schemaData?.isLoading ?? false;
    const isLoaded = schemaData?.isLoaded ?? false;

    const groupedRoutines =
        routines.length > 0 ? groupRoutinesByType(routines) : {procedures: [], functions: []};

    // A schema restored as expanded after a restart has not loaded yet: load it
    // once. Later loads stay on the toggle, so a failing load is not retried in a loop.
    const restoreLoadRequested = useRef(false);
    useEffect(() => {
        if (!isExpanded || restoreLoadRequested.current) return;
        restoreLoadRequested.current = true;
        if (!isLoaded && !isLoading) {
            onLoadSchema(schemaName);
        }
    }, [isExpanded, isLoaded, isLoading, schemaName, onLoadSchema]);

    const handleToggle = () => {
        const willExpand = !isExpanded;
        setExpanded(willExpand);
        // The toggle loads by itself; keep the restore effect from loading again.
        restoreLoadRequested.current = true;
        if (willExpand && !isLoaded && !isLoading) {
            onLoadSchema(schemaName);
        }
    };

    const itemCount = isLoaded
        ? formatObjectCount(tables.length, views.length, routines.length, triggers.length)
        : '';
    const isDefaultSchema = activeSchema === schemaName;

    // Pinned objects that still exist, filtered like the table list (#1306). The same
    // items render in the Pinned group and in their regular lists.
    const {pinsFor} = useExplorerPins(connectionId);
    const pinned = pinsFor(database, schemaName);
    const byName = (object: {name: string}) => object.name;
    const pinnedTables = resolvePins(pinned, 'table', filteredTables, byName);
    const pinnedViews = resolvePins(
        pinned,
        'view',
        fuzzyFilter(views, tableFilter, byName),
        byName,
    );
    const pinnedMaterializedViews = resolvePins(
        pinned,
        'view',
        fuzzyFilter(materializedViews, tableFilter, byName),
        byName,
    );

    const tableDecorations = useTableDecorations({
        connectionId,
        driver,
        database,
        schema: schemaName,
        tables,
    });

    const renderTable = (table: (typeof tables)[number]) => (
        <SidebarTableItem
            key={table.name}
            table={table}
            activeTable={activeSchema === schemaName ? activeTable : null}
            onTableClick={(name) => onTableClick(name, schemaName)}
            onTableDoubleClick={(name) => onTableDoubleClick(name, schemaName)}
            onContextMenu={onContextMenu}
            connectionId={connectionId}
            driver={driver}
            onAddColumn={onAddColumn}
            onEditColumn={onEditColumn}
            onAddIndex={onAddIndex}
            onDropIndex={onDropIndex}
            onAddForeignKey={onAddForeignKey}
            onDropForeignKey={onDropForeignKey}
            schemaVersion={schemaVersion}
            schema={schemaName}
            database={database}
            decoration={tableDecorations.get(table.name) ?? null}
        />
    );

    const renderView = (view: (typeof views)[number], materialized = false) => (
        <SidebarViewItem
            key={view.name}
            view={view}
            activeView={null}
            onViewClick={onViewClick}
            onViewDoubleClick={(name) =>
                materialized
                    ? onViewDoubleClick(name, schemaName, true)
                    : onViewDoubleClick(name, schemaName)
            }
            onContextMenu={onContextMenu}
            connectionId={connectionId}
            driver={driver}
            schema={schemaName}
            database={database}
            materialized={materialized}
            isRefreshing={materialized && refreshingMatView === view.name}
        />
    );

    return (
        <div className="flex flex-col">
            {/* Schema header */}
            <div
                role="button"
                tabIndex={0}
                aria-expanded={isExpanded}
                className="flex items-center justify-between px-2 py-1.5 group/schema cursor-pointer hover:bg-surface-secondary transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
                onClick={handleToggle}
                onKeyDown={(event) => onActivationKey(handleToggle)(event)}
                onContextMenu={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    onContextMenu(event, 'schema', schemaName, schemaName, {
                        schema: schemaName,
                        ...(database ? {database} : {}),
                    });
                }}
            >
                <div className="flex items-center gap-1.5 min-w-0 flex-1">
                    {isExpanded ? (
                        <ChevronDown size={14} className="text-muted shrink-0" />
                    ) : (
                        <ChevronRight size={14} className="text-muted shrink-0" />
                    )}
                    <Layers
                        size={14}
                        className={
                            activeSchema === schemaName
                                ? 'text-accent shrink-0'
                                : 'text-muted group-hover/schema:text-accent shrink-0'
                        }
                    />
                    <span className={defaultDatabaseNameClass(isDefaultSchema)}>{schemaName}</span>
                    {isLoaded && (
                        <span className="ml-auto text-[10px] text-muted opacity-60 shrink-0">
                            {itemCount}
                        </span>
                    )}
                </div>
                {(onSetDefaultSchema || isExpanded) && (
                    <div className="flex items-center ml-1 mr-3">
                        {onSetDefaultSchema && (
                            <DefaultDatabaseButton
                                isDefault={isDefaultSchema}
                                target="schema"
                                onToggle={() =>
                                    onSetDefaultSchema(isDefaultSchema ? null : schemaName)
                                }
                            />
                        )}
                        {isExpanded && (
                            <div className="flex items-center opacity-0 group-hover/schema:opacity-100">
                                <button
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        onNewConsole(schemaName, database);
                                    }}
                                    className="p-0.5 rounded hover:bg-surface-secondary text-muted hover:text-primary transition-colors mr-0.5"
                                    title={t('sidebar.newConsole')}
                                    aria-label={t('sidebar.newConsole')}
                                >
                                    <FileCode size={12} />
                                </button>
                                <button
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        onRefreshSchema(schemaName);
                                    }}
                                    className="p-0.5 rounded hover:bg-surface-secondary text-muted hover:text-primary transition-colors"
                                    title={t('sidebar.refreshTables') || 'Refresh'}
                                    aria-label={t('sidebar.refreshTables') || 'Refresh'}
                                >
                                    <RefreshCw size={12} />
                                </button>
                            </div>
                        )}
                    </div>
                )}
            </div>

            {/* Schema contents */}
            {isExpanded && (
                <div className="ml-3 border-l border-default">
                    {isLoading && !isLoaded ? (
                        <div className="flex items-center gap-2 p-2 text-xs text-muted">
                            <Loader2 size={12} className="animate-spin" />
                            {t('sidebar.loadingSchema')}
                        </div>
                    ) : (
                        <>
                            {pinnedTables.length +
                                pinnedViews.length +
                                pinnedMaterializedViews.length >
                                0 && (
                                <SidebarPinnedGroup>
                                    {pinnedTables.map((table) => renderTable(table))}
                                    {pinnedViews.map((view) => renderView(view))}
                                    {pinnedMaterializedViews.map((view) => renderView(view, true))}
                                </SidebarPinnedGroup>
                            )}

                            {/* Tables */}
                            <Accordion
                                title={`${t('sidebar.tables')} (${tables.length})`}
                                isOpen={tablesOpen}
                                onToggle={() => setTablesOpen(!tablesOpen)}
                                actions={
                                    <div className="flex items-center gap-1 mr-2.5">
                                        <button
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                onCreateTable();
                                            }}
                                            className="p-1 rounded hover:bg-surface-secondary text-muted hover:text-primary transition-colors"
                                            title="Create New Table"
                                        >
                                            <Plus size={14} />
                                        </button>
                                    </div>
                                }
                            >
                                {tables.length > 0 && (
                                    <TableFilterInput
                                        value={tableFilter}
                                        onChange={setTableFilter}
                                        hasMatch={filteredTables.length > 0}
                                        onOpenFirstMatch={() =>
                                            onTableDoubleClick(filteredTables[0].name, schemaName)
                                        }
                                        stopPropagation
                                    />
                                )}
                                {filteredTables.length === 0 ? (
                                    <div className="text-center p-2 text-xs text-muted italic">
                                        {tableFilter
                                            ? t('sidebar.noTablesMatch')
                                            : t('sidebar.noTables')}
                                    </div>
                                ) : (
                                    <div>{filteredTables.map((table) => renderTable(table))}</div>
                                )}
                            </Accordion>

                            {/* Views */}
                            <Accordion
                                title={`${t('sidebar.views')} (${views.length})`}
                                isOpen={viewsOpen}
                                onToggle={() => setViewsOpen(!viewsOpen)}
                                actions={
                                    <div className="flex items-center gap-1 mr-2.5">
                                        <button
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                onCreateView();
                                            }}
                                            className="p-1 rounded hover:bg-surface-secondary text-muted hover:text-primary transition-colors"
                                            title={t('sidebar.createView') || 'Create New View'}
                                        >
                                            <Plus size={14} />
                                        </button>
                                    </div>
                                }
                            >
                                {views.length === 0 ? (
                                    <div className="text-center p-2 text-xs text-muted italic">
                                        {t('sidebar.noViews')}
                                    </div>
                                ) : (
                                    <div>{views.map((view) => renderView(view))}</div>
                                )}
                            </Accordion>

                            {materializedViews.length > 0 && (
                                <Accordion
                                    title={`${t('sidebar.materializedViews')} (${materializedViews.length})`}
                                    isOpen={materializedViewsOpen}
                                    onToggle={() =>
                                        setMaterializedViewsOpen(!materializedViewsOpen)
                                    }
                                >
                                    <div>
                                        {materializedViews.map((view) => renderView(view, true))}
                                    </div>
                                </Accordion>
                            )}

                            {/* Triggers */}
                            {showTriggers && (
                                <Accordion
                                    title={`${t('sidebar.triggers')} (${triggers.length})`}
                                    isOpen={triggersOpen}
                                    onToggle={() => setTriggersOpen(!triggersOpen)}
                                    actions={
                                        <div className="flex items-center gap-1 mr-2.5">
                                            <button
                                                onClick={(e) => {
                                                    e.stopPropagation();
                                                    onCreateTrigger(schemaName);
                                                }}
                                                className="p-1 rounded hover:bg-surface-secondary text-muted hover:text-primary transition-colors"
                                                title={
                                                    t('sidebar.createTrigger') ||
                                                    'Create New Trigger'
                                                }
                                            >
                                                <Plus size={14} />
                                            </button>
                                        </div>
                                    }
                                >
                                    {triggers.length > 0 && (
                                        <div className="px-2 py-1">
                                            <div className="relative flex items-center">
                                                <Search
                                                    size={11}
                                                    className="absolute left-2 text-muted pointer-events-none"
                                                />
                                                <input
                                                    autoCorrect="off"
                                                    autoCapitalize="off"
                                                    autoComplete="off"
                                                    spellCheck={false}
                                                    type="text"
                                                    value={triggerFilter}
                                                    onChange={(e) =>
                                                        setTriggerFilter(e.target.value)
                                                    }
                                                    placeholder={t('sidebar.filterTriggers')}
                                                    className="w-full bg-surface-secondary text-xs text-secondary placeholder:text-muted rounded pl-6 pr-6 py-1 border border-default focus:outline-none focus:border-focus/50"
                                                    onClick={(e) => e.stopPropagation()}
                                                />
                                                {triggerFilter && (
                                                    <button
                                                        onClick={(e) => {
                                                            e.stopPropagation();
                                                            setTriggerFilter('');
                                                        }}
                                                        className="absolute right-1.5 text-muted hover:text-primary"
                                                    >
                                                        <X size={11} />
                                                    </button>
                                                )}
                                            </div>
                                        </div>
                                    )}
                                    {filteredTriggers.length === 0 ? (
                                        <div className="text-center p-2 text-xs text-muted italic">
                                            {triggerFilter
                                                ? t('sidebar.noTriggersMatch')
                                                : t('sidebar.noTriggers')}
                                        </div>
                                    ) : (
                                        <div>
                                            {filteredTriggers.map((trigger) => (
                                                <SidebarTriggerItem
                                                    key={trigger.name}
                                                    trigger={trigger}
                                                    connectionId={connectionId}
                                                    onContextMenu={onContextMenu}
                                                    onDoubleClick={(tr) =>
                                                        onTriggerDoubleClick(tr, schemaName)
                                                    }
                                                    schema={schemaName}
                                                    database={database}
                                                />
                                            ))}
                                        </div>
                                    )}
                                </Accordion>
                            )}

                            {/* Routines */}
                            <Accordion
                                title={`${t('sidebar.routines')} (${routines.length})`}
                                isOpen={routinesOpen}
                                onToggle={() => setRoutinesOpen(!routinesOpen)}
                                actions={
                                    onCreateRoutine ? (
                                        <div className="flex items-center gap-1 mr-2.5">
                                            {routineErrorIndicator}
                                            <button
                                                onClick={(e) => {
                                                    e.stopPropagation();
                                                    onCreateRoutine(e, schemaName);
                                                }}
                                                className="p-1 rounded hover:bg-surface-secondary text-muted hover:text-primary transition-colors"
                                                title={t('routines.newRoutine')}
                                            >
                                                <Plus size={14} />
                                            </button>
                                        </div>
                                    ) : (
                                        routineErrorIndicator
                                    )
                                }
                            >
                                {routines.length === 0 ? (
                                    <div className="text-center p-2 text-xs text-muted italic">
                                        {t('sidebar.noRoutines')}
                                    </div>
                                ) : (
                                    <div className="flex flex-col">
                                        {/* Functions */}
                                        {groupedRoutines.functions.length > 0 && (
                                            <div className="mb-2">
                                                <SidebarRoutineGroupHeader
                                                    label={t('sidebar.functions')}
                                                    count={groupedRoutines.functions.length}
                                                    isOpen={functionsOpen}
                                                    onToggle={() =>
                                                        setFunctionsOpen(!functionsOpen)
                                                    }
                                                />
                                                {functionsOpen &&
                                                    groupedRoutines.functions.map((routine) => (
                                                        <SidebarRoutineItem
                                                            key={routineLabel(
                                                                routine.name,
                                                                routine.identity_args,
                                                            )}
                                                            routine={routine}
                                                            connectionId={connectionId}
                                                            onContextMenu={onContextMenu}
                                                            onDoubleClick={(r) =>
                                                                onRoutineDoubleClick(r, schemaName)
                                                            }
                                                            schema={schemaName}
                                                            database={database}
                                                        />
                                                    ))}
                                            </div>
                                        )}

                                        {/* Procedures */}
                                        {groupedRoutines.procedures.length > 0 && (
                                            <div>
                                                <SidebarRoutineGroupHeader
                                                    label={t('sidebar.procedures')}
                                                    count={groupedRoutines.procedures.length}
                                                    isOpen={proceduresOpen}
                                                    onToggle={() =>
                                                        setProceduresOpen(!proceduresOpen)
                                                    }
                                                />
                                                {proceduresOpen &&
                                                    groupedRoutines.procedures.map((routine) => (
                                                        <SidebarRoutineItem
                                                            key={routineLabel(
                                                                routine.name,
                                                                routine.identity_args,
                                                            )}
                                                            routine={routine}
                                                            connectionId={connectionId}
                                                            onContextMenu={onContextMenu}
                                                            onDoubleClick={(r) =>
                                                                onRoutineDoubleClick(r, schemaName)
                                                            }
                                                            schema={schemaName}
                                                            database={database}
                                                        />
                                                    ))}
                                            </div>
                                        )}
                                    </div>
                                )}
                            </Accordion>
                        </>
                    )}
                </div>
            )}
        </div>
    );
};
