import React, {useState, useEffect} from 'react';
import {useTranslation} from 'react-i18next';
import {Eye, Layers, Loader2, Folder, ChevronDown, ChevronRight, MoreVertical} from 'lucide-react';
import clsx from 'clsx';
import {SidebarColumnItem} from './SidebarColumnItem';
import {SidebarIndexList} from './SidebarIndexList';
import {groupIndexes} from '@/utils/indexes';
import type {TableColumn, Index} from '@/types/schema';
import type {ContextMenuData} from '@/types/sidebar';
import type {DriverCapabilities} from '@/types/plugins';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {onActivationKey} from '@/utils/keyboardEvents';
import {useExplorerExpanded} from '@/hooks/useExplorerExpanded';
import {expansionKey} from '@/utils/explorerExpansion';

interface SidebarViewItemProps {
    view: {name: string};
    activeView: string | null;
    onViewClick: (name: string) => void;
    onViewDoubleClick: (name: string) => void;
    onContextMenu: (
        e: React.MouseEvent,
        type: string,
        id: string,
        label: string,
        data?: ContextMenuData,
    ) => void;
    connectionId: string;
    driver: string;
    /** Capability-driven identifier quoting (issue #614): forwarded to
     * `SidebarColumnItem`, which prefers it over the bare `driver` id. */
    capabilities?: DriverCapabilities | null;
    schema?: string;
    database?: string;
    materialized?: boolean;
    isRefreshing?: boolean;
}

export const SidebarViewItem = ({
    view,
    activeView,
    onViewClick,
    onViewDoubleClick,
    onContextMenu,
    connectionId,
    driver,
    capabilities,
    schema,
    database,
    materialized = false,
    isRefreshing = false,
}: SidebarViewItemProps) => {
    const client = useTabularisClient();
    const {t} = useTranslation();
    const ViewIcon = materialized ? Layers : Eye;

    const {isExpanded, setExpanded} = useExplorerExpanded(
        expansionKey(connectionId, [
            materialized ? 'materialized-view' : 'view',
            database,
            schema,
            view.name,
        ]),
        false,
    );
    const [columns, setColumns] = useState<TableColumn[]>([]);
    const [indexes, setIndexes] = useState<Index[]>([]);
    const [isLoading, setIsLoading] = useState(false);
    const [expandIndexes, setExpandIndexes] = useState(false);

    const refreshColumns = React.useCallback(async () => {
        if (!connectionId) return;
        setIsLoading(true);
        try {
            const [cols, idxs] = await Promise.all([
                client.call(materialized ? 'get_materialized_view_columns' : 'get_view_columns', {
                    connectionId,
                    viewName: view.name,
                    ...(schema ? {schema} : {}),
                    ...(database ? {database} : {}),
                }),
                // Materialized views can carry indexes (regular views cannot).
                materialized
                    ? client.call('get_indexes', {
                          connectionId,
                          tableName: view.name,
                          ...(schema ? {schema} : {}),
                          ...(database ? {database} : {}),
                      })
                    : Promise.resolve([] as Index[]),
            ]);
            setColumns(cols);
            setIndexes(idxs);
        } catch (err) {
            console.error('Failed to load view columns:', err);
        } finally {
            setIsLoading(false);
        }
    }, [client, connectionId, view.name, schema, database, materialized]);

    useEffect(() => {
        if (isExpanded) {
            refreshColumns();
        }
    }, [isExpanded, refreshColumns]);

    const handleExpand = (e: React.MouseEvent) => {
        e.stopPropagation();
        setExpanded(!isExpanded);
    };

    const handleContextMenu = (e: React.MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        onContextMenu(e, materialized ? 'materialized_view' : 'view', view.name, view.name, {
            tableName: view.name,
            schema,
            database,
        });
    };

    const groupedIndexes = React.useMemo(() => groupIndexes(indexes), [indexes]);

    return (
        <div className="flex flex-col">
            <div
                role="button"
                tabIndex={0}
                onClick={() => onViewClick(view.name)}
                onKeyDown={onActivationKey(() => onViewClick(view.name))}
                onDoubleClick={() => onViewDoubleClick(view.name)}
                onContextMenu={handleContextMenu}
                className={clsx(
                    'flex items-center gap-1 pl-1 pr-3 py-1.5 text-sm cursor-pointer group select-none transition-colors border-l-2 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus',
                    activeView === view.name
                        ? 'bg-[color-mix(in_srgb,var(--accent-secondary)_20%,transparent)] text-accent-secondary border-(--accent-secondary)'
                        : 'text-secondary hover:bg-surface-secondary border-transparent hover:text-primary',
                )}
            >
                <button
                    onClick={handleExpand}
                    aria-label={
                        isExpanded
                            ? t('sidebar.collapseView', {name: view.name})
                            : t('sidebar.expandView', {name: view.name})
                    }
                    aria-expanded={isExpanded}
                    className="p-0.5 rounded hover:bg-surface-secondary text-muted hover:text-primary transition-colors"
                >
                    {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                </button>
                {isRefreshing ? (
                    <Loader2 size={14} className="animate-spin text-accent-secondary shrink-0" />
                ) : (
                    <ViewIcon
                        size={14}
                        className={
                            activeView === view.name
                                ? 'text-accent-secondary'
                                : 'text-muted group-hover:text-accent-secondary'
                        }
                    />
                )}
                <span className="truncate flex-1">{view.name}</span>
                <button
                    type="button"
                    aria-label={t('common.moreActions')}
                    onClick={(e) => {
                        e.stopPropagation();
                        handleContextMenu(e);
                    }}
                    className="hidden pointer-coarse:inline-flex items-center justify-center shrink-0 min-h-touch min-w-touch -my-1.5 -mr-2 rounded text-muted hover:text-primary hover:bg-surface-secondary focus-visible:inline-flex focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus"
                >
                    <MoreVertical size={14} aria-hidden="true" />
                </button>
            </div>
            {isExpanded && (
                <div className="ml-[22px] border-l border-default">
                    {isLoading ? (
                        <div className="flex items-center gap-2 p-2 text-xs text-muted">
                            <Loader2 size={12} className="animate-spin" />
                            {t('sidebar.loadingSchema')}
                        </div>
                    ) : (
                        <div className="flex flex-col">
                            <div className="flex items-center gap-2 px-2 py-1 text-xs text-muted select-none">
                                <Folder size={12} className="text-accent/70" />
                                <span>{t('sidebar.columns')}</span>
                                <span className="ml-auto text-[10px] opacity-50">
                                    {columns.length}
                                </span>
                            </div>
                            <div className="ml-4 border-l border-default/50">
                                {columns.map((col) => (
                                    <SidebarColumnItem
                                        key={col.name}
                                        column={col}
                                        tableName={view.name}
                                        connectionId={connectionId}
                                        driver={driver}
                                        capabilities={capabilities}
                                        onRefresh={refreshColumns}
                                        onEdit={() => {}}
                                        isView={true}
                                        schema={schema}
                                        database={database}
                                    />
                                ))}
                            </div>
                            {materialized && (
                                <SidebarIndexList
                                    indexes={groupedIndexes}
                                    isOpen={expandIndexes}
                                    onToggle={() => setExpandIndexes(!expandIndexes)}
                                />
                            )}
                        </div>
                    )}
                </div>
            )}
        </div>
    );
};
