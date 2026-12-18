import {useCallback, useContext, useEffect, useId, useMemo, useRef, useState} from 'react';
import {useTranslation} from 'react-i18next';
import {AlertTriangle, ArrowRight, GitFork, Loader2, Pencil, Plus, Trash2, X} from 'lucide-react';
import {Modal} from '@/components/ui/Modal';
import {Select} from '@/components/ui/Select';
import {PlatformCapabilitiesContext} from '@/contexts/PlatformCapabilitiesContext';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import type {TableSchema} from '@/types/editor';
import type {
    LocalRelationship,
    LocalRelationshipInput,
    LocalRelationshipStaleReason,
} from '@/types/localRelationships';
import {toErrorMessage} from '@/utils/errors';
import {
    filterLocalRelationshipsForDiagram,
    getLocalRelationshipStatus,
    validateLocalRelationshipInput,
    type LocalRelationshipValidationError,
} from '@/utils/localRelationships';

export interface LocalRelationshipsModalProps {
    isOpen: boolean;
    onClose: () => void;
    connectionId: string;
    database?: string;
    snapshotDatabase?: string;
    schema?: string;
    snapshotSchema?: string;
    initialSourceTable?: string;
    tables?: readonly TableSchema[];
    relationships?: readonly LocalRelationship[];
    onRelationshipsChange?: (relationships: LocalRelationship[]) => void;
}

const focusRing =
    'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus';

const inputClass =
    'w-full px-3 py-2 bg-base border border-strong rounded-lg text-primary text-sm focus:border-focus focus:outline-none disabled:opacity-60';

export const LocalRelationshipsModal = (props: LocalRelationshipsModalProps) => {
    if (!props.isOpen) return null;
    const boundaryKey = `${props.connectionId}:${props.database ?? ''}:${props.schema ?? ''}:${props.initialSourceTable ?? ''}`;
    return <LocalRelationshipsModalContent key={boundaryKey} {...props} />;
};

