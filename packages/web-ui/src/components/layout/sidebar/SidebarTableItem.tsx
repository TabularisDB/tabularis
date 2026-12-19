import React, {useState, useEffect} from 'react';
import {useTranslation} from 'react-i18next';
import {
    Table as TableIcon,
    Loader2,
    Folder,
    Link as LinkIcon,
    Key,
    ChevronDown,
    ChevronRight,
    MoreVertical,
} from 'lucide-react';
import clsx from 'clsx';
import {SidebarColumnItem} from './SidebarColumnItem';
import {SidebarIndexList} from './SidebarIndexList';
import {dragState} from '@/utils/dragState';
import {areTableItemPropsEqual} from '@/utils/sidebarTableItem';
import {groupIndexes} from '@/utils/indexes';
import type {TableColumn, ForeignKey, Index} from '@/types/schema';
import type {ContextMenuData} from '@/types/sidebar';
import type {DriverCapabilities} from '@/types/plugins';
import type {DecorationResult} from '@/types/pluginDecorations';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {onActivationKey} from '@/utils/keyboardEvents';
import {useExplorerExpanded} from '@/hooks/useExplorerExpanded';
import {expansionKey} from '@/utils/explorerExpansion';

interface SidebarTableItemProps {
    table: {name: string; comment?: string | null};
    activeTable: string | null;
    onTableClick: (name: string) => void;
    onTableDoubleClick: (name: string) => void;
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
    onAddColumn: (tableName: string) => void;
    onEditColumn: (tableName: string, col: TableColumn) => void;
    onAddIndex: (tableName: string) => void;
    onDropIndex: (tableName: string, indexName: string) => void;
    onAddForeignKey: (tableName: string) => void;
    onDropForeignKey: (tableName: string, fkName: string) => void;
    schemaVersion: number;
    schema?: string;
    database?: string;
    canManage?: boolean;
    decoration?: DecorationResult | null;
}

