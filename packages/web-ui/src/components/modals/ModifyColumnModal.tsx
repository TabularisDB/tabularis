import {useState, useMemo, useEffect, useCallback, useId} from 'react';
import {useTranslation} from 'react-i18next';
import {X, Save, Loader2, AlertTriangle, Columns, Plus} from 'lucide-react';
import {SqlPreview} from '@/components/ui/SqlPreview';
import {useDatabase} from '@/hooks/useDatabase';
import {useDataTypes} from '@/hooks/useDataTypes';
import {useDrivers} from '@/hooks/useDrivers';
import {Modal} from '@/components/ui/Modal';
import {Select} from '@/components/ui/Select';
import {supportsAlterColumn, supportsColumnComments} from '@/utils/driverCapabilities';
import {
    existingColumnForm,
    buildColumnDefinition,
    restatesUnknownSridType,
    isUnknownSridError,
} from '@/utils/columnTypes';
import type {ColumnFormData, ExistingColumn} from '@/utils/columnTypes';
import {hasUnknownSrid} from '@/utils/wkt';
import {useTabularisClient} from '@/hooks/useTabularisClient';

type ColumnDef = ColumnFormData;

interface ModifyColumnModalProps {
    isOpen: boolean;
    onClose: () => void;
    onSuccess: () => void;
    connectionId: string;
    tableName: string;
    driver: string;
    /** Schema/database this table belongs to; falls back to the connection's
     * active schema when omitted (existing single-schema behavior). */
    schema?: string;
    database?: string;
    // If provided, we are in "Edit" mode. If null, "Add" mode.
    column?: ExistingColumn | null;
}