const LocalRelationshipsModalContent = ({
    isOpen,
    onClose,
    connectionId,
    database,
    snapshotDatabase,
    schema,
    snapshotSchema,
    initialSourceTable,
    tables: externalTables,
    relationships: externalRelationships,
    onRelationshipsChange,
}: LocalRelationshipsModalProps) => {
    const {t} = useTranslation();
    const client = useTabularisClient();
    const platform = useContext(PlatformCapabilitiesContext);
    const titleId = useId();
    const nameInputId = useId();

    const [loadedTables, setLoadedTables] = useState<TableSchema[]>([]);
    const [loadedRelationships, setLoadedRelationships] = useState<LocalRelationship[]>([]);
    const [crossSchemaColumns, setCrossSchemaColumns] = useState<Record<string, string[]>>({});
    const [loading, setLoading] = useState(() => externalRelationships === undefined);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const relationshipsGenerationRef = useRef(0);

    const [editingId, setEditingId] = useState<string | null>(null);
    const [editingDatabase, setEditingDatabase] = useState<string | undefined>(undefined);
    const [editingSourceSchema, setEditingSourceSchema] = useState<string | undefined>(undefined);
    const [editingTargetSchema, setEditingTargetSchema] = useState<string | undefined>(undefined);
    const [sourceTable, setSourceTable] = useState<string>(() => initialSourceTable ?? '');
    const [sourceColumn, setSourceColumn] = useState<string>('');
    const [targetTable, setTargetTable] = useState<string>('');
    const [targetColumn, setTargetColumn] = useState<string>('');
    const [name, setName] = useState<string>('');

    const tables = externalTables ?? loadedTables;
    const relationships = externalRelationships ?? loadedRelationships;

    const scopedRelationships = useMemo(
        () => filterLocalRelationshipsForDiagram(relationships, {database, schema}),
        [relationships, database, schema],
    );

    const tableNames = useMemo(
        () => [...tables].map((table) => table.name).sort((a, b) => a.localeCompare(b)),
        [tables],
    );

    const crossSchemaDatabase =
        (editingId ? editingDatabase : undefined) ?? snapshotDatabase ?? database;

    const makeCrossSchemaColumnKey = (
        effectiveDatabase: string | undefined,
        endpointSchema: string,
        tableName: string,
    ): string => `${effectiveDatabase ?? ''}\0${endpointSchema}\0${tableName}`;

    const columnsForEndpoint = useCallback(
        (tableName: string, endpointSchema?: string): string[] => {
            if (!tableName) return [];
            if (endpointSchema && endpointSchema !== schema) {
                const key = makeCrossSchemaColumnKey(
                    crossSchemaDatabase,
                    endpointSchema,
                    tableName,
                );
                return crossSchemaColumns[key] ?? [];
            }
            const table = tables.find((entry) => entry.name === tableName);
            return table ? table.columns.map((col) => col.name) : [];
        },
        [tables, schema, crossSchemaColumns, crossSchemaDatabase],
    );

    const sourceColumns = useMemo(
        () => columnsForEndpoint(sourceTable, editingId ? editingSourceSchema : schema),
        [columnsForEndpoint, sourceTable, editingId, editingSourceSchema, schema],
    );
    const targetColumns = useMemo(
        () => columnsForEndpoint(targetTable, editingId ? editingTargetSchema : schema),
        [columnsForEndpoint, targetTable, editingId, editingTargetSchema, schema],
    );

    const resetForm = useCallback((defaultSource?: string) => {
        setEditingId(null);
        setEditingDatabase(undefined);
        setEditingSourceSchema(undefined);
        setEditingTargetSchema(undefined);
        setSourceTable(defaultSource ?? '');
        setSourceColumn('');
        setTargetTable('');
        setTargetColumn('');
        setName('');
        setError(null);
    }, []);

    useEffect(() => {
        if (externalTables !== undefined) return;
        let cancelled = false;
        const effectiveSnapshotDatabase = snapshotDatabase ?? database;
        const effectiveSnapshotSchema = snapshotSchema ?? schema;
        client
            .call('get_schema_snapshot', {
                connectionId,
                ...(effectiveSnapshotSchema ? {schema: effectiveSnapshotSchema} : {}),
                ...(effectiveSnapshotDatabase ? {database: effectiveSnapshotDatabase} : {}),
            })
            .then((snapshot) => {
                if (!cancelled) {
                    setLoadedTables(snapshot);
                }
            })
            .catch((err: unknown) => {
                if (!cancelled) {
                    setError(toErrorMessage(err));
                }
            });
        return () => {
            cancelled = true;
        };
    }, [connectionId, schema, snapshotSchema, database, snapshotDatabase, client, externalTables]);

    useEffect(() => {
        if (!editingId) return;
        const targets: Array<{endpointSchema: string; tableName: string; key: string}> = [];
        const addIfNeeded = (endpointSchema: string | undefined, tableName: string) => {
            if (!endpointSchema || endpointSchema === schema || !tableName) return;
            const key = makeCrossSchemaColumnKey(crossSchemaDatabase, endpointSchema, tableName);
            if (Object.prototype.hasOwnProperty.call(crossSchemaColumns, key)) return;
            if (!targets.some((entry) => entry.key === key)) {
                targets.push({endpointSchema, tableName, key});
            }
        };
        addIfNeeded(editingSourceSchema, sourceTable);
        addIfNeeded(editingTargetSchema, targetTable);
        if (targets.length === 0) return;

        let cancelled = false;
        void Promise.all(
            targets.map(async ({endpointSchema, tableName, key}) => {
                try {
                    const cols = await client.call('get_columns', {
                        connectionId,
                        tableName,
                        schema: endpointSchema,
                        ...(crossSchemaDatabase ? {database: crossSchemaDatabase} : {}),
                    });
                    return [key, Array.isArray(cols) ? cols.map((col) => col.name) : []] as const;
                } catch {
                    return [key, [] as string[]] as const;
                }
            }),
        ).then((entries) => {
            if (cancelled) return;
            setCrossSchemaColumns((prev) => {
                const next = {...prev};
                for (const [key, cols] of entries) {
                    next[key] = cols;
                }
                return next;
            });
        });

        return () => {
            cancelled = true;
        };
    }, [
        editingId,
        crossSchemaDatabase,
        editingSourceSchema,
        editingTargetSchema,
        sourceTable,
        targetTable,
        schema,
        connectionId,
        client,
        crossSchemaColumns,
    ]);

    useEffect(() => {
        if (externalRelationships !== undefined) return;
        let cancelled = false;
        const requestGen = ++relationshipsGenerationRef.current;
        client
            .call('get_local_relationships', {connectionId})
            .then((state) => {
                if (!cancelled && relationshipsGenerationRef.current === requestGen) {
                    setLoadedRelationships(state.relationships);
                }
            })
            .catch((err: unknown) => {
                if (!cancelled && relationshipsGenerationRef.current === requestGen) {
                    setError(toErrorMessage(err));
                }
            })
            .finally(() => {
                if (!cancelled && relationshipsGenerationRef.current === requestGen) {
                    setLoading(false);
                }
            });
        return () => {
            cancelled = true;
        };
    }, [connectionId, client, externalRelationships]);

    const applyUpdatedState = useCallback(
        (next: LocalRelationship[]) => {
            relationshipsGenerationRef.current += 1;
            setLoadedRelationships(next);
            setLoading(false);
            onRelationshipsChange?.(next);
            if (typeof platform?.publishRouteEvent === 'function') {
                void platform.publishRouteEvent('tabularis:local-relationships-changed', {
                    connectionId,
                });
            } else {
                window.dispatchEvent(
                    new CustomEvent('tabularis:local-relationships-changed', {
                        detail: {connectionId},
                    }),
                );
            }
        },
        [connectionId, onRelationshipsChange, platform],
    );

    const validationMessage = useCallback(
        (code: LocalRelationshipValidationError): string => {
            switch (code) {
                case 'missing_source_table':
                    return t('localRelationships.errors.missingSourceTable');
                case 'missing_source_column':
                    return t('localRelationships.errors.missingSourceColumn');
                case 'missing_target_table':
                    return t('localRelationships.errors.missingTargetTable');
                case 'missing_target_column':
                    return t('localRelationships.errors.missingTargetColumn');
                case 'identical_endpoints':
                    return t('localRelationships.errors.identicalEndpoints');
                case 'duplicate_relationship':
                    return t('localRelationships.errors.duplicate');
                case 'stale_source_table':
                    return t('localRelationships.errors.staleSourceTable');
                case 'stale_source_column':
                    return t('localRelationships.errors.staleSourceColumn');
                case 'stale_target_table':
                    return t('localRelationships.errors.staleTargetTable');
                case 'stale_target_column':
                    return t('localRelationships.errors.staleTargetColumn');
            }
        },
        [t],
    );

    const staleReasonMessage = useCallback(
        (reason: LocalRelationshipStaleReason | undefined): string => {
            switch (reason) {
                case 'missing_source_table':
                    return t('localRelationships.stale.sourceTable');
                case 'missing_source_column':
                    return t('localRelationships.stale.sourceColumn');
                case 'missing_target_table':
                    return t('localRelationships.stale.targetTable');
                case 'missing_target_column':
                    return t('localRelationships.stale.targetColumn');
                default:
                    return t('localRelationships.stale.generic');
            }
        },
        [t],
    );

    const handleSubmit = async () => {
        const resolvedDatabase = editingId ? editingDatabase : database;
        const resolvedSourceSchema = editingId ? editingSourceSchema : schema;
        const resolvedTargetSchema = editingId ? editingTargetSchema : schema;
        const input: LocalRelationshipInput = {
            ...(resolvedDatabase ? {database: resolvedDatabase} : {}),
            ...(resolvedSourceSchema ? {sourceSchema: resolvedSourceSchema} : {}),
            sourceTable,
            sourceColumn,
            ...(resolvedTargetSchema ? {targetSchema: resolvedTargetSchema} : {}),
            targetTable,
            targetColumn,
            ...(name.trim() ? {name: name.trim()} : {}),
        };

        const validationError = validateLocalRelationshipInput(input, relationships, {
            ignoreId: editingId ?? undefined,
            tables,
            activeSchema: schema,
        });
        if (validationError) {
            setError(validationMessage(validationError));
            return;
        }

        setSaving(true);
        setError(null);
        try {
            const state = editingId
                ? await client.call('update_local_relationship', {
                      connectionId,
                      id: editingId,
                      relationship: input,
                  })
                : await client.call('create_local_relationship', {
                      connectionId,
                      relationship: input,
                  });
            applyUpdatedState(state.relationships);
            resetForm(initialSourceTable);
        } catch (err: unknown) {
            setError(toErrorMessage(err));
        } finally {
            setSaving(false);
        }
    };

    const handleEdit = (rel: LocalRelationship) => {
        setEditingId(rel.id);
        setEditingDatabase(rel.database);
        setEditingSourceSchema(rel.sourceSchema);
        setEditingTargetSchema(rel.targetSchema);
        setSourceTable(rel.sourceTable);
        setSourceColumn(rel.sourceColumn);
        setTargetTable(rel.targetTable);
        setTargetColumn(rel.targetColumn);
        setName(rel.name ?? '');
        setError(null);
    };

    const handleDelete = async (id: string) => {
        setSaving(true);
        setError(null);
        try {
            const state = await client.call('delete_local_relationship', {connectionId, id});
            applyUpdatedState(state.relationships);
            if (editingId === id) {
                resetForm(initialSourceTable);
            }
        } catch (err: unknown) {
            setError(toErrorMessage(err));
        } finally {
            setSaving(false);
        }
    };

    return (
        <Modal isOpen={isOpen} onClose={onClose} closeOnBackdrop>
            <div
                role="dialog"
                aria-modal="true"
                aria-labelledby={titleId}
                className="bg-elevated border border-strong rounded-xl shadow-2xl w-[680px] max-w-[95vw] max-h-[90vh] overflow-hidden flex flex-col"
            >
                {/* Header */}
                <div className="flex items-center justify-between p-4 border-b border-default bg-base">
                    <div className="flex items-center gap-3">
                        <div className="p-2 bg-accent-secondary/15 rounded-lg">
                            <GitFork size={20} className="text-accent-secondary" />
                        </div>
                        <div>
                            <h2 id={titleId} className="text-lg font-semibold text-primary">
                                {t('localRelationships.title')}
                            </h2>
                            <p className="text-xs text-secondary">
                                {t('localRelationships.subtitle')}
                            </p>
                        </div>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        aria-label={t('common.close')}
                        className={`text-secondary hover:text-primary transition-colors rounded p-1 ${focusRing}`}
                    >
                        <X size={20} />
                    </button>
                </div>

                {/* Content */}
                <div className="p-6 space-y-5 overflow-y-auto">
                    <div className="bg-surface-secondary/50 px-3.5 py-2.5 rounded-lg border border-default text-xs text-secondary">
                        {t('localRelationships.metadataOnlyNotice')}
                    </div>

                    {error && (
                        <div
                            role="alert"
                            className="flex items-start gap-2.5 p-3 rounded-lg bg-accent-error/10 border border-accent-error/30 text-sm text-accent-error"
                        >
                            <AlertTriangle size={16} className="shrink-0 mt-0.5" />
                            <span>{error}</span>
                        </div>
                    )}

                    {/* Form */}
                    <div className="p-4 bg-base border border-default rounded-lg space-y-4">
                        <div className="flex items-center justify-between">
                            <h3 className="text-xs uppercase font-bold text-muted tracking-wider">
                                {editingId
                                    ? t('localRelationships.editHeading')
                                    : t('localRelationships.createHeading')}
                            </h3>
                            {editingId && (
                                <button
                                    type="button"
                                    onClick={() => resetForm(initialSourceTable)}
                                    className={`text-xs text-secondary hover:text-primary rounded px-2 py-0.5 ${focusRing}`}
                                >
                                    {t('localRelationships.cancelEdit')}
                                </button>
                            )}
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                            <div>
                                <span className="text-xs uppercase font-bold text-muted mb-1 block">
                                    {t('localRelationships.sourceTable')}
                                </span>
                                <Select
                                    ariaLabel={t('localRelationships.sourceTable')}
                                    placeholder={t('localRelationships.selectTable')}
                                    options={tableNames}
                                    value={sourceTable || null}
                                    variant="form"
                                    mono
                                    searchable
                                    disabled={saving || tableNames.length === 0}
                                    onChange={(val) => {
                                        if (val !== sourceTable) {
                                            setSourceTable(val);
                                            setSourceColumn('');
                                            if (editingId) {
                                                setEditingSourceSchema(schema);
                                            }
                                        }
                                        setError(null);
                                    }}
                                />
                            </div>
                            <div>
                                <span className="text-xs uppercase font-bold text-muted mb-1 block">
                                    {t('localRelationships.sourceColumn')}
                                </span>
                                <Select
                                    ariaLabel={t('localRelationships.sourceColumn')}
                                    placeholder={t('localRelationships.selectColumn')}
                                    options={sourceColumns}
                                    value={sourceColumn || null}
                                    variant="form"
                                    mono
                                    searchable
                                    disabled={saving || !sourceTable || sourceColumns.length === 0}
                                    onChange={(val) => {
                                        setSourceColumn(val);
                                        setError(null);
                                    }}
                                />
                            </div>

                            <div>
                                <span className="text-xs uppercase font-bold text-muted mb-1 block">
                                    {t('localRelationships.targetTable')}
                                </span>
                                <Select
                                    ariaLabel={t('localRelationships.targetTable')}
                                    placeholder={t('localRelationships.selectTable')}
                                    options={tableNames}
                                    value={targetTable || null}
                                    variant="form"
                                    mono
                                    searchable
                                    disabled={saving || tableNames.length === 0}
                                    onChange={(val) => {
                                        if (val !== targetTable) {
                                            setTargetTable(val);
                                            setTargetColumn('');
                                            if (editingId) {
                                                setEditingTargetSchema(schema);
                                            }
                                        }
                                        setError(null);
                                    }}
                                />
                            </div>
                            <div>
                                <span className="text-xs uppercase font-bold text-muted mb-1 block">
                                    {t('localRelationships.targetColumn')}
                                </span>
                                <Select
                                    ariaLabel={t('localRelationships.targetColumn')}
                                    placeholder={t('localRelationships.selectColumn')}
                                    options={targetColumns}
                                    value={targetColumn || null}
                                    variant="form"
                                    mono
                                    searchable
                                    disabled={saving || !targetTable || targetColumns.length === 0}
                                    onChange={(val) => {
                                        setTargetColumn(val);
                                        setError(null);
                                    }}
                                />
                            </div>
                        </div>

                        <div className="flex flex-col sm:flex-row sm:items-end gap-3">
                            <div className="flex-1">
                                <label
                                    htmlFor={nameInputId}
                                    className="text-xs uppercase font-bold text-muted mb-1 block"
                                >
                                    {t('localRelationships.labelOptional')}
                                </label>
                                <input
                                    id={nameInputId}
                                    type="text"
                                    value={name}
                                    onChange={(e) => setName(e.target.value)}
                                    placeholder={t('localRelationships.labelPlaceholder')}
                                    disabled={saving}
                                    className={inputClass}
                                />
                            </div>
                            <button
                                type="button"
                                onClick={handleSubmit}
                                disabled={
                                    saving ||
                                    !sourceTable ||
                                    !sourceColumn ||
                                    !targetTable ||
                                    !targetColumn
                                }
                                className={`px-4 py-2 bg-accent-primary hover:bg-accent-primary/90 disabled:opacity-50 text-inverse rounded-lg text-sm font-medium transition-colors flex items-center justify-center gap-2 shrink-0 ${focusRing}`}
                            >
                                {saving ? (
                                    <Loader2 size={16} className="animate-spin" />
                                ) : (
                                    <Plus size={16} />
                                )}
                                <span>
                                    {editingId
                                        ? t('localRelationships.saveChanges')
                                        : t('localRelationships.add')}
                                </span>
                            </button>
                        </div>
                    </div>

                    {/* Existing Relationships List */}
                    <div className="space-y-2">
                        <h3 className="text-xs uppercase font-bold text-muted tracking-wider">
                            {t('localRelationships.existingHeading', {
                                count: scopedRelationships.length,
                            })}
                        </h3>

                        {loading ? (
                            <div className="text-center py-6 text-muted text-sm">
                                <Loader2 size={20} className="animate-spin mx-auto mb-2" />
                                {t('common.loading')}
                            </div>
                        ) : scopedRelationships.length === 0 ? (
                            <div className="text-center py-6 text-muted text-sm bg-base border border-default rounded-lg">
                                {t('localRelationships.empty')}
                            </div>
                        ) : (
                            <ul className="space-y-2">
                                {scopedRelationships.map((rel) => {
                                    const status = getLocalRelationshipStatus(rel, tables, schema);
                                    const sourcePrefix =
                                        rel.sourceSchema && rel.sourceSchema !== schema
                                            ? `${rel.sourceSchema}.`
                                            : '';
                                    const targetPrefix =
                                        rel.targetSchema && rel.targetSchema !== schema
                                            ? `${rel.targetSchema}.`
                                            : '';
                                    return (
                                        <li
                                            key={rel.id}
                                            className="flex items-center justify-between gap-3 p-3 bg-base border border-default rounded-lg"
                                        >
                                            <div className="min-w-0 flex-1">
                                                <div className="flex items-center gap-2 flex-wrap font-mono text-xs text-primary">
                                                    <span>
                                                        {sourcePrefix}
                                                        {rel.sourceTable}.{rel.sourceColumn}
                                                    </span>
                                                    <ArrowRight
                                                        size={14}
                                                        className="text-accent-secondary shrink-0"
                                                    />
                                                    <span>
                                                        {targetPrefix}
                                                        {rel.targetTable}.{rel.targetColumn}
                                                    </span>
                                                    {rel.name && (
                                                        <span className="text-[11px] font-sans px-1.5 py-0.5 rounded bg-surface-secondary text-secondary">
                                                            {rel.name}
                                                        </span>
                                                    )}
                                                </div>
                                                {status.isStale && (
                                                    <div className="flex items-center gap-1.5 mt-1 text-xs text-accent-warning">
                                                        <AlertTriangle
                                                            size={12}
                                                            className="shrink-0"
                                                        />
                                                        <span>
                                                            {staleReasonMessage(status.reason)}
                                                        </span>
                                                    </div>
                                                )}
                                            </div>
                                            <div className="flex items-center gap-1 shrink-0">
                                                <button
                                                    type="button"
                                                    onClick={() => handleEdit(rel)}
                                                    disabled={saving}
                                                    aria-label={t('localRelationships.edit')}
                                                    title={t('localRelationships.edit')}
                                                    className={`p-1.5 text-secondary hover:text-primary hover:bg-surface-secondary rounded transition-colors disabled:opacity-50 ${focusRing}`}
                                                >
                                                    <Pencil size={14} />
                                                </button>
                                                <button
                                                    type="button"
                                                    onClick={() => handleDelete(rel.id)}
                                                    disabled={saving}
                                                    aria-label={t('localRelationships.delete')}
                                                    title={t('localRelationships.delete')}
                                                    className={`p-1.5 text-secondary hover:text-accent-error hover:bg-accent-error/10 rounded transition-colors disabled:opacity-50 ${focusRing}`}
                                                >
                                                    <Trash2 size={14} />
                                                </button>
                                            </div>
                                        </li>
                                    );
                                })}
                            </ul>
                        )}
                    </div>
                </div>

                {/* Footer */}
                <div className="p-4 border-t border-default bg-base/50 flex justify-end">
                    <button
                        type="button"
                        onClick={onClose}
                        className={`px-4 py-2 text-secondary hover:text-primary transition-colors text-sm rounded-lg ${focusRing}`}
                    >
                        {t('common.close')}
                    </button>
                </div>
            </div>
        </Modal>
    );
};
