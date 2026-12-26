import {useState, useEffect} from 'react';
import {useTranslation} from 'react-i18next';
import clsx from 'clsx';
import {
    X,
    Loader2,
    Copy,
    Check,
    FileCode,
    List,
    Table2,
    Plus,
    PenLine,
    Trash2,
    Play,
} from 'lucide-react';
import {useNavigate} from 'react-router-dom';
import {useDatabase} from '@/hooks/useDatabase';
import {useCopyFeedback} from '@/hooks/useCopyFeedback';
import {Modal} from '@/components/ui/Modal';
import {SqlPreview} from '@/components/ui/SqlPreview';
import {useAlert} from '@/hooks/useAlert';
import {
    generateCreateTableSQL,
    generateTableQuerySQL,
    type TableColumn,
} from '@/utils/sqlGenerator';
import {loadTableQueryTemplates, type TableQueryTemplates} from '@/utils/tableQueryTemplates';
import type {TableTarget} from '@/types/databaseObjects';
import type {CommandRuntime} from '@/types/commands';
import {openEditor as navigateToEditor} from '@/utils/editorNavigation';
import {useTabularisClient} from '@/hooks/useTabularisClient';

interface GenerateSQLModalProps {
    isOpen: boolean;
    onClose: () => void;
    target: TableTarget;
    /**
     * Set when the palette opens this from a split panel: that panel owns its
     * editor, and the routed one this would otherwise navigate is unmounted.
     */
    openEditor?: CommandRuntime['openEditor'];
}

