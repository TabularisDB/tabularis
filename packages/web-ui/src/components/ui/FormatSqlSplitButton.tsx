import {useTranslation} from 'react-i18next';
import clsx from 'clsx';
import {
    Asterisk,
    ChevronDown,
    ListEnd,
    SquareDot,
    TextCursorInput,
    WrapText,
    type LucideIcon,
} from 'lucide-react';
import {ActionsMenu} from './ActionsMenu';
import {SQL_EDITOR_ACTIONS, type SqlEditorActionId} from '@/utils/sqlEditorActions';

interface FormatSqlSplitButtonProps {
    disabled: boolean;
    /** Shortcut shown in the Format SQL tooltip. */
    formatShortcut: string;
    onFormat: () => void;
    onSqlAction: (actionId: SqlEditorActionId) => void;
}

// The menu's actions, in order, with their i18n label keys.
const SQL_ACTION_ITEMS: ReadonlyArray<{id: SqlEditorActionId; labelKey: string; icon: LucideIcon}> =
    [
        {
            id: SQL_EDITOR_ACTIONS.expandWildcards,
            labelKey: 'editor.expandWildcards',
            icon: Asterisk,
        },
        {
            id: SQL_EDITOR_ACTIONS.insertSemicolons,
            labelKey: 'editor.insertSemicolons',
            icon: ListEnd,
        },
        {
            id: SQL_EDITOR_ACTIONS.qualifyObjectNames,
            labelKey: 'editor.qualifyObjectNames',
            icon: SquareDot,
        },
        {id: SQL_EDITOR_ACTIONS.renameAlias, labelKey: 'editor.renameAlias', icon: TextCursorInput},
    ];

const SEGMENT = clsx(
    'py-1.5 text-primary enabled:hover:bg-surface-tertiary disabled:opacity-50 disabled:cursor-not-allowed transition-colors',
    'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus',
);

/** Format SQL, with the SQL actions (#1777) in the chevron menu next to it. */
export function FormatSqlSplitButton({
    disabled,
    formatShortcut,
    onFormat,
    onSqlAction,
}: FormatSqlSplitButtonProps) {
    const {t} = useTranslation();

    return (
        <div className="flex items-center shrink-0 rounded border border-strong bg-surface-secondary text-sm font-medium">
            <button
                type="button"
                onClick={onFormat}
                disabled={disabled}
                className={clsx('flex items-center gap-2 px-2 @[640px]:px-3 rounded-l', SEGMENT)}
                title={`${t('editor.formatSql')} (${formatShortcut})`}
            >
                <WrapText size={16} />
                <span className="hidden @[640px]:inline whitespace-nowrap">
                    {t('editor.formatSql')}
                </span>
            </button>
            <div className="h-5 w-px bg-strong" />
            <ActionsMenu
                label={t('editor.sqlActions')}
                disabled={disabled}
                triggerClassName={clsx('px-1.5 rounded-r', SEGMENT)}
                items={SQL_ACTION_ITEMS.map(({id, labelKey, icon}) => ({
                    label: t(labelKey),
                    icon,
                    onSelect: () => onSqlAction(id),
                }))}
            >
                <ChevronDown size={14} className="opacity-70" />
            </ActionsMenu>
        </div>
    );
}
