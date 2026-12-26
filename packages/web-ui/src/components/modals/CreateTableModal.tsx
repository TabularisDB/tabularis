import {useState, useMemo, useEffect, useCallback} from 'react';
import {useTranslation} from 'react-i18next';
import {X, Plus, Trash2, Save, Loader2, AlertTriangle} from 'lucide-react';
import {useDatabase} from '@/hooks/useDatabase';
import {SqlPreview} from '@/components/ui/SqlPreview';
import {useDataTypes} from '@/hooks/useDataTypes';
import {Modal} from '@/components/ui/Modal';
import {Select} from '@/components/ui/Select';
import {getRequiredExtensions} from '@/utils/columnTypes';
import {resolveCreateTableSchema} from '@/utils/createTable';
import {useTabularisClient} from '@/hooks/useTabularisClient';

interface ColumnDef {
    id: string; // Internal ID for React keys
    name: string;
    type: string;
    length: string;
    isPk: boolean;
    isNullable: boolean;
    isAutoInc: boolean;
    defaultValue: string;
}

interface CreateTableModalProps {
    isOpen: boolean;
    onClose: () => void;
    onSuccess: () => void | Promise<void>;
    schema?: string | null;
    /** Database name for a schema-based multi-db driver (see Tab.database). */
    database?: string;
}

