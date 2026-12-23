import {useTranslation} from 'react-i18next';
import clsx from 'clsx';
import {Asterisk, ChevronDown, ListEnd, WrapText} from 'lucide-react';
import {ThemeActionsMenu} from '@/components/settings/ThemeActionsMenu';

interface FormatSqlSplitButtonProps {
    disabled: boolean;
    /** Shortcut shown in the Format SQL tooltip. */
    formatShortcut: string;
    onFormat: () => void;
    onExpandWildcards: () => void;
    onInsertSemicolons: () => void;
}

const SEGMENT = clsx(
    'py-1.5 text-primary enabled:hover:bg-surface-tertiary disabled:opacity-50 disabled:cursor-not-allowed transition-colors',
    'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus',
);

/** Format SQL, with the SQL actions (#1777) in the chevron menu next to it. */
export function FormatSqlSplitButton({
    disabled,
    formatShortcut,
    onFormat,
    onExpandWildcards,
    onInsertSemicolons,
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
            <ThemeActionsMenu
                label={t('editor.sqlActions')}
                disabled={disabled}
                triggerClassName={clsx('px-1.5 rounded-r', SEGMENT)}
                items={[
                    {
                        label: t('editor.expandWildcards'),
                        icon: Asterisk,
                        onSelect: onExpandWildcards,
                    },
                    {
                        label: t('editor.insertSemicolons'),
                        icon: ListEnd,
                        onSelect: onInsertSemicolons,
                    },
                ]}
            >
                <ChevronDown size={14} className="opacity-70" />
            </ThemeActionsMenu>
        </div>
    );
}
