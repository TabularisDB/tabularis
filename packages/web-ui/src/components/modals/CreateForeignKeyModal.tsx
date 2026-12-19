import {useState, useEffect, useCallback} from 'react';
import {Select} from '@/components/ui/Select';
import {useTranslation} from 'react-i18next';
import {X, Save, Loader2, AlertTriangle, Link} from 'lucide-react';
import {SqlPreview} from '@/components/ui/SqlPreview';
import {useDatabase} from '@/hooks/useDatabase';
import {useDrivers} from '@/hooks/useDrivers';
import {Modal} from '@/components/ui/Modal';
import {supportsCreateForeignKeys, getCapabilitiesForDriver} from '@/utils/driverCapabilities';
import {useTabularisClient} from '@/hooks/useTabularisClient';

interface CreateForeignKeyModalProps {
    isOpen: boolean;
    onClose: () => void;
    onSuccess: () => void;
    connectionId: string;
    tableName: string;
    driver: string;
    schema?: string;
    database?: string;
}

interface TableColumn {
    name: string;
}

interface TableInfo {
    name: string;
}

const ON_ACTIONS = ['NO ACTION', 'RESTRICT', 'CASCADE', 'SET NULL', 'SET DEFAULT'];

export const CreateForeignKeyModal = ({
    isOpen,
    onClose,
    onSuccess,
    connectionId,
    tableName,
    driver,
    schema: schemaProp,
    database,
}: CreateForeignKeyModalProps) => {
    const client = useTabularisClient();
    const {t} = useTranslation();
    const {activeSchema: connectionActiveSchema, connectionDataMap} = useDatabase();
    const activeSchema = schemaProp ?? connectionActiveSchema;
    const {allDrivers} = useDrivers();
    const canCreateFk = supportsCreateForeignKeys(
        connectionDataMap[connectionId]?.capabilities ??
            getCapabilitiesForDriver(driver, allDrivers),
    );
    const [fkName, setFkName] = useState('');
    const [localColumn, setLocalColumn] = useState('');
    const [refTable, setRefTable] = useState('');
    const [refColumn, setRefColumn] = useState('');
    const [onDelete, setOnDelete] = useState('NO ACTION');
    const [onUpdate, setOnUpdate] = useState('NO ACTION');

    const [tables, setTables] = useState<TableInfo[]>([]);
    const [localColumns, setLocalColumns] = useState<TableColumn[]>([]);
    const [refColumns, setRefColumns] = useState<TableColumn[]>([]);

    const [loading, setLoading] = useState(false);
    const [fetchingRefCols, setFetchingRefCols] = useState(false);
    const [error, setError] = useState('');

    useEffect(() => {
        if (isOpen) {
            setFkName(`fk_${tableName}_`);
            setLocalColumn('');
            setRefTable('');
            setRefColumn('');
            setOnDelete('NO ACTION');
            setOnUpdate('NO ACTION');
            setError('');

            const schemaParam = {
                ...(activeSchema ? {schema: activeSchema} : {}),
                ...(database ? {database} : {}),
            };
            Promise.all([
                client.call('get_tables', {connectionId, ...schemaParam}),
                client.call('get_columns', {connectionId, tableName, ...schemaParam}),
            ])
                .then(([tbls, cols]) => {
                    setTables(tbls);
                    setLocalColumns(cols);
                    if (cols.length > 0) setLocalColumn(cols[0].name);
                    if (tbls.length > 0) setRefTable(tbls[0].name);
                })
                .catch((e) => setError(String(e)));
        }
    }, [client, isOpen, connectionId, tableName, activeSchema, database]);

    useEffect(() => {
        if (refTable && isOpen) {
            setFetchingRefCols(true);
            client
                .call('get_columns', {
                    connectionId,
                    tableName: refTable,
                    ...(activeSchema ? {schema: activeSchema} : {}),
                    ...(database ? {database} : {}),
                })
                .then((cols) => {
                    setRefColumns(cols);
                    if (cols.length > 0) setRefColumn(cols[0].name);
                })
                .catch((e) => console.error(e))
                .finally(() => setFetchingRefCols(false));
        }
    }, [client, refTable, isOpen, connectionId, activeSchema, database]);

    useEffect(() => {
        if (localColumn && refTable) {
            setFkName(`fk_${tableName}_${refTable}_${localColumn}`);
        }
    }, [localColumn, refTable, tableName]);

    const [sqlPreview, setSqlPreview] = useState('-- ...');

    const generatePreview = useCallback(async () => {
        if (!fkName || !localColumn || !refTable || !refColumn) {
            setSqlPreview('-- ' + t('createFk.sqlPreview'));
            return;
        }
        try {
            const stmts = await client.call('get_create_foreign_key_sql', {
                connectionId,
                table: tableName,
                fkName,
                column: localColumn,
                refTable,
                refColumn,
                onDelete,
                onUpdate,
                ...(activeSchema ? {schema: activeSchema} : {}),
                ...(database ? {database} : {}),
            });
            setSqlPreview(stmts.map((s) => s + ';').join('\n'));
        } catch (e) {
            setSqlPreview('-- ' + String(e));
        }
    }, [
        client,
        fkName,
        localColumn,
        refTable,
        refColumn,
        onDelete,
        onUpdate,
        connectionId,
        tableName,
        activeSchema,
        database,
        t,
    ]);

    useEffect(() => {
        const timer = setTimeout(generatePreview, 300);
        return () => clearTimeout(timer);
    }, [generatePreview]);

    const handleCreate = async () => {
        if (!fkName.trim()) {
            setError(t('createFk.nameRequired'));
            return;
        }

        setLoading(true);
        setError('');
        try {
            const stmts = await client.call('get_create_foreign_key_sql', {
                connectionId,
                table: tableName,
                fkName,
                column: localColumn,
                refTable,
                refColumn,
                onDelete,
                onUpdate,
                ...(activeSchema ? {schema: activeSchema} : {}),
                ...(database ? {database} : {}),
            });
            for (const sql of stmts) {
                await client.call('execute_query', {
                    connectionId,
                    query: sql,
                    ...(activeSchema ? {schema: activeSchema} : {}),
                    ...(database ? {database} : {}),
                });
            }
            onSuccess();
            onClose();
        } catch (e) {
            setError(String(e));
        } finally {
            setLoading(false);
        }
    };

    return (
        <Modal
            fullScreenOnCompact
            isOpen={isOpen}
            onClose={onClose}
            overlayClassName="fixed inset-0 bg-black/50 backdrop-blur-sm flex items-center justify-center z-[100]"
        >
            <div className="bg-elevated rounded-xl shadow-2xl w-[600px] border border-strong flex flex-col max-h-[90vh] overflow-hidden">
                {/* Header */}
                <div className="flex items-center justify-between p-4 border-b border-default bg-base">
                    <div className="flex items-center gap-3">
                        <div className="bg-accent-secondary/15 p-2 rounded-lg">
                            <Link size={20} className="text-accent-secondary" />
                        </div>
                        <div>
                            <h2 className="text-lg font-semibold text-primary">
                                {t('createFk.title')}
                            </h2>
                            <p className="text-xs text-secondary font-mono">{tableName}</p>
                        </div>
                    </div>
                    <button
                        onClick={onClose}
                        className="text-secondary hover:text-primary transition-colors"
                    >
                        <X size={20} />
                    </button>
                </div>

                {/* Body */}
                <div className="p-6 flex flex-col gap-4 overflow-y-auto">
                    {!canCreateFk && (
                        <div className="bg-warning-bg border border-warning-border text-warning-text text-xs p-3 rounded-lg flex items-start gap-2">
                            <AlertTriangle size={14} className="shrink-0 mt-0.5" />
                            <span>{t('sidebar.sqliteFkError')}</span>
                        </div>
                    )}

                    <div>
                        <label className="block text-xs uppercase font-bold text-muted mb-1">
                            {t('createFk.name')}
                        </label>
                        <input
                            autoCorrect="off"
                            autoCapitalize="off"
                            autoComplete="off"
                            spellCheck={false}
                            value={fkName}
                            onChange={(e) => {
                                setFkName(e.target.value);
                                setError('');
                            }}
                            autoFocus
                            className={`w-full bg-base border rounded-lg px-3 py-2 text-primary text-sm focus:border-focus focus:outline-none font-mono ${!fkName.trim() && error ? 'border-accent-error' : 'border-strong'}`}
                        />
                    </div>

                    {/* Column mapping */}
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                        <div>
                            <label className="block text-xs uppercase font-bold text-muted mb-1">
                                {t('createFk.column')}
                            </label>
                            <Select
                                variant="form"
                                ariaLabel={t('createFk.column')}
                                value={localColumn}
                                onChange={setLocalColumn}
                                options={localColumns.map((c) => c.name)}
                            />
                        </div>
                        <div>
                            <label className="block text-xs uppercase font-bold text-muted mb-1">
                                {t('createFk.refTable')}
                            </label>
                            <Select
                                variant="form"
                                ariaLabel={t('createFk.refTable')}
                                value={refTable}
                                onChange={setRefTable}
                                options={tables.map((t_info) => t_info.name)}
                            />
                        </div>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                        <div></div>
                        <div>
                            <label className="block text-xs uppercase font-bold text-muted mb-1">
                                {t('createFk.refColumn')}
                            </label>
                            {fetchingRefCols ? (
                                <div className="text-xs text-muted flex items-center gap-2 py-2">
                                    <Loader2 size={12} className="animate-spin" />{' '}
                                    {t('common.loading')}
                                </div>
                            ) : (
                                <Select
                                    variant="form"
                                    ariaLabel={t('createFk.refColumn')}
                                    value={refColumn}
                                    onChange={setRefColumn}
                                    options={refColumns.map((c) => c.name)}
                                />
                            )}
                        </div>
                    </div>

                    {/* Actions */}
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                        <div>
                            <label className="block text-xs uppercase font-bold text-muted mb-1">
                                {t('createFk.onUpdate')}
                            </label>
                            <Select
                                variant="form"
                                ariaLabel={t('createFk.onUpdate')}
                                value={onUpdate}
                                onChange={setOnUpdate}
                                options={ON_ACTIONS}
                            />
                        </div>
                        <div>
                            <label className="block text-xs uppercase font-bold text-muted mb-1">
                                {t('createFk.onDelete')}
                            </label>
                            <Select
                                variant="form"
                                ariaLabel={t('createFk.onDelete')}
                                value={onDelete}
                                onChange={setOnDelete}
                                options={ON_ACTIONS}
                            />
                        </div>
                    </div>

                    {/* SQL Preview */}
                    <div>
                        <div className="text-[10px] text-muted mb-1 uppercase tracking-wider">
                            {t('createFk.sqlPreview')}
                        </div>
                        <SqlPreview sql={sqlPreview} height="80px" showLineNumbers={true} />
                    </div>

                    {error && (
                        <div className="text-error-text text-xs bg-error-bg border border-error-border p-3 rounded-lg flex items-center gap-2">
                            <AlertTriangle size={14} className="shrink-0" />
                            {error}
                        </div>
                    )}
                </div>

                {/* Footer */}
                <div className="p-4 border-t border-default bg-base/50 flex justify-end gap-3">
                    <button
                        onClick={onClose}
                        className="px-4 py-2 text-secondary hover:text-primary transition-colors text-sm"
                    >
                        {t('createFk.cancel')}
                    </button>
                    <button
                        onClick={handleCreate}
                        disabled={loading || !canCreateFk || !fkName.trim()}
                        className="bg-accent-primary hover:bg-accent-primary/90 disabled:opacity-50 disabled:cursor-not-allowed text-inverse px-6 py-2 rounded-lg font-medium text-sm flex items-center gap-2 shadow-lg shadow-accent-primary/20 transition-all"
                    >
                        {loading && <Loader2 size={16} className="animate-spin" />}
                        <Save size={16} /> {t('createFk.create')}
                    </button>
                </div>
            </div>
        </Modal>
    );
};