export const CreateTableModal = ({
    isOpen,
    onClose,
    onSuccess,
    schema,
    database,
}: CreateTableModalProps) => {
    const client = useTabularisClient();
    const {t} = useTranslation();
    const {activeConnectionId, activeDriver, activeSchema} = useDatabase();
    const targetSchema = resolveCreateTableSchema(schema, activeSchema);
    const currentDriver = activeDriver || 'sqlite';
    const {dataTypes} = useDataTypes(currentDriver);

    const [tableName, setTableName] = useState('');
    const [columns, setColumns] = useState<ColumnDef[]>([
        {
            id: '1',
            name: 'id',
            type: 'INTEGER',
            length: '',
            isPk: true,
            isNullable: false,
            isAutoInc: true,
            defaultValue: '',
        },
    ]);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');

    const availableTypes = useMemo(() => dataTypes?.types || [], [dataTypes]);

    const [sqlPreview, setSqlPreview] = useState('-- ...');

    const generatePreview = useCallback(async () => {
        if (!activeConnectionId) {
            setSqlPreview('-- ' + t('common.noConnection'));
            return;
        }
        if (!tableName.trim()) {
            setSqlPreview('-- ' + t('createTable.nameRequired'));
            return;
        }
        if (columns.length === 0) {
            setSqlPreview('-- ' + t('createTable.colRequired'));
            return;
        }

        try {
            const colDefs = columns.map((col) => ({
                name: col.name,
                data_type: col.length ? `${col.type}(${col.length})` : col.type,
                is_nullable: col.isNullable,
                is_pk: col.isPk,
                is_auto_increment: col.isAutoInc,
                default_value: col.defaultValue || null,
            }));

            const stmts = await client.call('get_create_table_sql', {
                connectionId: activeConnectionId,
                tableName,
                columns: colDefs,
                ...(targetSchema ? {schema: targetSchema} : {}),
                ...(database ? {database} : {}),
            });
            setSqlPreview(stmts.map((s) => s + ';').join('\n'));
        } catch (e) {
            setSqlPreview('-- ' + String(e));
        }
    }, [client, tableName, columns, activeConnectionId, targetSchema, database, t]);

    useEffect(() => {
        const timer = setTimeout(generatePreview, 300);
        return () => clearTimeout(timer);
    }, [generatePreview]);

    const handleAddColumn = () => {
        setColumns([
            ...columns,
            {
                id: crypto.randomUUID(),
                name: `col_${columns.length + 1}`,
                type: 'VARCHAR',
                length: '255',
                isPk: false,
                isNullable: true,
                isAutoInc: false,
                defaultValue: '',
            },
        ]);
    };

    const handleRemoveColumn = (id: string) => {
        setColumns((prev) => prev.filter((c) => c.id !== id));
    };

    const updateColumn = (id: string, field: keyof ColumnDef, value: string | boolean) => {
        setColumns((prev) =>
            prev.map((c) => {
                if (c.id !== id) return c;
                return {...c, [field]: value};
            }),
        );
    };

    const handleCreate = async () => {
        if (!activeConnectionId) return;
        if (!tableName.trim()) {
            setError(t('createTable.nameRequired'));
            return;
        }
        setLoading(true);
        setError('');

        try {
            const colDefs = columns.map((col) => ({
                name: col.name,
                data_type: col.length ? `${col.type}(${col.length})` : col.type,
                is_nullable: col.isNullable,
                is_pk: col.isPk,
                is_auto_increment: col.isAutoInc,
                default_value: col.defaultValue || null,
            }));

            const stmts = await client.call('get_create_table_sql', {
                connectionId: activeConnectionId,
                tableName,
                columns: colDefs,
                ...(targetSchema ? {schema: targetSchema} : {}),
                ...(database ? {database} : {}),
            });

            for (const sql of stmts) {
                await client.call('execute_query', {
                    connectionId: activeConnectionId,
                    query: sql,
                    ...(targetSchema ? {schema: targetSchema} : {}),
                    ...(database ? {database} : {}),
                });
            }

            await onSuccess();
            onClose();
            setTableName('');
            setColumns([
                {
                    id: '1',
                    name: 'id',
                    type: 'INTEGER',
                    length: '',
                    isPk: true,
                    isNullable: false,
                    isAutoInc: true,
                    defaultValue: '',
                },
            ]);
        } catch (e: unknown) {
            console.error(e);
            setError(t('createTable.failCreate') + (e instanceof Error ? e.message : String(e)));
        } finally {
            setLoading(false);
        }
    };

    const hasEmptyColumnNames = columns.some((c) => !c.name.trim());

    return (
        <Modal
            fullScreenOnCompact
            isOpen={isOpen}
            onClose={onClose}
            overlayClassName="fixed inset-0 bg-black/50 backdrop-blur-sm flex items-center justify-center z-[100]"
        >
            <div className="bg-elevated rounded-xl shadow-2xl w-[900px] border border-strong flex flex-col max-h-[90vh] overflow-hidden">
                {/* Header */}
                <div className="flex items-center justify-between p-4 border-b border-default bg-base">
                    <div className="flex items-center gap-3">
                        <div className="bg-accent-primary/15 p-2 rounded-lg">
                            <Plus className="text-accent" size={20} />
                        </div>
                        <div>
                            <h2 className="text-lg font-semibold text-primary">
                                {t('createTable.title')}
                            </h2>
                            <p className="text-xs text-secondary font-mono">
                                {currentDriver.toUpperCase()}
                            </p>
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
                <div className="flex-1 overflow-hidden flex flex-col p-6 gap-6">
                    {/* Table Name */}
                    <div>
                        <label className="block text-xs uppercase font-bold text-muted mb-1">
                            {t('createTable.tableName')}
                        </label>
                        <input
                            autoCorrect="off"
                            autoCapitalize="off"
                            autoComplete="off"
                            spellCheck={false}
                            value={tableName}
                            onChange={(e) => {
                                setTableName(e.target.value);
                                setError('');
                            }}
                            className={`w-full bg-base border rounded-lg px-3 py-2 text-primary focus:border-focus focus:outline-none transition-all font-mono ${!tableName.trim() && error ? 'border-accent-error' : 'border-strong'}`}
                            placeholder={t('createTable.tableNamePlaceholder')}
                            autoFocus
                        />
                    </div>

                    {/* Columns Grid */}
                    <div className="flex-1 flex flex-col min-h-0 border border-strong rounded-lg bg-base/50 overflow-hidden">
                        <div className="bg-elevated/80 p-2 border-b border-strong flex items-center justify-between">
                            <h3 className="text-sm font-medium text-secondary">
                                {t('createTable.columns')}
                            </h3>
                            <button
                                onClick={handleAddColumn}
                                className="text-xs bg-surface-secondary hover:bg-surface-tertiary border border-strong text-primary px-2 py-1 rounded flex items-center gap-1 transition-colors"
                            >
                                <Plus size={12} /> {t('createTable.addColumn')}
                            </button>
                        </div>

                        <div className="overflow-auto flex-1">
                            <table className="w-full text-left border-collapse">
                                <thead className="bg-elevated/50 sticky top-0 z-10">
                                    <tr>
                                        <th className="p-2 text-[10px] text-muted font-semibold w-8"></th>
                                        <th className="p-2 text-[10px] text-muted font-semibold">
                                            {t('createTable.colName')}
                                        </th>
                                        <th className="p-2 text-[10px] text-muted font-semibold w-44">
                                            {t('createTable.colType')}
                                        </th>
                                        <th className="p-2 text-[10px] text-muted font-semibold w-20">
                                            {t('createTable.colLen')}
                                        </th>
                                        <th
                                            className="p-2 text-[10px] text-muted font-semibold w-10 text-center"
                                            title="Primary Key"
                                        >
                                            {t('createTable.colPk')}
                                        </th>
                                        <th
                                            className="p-2 text-[10px] text-muted font-semibold w-10 text-center"
                                            title="Not Null"
                                        >
                                            {t('createTable.colNn')}
                                        </th>
                                        <th
                                            className="p-2 text-[10px] text-muted font-semibold w-10 text-center"
                                            title="Auto Increment"
                                        >
                                            {t('createTable.colAi')}
                                        </th>
                                        <th className="p-2 text-[10px] text-muted font-semibold w-32">
                                            {t('createTable.colDefault')}
                                        </th>
                                        <th className="p-2 w-8"></th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {columns.map((col) => (
                                        <tr
                                            key={col.id}
                                            className="hover:bg-surface-secondary/30 group"
                                        >
                                            <td className="p-2 w-8"></td>
                                            <td className="p-2">
                                                <input
                                                    autoCorrect="off"
                                                    autoCapitalize="off"
                                                    autoComplete="off"
                                                    spellCheck={false}
                                                    value={col.name}
                                                    onChange={(e) =>
                                                        updateColumn(col.id, 'name', e.target.value)
                                                    }
                                                    className={`w-full bg-transparent text-sm text-primary focus:outline-none border-b font-mono placeholder:text-muted ${!col.name.trim() ? 'border-accent-error/50' : 'border-transparent focus:border-focus'}`}
                                                    placeholder="col_name"
                                                />
                                            </td>
                                            <td className="p-2">
                                                <Select
                                                    value={col.type}
                                                    options={availableTypes.map((t) => t.name)}
                                                    onChange={(newType) => {
                                                        const typeInfo = availableTypes.find(
                                                            (t) => t.name === newType,
                                                        );
                                                        updateColumn(col.id, 'type', newType);
                                                        if (
                                                            typeInfo?.requires_length ||
                                                            typeInfo?.requires_precision
                                                        ) {
                                                            updateColumn(
                                                                col.id,
                                                                'length',
                                                                typeInfo.default_length || '',
                                                            );
                                                        } else {
                                                            updateColumn(col.id, 'length', '');
                                                        }
                                                        if (!typeInfo?.supports_auto_increment) {
                                                            updateColumn(
                                                                col.id,
                                                                'isAutoInc',
                                                                false,
                                                            );
                                                        }
                                                    }}
                                                    placeholder={t('modifyColumn.type')}
                                                    searchPlaceholder={t('common.search')}
                                                    noResultsLabel={t('common.noResults')}
                                                />
                                            </td>
                                            <td className="p-2">
                                                <input
                                                    autoCorrect="off"
                                                    autoCapitalize="off"
                                                    autoComplete="off"
                                                    spellCheck={false}
                                                    value={col.length}
                                                    onChange={(e) =>
                                                        updateColumn(
                                                            col.id,
                                                            'length',
                                                            e.target.value,
                                                        )
                                                    }
                                                    className="w-full bg-transparent text-xs text-secondary focus:outline-none border-b border-transparent focus:border-focus text-center disabled:opacity-30"
                                                    placeholder={
                                                        availableTypes.find(
                                                            (t) => t.name === col.type,
                                                        )?.default_length || '-'
                                                    }
                                                    disabled={
                                                        !availableTypes.find(
                                                            (t) => t.name === col.type,
                                                        )?.requires_length &&
                                                        !availableTypes.find(
                                                            (t) => t.name === col.type,
                                                        )?.requires_precision
                                                    }
                                                />
                                            </td>
                                            <td className="p-2 text-center">
                                                <input
                                                    type="checkbox"
                                                    checked={col.isPk}
                                                    onChange={(e) =>
                                                        updateColumn(
                                                            col.id,
                                                            'isPk',
                                                            e.target.checked,
                                                        )
                                                    }
                                                    className="accent-accent-primary"
                                                />
                                            </td>
                                            <td className="p-2 text-center">
                                                <input
                                                    type="checkbox"
                                                    checked={col.isAutoInc ? true : !col.isNullable}
                                                    onChange={(e) =>
                                                        updateColumn(
                                                            col.id,
                                                            'isNullable',
                                                            !e.target.checked,
                                                        )
                                                    }
                                                    disabled={col.isAutoInc}
                                                    className="accent-accent-primary disabled:opacity-30"
                                                />
                                            </td>
                                            <td className="p-2 text-center">
                                                <input
                                                    type="checkbox"
                                                    checked={col.isAutoInc}
                                                    onChange={(e) =>
                                                        updateColumn(
                                                            col.id,
                                                            'isAutoInc',
                                                            e.target.checked,
                                                        )
                                                    }
                                                    disabled={
                                                        !availableTypes.find(
                                                            (t) => t.name === col.type,
                                                        )?.supports_auto_increment
                                                    }
                                                    className="accent-accent-primary disabled:opacity-30"
                                                />
                                            </td>
                                            <td className="p-2">
                                                <input
                                                    autoCorrect="off"
                                                    autoCapitalize="off"
                                                    autoComplete="off"
                                                    spellCheck={false}
                                                    value={col.isAutoInc ? '' : col.defaultValue}
                                                    onChange={(e) =>
                                                        updateColumn(
                                                            col.id,
                                                            'defaultValue',
                                                            e.target.value,
                                                        )
                                                    }
                                                    disabled={col.isAutoInc}
                                                    className="w-full bg-transparent text-xs text-secondary focus:outline-none border-b border-transparent focus:border-focus disabled:opacity-30"
                                                    placeholder="NULL"
                                                />
                                            </td>
                                            <td className="p-2 text-center">
                                                <button
                                                    onClick={() => handleRemoveColumn(col.id)}
                                                    className="text-surface-tertiary hover:text-accent-error opacity-0 group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100 transition-opacity"
                                                >
                                                    <Trash2 size={14} />
                                                </button>
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    </div>

                    {/* Extension warnings */}
                    {(() => {
                        const exts = getRequiredExtensions(
                            columns.map((c) => c.type),
                            availableTypes,
                        );
                        return exts.length > 0 ? (
                            <div className="bg-warning-bg border border-warning-border text-warning-text text-xs p-3 rounded-lg flex items-center gap-2">
                                <AlertTriangle size={14} className="shrink-0" />
                                <span>
                                    {t('createTable.requiresExtension', {ext: exts.join(', ')})}
                                </span>
                            </div>
                        ) : null;
                    })()}

                    {/* SQL Preview - always visible */}
                    <div>
                        <div className="text-[10px] text-muted mb-1 uppercase tracking-wider">
                            {t('createTable.sqlPreview', {defaultValue: 'SQL Preview'})}
                        </div>
                        <SqlPreview sql={sqlPreview} height="100px" showLineNumbers={true} />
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
                        {t('createTable.cancel')}
                    </button>
                    <button
                        onClick={handleCreate}
                        disabled={loading || !tableName.trim() || hasEmptyColumnNames}
                        className="bg-accent-primary hover:bg-accent-primary/90 disabled:opacity-50 disabled:cursor-not-allowed text-inverse px-6 py-2 rounded-lg font-medium text-sm flex items-center gap-2 shadow-lg shadow-accent-primary/20 transition-all"
                    >
                        {loading && <Loader2 size={16} className="animate-spin" />}
                        <Save size={16} /> {t('createTable.create')}
                    </button>
                </div>
            </div>
        </Modal>
    );
};
