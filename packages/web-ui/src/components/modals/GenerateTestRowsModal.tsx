import {useCallback, useEffect, useId, useMemo, useRef, useState} from 'react';
import {useTranslation} from 'react-i18next';
import {AlertTriangle, Database, Loader2, RefreshCw, Sparkles, X} from 'lucide-react';
import {Modal} from '@/components/ui/Modal';
import {Select} from '@/components/ui/Select';
import {useAlert} from '@/hooks/useAlert';
import {useDatabase} from '@/hooks/useDatabase';
import {useProductionGuard} from '@/hooks/useProductionGuard';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {isReadonly} from '@/utils/driverCapabilities';
import {getReferencedSchema} from '@/utils/foreignKeys';
import {
    buildBatchInsertStatements,
    buildForeignKeySampleQuery,
    generateTestRows,
    suggestColumnGenerator,
    transactionStatementsForDriver,
    type ColumnGeneratorConfig,
    type GeneratorKind,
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
    const [rowCount, setRowCount] = useState(25);
    const [seed, setSeed] = useState('');
    const [previewTick, setPreviewTick] = useState(0);
    const [inserting, setInserting] = useState(false);
    const [insertedRows, setInsertedRows] = useState(0);
    const [totalTargetRows, setTotalTargetRows] = useState(0);
    const [error, setError] = useState('');

    const cancelledRef = useRef(false);
    const mountedRef = useRef(true);

    const driverRef = activeCapabilities ?? activeDriver ?? 'postgres';
    const readonly = isReadonly(activeCapabilities);
    const effectiveSchema = schema ?? activeSchema ?? undefined;

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    const loadSchemaAndForeignKeys = useCallback(async () => {
        if (!isOpen || !connectionId || !tableName) return;
        setLoadingSchema(true);
        setError('');
        try {
            const scopeParams = {
                connectionId,
                tableName,
                ...(effectiveSchema ? {schema: effectiveSchema} : {}),
                ...(database ? {database} : {}),
            };
            const [cols, fks] = await Promise.all([
                client.call('get_columns', scopeParams),
                client.call('get_foreign_keys', scopeParams),
            ]);

            const fkValuesByColumn: Record<string, unknown[]> = {};
            await Promise.all(
                fks.map(async (fk) => {
                    try {
                        const refSchema = getReferencedSchema(fk, effectiveSchema);
                        const query = buildForeignKeySampleQuery(
                            fk,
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
                        fkValuesByColumn[fk.column_name] = res.rows
                            .map((row) => row[0])
                            .filter((val) => val !== null && val !== undefined);
                    } catch {
                        fkValuesByColumn[fk.column_name] = [];
                    }
                }),
            );

            if (!mountedRef.current) return;
            setColumnConfigs(cols.map((col) => suggestColumnGenerator(col, fks, fkValuesByColumn)));
        } catch (err) {
            if (mountedRef.current) {
                setError(err instanceof Error ? err.message : String(err));
            }
        } finally {
            if (mountedRef.current) setLoadingSchema(false);
        }
    }, [client, connectionId, database, driverRef, effectiveSchema, isOpen, tableName]);

    useEffect(() => {
        if (isOpen) {
            void loadSchemaAndForeignKeys();
        }
    }, [isOpen, loadSchemaAndForeignKeys]);

    const updateConfig = useCallback(
        (columnName: string, patch: Partial<ColumnGeneratorConfig>) => {
            setColumnConfigs((prev) =>
                prev.map((cfg) => (cfg.columnName === columnName ? {...cfg, ...patch} : cfg)),
            );
        },
        [],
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
                    cfg.foreignKey.values.length === 0,
            ),
        [columnConfigs],
    );

    const blockingEmptyFk = useMemo(
        () => emptyParentColumns.some((cfg) => !cfg.nullable),
        [emptyParentColumns],
    );

    const previewRows = useMemo(() => {
        if (columnConfigs.length === 0) return [];
        const previewSeed = seed.trim() !== '' ? seed.trim() : `preview_${previewTick}`;
        return generateTestRows({
            columns: columnConfigs,
            rowCount: Math.min(PREVIEW_LIMIT, Math.max(1, rowCount)),
            seed: previewSeed,
        });
    }, [columnConfigs, previewTick, rowCount, seed]);

    const previewColumns = useMemo(
        () => columnConfigs.filter((c) => c.kind !== 'skip'),
        [columnConfigs],
    );

    const handleCancelInsert = useCallback(() => {
        cancelledRef.current = true;
        void client.call('cancel_query', {connectionId}).catch(() => {});
    }, [client, connectionId]);

    const handleInsert = async () => {
        if (readonly || inserting || blockingEmptyFk) return;
        const clampedCount = Math.max(1, Math.min(MAX_ROW_COUNT, Math.trunc(rowCount || 1)));
        const rows = generateTestRows({
            columns: columnConfigs,
            rowCount: clampedCount,
            seed: seed.trim() !== '' ? seed.trim() : undefined,
        });
        const statements = buildBatchInsertStatements({
            tableName,
            schema: effectiveSchema,
            columns: columnConfigs,
            rows,
            driver: driverRef,
            batchSize: BATCH_SIZE,
        });

        if (statements.length === 0) {
            setError(t('testRows.noInsertableColumns'));
            return;
        }

        if (!(await guardProductionWrite(connectionId, statements[0]))) {
            return;
        }

        cancelledRef.current = false;
        setInserting(true);
        setInsertedRows(0);
        setTotalTargetRows(rows.length);
        setError('');

        const tx = transactionStatementsForDriver(driverRef);
        const sessionId = `gen_rows_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const baseCall = {
            connectionId,
            ...(effectiveSchema ? {schema: effectiveSchema} : {}),
            ...(database ? {database} : {}),
            sessionId,
        };

        let txStarted = false;
        try {
            if (tx.begin) {
                await client.call('execute_query', {...baseCall, query: tx.begin});
            }
            txStarted = true;

            let processed = 0;
            for (const stmt of statements) {
                if (cancelledRef.current) {
                    throw new Error(t('testRows.cancelledMessage'));
                }
                await client.call('execute_query', {...baseCall, query: stmt});
                processed = Math.min(rows.length, processed + BATCH_SIZE);
                if (mountedRef.current) {
                    setInsertedRows(processed);
                }
            }

            if (cancelledRef.current) {
                throw new Error(t('testRows.cancelledMessage'));
            }
            await client.call('execute_query', {...baseCall, query: tx.commit});

            showAlert(t('testRows.insertSuccess', {count: rows.length, table: tableName}), {
                kind: 'info',
            });
            onSuccess?.();
            onClose();
        } catch (err) {
            if (txStarted) {
                await client
                    .call('execute_query', {...baseCall, query: tx.rollback})
                    .catch(() => {});
            }
            if (mountedRef.current) {
                setError(
                    cancelledRef.current
                        ? t('testRows.cancelledRolledBack')
                        : err instanceof Error
                          ? err.message
                          : String(err),
                );
            }
        } finally {
            await client.call('release_query_session', {connectionId, sessionId}).catch(() => {});
            if (mountedRef.current) {
                setInserting(false);
            }
        }
    };

    const handleRequestClose = () => {
        if (inserting) {
            handleCancelInsert();
            return;
        }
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
                                                        value={cfg.kind}
                                                        disabled={inserting}
                                                        options={availableKinds}
                                                        labels={generatorLabels}
                                                        onChange={(val) =>
                                                            updateConfig(cfg.columnName, {
                                                                kind: val as GeneratorKind,
                                                            })
                                                        }
                                                    />
                                                </td>
                                                <td className="py-2 px-3 align-middle">
                                                    {cfg.kind === 'integer' && (
                                                        <div className="flex items-center gap-1.5">
                                                            <input
                                                                type="number"
                                                                aria-label={`${cfg.columnName} min`}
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
                                                                aria-label={`${cfg.columnName} max`}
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
                                                                aria-label={`${cfg.columnName} min`}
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
                                                                aria-label={`${cfg.columnName} max`}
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
                                                        cfg.kind === 'datetime') && (
                                                        <div className="flex items-center gap-1.5">
                                                            <input
                                                                type="date"
                                                                aria-label={`${cfg.columnName} min date`}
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
                                                                aria-label={`${cfg.columnName} max date`}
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
                                                            aria-label={`${cfg.columnName} enum values`}
                                                            value={cfg.enumValues.join(', ')}
                                                            disabled={inserting}
                                                            onChange={(e) =>
                                                                updateConfig(cfg.columnName, {
                                                                    enumValues: e.target.value
                                                                        .split(',')
                                                                        .map((v) => v.trim())
                                                                        .filter(Boolean),
                                                                })
                                                            }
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

                    {error && (
                        <div
                            role="alert"
                            className="p-3 bg-accent-error/15 border border-accent-error/40 rounded-lg text-xs text-primary"
                        >
                            {error}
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
                                    loadingSchema ||
                                    blockingEmptyFk ||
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