export const GenerateSQLModal = ({isOpen, onClose, target, openEditor}: GenerateSQLModalProps) => {
    const client = useTabularisClient();
    const {t} = useTranslation();
    const navigate = useNavigate();
    const {connectionDataMap} = useDatabase();
    const {showAlert} = useAlert();
    const {connectionId, tableName, schema, database} = target;
    const connectionData = connectionDataMap[connectionId];
    const dialect = connectionData?.capabilities ?? connectionData?.driver;
    const dialectError =
        isOpen && connectionId && tableName && !dialect ? t('generateSQL.unknownDialect') : null;
    type SqlTab = 'create' | 'select-all' | 'select-fields' | 'insert' | 'update' | 'delete';
    const [tab, setTab] = useState<SqlTab>('create');
    const [sql, setSql] = useState<string>('');
    const [columns, setColumns] = useState<TableColumn[]>([]);
    const [loading, setLoading] = useState(false);
    const [templates, setTemplates] = useState<TableQueryTemplates>({});
    const [loadedKey, setLoadedKey] = useState<string | null>(null);
    const [loadError, setLoadError] = useState<string | null>(null);
    const requestKey = JSON.stringify([connectionId, tableName, schema, database, dialect]);
    const busy = loading || loadedKey !== requestKey;
    const displayedError = dialectError ?? (loadedKey === requestKey ? loadError : null);
    const {copied, copy: copyText} = useCopyFeedback();

    useEffect(() => {
        if (!isOpen || !connectionId || !tableName) return;

        if (!dialect) {
            // Guessing a dialect here silently emits SQL for the wrong database.
            return;
        }

        let cancelled = false;
        const generateSQL = async () => {
            setLoading(true);
            setLoadError(null);
            try {
                const schemaParam = schema ? {schema} : {};
                const databaseParam = database ? {database} : {};
                const [columnMetadata, foreignKeys, indexes, tables] = await Promise.all([
                    client.call('get_columns', {
                        connectionId,
                        tableName,
                        ...schemaParam,
                        ...databaseParam,
                    }),
                    client.call('get_foreign_keys', {
                        connectionId,
                        tableName,
                        ...schemaParam,
                        ...databaseParam,
                    }),
                    client.call('get_indexes', {
                        connectionId,
                        tableName,
                        ...schemaParam,
                        ...databaseParam,
                    }),
                    client.call('get_tables', {
                        connectionId,
                        ...schemaParam,
                        ...databaseParam,
                    }),
                ]);

                const fetchedColumns: TableColumn[] = columnMetadata.map((column) => ({
                    ...column,
                    default_value: column.default_value ?? null,
                }));
                const generatedTemplates =
                    typeof dialect === 'object' && dialect.table_query_templates
                        ? await loadTableQueryTemplates(
                              client,
                              connectionId,
                              tableName,
                              schema,
                              fetchedColumns.map((column) => column.name),
                              database,
                          )
                        : {};
                const generatedSQL = generateCreateTableSQL(
                    tableName,
                    fetchedColumns,
                    foreignKeys,
                    indexes,
                    dialect,
                    tables.find((table) => table.name === tableName)?.comment,
                    schema,
                );
                if (cancelled) return;
                setColumns(fetchedColumns);
                setTemplates(generatedTemplates);
                setSql(generatedSQL);
            } catch (err) {
                if (cancelled) return;
                console.error(err);
                setLoadError(String(err));
                showAlert(String(err), {title: t('common.error'), kind: 'error'});
            } finally {
                if (!cancelled) {
                    setLoadedKey(requestKey);
                    setLoading(false);
                }
            }
        };

        void generateSQL();
        return () => {
            cancelled = true;
        };
    }, [
        client,
        isOpen,
        connectionId,
        tableName,
        dialect,
        t,
        schema,
        database,
        showAlert,
        requestKey,
    ]);

    const getTabSql = (currentTab: SqlTab): string => {
        if (currentTab !== 'create' && currentTab !== 'insert' && templates[currentTab] != null) {
            return templates[currentTab];
        }
        if (currentTab === 'create' || !dialect) return sql;
        // The database supplies auto-increment and generated values.
        const templateColumns =
            currentTab === 'insert'
                ? columns.filter((c) => !c.is_auto_increment && !c.is_generated)
                : columns;
        return generateTableQuerySQL(
            currentTab,
            tableName,
            templateColumns.map((c) => c.name),
            dialect,
            schema,
        );
    };

    const displayedSql = getTabSql(tab);

    const handleRunInConsole = () => {
        const request = {
            kind: 'console',
            initialQuery: displayedSql,
            queryName: `${tableName} – ${tab}`,
            preventAutoRun: true,
            schema,
            ...(database ? {database} : {}),
            targetConnectionId: connectionId,
        } as const;

        if (openEditor) {
            openEditor(request);
        } else {
            navigateToEditor(navigate, request);
        }
        onClose();
    };

    const handleCopy = () => copyText(displayedSql);

    return (
        <Modal fullScreenOnCompact isOpen={isOpen} onClose={onClose}>
            <div className="bg-elevated border border-strong rounded-xl shadow-2xl w-[900px] max-w-[90vw] h-[80vh] max-h-[800px] overflow-hidden flex flex-col">
                {/* Header */}
                <div className="flex items-center justify-between p-4 border-b border-default bg-base">
                    <div className="flex items-center gap-3">
                        <div className="p-2 bg-accent-primary/15 rounded-lg">
                            <FileCode size={20} className="text-accent" />
                        </div>
                        <div>
                            <h2 className="text-lg font-semibold text-primary">
                                {t('generateSQL.title', {table: tableName})}
                            </h2>
                        </div>
                    </div>
                    <button
                        onClick={onClose}
                        className="text-secondary hover:text-primary transition-colors"
                    >
                        <X size={20} />
                    </button>
                </div>

                {/* Tabs */}
                <div className="flex gap-1 border-b border-default px-6 overflow-x-auto">
                    {(
                        [
                            {
                                id: 'create' as SqlTab,
                                icon: FileCode,
                                labelKey: 'generateSQL.tabCreateTable',
                            },
                            {
                                id: 'select-all' as SqlTab,
                                icon: List,
                                labelKey: 'generateSQL.tabSelectAll',
                            },
                            {
                                id: 'select-fields' as SqlTab,
                                icon: Table2,
                                labelKey: 'generateSQL.tabSelectFields',
                            },
                            {
                                id: 'insert' as SqlTab,
                                icon: Plus,
                                labelKey: 'generateSQL.tabInsert',
                            },
                            {
                                id: 'update' as SqlTab,
                                icon: PenLine,
                                labelKey: 'generateSQL.tabUpdate',
                            },
                            {
                                id: 'delete' as SqlTab,
                                icon: Trash2,
                                labelKey: 'generateSQL.tabDelete',
                            },
                        ] as const
                    ).map(({id: tabId, icon: Icon, labelKey}) => (
                        <button
                            key={tabId}
                            onClick={() => setTab(tabId)}
                            aria-pressed={tab === tabId}
                            className={clsx(
                                'flex items-center gap-2 px-4 py-2.5 text-sm font-medium border-b-2 -mb-px transition-colors whitespace-nowrap',
                                tab === tabId
                                    ? 'text-primary border-accent-primary'
                                    : 'text-muted border-transparent hover:text-primary',
                            )}
                        >
                            <Icon size={14} />
                            {t(labelKey)}
                        </button>
                    ))}
                </div>

                {/* Content */}
                <div className="flex-1 p-6 overflow-hidden flex flex-col">
                    {displayedError ? (
                        <div
                            role="alert"
                            className="rounded-lg border border-accent-error/40 bg-accent-error/10 px-4 py-3 text-sm text-accent-error"
                        >
                            {displayedError}
                        </div>
                    ) : busy ? (
                        <div className="text-center py-8 text-muted">
                            <Loader2 size={24} className="animate-spin mx-auto mb-2" />
                            <span>{t('generateSQL.loading')}</span>
                        </div>
                    ) : (
                        <div className="flex-1 flex flex-col gap-4">
                            <div className="flex-1 overflow-hidden rounded-lg border border-default">
                                <SqlPreview
                                    sql={displayedSql}
                                    height="100%"
                                    showLineNumbers={true}
                                    className="h-full"
                                />
                            </div>
                        </div>
                    )}
                </div>

                {/* Footer */}
                {!busy && !displayedError && (
                    <div className="p-4 border-t border-default bg-base/50 flex justify-end gap-3">
                        <button
                            onClick={handleRunInConsole}
                            className="px-4 py-2 bg-surface-secondary hover:bg-surface-tertiary text-secondary hover:text-primary border border-default rounded-lg text-sm font-medium transition-colors flex items-center gap-2"
                        >
                            <Play size={16} />
                            {t('generateSQL.runInConsole')}
                        </button>
                        <button
                            onClick={handleCopy}
                            className="px-4 py-2 bg-accent-primary hover:bg-accent-primary/90 text-inverse rounded-lg text-sm font-medium transition-colors flex items-center gap-2"
                        >
                            {copied ? <Check size={16} /> : <Copy size={16} />}
                            {copied ? t('generateSQL.copied') : t('generateSQL.copy')}
                        </button>
                    </div>
                )}
            </div>
        </Modal>
    );
};
