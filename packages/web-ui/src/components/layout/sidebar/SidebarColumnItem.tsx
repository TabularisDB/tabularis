import React, {useState} from 'react';
import {useTranslation} from 'react-i18next';
import {confirmPlatformDialog} from '@/platform/dialogs';
import {usePlatformCapabilities} from '@/hooks/usePlatformCapabilities';
import {useAlert} from '@/hooks/useAlert';
import {Key, Columns, Edit, Copy, Trash2, Network} from 'lucide-react';
import clsx from 'clsx';
import {ContextMenu} from '@/components/ui/ContextMenu';
import type {TableColumn} from '@/types/schema';
import type {DriverCapabilities} from '@/types/plugins';
import type {DecorationResult} from '@/types/pluginDecorations';
import {formatColumnType} from '@/utils/columnType';
import {quoteIdentifier, quoteTableRef} from '@/utils/identifiers';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {ColumnUsageModal} from '@/components/modals/ColumnUsageModal';

interface SidebarColumnItemProps {
    column: TableColumn;
    tableName: string;
    connectionId: string;
    driver: string;
    /** Capability-driven identifier quoting (issue #614): when available,
     * takes precedence over the bare `driver` id so a postgres-compatible
     * driver registered under a different id (e.g. a standalone PostgreSQL
     * plugin) is quoted the same as the builtin "postgres" driver. */
    capabilities?: DriverCapabilities | null;
    onRefresh: () => void;
    onEdit: (column: TableColumn) => void;
    isView?: boolean;
    schema?: string;
    database?: string;
    canManage?: boolean;
    decoration?: DecorationResult | null;
}

export const SidebarColumnItem = ({
    column,
    tableName,
    connectionId,
    driver,
    capabilities,
    onRefresh,
    onEdit,
    isView = false,
    schema,
    database,
    canManage,
    decoration,
}: SidebarColumnItemProps) => {
    const client = useTabularisClient();
    const {t} = useTranslation();
    const platform = usePlatformCapabilities();
    const {showAlert} = useAlert();
    const columnType = formatColumnType(column);
    const [contextMenu, setContextMenu] = useState<{
        x: number;
        y: number;
    } | null>(null);
    const [showUsage, setShowUsage] = useState(false);
    const canManageColumn = !isView && canManage !== false;

    const handleContextMenu = (e: React.MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        setContextMenu({x: e.clientX, y: e.clientY});
    };

    const handleDelete = async () => {
        const confirmed = await confirmPlatformDialog(
            platform,
            t('sidebar.deleteColumnConfirm', {
                column: column.name,
                table: tableName,
            }),
            {title: t('sidebar.deleteColumn'), kind: 'warning'},
        );

        if (confirmed) {
            try {
                const quotingDriver = capabilities ?? driver;
                const quotedTable = quoteTableRef(tableName, quotingDriver, schema);
                const quotedColumn = quoteIdentifier(column.name, quotingDriver);
                const query = `ALTER TABLE ${quotedTable} DROP COLUMN ${quotedColumn}`;

                await client.call('execute_query', {
                    connectionId,
                    query,
                    ...(schema ? {schema} : {}),
                    ...(database ? {database} : {}),
                });

                onRefresh();
            } catch (e) {
                console.error(e);
                showAlert(t('sidebar.failDeleteColumn') + String(e), {
                    title: t('common.error'),
                    kind: 'error',
                });
            }
        }
    };

    return (
        <>
            <div
                title={decoration?.tooltip || column.comment || undefined}
                className="flex items-center gap-2 px-3 py-1 text-xs text-secondary hover:bg-surface-secondary hover:text-primary cursor-pointer group font-mono"
                onContextMenu={!isView ? handleContextMenu : undefined}
                onDoubleClick={canManageColumn ? () => onEdit(column) : undefined}
            >
                {column.is_pk ? (
                    <Key size={12} className="text-semantic-pk shrink-0" />
                ) : (
                    <Columns size={12} className="text-muted shrink-0" />
                )}
                <span className="flex items-center gap-1.5 min-w-0 flex-1">
                    <span
                        className={clsx(
                            'truncate',
                            decoration?.secondaryText ? 'shrink-0 max-w-[65%]' : 'flex-1 min-w-0',
                            column.is_pk && 'font-bold text-semantic-pk/80',
                        )}
                    >
                        {column.name}
                    </span>
                    {decoration?.secondaryText && (
                        <span
                            data-testid="column-decoration-secondary"
                            className="truncate text-[11px] font-sans text-muted min-w-0 flex-1"
                        >
                            {decoration.secondaryText}
                        </span>
                    )}
                </span>
                {decoration?.badge && (
                    <span
                        data-testid="column-decoration-badge"
                        className="shrink-0 font-sans text-[10px] leading-none px-1.5 py-0.5 rounded bg-surface-secondary text-muted border border-default"
                    >
                        {decoration.badge}
                    </span>
                )}
                <span
                    title={columnType}
                    className="text-muted text-[10px] ms-auto max-w-[55%] truncate [unicode-bidi:plaintext]"
                >
                    {columnType}
                </span>
            </div>
            {contextMenu && !isView && (
                <ContextMenu
                    x={contextMenu.x}
                    y={contextMenu.y}
                    onClose={() => setContextMenu(null)}
                    items={[
                        ...(canManageColumn
                            ? [
                                  {
                                      label: t('sidebar.modifyColumn'),
                                      icon: Edit,
                                      action: () => onEdit(column),
                                  },
                              ]
                            : []),
                        {
                            label: t('sidebar.showColumnUsage'),
                            icon: Network,
                            action: () => setShowUsage(true),
                        },
                        {
                            label: t('sidebar.copyName'),
                            icon: Copy,
                            action: () => navigator.clipboard.writeText(column.name),
                        },
                        ...(canManageColumn
                            ? [
                                  {
                                      label: t('sidebar.deleteColumn'),
                                      icon: Trash2,
                                      danger: true,
                                      action: handleDelete,
                                  },
                              ]
                            : []),
                    ]}
                />
            )}
            {showUsage && (
                <ColumnUsageModal
                    isOpen={showUsage}
                    onClose={() => setShowUsage(false)}
                    connectionId={connectionId}
                    driver={driver}
                    capabilities={capabilities}
                    table={tableName}
                    column={column.name}
                    schema={schema}
                    database={database}
                />
            )}
        </>
    );
};
