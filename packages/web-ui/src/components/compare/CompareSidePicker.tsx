import {useId, useState} from 'react';
import {useTranslation} from 'react-i18next';
import {Loader2} from 'lucide-react';
import {Select} from '@/components/ui/Select';
import type {SavedConnection} from '@/contexts/DatabaseContext';
import type {CompareDatabases} from '@/hooks/useCompareDatabases';
import type {CompareSide, CompareSideConfig} from '@/utils/dataCompare';

interface CompareSidePickerProps {
    side: CompareSide;
    value: CompareSideConfig;
    connections: SavedConnection[];
    databases: CompareDatabases;
    /** The database to start with on another connection. */
    defaultDatabase: (connectionId: string) => string;
    schemas: string[];
    tables: string[];
    loading: boolean;
    error: string | null;
    disabled: boolean;
    onChange: (change: Partial<CompareSideConfig>) => void;
}

/** The saved choice stays listed when its list doesn't have it (yet). */
function withCurrent(options: string[], current: string): string[] {
    return current && !options.includes(current) ? [current, ...options] : options;
}

export function CompareSidePicker({
    side,
    value,
    connections,
    databases,
    defaultDatabase,
    schemas,
    tables,
    loading: loadingTables,
    error: tablesError,
    disabled,
    onChange,
}: CompareSidePickerProps) {
    const {t} = useTranslation();
    const id = useId();
    const sideName = t(`dataCompare.${side}`);
    const loading = loadingTables || databases.loading;
    const error = databases.error ?? tablesError;
    const lacksDatabase = databases.required && !value.database;
    // Checked against the server when it is done, not at every key.
    const [draft, setDraft] = useState<string | null>(null);
    const commitFilter = () => {
        if (draft !== null && draft !== value.filter) onChange({filter: draft});
        setDraft(null);
    };

    const picker = (
        field: 'connection' | 'database' | 'schema' | 'table',
        current: string,
        options: string[],
        change: (next: string) => void,
        labels?: Record<string, string>,
    ) => (
        <Select
            variant="compact"
            ariaLabel={t('dataCompare.sideField', {
                side: sideName,
                field: t(`dataCompare.${field}`),
            })}
            value={current}
            options={withCurrent(options, current)}
            labels={labels}
            placeholder={t(`dataCompare.choose.${field}`)}
            onChange={change}
            disabled={
                disabled ||
                (field === 'database' && databases.loading) ||
                (field === 'table' && (loadingTables || lacksDatabase))
            }
            className="min-w-28 max-w-60 flex-1"
        />
    );

    return (
        <section
            aria-labelledby={`${id}-title`}
            className="flex min-w-0 flex-1 basis-80 flex-col gap-2 rounded-lg border border-default bg-elevated p-3"
        >
            <div className="flex items-baseline gap-2">
                <h3 id={`${id}-title`} className="text-xs font-semibold uppercase text-primary">
                    {sideName}
                </h3>
                <span className="truncate text-xs text-muted">{t(`dataCompare.${side}Hint`)}</span>
                {loading && (
                    <Loader2
                        size={12}
                        className="ml-auto shrink-0 animate-spin text-muted"
                        aria-label={t('dataCompare.loadingTables')}
                    />
                )}
            </div>
            <div className="flex flex-wrap gap-2">
                {picker(
                    'connection',
                    value.connectionId,
                    connections.map((connection) => connection.id),
                    (connectionId) =>
                        onChange({
                            connectionId,
                            database: defaultDatabase(connectionId),
                            schema: '',
                            table: '',
                            filter: '',
                        }),
                    Object.fromEntries(connections.map(({id: key, name}) => [key, name])),
                )}
                {databases.required &&
                    picker('database', value.database, databases.databases, (database) =>
                        onChange({database, schema: '', table: '', filter: ''}),
                    )}
                {(schemas.length > 0 || value.schema) &&
                    picker('schema', value.schema, schemas, (schema) =>
                        onChange({schema, table: '', filter: ''}),
                    )}
                {value.connectionId &&
                    picker('table', value.table, tables, (table) => onChange({table, filter: ''}))}
            </div>
            <div className="flex items-center gap-2">
                <label htmlFor={`${id}-filter`} className="text-xs text-muted">
                    WHERE
                </label>
                <input
                    id={`${id}-filter`}
                    type="text"
                    aria-label={t('dataCompare.sideField', {
                        side: sideName,
                        field: t('dataCompare.filter'),
                    })}
                    value={draft ?? value.filter}
                    placeholder={t('dataCompare.filterPlaceholder')}
                    disabled={disabled || !value.table}
                    autoCorrect="off"
                    autoCapitalize="off"
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) => setDraft(event.target.value)}
                    onBlur={commitFilter}
                    onKeyDown={(event) => {
                        if (event.key === 'Enter') commitFilter();
                    }}
                    className="min-w-0 flex-1 rounded border border-strong bg-base px-2 py-1 font-mono text-xs text-primary placeholder:text-muted focus:border-focus focus:outline-none disabled:opacity-50"
                />
            </div>
            {error && (
                <p role="alert" className="break-words text-xs text-accent-error">
                    {error}
                </p>
            )}
        </section>
    );
}
