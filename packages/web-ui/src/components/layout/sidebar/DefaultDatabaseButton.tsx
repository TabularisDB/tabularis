import {Star} from 'lucide-react';
import {useTranslation} from 'react-i18next';

interface DefaultDatabaseButtonProps {
    isDefault: boolean;
    /** Schema rows (PostgreSQL) use the schema label. Database rows are the default. */
    target?: 'database' | 'schema';
    onToggle: () => void;
}

/** Marks the default database, or a PostgreSQL schema, and toggles it. */
export const DefaultDatabaseButton = ({
    isDefault,
    target = 'database',
    onToggle,
}: DefaultDatabaseButtonProps) => {
    const {t} = useTranslation();
    const label = isDefault
        ? t(target === 'schema' ? 'sidebar.clearDefaultSchema' : 'sidebar.clearDefaultDatabase')
        : t(target === 'schema' ? 'sidebar.setDefaultSchema' : 'sidebar.setDefaultDatabase');

    return (
        <button
            type="button"
            aria-pressed={isDefault}
            title={label}
            aria-label={label}
            onClick={(event) => {
                event.stopPropagation();
                onToggle();
            }}
            className={`p-1 rounded transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus ${
                isDefault
                    ? 'text-accent'
                    : 'text-muted hover:text-accent hover:bg-surface-secondary'
            }`}
        >
            <Star size={13} className={isDefault ? 'fill-current' : undefined} aria-hidden />
        </button>
    );
};

export const defaultDatabaseNameClass = (isDefault: boolean) =>
    isDefault
        ? 'text-sm font-semibold text-primary truncate'
        : 'text-sm font-medium text-secondary truncate';