const SidebarTableItemImpl = ({
    table,
    activeTable,
    onTableClick,
    onTableDoubleClick,
    onContextMenu,
    connectionId,
    driver,
    capabilities,
    canManage,
    onAddColumn,
    onEditColumn,
    onAddIndex,
    onDropIndex,
    onAddForeignKey,
    onDropForeignKey,
    schemaVersion,
    schema,
    database,
    decoration,
}: SidebarTableItemProps) => {
    const client = useTabularisClient();
    const {t} = useTranslation();
    // Prevent unused variable warning
    void onAddColumn;
    void onAddIndex;
    void onDropIndex;
    void onAddForeignKey;
    void onDropForeignKey;

    const {isExpanded, setExpanded} = useExplorerExpanded(
        expansionKey(connectionId, ['table', database, schema, table.name]),
        false,
    );
    const [columns, setColumns] = useState<TableColumn[]>([]);
    const [foreignKeys, setForeignKeys] = useState<ForeignKey[]>([]);
    const [indexes, setIndexes] = useState<Index[]>([]);
    const [isLoading, setIsLoading] = useState(false);
    // Console DDL can start a second read while the first is still running. Only
    // the newest read may store its result, or an older answer would overwrite it.
    const latestRead = React.useRef(0);

    const refreshMetadata = React.useCallback(async () => {
        if (!connectionId) return;
        const read = ++latestRead.current;
        setIsLoading(true);
        try {
            // Parallel fetch for speed
            const [cols, fks, idxs] = await Promise.all([
                client.call('get_columns', {
                    connectionId,
                    tableName: table.name,
                    ...(schema ? {schema} : {}),
                    ...(database ? {database} : {}),
                }),
                client.call('get_foreign_keys', {
                    connectionId,
                    tableName: table.name,
                    ...(schema ? {schema} : {}),
                    ...(database ? {database} : {}),
                }),
                client.call('get_indexes', {
                    connectionId,
                    tableName: table.name,
                    ...(schema ? {schema} : {}),
                    ...(database ? {database} : {}),
                }),
            ]);

            if (read !== latestRead.current) return;
            setColumns(cols);
            setForeignKeys(fks);
            setIndexes(idxs);
        } catch (err) {
            console.error(err);
        } finally {
            if (read === latestRead.current) setIsLoading(false);
        }
    }, [client, connectionId, table.name, schema, database]);

    useEffect(() => {
        if (isExpanded) {
            refreshMetadata();
        }
    }, [isExpanded, schemaVersion, refreshMetadata]); // Re-fetch when schema version bumps

    // Sub-expansion states
    const [expandColumns, setExpandColumns] = useState(true);
    const [expandKeys, setExpandKeys] = useState(false);
    const [expandIndexes, setExpandIndexes] = useState(false);

    const handleExpand = (e: React.MouseEvent) => {
        e.stopPropagation();
        setExpanded(!isExpanded);
    };

    const handleContextMenu = (e: React.MouseEvent, type: string, name: string) => {
        e.preventDefault();
        e.stopPropagation();
        const target = {connectionId, tableName: table.name, schema, database, name};
        const objectDetails =
            type === 'index'
                ? {
                      ...target,
                      kind: 'index' as const,
                      rows: indexes.filter((row) => row.name === name),
                  }
                : type === 'foreign_key'
                  ? {
                        ...target,
                        kind: 'foreign_key' as const,
                        rows: foreignKeys.filter((row) => row.name === name),
                    }
                  : undefined;
        onContextMenu(e, type, name, name, {
            tableName: table.name,
            schema,
            database,
            objectDetails,
        });
    };

    const groupedIndexes = React.useMemo(() => groupIndexes(indexes), [indexes]);

    const keys = groupedIndexes.filter((i) => i.is_primary || i.is_unique);
    const indexesList = groupedIndexes;

    return (
        <div className="flex flex-col">
            <div
                data-table-name={table.name}
                data-schema={schema ?? ''}
                onPointerDown={(e) => {
                    dragState.start(table.name, schema);
                    const ghost = document.createElement('div');
                    ghost.id = '__drag-ghost__';
                    ghost.textContent = table.name;
                    ghost.style.cssText =
                        'position:fixed;pointer-events:none;background:var(--accent-primary);color:var(--text-inverse);padding:4px 10px;border-radius:var(--radius-base);font-size:12px;font-weight:500;z-index:9999;box-shadow:0 4px 12px rgba(0,0,0,0.5);';
                    ghost.style.left = e.clientX + 12 + 'px';
                    ghost.style.top = e.clientY + 12 + 'px';
                    document.body.appendChild(ghost);
                    const move = (ev: PointerEvent) => {
                        ghost.style.left = ev.clientX + 12 + 'px';
                        ghost.style.top = ev.clientY + 12 + 'px';
                    };
                    const up = () => {
                        ghost.remove();
                        dragState.clear();
                        document.removeEventListener('pointermove', move);
                        document.removeEventListener('pointerup', up);
                    };
                    document.addEventListener('pointermove', move);
                    document.addEventListener('pointerup', up);
                }}
                role="button"
                tabIndex={0}
                onClick={() => onTableClick(table.name)}
                onKeyDown={onActivationKey(() => onTableClick(table.name))}
                onDoubleClick={() => onTableDoubleClick(table.name)}
                onContextMenu={(e) => handleContextMenu(e, 'table', table.name)}
                className={clsx(
                    'flex items-center gap-1 pl-1 pr-3 py-1.5 text-sm cursor-pointer group select-none transition-colors border-l-2 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus',
                    activeTable === table.name
                        ? 'bg-[color-mix(in_srgb,var(--accent-primary)_20%,transparent)] text-accent border-focus'
                        : 'text-secondary hover:bg-surface-secondary border-transparent hover:text-primary',
                )}
            >
                <button
                    onClick={handleExpand}
                    aria-label={
                        isExpanded
                            ? t('sidebar.collapseTable', {name: table.name})
                            : t('sidebar.expandTable', {name: table.name})
                    }
                    aria-expanded={isExpanded}
                    className="p-0.5 rounded hover:bg-surface-secondary text-muted hover:text-primary transition-colors"
                >
                    {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                </button>
                <TableIcon
                    size={14}
                    className={
                        activeTable === table.name
                            ? 'text-accent'
                            : 'text-muted group-hover:text-accent'
                    }
                />
                <span
                    className="flex items-center gap-1.5 min-w-0 flex-1"
                    title={decoration?.tooltip || table.comment || undefined}
                >
                    <span
                        className={clsx(
                            'truncate',
                            decoration?.secondaryText ? 'shrink-0 max-w-[65%]' : 'flex-1',
                        )}
                    >
                        {table.name}
                    </span>
                    {decoration?.secondaryText && (
                        <span
                            data-testid="table-decoration-secondary"
                            className="truncate text-xs text-muted min-w-0 flex-1"
                        >
                            {decoration.secondaryText}
                        </span>
                    )}
                </span>
                {decoration?.badge && (
                    <span
                        data-testid="table-decoration-badge"
                        className="shrink-0 text-[10px] leading-none px-1.5 py-0.5 rounded bg-surface-secondary text-muted border border-default"
                    >
                        {decoration.badge}
                    </span>
                )}
                <button
                    type="button"
                    aria-label={t('common.moreActions')}
                    onClick={(e) => {
                        e.stopPropagation();
                        handleContextMenu(e, 'table', table.name);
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
                        <>
                            {/* Columns Folder */}
                            <div className="flex flex-col">
                                <button
                                    className="flex items-center gap-2 px-2 py-1 text-xs text-muted hover:text-secondary w-full text-left select-none"
                                    aria-expanded={expandColumns}
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        setExpandColumns(!expandColumns);
                                    }}
                                    onContextMenu={(e) => {
                                        e.stopPropagation();
                                        e.preventDefault();
                                    }}
                                >
                                    <Folder size={12} className="text-accent/70" />
                                    <span>{t('sidebar.columns')}</span>
                                    <span className="ml-auto text-[10px] opacity-50">
                                        {columns.length}
                                    </span>
                                </button>
                                {expandColumns && (
                                    <div className="ml-4 border-l border-default/50">
                                        {columns.map((col) => (
                                            <SidebarColumnItem
                                                key={col.name}
                                                column={col}
                                                tableName={table.name}
                                                connectionId={connectionId}
                                                driver={driver}
                                                capabilities={capabilities}
                                                canManage={canManage}
                                                onRefresh={refreshMetadata}
                                                onEdit={(c) => onEditColumn(table.name, c)}
                                                schema={schema}
                                                database={database}
                                            />
                                        ))}
                                    </div>
                                )}
                            </div>

                            {/* Keys Folder (PK/Unique) */}
                            {keys.length > 0 && (
                                <div className="flex flex-col">
                                    <button
                                        className="flex items-center gap-2 px-2 py-1 text-xs text-muted hover:text-secondary w-full text-left select-none"
                                        aria-expanded={expandKeys}
                                        onClick={(e) => {
                                            e.stopPropagation();
                                            setExpandKeys(!expandKeys);
                                        }}
                                    >
                                        <Folder size={12} className="text-accent-warning/70" />
                                        <span>{t('sidebar.keys')}</span>
                                        <span className="ml-auto text-[10px] opacity-50">
                                            {keys.length}
                                        </span>
                                    </button>
                                    {expandKeys && (
                                        <div className="ml-4 border-l border-default/50">
                                            {keys.map((k) => (
                                                <div
                                                    key={k.name}
                                                    className="flex items-center gap-2 px-3 py-1 text-xs text-secondary hover:bg-surface-secondary hover:text-primary cursor-pointer group font-mono"
                                                    title={k.columns.join(', ')}
                                                    onContextMenu={(e) => {
                                                        handleContextMenu(e, 'index', k.name);
                                                    }}
                                                >
                                                    <Key
                                                        size={12}
                                                        className={
                                                            k.is_primary
                                                                ? 'text-semantic-pk'
                                                                : 'text-semantic-index'
                                                        }
                                                    />
                                                    <span className="truncate flex-1 min-w-0">
                                                        {k.name}
                                                    </span>
                                                </div>
                                            ))}
                                        </div>
                                    )}
                                </div>
                            )}

                            {/* Foreign Keys Folder */}
                            <div className="flex flex-col">
                                <div
                                    className="flex items-center gap-2 px-2 py-1 text-xs text-muted hover:text-secondary cursor-pointer select-none"
                                    onContextMenu={
                                        canManage !== false
                                            ? (e) =>
                                                  handleContextMenu(e, 'folder_fks', 'foreign keys')
                                            : undefined
                                    }
                                >
                                    <Folder size={12} className="text-accent-secondary/70" />
                                    <span>{t('sidebar.foreignKeys')}</span>
                                    <span className="ml-auto text-[10px] opacity-50">
                                        {foreignKeys.length}
                                    </span>
                                </div>
                                <div className="ml-4 border-l border-default/50">
                                    {Array.from(
                                        new Map(foreignKeys.map((fk) => [fk.name, fk])).values(),
                                    ).map((fk) => (
                                        <div
                                            key={fk.name}
                                            className="flex items-center gap-2 px-3 py-1 text-xs text-secondary hover:bg-surface-secondary hover:text-primary cursor-pointer group font-mono"
                                            title={`${fk.column_name} -> ${fk.ref_table}.${fk.ref_column}`}
                                            onContextMenu={(e) =>
                                                handleContextMenu(e, 'foreign_key', fk.name)
                                            }
                                        >
                                            <LinkIcon
                                                size={12}
                                                className="text-accent-secondary shrink-0"
                                            />
                                            <span className="truncate flex-1 min-w-0">
                                                {fk.name}
                                            </span>
                                        </div>
                                    ))}
                                </div>
                            </div>

                            {/* Indexes Folder */}
                            <SidebarIndexList
                                indexes={indexesList}
                                isOpen={expandIndexes}
                                onToggle={() => setExpandIndexes(!expandIndexes)}
                                onFolderContextMenu={
                                    canManage !== false
                                        ? (e) => handleContextMenu(e, 'folder_indexes', 'indexes')
                                        : undefined
                                }
                                onIndexContextMenu={(e, name) =>
                                    handleContextMenu(e, 'index', name)
                                }
                            />
                        </>
                    )}
                </div>
            )}
        </div>
    );
};

/**
 * Memoized to avoid re-rendering every table item on each sidebar render.
 * With hundreds of tables the parent re-renders frequently (e.g. when
 * `activeTable` changes after selecting a Quick Navigator result), and the
 * call sites pass freshly-created inline callbacks on every render.
 * See `areTableItemPropsEqual` for the comparison rationale.
 */
export const SidebarTableItem = React.memo(SidebarTableItemImpl, areTableItemPropsEqual);
