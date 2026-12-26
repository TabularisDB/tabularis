import React from 'react';
import {useTranslation} from 'react-i18next';
import {Zap, MoreVertical} from 'lucide-react';
import clsx from 'clsx';
import type {TriggerInfo} from '@/contexts/DatabaseContext';
import type {ContextMenuData} from '@/types/sidebar';

interface SidebarTriggerItemProps {
    trigger: TriggerInfo;
    connectionId: string;
    schema?: string;
    database?: string;
    onContextMenu: (
        e: React.MouseEvent,
        type: string,
        id: string,
        label: string,
        data?: ContextMenuData,
    ) => void;
    onDoubleClick: (trigger: TriggerInfo) => void;
}

export const SidebarTriggerItem = ({
    trigger,
    schema,
    database,
    onContextMenu,
    onDoubleClick,
}: SidebarTriggerItemProps) => {
    const {t} = useTranslation();

    const handleContextMenu = (e: React.MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        onContextMenu(e, 'trigger', trigger.name, trigger.name, {
            ...trigger,
            schema,
            database,
        } as unknown as ContextMenuData);
    };

    const badge = [trigger.timing, trigger.event].filter(Boolean).join(' ');

    return (
        <div
            onDoubleClick={() => onDoubleClick(trigger)}
            onContextMenu={handleContextMenu}
            className={clsx(
                'flex items-center gap-1.5 pl-3 pr-3 py-1.5 text-sm cursor-pointer group select-none transition-colors border-l-2',
                'text-secondary hover:bg-surface-secondary border-transparent hover:text-primary',
            )}
            title={badge || trigger.table_name}
        >
            <Zap size={13} className="text-muted group-hover:text-accent-warning shrink-0" />
            <span className="truncate flex-1">{trigger.name}</span>
            {badge && (
                <span className="text-[10px] text-muted font-mono opacity-60 shrink-0">
                    {badge}
                </span>
            )}
            <span className="text-[10px] text-muted opacity-50 shrink-0 hidden group-hover:inline">
                {t('sidebar.onTable', {table: trigger.table_name})}
            </span>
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
    );
};
