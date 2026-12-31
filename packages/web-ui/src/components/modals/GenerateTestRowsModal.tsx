import {useCallback, useEffect, useId, useMemo, useRef, useState} from 'react';
import {useTranslation} from 'react-i18next';
import {AlertTriangle, Database, Loader2, RefreshCw, Sparkles, X} from 'lucide-react';
import {Modal} from '@/components/ui/Modal';
import {Select} from '@/components/ui/Select';
import {useAlert} from '@/hooks/useAlert';
import {useDatabase} from '@/hooks/useDatabase';
import {useProductionGuard} from '@/hooks/useProductionGuard';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {createRequestId} from '@/api/errors';
import {isReadonly, supportsTransactionalBatch} from '@/utils/driverCapabilities';
import {getReferencedSchema} from '@/utils/foreignKeys';
import {
    buildBatchInsertStatements,
    buildForeignKeyGroupSampleQuery,
    findUniqueKeys,
    generateTestRows,
    groupForeignKeys,
    keepRowidInserted,
    markSqliteRowidColumn,
    RepeatedUniqueKeyError,
    splitEnumDraft,
    suggestColumnGenerator,
    type ColumnGeneratorConfig,
    type GeneratorKind,
    type RowidColumn,
    type UniqueKey,
} from '@/utils/testRowGenerator';

interface GenerateTestRowsModalProps {
    isOpen: boolean;
    onClose: () => void;
    connectionId: string;
    tableName: string;
    schema?: string;
    database?: string;
    onSuccess?: () => void;
}

const PREVIEW_LIMIT = 5;
const BATCH_SIZE = 100;
const MAX_ROW_COUNT = 10_000;

const ALL_GENERATOR_KINDS: GeneratorKind[] = [
    'skip',
    'integer',
    'float',
    'text',
    'email',
    'name',
    'uuid',
    'date',
    'datetime',
    'time',
    'year',
    'boolean',
    'enum',
    'foreignKey',
];

const FOCUS_RING =
    'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus';