export const ModifyColumnModal = ({
    isOpen,
    onClose,
    onSuccess,
    connectionId,
    tableName,
    driver,
    schema: schemaProp,
    database,
    column,
}: ModifyColumnModalProps) => {
    const client = useTabularisClient();
    const {t} = useTranslation();
    const {activeSchema: connectionActiveSchema, connectionDataMap} = useDatabase();
    const activeSchema = schemaProp ?? connectionActiveSchema;
    const {dataTypes} = useDataTypes(driver, connectionId);
    const {allDrivers} = useDrivers();
    const driverManifest = allDrivers.find((d) => d.id === driver);
    const driverCapabilities =
        connectionDataMap[connectionId]?.capabilities ?? driverManifest?.capabilities ?? null;
    const canAlterPk = driverCapabilities?.alter_primary_key !== false;
    const canAlterColumn = supportsAlterColumn(driverCapabilities);
    const canComment = supportsColumnComments(driverCapabilities);
    const commentInputId = useId();
    const isEdit = !!column;

    const availableTypes = useMemo(() => dataTypes?.types || [], [dataTypes]);

    // The form an existing column starts from. It is also the "old column"
    // sent with the ALTER, so a field the user leaves alone is restated
    // unchanged.
    const existingForm = useMemo(
        () => (column ? existingColumnForm(column, availableTypes, canComment) : null),
        [column, availableTypes, canComment],
    );

    const initial = useMemo(() => {
        if (existingForm) {
            return existingForm;
        }
        return {
            name: '',
            type: 'VARCHAR',
            length: '255',
            isNullable: true,
            defaultValue: '',
            isPk: false,
            isAutoInc: false,
            comment: canComment ? '' : undefined,
        };
    }, [existingForm, canComment]);

    // The reference system of a spatial column could not be read: the column
    // may carry one that this path cannot name, so its type must not be
    // restated.
    const unknownSrid = !!existingForm && hasUnknownSrid(existingForm.type);

    const [form, setForm] = useState<ColumnDef>(initial);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');
    const [sqlPreview, setSqlPreview] = useState('-- ...');

    // Reset form when modal opens/changes
    useEffect(() => {
        setForm(initial);
        setError('');
        setSqlPreview('-- ...');
    }, [initial, isOpen]);

    // Generate SQL preview via backend
    const generatePreview = useCallback(async () => {
        if (!form.name) {
            setSqlPreview('-- ' + t('modifyColumn.nameRequired'));
            return;
        }

        try {
            let stmts: string[];
            if (isEdit && existingForm) {
                const oldCol = buildColumnDefinition(existingForm);
                const newCol = buildColumnDefinition(form);
                // The definition of a column whose reference system could not
                // be read must not be restated: the preview says so instead
                // of asking for a statement that would drop the reference
                // system the column may have.
                if (restatesUnknownSridType(existingForm.type, newCol.data_type)) {
                    setSqlPreview('-- ' + t('modifyColumn.unknownSrid'));
                    return;
                }
                stmts = await client.call('get_alter_column_sql', {
                    connectionId,
                    table: tableName,
                    oldColumn: oldCol,
                    newColumn: newCol,
                    ...(activeSchema ? {schema: activeSchema} : {}),
                    ...(database ? {database} : {}),
                });
            } else {
                const col = buildColumnDefinition(form);
                stmts = await client.call('get_add_column_sql', {
                    connectionId,
                    table: tableName,
                    column: col,
                    ...(activeSchema ? {schema: activeSchema} : {}),
                    ...(database ? {database} : {}),
                });
            }
            setSqlPreview(stmts.map((s) => s + ';').join('\n'));
        } catch (e) {
            // The backend refuses a change about a spatial column whose
            // reference system could not be read: the message is translated.
            const message = String(e);
            setSqlPreview(
                '-- ' + (isUnknownSridError(message) ? t('modifyColumn.unknownSrid') : message),
            );
        }
    }, [client, form, isEdit, existingForm, connectionId, tableName, activeSchema, database, t]);

    // Debounced preview generation
    useEffect(() => {
        const timer = setTimeout(generatePreview, 300);
        return () => clearTimeout(timer);
    }, [generatePreview]);

    const handleSubmit = async () => {
        if (!form.name.trim()) {
            setError(t('modifyColumn.nameRequired'));
            return;
        }
        setLoading(true);
        setError('');

        try {
            let stmts: string[];
            if (isEdit && existingForm) {
                const oldCol = buildColumnDefinition(existingForm);
                const newCol = buildColumnDefinition(form);
                // The definition of a column whose reference system could not
                // be read must not be restated: the editor stays open and no
                // statement is sent.
                if (restatesUnknownSridType(existingForm.type, newCol.data_type)) {
                    setError(t('modifyColumn.unknownSrid'));
                    return;
                }
                stmts = await client.call('get_alter_column_sql', {
                    connectionId,
                    table: tableName,
                    oldColumn: oldCol,
                    newColumn: newCol,
                    ...(activeSchema ? {schema: activeSchema} : {}),
                    ...(database ? {database} : {}),
                });
            } else {
                const col = buildColumnDefinition(form);
                stmts = await client.call('get_add_column_sql', {
                    connectionId,
                    table: tableName,
                    column: col,
                    ...(activeSchema ? {schema: activeSchema} : {}),
                    ...(database ? {database} : {}),
                });
            }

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
            console.error(e);
            // The backend refuses a change about a spatial column whose
            // reference system could not be read: the message is translated.
            const message = String(e);
            setError(
                isUnknownSridError(message)
                    ? t('modifyColumn.unknownSrid')
                    : t('modifyColumn.fail') + message,
            );
        } finally {
            setLoading(false);
        }
    };

    return (
        <Modal
            isOpen={isOpen}
            onClose={onClose}
            overlayClassName="fixed inset-0 bg-black/50 backdrop-blur-sm flex items-center justify-center z-[100]"
        >
            <div className="bg-elevated rounded-xl shadow-2xl w-[500px] border border-strong flex flex-col max-h-[90vh] overflow-hidden">
                {/* Header */}
                <div className="flex items-center justify-between p-4 border-b border-default bg-base">
                    <div className="flex items-center gap-3">
                        <div
                            className={`p-2 rounded-lg ${isEdit ? 'bg-accent-secondary/15' : 'bg-accent-primary/15'}`}
                        >
                            {isEdit ? (
                                <Columns size={20} className="text-accent-secondary" />
                            ) : (
                                <Plus size={20} className="text-accent" />
                            )}
                        </div>
                        <h2 className="text-lg font-semibold text-primary">
                            {isEdit ? t('modifyColumn.titleEdit') : t('modifyColumn.titleAdd')}
                        </h2>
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
                    {!canAlterColumn && isEdit && (
                        <div className="bg-warning-bg border border-warning-border text-warning-text text-xs p-3 rounded-lg flex items-start gap-2">
                            <AlertTriangle size={14} className="shrink-0 mt-0.5" />
                            <span>{t('modifyColumn.sqliteWarn')}</span>
                        </div>
                    )}

                    {unknownSrid && (
                        <div className="bg-warning-bg border border-warning-border text-warning-text text-xs p-3 rounded-lg flex items-start gap-2">
                            <AlertTriangle size={14} className="shrink-0 mt-0.5" />
                            <span>{t('modifyColumn.unknownSrid')}</span>
                        </div>
                    )}

                    <div>
                        <label className="block text-xs uppercase font-bold text-muted mb-1">
                            {t('modifyColumn.name')}
                        </label>
                        <input
                            autoCorrect="off"
                            autoCapitalize="off"
                            autoComplete="off"
                            spellCheck={false}
                            value={form.name}
                            onChange={(e) => {
                                setForm({...form, name: e.target.value});
                                setError('');
                            }}
                            className={`w-full bg-base border rounded-lg px-3 py-2 text-primary text-sm focus:border-focus focus:outline-none font-mono ${!form.name.trim() && error ? 'border-accent-error' : 'border-strong'}`}
                            placeholder="column_name"
                            autoFocus
                        />
                    </div>

                    <div className="flex gap-4">
                        <div className="flex-1">
                            <label className="block text-xs uppercase font-bold text-muted mb-1">
                                {t('modifyColumn.type')}
                            </label>
                            <Select
                                value={form.type}
                                options={availableTypes.map((t) => t.name)}
                                onChange={(newType) => {
                                    const typeInfo = availableTypes.find((t) => t.name === newType);
                                    const needsLength =
                                        typeInfo?.requires_length || typeInfo?.requires_precision;
                                    setForm({
                                        ...form,
                                        type: newType,
                                        length: needsLength
                                            ? form.length || typeInfo?.default_length || ''
                                            : '',
                                        isAutoInc: typeInfo?.supports_auto_increment
                                            ? form.isAutoInc
                                            : false,
                                    });
                                }}
                                disabled={!canAlterColumn && isEdit}
                                placeholder={t('modifyColumn.type')}
                                searchPlaceholder={t('common.search')}
                                noResultsLabel={t('common.noResults')}
                            />
                            {availableTypes.find((t) => t.name === form.type)
                                ?.requires_extension && (
                                <div className="text-xs text-accent-warning mt-1 flex items-center gap-1">
                                    <AlertTriangle size={12} />
                                    <span>
                                        {t('modifyColumn.requiresExtension', {
                                            ext: availableTypes.find((t) => t.name === form.type)
                                                ?.requires_extension,
                                        })}
                                    </span>
                                </div>
                            )}
                        </div>
                        <div className="w-24">
                            <label className="block text-xs uppercase font-bold text-muted mb-1">
                                {t('modifyColumn.length')}
                            </label>
                            <input
                                autoCorrect="off"
                                autoCapitalize="off"
                                autoComplete="off"
                                spellCheck={false}
                                value={form.length}
                                onChange={(e) => setForm({...form, length: e.target.value})}
                                disabled={
                                    (!canAlterColumn && isEdit) ||
                                    (!availableTypes.find((t) => t.name === form.type)
                                        ?.requires_length &&
                                        !availableTypes.find((t) => t.name === form.type)
                                            ?.requires_precision)
                                }
                                className="w-full bg-base border border-strong rounded p-2 text-primary text-sm focus:border-focus outline-none font-mono disabled:opacity-50"
                                placeholder={
                                    availableTypes.find((t) => t.name === form.type)
                                        ?.default_length || ''
                                }
                            />
                        </div>
                    </div>

                    <div className="flex gap-4">
                        <div className="flex-1">
                            <label className="block text-xs uppercase font-bold text-muted mb-1">
                                {t('modifyColumn.default')}
                            </label>
                            <input
                                autoCorrect="off"
                                autoCapitalize="off"
                                autoComplete="off"
                                spellCheck={false}
                                value={form.isAutoInc ? '' : form.defaultValue}
                                onChange={(e) => setForm({...form, defaultValue: e.target.value})}
                                disabled={(!canAlterColumn && isEdit) || form.isAutoInc}
                                className="w-full bg-base border border-strong rounded p-2 text-primary text-sm focus:border-focus outline-none font-mono disabled:opacity-50"
                                placeholder="NULL"
                            />
                        </div>
                    </div>

                    {canComment && (
                        <div>
                            <label
                                htmlFor={commentInputId}
                                className="block text-xs uppercase font-bold text-muted mb-1"
                            >
                                {t('modifyColumn.comment')}
                            </label>
                            <textarea
                                autoCorrect="off"
                                autoCapitalize="off"
                                autoComplete="off"
                                spellCheck={false}
                                id={commentInputId}
                                rows={3}
                                value={form.comment ?? ''}
                                onChange={(e) => setForm({...form, comment: e.target.value})}
                                disabled={!canAlterColumn && isEdit}
                                className="w-full bg-base border border-strong rounded p-2 text-primary text-sm resize-y focus:border-focus focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:opacity-50"
                                placeholder={t('modifyColumn.commentPlaceholder')}
                            />
                        </div>
                    )}

                    <div className="flex gap-6 mt-2">
                        <div className="flex items-center gap-2">
                            <input
                                type="checkbox"
                                id="isNullable"
                                checked={form.isAutoInc ? true : !form.isNullable}
                                onChange={(e) => setForm({...form, isNullable: !e.target.checked})}
                                disabled={(!canAlterColumn && isEdit) || form.isAutoInc}
                                className="accent-accent-primary disabled:opacity-50"
                            />
                            <label
                                htmlFor="isNullable"
                                className={`text-sm select-none cursor-pointer ${form.isAutoInc ? 'text-muted' : 'text-secondary'}`}
                            >
                                {t('modifyColumn.notNull')}
                            </label>
                        </div>

                        <div className="flex items-center gap-2">
                            <input
                                type="checkbox"
                                id="isPk"
                                checked={form.isPk}
                                onChange={(e) => setForm({...form, isPk: e.target.checked})}
                                disabled={isEdit || !canAlterPk}
                                className="accent-accent-primary disabled:opacity-50"
                            />
                            <label
                                htmlFor="isPk"
                                className={`text-sm select-none cursor-pointer ${isEdit || !canAlterPk ? 'text-muted' : 'text-secondary'}`}
                                title={!canAlterPk ? t('modifyColumn.pkNotSupported') : undefined}
                            >
                                {t('modifyColumn.primaryKey')}
                            </label>
                        </div>

                        <div className="flex items-center gap-2">
                            <input
                                type="checkbox"
                                id="isAutoInc"
                                checked={form.isAutoInc}
                                onChange={(e) => setForm({...form, isAutoInc: e.target.checked})}
                                disabled={
                                    (isEdit &&
                                        !(
                                            canAlterColumn &&
                                            !!driverCapabilities?.auto_increment_keyword
                                        )) ||
                                    !availableTypes.find((t) => t.name === form.type)
                                        ?.supports_auto_increment
                                }
                                className="accent-accent-primary disabled:opacity-50"
                            />
                            <label
                                htmlFor="isAutoInc"
                                className={`text-sm select-none cursor-pointer ${(isEdit && !(canAlterColumn && !!driverCapabilities?.auto_increment_keyword)) || !availableTypes.find((t) => t.name === form.type)?.supports_auto_increment ? 'text-muted' : 'text-secondary'}`}
                            >
                                {t('modifyColumn.autoInc')}
                            </label>
                        </div>
                    </div>

                    {/* Preview */}
                    <div className="mt-2">
                        <div className="text-[10px] text-muted mb-1 uppercase tracking-wider">
                            {t('modifyColumn.sqlPreview')}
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
                        {t('modifyColumn.cancel')}
                    </button>
                    <button
                        onClick={handleSubmit}
                        disabled={
                            loading ||
                            !form.name.trim() ||
                            (!canAlterColumn && isEdit && form.name === column?.name)
                        }
                        className="bg-accent-primary hover:bg-accent-primary/90 disabled:opacity-50 disabled:cursor-not-allowed text-inverse px-6 py-2 rounded-lg font-medium text-sm flex items-center gap-2 shadow-lg shadow-accent-primary/20 transition-all"
                    >
                        {loading && <Loader2 size={16} className="animate-spin" />}
                        <Save size={16} /> {isEdit ? t('modifyColumn.save') : t('modifyColumn.add')}
                    </button>
                </div>
            </div>
        </Modal>
    );
};