export const GenerateTestRowsModal = ({
    isOpen,
    onClose,
    connectionId,
    tableName,
    schema,
    database,
    onSuccess,
}: GenerateTestRowsModalProps) => {
    const {t} = useTranslation();
    const {showAlert} = useAlert();
    const client = useTabularisClient();
    const {activeDriver, activeCapabilities, activeSchema} = useDatabase();
    const guardProductionWrite = useProductionGuard();

    const titleId = useId();
    const rowCountId = useId();
    const seedId = useId();

    const [loadingSchema, setLoadingSchema] = useState(false);
    const [columnConfigs, setColumnConfigs] = useState<ColumnGeneratorConfig[]>([]);
    const [fkSampleErrors, setFkSampleErrors] = useState<
        Array<{columnName: string; refTable: string; message: string}>
    >([]);
    const [sampledFkColumns, setSampledFkColumns] = useState<Set<string>>(() => new Set());
    const [enumDrafts, setEnumDrafts] = useState<Record<string, string>>({});
    const [rowCount, setRowCount] = useState(25);
    const [seed, setSeed] = useState('');
    const [previewTick, setPreviewTick] = useState(0);
    const [inserting, setInserting] = useState(false);
    const [insertedRows, setInsertedRows] = useState(0);
    const [totalTargetRows, setTotalTargetRows] = useState(0);
    const [error, setError] = useState('');
    const [uniqueKeys, setUniqueKeys] = useState<UniqueKey[]>([]);
    /** The SQLite rowid column left to SQLite, if any. */
    const [rowidColumn, setRowidColumn] = useState<RowidColumn | null>(null);
    const [repeatedKeyError, setRepeatedKeyError] = useState<{
        message: string;
        settings: unknown;
    } | null>(null);

    const cancelledRef = useRef(false);
    const mountedRef = useRef(true);
    const activeQueryRequestIdRef = useRef<string | null>(null);
    const guardAbortRef = useRef<AbortController | null>(null);
    const sessionTokenRef = useRef(0);

    const driverRef = activeCapabilities ?? activeDriver ?? 'postgres';
    const readonly = isReadonly(activeCapabilities);
    const unsupportedTransaction = !supportsTransactionalBatch(activeCapabilities);
    const effectiveSchema = schema ?? activeSchema ?? undefined;

    const abortPendingOperations = useCallback(() => {
        sessionTokenRef.current += 1;
        guardAbortRef.current?.abort();
        guardAbortRef.current = null;
        if (activeQueryRequestIdRef.current) {
            cancelledRef.current = true;
            void client
                .call('cancel_transactional_batch', {
                    connectionId,
                    queryRequestId: activeQueryRequestIdRef.current,
                })
                .catch(() => {});
        }
    }, [client, connectionId]);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            abortPendingOperations();
        };
    }, [abortPendingOperations]);

    useEffect(() => {
        if (!isOpen) {
            abortPendingOperations();
        }
    }, [abortPendingOperations, isOpen]);

    const loadSchemaAndForeignKeys = useCallback(async () => {
        if (!isOpen || !connectionId || !tableName) return;
        const requestToken = sessionTokenRef.current;
        setLoadingSchema(true);
        setError('');
        setFkSampleErrors([]);
        setSampledFkColumns(new Set());
        setEnumDrafts({});
        try {
            const scopeParams = {
                connectionId,
                tableName,
                ...(effectiveSchema ? {schema: effectiveSchema} : {}),
                ...(database ? {database} : {}),
            };
            const [cols, fks, indexes] = await Promise.all([
                client.call('get_columns', scopeParams),
                client.call('get_foreign_keys', scopeParams),
                // Without indexes, only the primary key is kept free of repeated values.
                client.call('get_indexes', scopeParams).catch(() => null),
            ]);

            const fkValuesByColumn: Record<string, unknown[]> = {};
            const fkTuplesByGroup: Record<string, Record<string, unknown>[]> = {};
            const sampleErrors: Array<{columnName: string; refTable: string; message: string}> = [];
            const okColumns = new Set<string>();
            const fkGroups = groupForeignKeys(fks);

            await Promise.all(
                fkGroups.map(async (group) => {
                    try {
                        const firstFk = group.columns[0];
                        const refSchema = getReferencedSchema(firstFk, effectiveSchema);
                        const query = buildForeignKeyGroupSampleQuery(
                            group.columns,
                            driverRef,
                            effectiveSchema,
                            refSchema,
                            100,
                        );
                        const res = await client.call('execute_query', {
                            connectionId,
                            query,
                            ...(refSchema ? {schema: refSchema} : {}),
                            ...(database ? {database} : {}),
                        });
                        const tuples: Record<string, unknown>[] = [];
                        for (const row of res.rows) {
                            const tuple: Record<string, unknown> = {};
                            let complete = true;
                            for (let idx = 0; idx < group.columns.length; idx += 1) {
                                const val = row[idx];
                                if (val === null || val === undefined) {
                                    complete = false;
                                    break;
                                }
                                tuple[group.columns[idx].column_name] = val;
                            }
                            if (complete) tuples.push(tuple);
                        }
                        if (group.columns.length > 1) {
                            fkTuplesByGroup[group.groupKey] = tuples;
                        }
                        for (const fkCol of group.columns) {
                            fkValuesByColumn[fkCol.column_name] = tuples.map(
                                (tuple) => tuple[fkCol.column_name],
                            );
                            okColumns.add(fkCol.column_name);
                        }
                    } catch (err) {
                        const message = err instanceof Error ? err.message : String(err);
                        for (const fkCol of group.columns) {
                            sampleErrors.push({
                                columnName: fkCol.column_name,
                                refTable: group.refTable,
                                message,
                            });
                        }
                    }
                }),
            );

            if (!mountedRef.current || sessionTokenRef.current !== requestToken) return;
            setFkSampleErrors(sampleErrors);
            setSampledFkColumns(okColumns);
            const tableColumns = markSqliteRowidColumn(cols, indexes, fks, driverRef);
            // The marked rowid is the one column the call replaced.
            const marked = tableColumns.find((col, i) => col !== cols[i]);
            const rowid = marked ? {name: marked.name, nullable: marked.is_nullable} : null;
            setRowidColumn(rowid);
            setUniqueKeys(findUniqueKeys(tableColumns, indexes ?? []));
            setColumnConfigs(
                keepRowidInserted(
                    tableColumns.map((col) =>
                        suggestColumnGenerator(col, fks, fkValuesByColumn, fkTuplesByGroup),
                    ),
                    rowid,
                ),
            );
        } catch (err) {
            if (mountedRef.current && sessionTokenRef.current === requestToken) {
                setError(err instanceof Error ? err.message : String(err));
            }
        } finally {
            if (mountedRef.current && sessionTokenRef.current === requestToken) {
                setLoadingSchema(false);
            }
        }
    }, [client, connectionId, database, driverRef, effectiveSchema, isOpen, tableName]);

    useEffect(() => {
        if (isOpen) {
            void loadSchemaAndForeignKeys();
        }
    }, [isOpen, loadSchemaAndForeignKeys]);

    const updateConfig = useCallback(
        (columnName: string, patch: Partial<ColumnGeneratorConfig>) => {
            // Once the user edits the rowid's own generator, it stays as set.
            const rowidEdited = columnName === rowidColumn?.name;
            if (rowidEdited) setRowidColumn(null);
            setColumnConfigs((prev) =>
                keepRowidInserted(
                    prev.map((cfg) => (cfg.columnName === columnName ? {...cfg, ...patch} : cfg)),
                    rowidEdited ? null : rowidColumn,
                ),
            );
        },
        [rowidColumn],
    );

    const generatorLabels = useMemo<Record<string, string>>(
        () => ({
            skip: t('testRows.kindSkip'),
            integer: t('testRows.kindInteger'),
            float: t('testRows.kindFloat'),
            text: t('testRows.kindText'),
            email: t('testRows.kindEmail'),
            name: t('testRows.kindName'),
            uuid: t('testRows.kindUuid'),
            date: t('testRows.kindDate'),
            datetime: t('testRows.kindDatetime'),
            time: t('testRows.kindTime'),
            year: t('testRows.kindYear'),
            boolean: t('testRows.kindBoolean'),
            enum: t('testRows.kindEnum'),
            foreignKey: t('testRows.kindForeignKey'),
        }),
        [t],
    );

    const emptyParentColumns = useMemo(
        () =>
            columnConfigs.filter(
                (cfg) =>
                    cfg.kind === 'foreignKey' &&
                    cfg.foreignKey &&
                    sampledFkColumns.has(cfg.columnName) &&
                    cfg.foreignKey.values.length === 0,
            ),
        [columnConfigs, sampledFkColumns],
    );

    const blockingFk = useMemo(
        () =>
            columnConfigs.some(
                (cfg) =>
                    cfg.kind === 'foreignKey' &&
                    !cfg.nullable &&
                    (cfg.foreignKey?.values.length ?? 0) === 0,
            ),
        [columnConfigs],
    );

    const resolvedColumnConfigs = useMemo(
        () =>
            columnConfigs.map((cfg) => {
                const draft = Object.hasOwn(enumDrafts, cfg.columnName)
                    ? enumDrafts[cfg.columnName]
                    : undefined;
                if (draft === undefined) return cfg;
                return {
                    ...cfg,
                    enumValues: splitEnumDraft(draft),
                };
            }),
        [columnConfigs, enumDrafts],
    );

    const repeatedKeyMessage = useCallback(
        (err: RepeatedUniqueKeyError) =>
            t('testRows.repeatedUniqueKey', {columns: err.columns.join(', ')}),
        [t],
    );

    const {previewRows, previewError} = useMemo(() => {
        if (resolvedColumnConfigs.length === 0) return {previewRows: [], previewError: ''};
        const previewSeed = seed.trim() !== '' ? seed.trim() : `preview_${previewTick}`;
        try {
            const rows = generateTestRows({
                columns: resolvedColumnConfigs,
                rowCount: Math.min(PREVIEW_LIMIT, Math.max(1, rowCount)),
                seed: previewSeed,
                uniqueKeys,
            });
            return {previewRows: rows, previewError: ''};
        } catch (err) {
            if (!(err instanceof RepeatedUniqueKeyError)) throw err;
            return {previewRows: [], previewError: repeatedKeyMessage(err)};
        }
    }, [previewTick, repeatedKeyMessage, resolvedColumnConfigs, rowCount, seed, uniqueKeys]);

    // A new object whenever a setting that shapes the generated rows changes.
    const generationSettings = useMemo(
        () => ({resolvedColumnConfigs, rowCount, seed, uniqueKeys}),
        [resolvedColumnConfigs, rowCount, seed, uniqueKeys],
    );
    const insertRepeatedKeyError =
        repeatedKeyError?.settings === generationSettings ? repeatedKeyError.message : '';

    const previewColumns = useMemo(
        () => resolvedColumnConfigs.filter((c) => c.kind !== 'skip' && !c.isGenerated),
        [resolvedColumnConfigs],
    );

    const handleCancelInsert = useCallback(() => {
        cancelledRef.current = true;
        const queryRequestId = activeQueryRequestIdRef.current;
        if (!queryRequestId) return;
        void client
            .call('cancel_transactional_batch', {connectionId, queryRequestId})
            .catch(() => {});
    }, [client, connectionId]);

    const handleInsert = async () => {
        if (
            readonly ||
            unsupportedTransaction ||
            inserting ||
            blockingFk ||
            guardAbortRef.current
        ) {
            return;
        }
        const invalidIntColumn = resolvedColumnConfigs.find((cfg) => {
            if (cfg.kind !== 'integer' || cfg.isGenerated) return false;
            if (!Number.isFinite(cfg.intMin) || !Number.isFinite(cfg.intMax)) return true;
            const lo = Math.ceil(Math.min(cfg.intMin, cfg.intMax));
            const hi = Math.floor(Math.max(cfg.intMin, cfg.intMax));
            return lo > hi;
        });
        if (invalidIntColumn) {
            setError(t('testRows.invalidIntegerRange', {column: invalidIntColumn.columnName}));
            return;
        }
        // A new attempt: an older error must not hide this attempt's result.
        setError('');
        setRepeatedKeyError(null);
        const clampedCount = Math.max(1, Math.min(MAX_ROW_COUNT, Math.trunc(rowCount || 1)));
        let rows: Record<string, unknown>[];
        try {
            rows = generateTestRows({
                columns: resolvedColumnConfigs,
                rowCount: clampedCount,
                seed: seed.trim() !== '' ? seed.trim() : undefined,
                uniqueKeys,
            });
        } catch (err) {
            if (!(err instanceof RepeatedUniqueKeyError)) throw err;
            setRepeatedKeyError({message: repeatedKeyMessage(err), settings: generationSettings});
            return;
        }
        const statements = buildBatchInsertStatements({
            tableName,
            schema: effectiveSchema,
            columns: resolvedColumnConfigs,
            rows,
            driver: driverRef,
            batchSize: BATCH_SIZE,
        });

        if (statements.length === 0) {
            setError(t('testRows.noInsertableColumns'));
            return;
        }

        const guardController = new AbortController();
        guardAbortRef.current = guardController;
        const guardToken = sessionTokenRef.current;
        const allowed = await guardProductionWrite(
            connectionId,
            statements[0],
            guardController.signal,
        );
        if (guardAbortRef.current === guardController) {
            guardAbortRef.current = null;
        }
        if (
            !allowed ||
            guardController.signal.aborted ||
            !mountedRef.current ||
            sessionTokenRef.current !== guardToken
        ) {
            return;
        }

        cancelledRef.current = false;
        setInserting(true);
        setInsertedRows(0);
        setTotalTargetRows(rows.length);
        setError('');

        const queryRequestId = createRequestId();
        const batchId = createRequestId();
        activeQueryRequestIdRef.current = queryRequestId;
        let unsubscribe: (() => void) | undefined;
        try {
            if (typeof client.subscribe === 'function') {
                unsubscribe = await client.subscribe('transactional-batch-progress', (payload) => {
                    if (payload.batchId !== batchId || !mountedRef.current) return;
                    setInsertedRows(Math.min(rows.length, payload.completedBatches * BATCH_SIZE));
                });
            }

            if (
                cancelledRef.current ||
                !mountedRef.current ||
                sessionTokenRef.current !== guardToken
            ) {
                if (
                    mountedRef.current &&
                    sessionTokenRef.current === guardToken &&
                    cancelledRef.current
                ) {
                    setError(t('testRows.cancelledRolledBack'));
                }
                return;
            }

            const result = await client.call(
                'execute_transactional_batch',
                {
                    connectionId,
                    queries: statements,
                    ...(effectiveSchema ? {schema: effectiveSchema} : {}),
                    ...(database ? {database} : {}),
                    batchId,
                    queryRequestId,
                },
                {requestId: queryRequestId, cancellationId: queryRequestId},
            );

            if (!mountedRef.current || sessionTokenRef.current !== guardToken) return;

            if (result.rollbackError) {
                setError(t('testRows.cancelledRollbackFailed', {error: result.rollbackError}));
                return;
            }
            if (result.cancelled) {
                setError(t('testRows.cancelledRolledBack'));
                return;
            }

            const insertedCount = result.affectedRows ?? rows.length;
            setInsertedRows(insertedCount);
            showAlert(t('testRows.insertSuccess', {count: insertedCount, table: tableName}), {
                kind: 'info',
            });
            onSuccess?.();
            onClose();
        } catch (err) {
            if (mountedRef.current && sessionTokenRef.current === guardToken) {
                setError(err instanceof Error ? err.message : String(err));
            }
        } finally {
            unsubscribe?.();
            if (activeQueryRequestIdRef.current === queryRequestId) {
                activeQueryRequestIdRef.current = null;
            }
            if (mountedRef.current) {
                setInserting(false);
            }
        }
    };

    const handleRequestClose = () => {
        if (inserting) {
            // Keep the modal open so rollback errors or rolled-back confirmation stay visible.
            handleCancelInsert();
            return;
        }
        abortPendingOperations();
        onClose();
    };

    return (
        <Modal isOpen={isOpen} onClose={handleRequestClose} closeOnBackdrop={!inserting}>
            <div
                role="dialog"
                aria-modal="true"
                aria-labelledby={titleId}
                className="bg-elevated border border-strong rounded-xl shadow-2xl w-[860px] max-w-[95vw] max-h-[90vh] overflow-hidden flex flex-col"
            >
                {/* Header */}
                <div className="flex items-center justify-between p-4 border-b border-default bg-base">
                    <div className="flex items-center gap-3">
                        <div className="p-2 bg-accent-secondary/15 rounded-lg">
                            <Sparkles size={20} className="text-accent-secondary" />
                        </div>
                        <div>
                            <h2 id={titleId} className="text-lg font-semibold text-primary">
                                {t('testRows.title')}
                            </h2>
                            <p className="text-xs text-secondary flex items-center gap-1.5">
                                <Database size={12} />
                                <span className="font-mono">{tableName}</span>
                            </p>
                        </div>
                    </div>
                    <button
                        type="button"
                        onClick={handleRequestClose}
                        aria-label={t('common.close')}
                        className={`text-secondary hover:text-primary transition-colors rounded ${FOCUS_RING}`}
                    >
                        <X size={20} />
                    </button>
                </div>

                {/* Body */}
                <div className="p-5 space-y-4 overflow-y-auto flex-1">
                    {readonly && (
                        <div
                            role="alert"
                            className="p-3 bg-accent-warning/15 border border-accent-warning/40 rounded-lg text-xs text-primary flex items-center gap-2"
                        >
                            <AlertTriangle size={15} className="text-accent-warning shrink-0" />
                            <span>{t('testRows.readonlyNotice')}</span>
                        </div>
                    )}

                    {!readonly && unsupportedTransaction && (
                        <div
                            role="alert"
                            className="p-3 bg-accent-warning/15 border border-accent-warning/40 rounded-lg text-xs text-primary flex items-center gap-2"
                        >
                            <AlertTriangle size={15} className="text-accent-warning shrink-0" />
                            <span>{t('testRows.unsupportedTransactionNotice')}</span>
                        </div>
                    )}

                    {/* Controls row */}
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
                        <div>
                            <label
                                htmlFor={rowCountId}
                                className="block text-xs font-medium text-secondary mb-1"
                            >
                                {t('testRows.rowCount')}
                            </label>
                            <input
                                id={rowCountId}
                                type="number"
                                autoFocus
                                min={1}
                                max={MAX_ROW_COUNT}
                                value={rowCount}
                                disabled={inserting}
                                onChange={(e) =>
                                    setRowCount(
                                        Math.max(
                                            1,
                                            Math.min(MAX_ROW_COUNT, Number(e.target.value) || 1),
                                        ),
                                    )
                                }
                                className={`w-full px-3 py-1.5 bg-base border border-strong rounded text-sm text-primary font-mono ${FOCUS_RING}`}
                            />
                        </div>
                        <div>
                            <label
                                htmlFor={seedId}
                                className="block text-xs font-medium text-secondary mb-1"
                            >
                                {t('testRows.seedLabel')}
                            </label>
                            <input
                                id={seedId}
                                type="text"
                                value={seed}
                                disabled={inserting}
                                placeholder={t('testRows.seedPlaceholder')}
                                onChange={(e) => setSeed(e.target.value)}
                                className={`w-full px-3 py-1.5 bg-base border border-strong rounded text-sm text-primary font-mono ${FOCUS_RING}`}
                            />
                        </div>
                        <div className="flex justify-end">
                            <button
                                type="button"
                                disabled={inserting || loadingSchema}
                                onClick={() => setPreviewTick((v) => v + 1)}
                                className={`px-3 py-1.5 border border-strong bg-base hover:bg-surface-secondary text-primary rounded text-xs font-medium flex items-center gap-1.5 transition-colors ${FOCUS_RING}`}
                            >
                                <RefreshCw size={13} />
                                {t('testRows.refreshPreview')}
                            </button>
                        </div>
                    </div>

                    {fkSampleErrors.length > 0 && (
                        <div
                            role="alert"
                            className="p-3 bg-accent-error/15 border border-accent-error/40 rounded-lg text-xs text-primary space-y-1"
                        >
                            {fkSampleErrors.map((sampleErr) => (
                                <div key={sampleErr.columnName} className="flex items-center gap-2">
                                    <AlertTriangle
                                        size={14}
                                        className="text-accent-error shrink-0"
                                    />
                                    <span>
                                        {t('testRows.foreignKeySampleError', {
                                            column: sampleErr.columnName,
                                            table: sampleErr.refTable,
                                            error: sampleErr.message,
                                        })}
                                    </span>
                                </div>
                            ))}
                        </div>
                    )}

                    {emptyParentColumns.length > 0 && (
                        <div
                            role="status"
                            className="p-3 bg-accent-warning/15 border border-accent-warning/40 rounded-lg text-xs text-primary space-y-1"
                        >
                            {emptyParentColumns.map((cfg) => (
                                <div key={cfg.columnName} className="flex items-center gap-2">
                                    <AlertTriangle
                                        size={14}
                                        className="text-accent-warning shrink-0"
                                    />
                                    <span>
                                        {t('testRows.emptyForeignKeyParent', {
                                            column: cfg.columnName,
                                            table: cfg.foreignKey?.refTable ?? '',
                                        })}
                                    </span>
                                </div>
                            ))}
                        </div>
                    )}

                    {/* Column mapping table */}
                    {loadingSchema ? (
                        <div className="py-10 flex items-center justify-center gap-2 text-secondary text-sm">
                            <Loader2 size={18} className="animate-spin" />
                            <span>{t('common.loading')}</span>
                        </div>
                    ) : (
                        <div className="border border-default rounded-lg overflow-hidden">
                            <table className="w-full text-left text-xs border-collapse">
                                <thead className="bg-base border-b border-default text-secondary uppercase">
                                    <tr>
                                        <th className="py-2 px-3">{t('testRows.columnHeader')}</th>
                                        <th className="py-2 px-3">
                                            {t('testRows.generatorHeader')}
                                        </th>
                                        <th className="py-2 px-3">{t('testRows.optionsHeader')}</th>
                                        <th className="py-2 px-3 w-24">
                                            {t('testRows.nullPercentHeader')}
                                        </th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-default">
                                    {columnConfigs.map((cfg) => {
                                        const availableKinds = cfg.foreignKey
                                            ? ALL_GENERATOR_KINDS
                                            : ALL_GENERATOR_KINDS.filter((k) => k !== 'foreignKey');
                                        return (
                                            <tr key={cfg.columnName} className="bg-elevated">
                                                <td className="py-2 px-3 align-middle">
                                                    <div className="font-mono text-primary font-medium">
                                                        {cfg.columnName}
                                                    </div>
                                                    <div className="text-[11px] text-secondary">
                                                        {cfg.dataType}
                                                        {cfg.nullable ? ' · NULL' : ''}
                                                    </div>
                                                </td>
                                                <td className="py-2 px-3 align-middle w-48">
                                                    <Select
                                                        variant="compact"
                                                        ariaLabel={`${cfg.columnName} ${t('testRows.generatorHeader')}`}
                                                        value={cfg.isGenerated ? 'skip' : cfg.kind}
                                                        disabled={inserting || cfg.isGenerated}
                                                        options={availableKinds}
                                                        labels={generatorLabels}
                                                        onChange={(val) => {
                                                            if (cfg.isGenerated) return;
                                                            updateConfig(cfg.columnName, {
                                                                kind: val as GeneratorKind,
                                                            });
                                                        }}
                                                    />
                                                </td>
                                                <td className="py-2 px-3 align-middle">
                                                    {cfg.kind === 'integer' && (
                                                        <div className="flex items-center gap-1.5">
                                                            <input
                                                                type="number"
                                                                aria-label={t('testRows.minLabel', {
                                                                    column: cfg.columnName,
                                                                })}
                                                                value={cfg.intMin}
                                                                disabled={inserting}
                                                                onChange={(e) =>
                                                                    updateConfig(cfg.columnName, {
                                                                        intMin: Number(
                                                                            e.target.value,
                                                                        ),
                                                                    })
                                                                }
                                                                className={`w-20 px-2 py-1 bg-base border border-strong rounded font-mono text-primary ${FOCUS_RING}`}
                                                            />
                                                            <span className="text-secondary">
                                                                –
                                                            </span>
                                                            <input
                                                                type="number"
                                                                aria-label={t('testRows.maxLabel', {
                                                                    column: cfg.columnName,
                                                                })}
                                                                value={cfg.intMax}
                                                                disabled={inserting}
                                                                onChange={(e) =>
                                                                    updateConfig(cfg.columnName, {
                                                                        intMax: Number(
                                                                            e.target.value,
                                                                        ),
                                                                    })
                                                                }
                                                                className={`w-20 px-2 py-1 bg-base border border-strong rounded font-mono text-primary ${FOCUS_RING}`}
                                                            />
                                                        </div>
                                                    )}
                                                    {cfg.kind === 'float' && (
                                                        <div className="flex items-center gap-1.5">
                                                            <input
                                                                type="number"
                                                                aria-label={t('testRows.minLabel', {
                                                                    column: cfg.columnName,
                                                                })}
                                                                value={cfg.floatMin}
                                                                disabled={inserting}
                                                                onChange={(e) =>
                                                                    updateConfig(cfg.columnName, {
                                                                        floatMin: Number(
                                                                            e.target.value,
                                                                        ),
                                                                    })
                                                                }
                                                                className={`w-20 px-2 py-1 bg-base border border-strong rounded font-mono text-primary ${FOCUS_RING}`}
                                                            />
                                                            <span className="text-secondary">
                                                                –
                                                            </span>
                                                            <input
                                                                type="number"
                                                                aria-label={t('testRows.maxLabel', {
                                                                    column: cfg.columnName,
                                                                })}
                                                                value={cfg.floatMax}
                                                                disabled={inserting}
                                                                onChange={(e) =>
                                                                    updateConfig(cfg.columnName, {
                                                                        floatMax: Number(
                                                                            e.target.value,
                                                                        ),
                                                                    })
                                                                }
                                                                className={`w-20 px-2 py-1 bg-base border border-strong rounded font-mono text-primary ${FOCUS_RING}`}
                                                            />
                                                        </div>
                                                    )}
                                                    {(cfg.kind === 'date' ||
                                                        cfg.kind === 'datetime' ||
                                                        cfg.kind === 'year') && (
                                                        <div className="flex items-center gap-1.5">
                                                            <input
                                                                type="date"
                                                                aria-label={t(
                                                                    'testRows.minDateLabel',
                                                                    {column: cfg.columnName},
                                                                )}
                                                                value={cfg.dateMin}
                                                                disabled={inserting}
                                                                onChange={(e) =>
                                                                    updateConfig(cfg.columnName, {
                                                                        dateMin: e.target.value,
                                                                    })
                                                                }
                                                                className={`px-2 py-1 bg-base border border-strong rounded font-mono text-primary ${FOCUS_RING}`}
                                                            />
                                                            <span className="text-secondary">
                                                                –
                                                            </span>
                                                            <input
                                                                type="date"
                                                                aria-label={t(
                                                                    'testRows.maxDateLabel',
                                                                    {column: cfg.columnName},
                                                                )}
                                                                value={cfg.dateMax}
                                                                disabled={inserting}
                                                                onChange={(e) =>
                                                                    updateConfig(cfg.columnName, {
                                                                        dateMax: e.target.value,
                                                                    })
                                                                }
                                                                className={`px-2 py-1 bg-base border border-strong rounded font-mono text-primary ${FOCUS_RING}`}
                                                            />
                                                        </div>
                                                    )}
                                                    {cfg.kind === 'enum' && (
                                                        <input
                                                            type="text"
                                                            aria-label={t(
                                                                'testRows.enumValuesLabel',
                                                                {column: cfg.columnName},
                                                            )}
                                                            value={
                                                                Object.hasOwn(
                                                                    enumDrafts,
                                                                    cfg.columnName,
                                                                )
                                                                    ? enumDrafts[cfg.columnName]
                                                                    : cfg.enumValues.join(', ')
                                                            }
                                                            disabled={inserting}
                                                            onChange={(e) => {
                                                                const raw = e.target.value;
                                                                setEnumDrafts((prev) => ({
                                                                    ...prev,
                                                                    [cfg.columnName]: raw,
                                                                }));
                                                            }}
                                                            onBlur={() => {
                                                                if (
                                                                    !Object.hasOwn(
                                                                        enumDrafts,
                                                                        cfg.columnName,
                                                                    )
                                                                ) {
                                                                    return;
                                                                }
                                                                const raw =
                                                                    enumDrafts[cfg.columnName];
                                                                updateConfig(cfg.columnName, {
                                                                    enumValues: splitEnumDraft(raw),
                                                                });
                                                                setEnumDrafts((prev) => {
                                                                    const next = {...prev};
                                                                    delete next[cfg.columnName];
                                                                    return next;
                                                                });
                                                            }}
                                                            className={`w-full px-2 py-1 bg-base border border-strong rounded font-mono text-primary ${FOCUS_RING}`}
                                                        />
                                                    )}
                                                    {cfg.kind === 'foreignKey' &&
                                                        cfg.foreignKey && (
                                                            <span className="text-secondary font-mono">
                                                                {cfg.foreignKey.refTable}.
                                                                {cfg.foreignKey.refColumn} (
                                                                {cfg.foreignKey.values.length})
                                                            </span>
                                                        )}
                                                    {cfg.kind === 'skip' && (
                                                        <span className="text-muted">
                                                            {t('testRows.skippedDetail')}
                                                        </span>
                                                    )}
                                                </td>
                                                <td className="py-2 px-3 align-middle">
                                                    {cfg.nullable && cfg.kind !== 'skip' ? (
                                                        <input
                                                            type="number"
                                                            min={0}
                                                            max={100}
                                                            aria-label={`${cfg.columnName} ${t('testRows.nullPercentHeader')}`}
                                                            value={cfg.nullRatio}
                                                            disabled={inserting}
                                                            onChange={(e) =>
                                                                updateConfig(cfg.columnName, {
                                                                    nullRatio: Math.max(
                                                                        0,
                                                                        Math.min(
                                                                            100,
                                                                            Number(
                                                                                e.target.value,
                                                                            ) || 0,
                                                                        ),
                                                                    ),
                                                                })
                                                            }
                                                            className={`w-16 px-2 py-1 bg-base border border-strong rounded font-mono text-primary ${FOCUS_RING}`}
                                                        />
                                                    ) : (
                                                        <span className="text-muted">—</span>
                                                    )}
                                                </td>
                                            </tr>
                                        );
                                    })}
                                </tbody>
                            </table>
                        </div>
                    )}

                    {/* Live preview */}
                    {!loadingSchema && previewRows.length > 0 && previewColumns.length > 0 && (
                        <div className="space-y-1.5">
                            <div className="text-xs font-medium text-secondary">
                                {t('testRows.previewTitle', {count: previewRows.length})}
                            </div>
                            <div className="border border-default rounded-lg overflow-x-auto">
                                <table className="w-full text-left text-xs border-collapse">
                                    <thead className="bg-base border-b border-default text-secondary font-mono">
                                        <tr>
                                            {previewColumns.map((col) => (
                                                <th key={col.columnName} className="py-1.5 px-2.5">
                                                    {col.columnName}
                                                </th>
                                            ))}
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-default font-mono">
                                        {previewRows.map((row, idx) => (
                                            <tr key={idx} className="bg-elevated">
                                                {previewColumns.map((col) => (
                                                    <td
                                                        key={col.columnName}
                                                        className="py-1.5 px-2.5 text-primary whitespace-nowrap max-w-[200px] truncate"
                                                    >
                                                        {row[col.columnName] === null ||
                                                        row[col.columnName] === undefined ? (
                                                            <span className="text-muted italic">
                                                                NULL
                                                            </span>
                                                        ) : (
                                                            String(row[col.columnName])
                                                        )}
                                                    </td>
                                                ))}
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        </div>
                    )}

                    {inserting && (
                        <div className="p-3 bg-base border border-default rounded-lg text-xs text-primary flex items-center justify-between">
                            <span className="flex items-center gap-2">
                                <Loader2 size={14} className="animate-spin text-accent" />
                                {t('testRows.insertingProgress', {
                                    inserted: insertedRows,
                                    total: totalTargetRows,
                                })}
                            </span>
                        </div>
                    )}

                    {(error || insertRepeatedKeyError || previewError) && (
                        <div
                            role="alert"
                            className="p-3 bg-accent-error/15 border border-accent-error/40 rounded-lg text-xs text-primary"
                        >
                            {error || insertRepeatedKeyError || previewError}
                        </div>
                    )}
                </div>

                {/* Footer */}
                <div className="p-4 border-t border-default bg-base/50 flex justify-end gap-3">
                    {inserting ? (
                        <button
                            type="button"
                            onClick={handleCancelInsert}
                            className={`px-4 py-2 bg-accent-error hover:bg-accent-error/90 text-on-accent-error rounded-lg text-sm font-medium transition-colors ${FOCUS_RING}`}
                        >
                            {t('common.cancel')}
                        </button>
                    ) : (
                        <>
                            <button
                                type="button"
                                onClick={onClose}
                                className={`px-4 py-2 text-secondary hover:text-primary transition-colors text-sm rounded ${FOCUS_RING}`}
                            >
                                {t('common.cancel')}
                            </button>
                            <button
                                type="button"
                                disabled={
                                    readonly ||
                                    unsupportedTransaction ||
                                    loadingSchema ||
                                    blockingFk ||
                                    previewColumns.length === 0
                                }
                                onClick={() => void handleInsert()}
                                className={`px-4 py-2 bg-accent-primary hover:bg-accent-primary/90 disabled:opacity-50 text-inverse rounded-lg text-sm font-medium transition-colors ${FOCUS_RING}`}
                            >
                                {t('testRows.insertButton', {count: rowCount})}
                            </button>
                        </>
                    )}
                </div>
            </div>
        </Modal>
    );
};
