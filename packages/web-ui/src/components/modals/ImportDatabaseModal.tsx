import {useState, useEffect, useCallback, useRef, useId} from 'react';
import {useTranslation} from 'react-i18next';
import {useAlert} from '@/hooks/useAlert';
import {Loader2, Database, X, CheckCircle2, XCircle} from 'lucide-react';
import {formatElapsedTime} from '@/utils/formatTime';
import {useDatabase} from '@/hooks/useDatabase';
import {Modal} from '@/components/ui/Modal';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {usePlatformCapabilities} from '@/hooks/usePlatformCapabilities';
import {
    DATABASE_TRANSFER_DEADLINE_MS,
    isNativeBackupFile,
    prepareDatabaseImportSource,
} from '@/utils/databaseTransfers';
import type {ChosenInputFile} from '@/platform/capabilities';
import type {EventPayload} from '@/api/events';
import type {DatabaseSqlCapabilities} from '@/types/plugins';

interface ImportDatabaseModalProps {
    isOpen: boolean;
    onClose: () => void;
    connectionId: string;
    /** Display label only — may fall back to a generic string. */
    databaseName: string;
    /** Actual database to scope the import to. Undefined when unknown. */
    targetDatabase?: string;
    inputFile: ChosenInputFile;
    onSuccess?: () => void;
    /** Explicit schema for a schema-based multi-db connection (Postgres nested
     * tree), overriding the connection's global active schema. */
    schema?: string;
}

export const ImportDatabaseModal = ({
    isOpen,
    onClose,
    connectionId,
    databaseName,
    targetDatabase,
    inputFile,
    onSuccess,
    schema: schemaProp,
}: ImportDatabaseModalProps) => {
    const {t} = useTranslation();
    const titleId = useId();
    const client = useTabularisClient();
    const platform = usePlatformCapabilities();
    const {activeSchema: connectionActiveSchema} = useDatabase();
    const activeSchema = schemaProp ?? connectionActiveSchema;
    const {showAlert} = useAlert();
    const [isImporting, setIsImporting] = useState(false);
    const [sqlCapabilities, setSqlCapabilities] = useState<DatabaseSqlCapabilities | null>();
    const [createDatabase, setCreateDatabase] = useState(false);
    const nativeBackup = isNativeBackupFile(inputFile.name, sqlCapabilities);
    const createNewDatabase = nativeBackup || createDatabase;
    const [newDatabase, setNewDatabase] = useState('');
    const [progress, setProgress] = useState<EventPayload<'import_progress'> | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [success, setSuccess] = useState(false);
    const [elapsedTime, setElapsedTime] = useState(0); // in seconds
    const [startTime, setStartTime] = useState<number | null>(null);
    // Guards against the effect firing the import twice: React strict-mode double
    // mounts, and startImport being recreated when its deps change, both re-run the
    // effect. Without this the whole dump is executed twice against the database.
    const hasStartedRef = useRef(false);
    const operationRef = useRef<{
        dispatched: boolean;
        cancelled: boolean;
        cancelling: boolean;
    } | null>(null);
    const mountedRef = useRef(false);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    const startImport = useCallback(async () => {
        if (hasStartedRef.current) return;
        hasStartedRef.current = true;
        const operation = {dispatched: false, cancelled: false, cancelling: false};
        operationRef.current = operation;
        const isCurrent = () =>
            mountedRef.current && operationRef.current === operation && !operation.cancelled;
        setIsImporting(true);
        setError(null);
        setSuccess(false);
        setStartTime(Date.now());
        setElapsedTime(0);

        try {
            const source = await prepareDatabaseImportSource(client, platform, inputFile);
            // Uploads can finish after cancellation, closing, or a newer opening.
            if (!isCurrent()) return;
            operation.dispatched = true;
            const destination =
                sqlCapabilities?.create_database && createNewDatabase
                    ? newDatabase.trim()
                    : targetDatabase;
            await client.call(
                'import_database',
                {
                    connectionId,
                    ...source,
                    ...(activeSchema ? {schema: activeSchema} : {}),
                    ...(sqlCapabilities
                        ? {createDatabase: sqlCapabilities.create_database && createNewDatabase}
                        : {}),
                    ...(destination ? {database: destination} : {}),
                },
                {
                    deadlineMs: DATABASE_TRANSFER_DEADLINE_MS,
                    cancellationId: crypto.randomUUID(),
                },
            );

            if (!isCurrent()) return;
            operationRef.current = null;
            setSuccess(true);
            setIsImporting(false);

            if (onSuccess) {
                onSuccess();
            }
        } catch (e) {
            if (!isCurrent()) return;
            operationRef.current = null;
            // The error is rendered inside this modal — no extra alert dialog.
            setError(String(e));
            setIsImporting(false);
        }
    }, [
        activeSchema,
        client,
        connectionId,
        inputFile,
        onSuccess,
        platform,
        targetDatabase,
        sqlCapabilities,
        createNewDatabase,
        newDatabase,
    ]);

    useEffect(() => {
        if (!isOpen) {
            // Reset state when modal closes
            // eslint-disable-next-line react-hooks/set-state-in-effect
            setIsImporting(false);
            setSqlCapabilities(undefined);
            setCreateDatabase(false);
            setNewDatabase('');
            setProgress(null);
            setError(null);
            setSuccess(false);
            setElapsedTime(0);
            setStartTime(null);
            hasStartedRef.current = false;
            operationRef.current = null;
            return;
        }

        if (sqlCapabilities === null) void startImport();
    }, [isOpen, startImport, sqlCapabilities]);

    useEffect(() => {
        if (!isOpen) return;
        let cancelled = false;
        void client
            .call('get_database_sql_capabilities', {connectionId})
            .then((capabilities) => {
                if (!cancelled) setSqlCapabilities(capabilities);
            })
            .catch((reason: unknown) => {
                if (!cancelled) setError(String(reason));
            });
        return () => {
            cancelled = true;
        };
    }, [client, connectionId, isOpen]);

    // The progress listener lives in its own effect: if it shared the starter
    // effect above, any re-run (strict-mode double mount, startImport changing
    // identity mid-import) would clean up the subscription and then hit the
    // run-once guard, leaving the rest of the import without progress updates.
    useEffect(() => {
        if (!isOpen) return;

        const subscription = client.subscribe('import_progress', (update) => {
            if (
                operationRef.current?.dispatched &&
                !operationRef.current.cancelled &&
                update.connection_id === connectionId
            ) {
                setProgress(update);
            }
        });
        return () => {
            void subscription.then((unsubscribe) => unsubscribe());
        };
    }, [client, connectionId, isOpen]);

    // Timer for elapsed time
    useEffect(() => {
        if (!isImporting || !startTime) return;

        const interval = setInterval(() => {
            const elapsed = Math.floor((Date.now() - startTime) / 1000);
            setElapsedTime(elapsed);
        }, 1000);

        return () => clearInterval(interval);
    }, [isImporting, startTime]);

    const handleCancel = async () => {
        const operation = operationRef.current;
        if (!operation) {
            onClose();
            return;
        }

        if (operation.cancelling) return;
        operation.cancelling = true;
        try {
            if (operation.dispatched) {
                // Keep receiving progress and completion until cancellation succeeds.
                await client.call('cancel_import', {connectionId});
            }
            // Uploads have no backend job: invalidate them locally before they can
            // dispatch SQL. For running imports, only an acknowledgement cancels them.
            if (!mountedRef.current || operationRef.current !== operation) return;
            operation.cancelled = true;
            operationRef.current = null;
            setIsImporting(false);
            showAlert(t('dump.importCancelled'), {kind: 'info'});
            onClose();
        } catch (e) {
            if (!mountedRef.current || operationRef.current !== operation) return;
            operation.cancelling = false;
            showAlert(String(e), {kind: 'error'});
        }
    };

    return (
        <Modal
            isOpen={isOpen}
            onClose={handleCancel}
            overlayClassName="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm"
        >
            <div
                role="dialog"
                aria-modal="true"
                aria-labelledby={titleId}
                className="bg-base border border-default rounded-lg shadow-xl w-[600px] flex flex-col"
            >
                <div className="p-4 border-b border-default flex justify-between items-center">
                    <h2 id={titleId} className="text-lg font-semibold flex items-center gap-2">
                        <Database size={18} />
                        {t('dump.importTitle')} - {databaseName}
                    </h2>
                    <button
                        aria-label={t('common.close')}
                        onClick={handleCancel}
                        className="text-muted hover:text-primary text-xl leading-none"
                    >
                        &times;
                    </button>
                </div>

                <div className="p-6 flex flex-col gap-4">
                    {sqlCapabilities === undefined && !error && (
                        <Loader2
                            aria-label={t('common.loading')}
                            className="animate-spin text-accent"
                        />
                    )}
                    {sqlCapabilities && !isImporting && !success && !error && (
                        <div className="space-y-3">
                            {sqlCapabilities.requires_empty_target && (
                                <p className="text-sm text-muted">
                                    {t(
                                        'dump.emptyTargetRequired',
                                        'Restore into a new or empty database. Existing databases are never overwritten.',
                                    )}
                                </p>
                            )}
                            {sqlCapabilities.create_database && (
                                <label className="flex items-center gap-2 text-sm">
                                    <input
                                        type="checkbox"
                                        checked={createNewDatabase}
                                        disabled={nativeBackup}
                                        onChange={(event) =>
                                            setCreateDatabase(event.target.checked)
                                        }
                                        className="rounded border-default bg-base focus:ring-focus w-4 h-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                                    />
                                    {t('dump.createDatabase', 'Create a new database')}
                                </label>
                            )}
                            {sqlCapabilities.create_database && createNewDatabase && (
                                <label className="flex flex-col gap-1 text-sm">
                                    {sqlCapabilities.target_label.trim() ||
                                        t(
                                            'dump.serverDatabasePath',
                                            'Database path or alias on the database server',
                                        )}
                                    <input
                                        value={newDatabase}
                                        onChange={(event) => setNewDatabase(event.target.value)}
                                        autoComplete="off"
                                        className="w-full bg-surface-secondary border border-default rounded px-3 py-2 text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                                    />
                                </label>
                            )}
                        </div>
                    )}
                    {/* Status Icon */}
                    <div className="flex justify-center">
                        {isImporting && <Loader2 size={48} className="animate-spin text-accent" />}
                        {success && <CheckCircle2 size={48} className="text-accent-success" />}
                        {error && !isImporting && (
                            <XCircle size={48} className="text-accent-error" />
                        )}
                    </div>

                    {/* Progress Information */}
                    {progress && (
                        <div className="space-y-3">
                            {/* Progress Bar - show determinate or indeterminate based on total */}
                            {progress.total_statements > 0 && progress.percentage > 0 ? (
                                <>
                                    <div className="w-full bg-surface-secondary rounded-full h-3 overflow-hidden border border-default">
                                        <div
                                            className="h-full bg-gradient-to-r from-accent-primary to-accent-primary transition-all duration-300 ease-out"
                                            style={{width: `${progress.percentage}%`}}
                                        />
                                    </div>

                                    {/* Stats */}
                                    <div className="flex justify-between text-sm text-muted">
                                        <span>
                                            {t('dump.statementsExecuted', {
                                                count: progress.statements_executed,
                                                total: progress.total_statements,
                                            })}
                                        </span>
                                        <span className="font-semibold text-primary">
                                            {progress.percentage.toFixed(1)}%
                                        </span>
                                    </div>
                                </>
                            ) : (
                                <>
                                    {/* Indeterminate progress bar when total is unknown */}
                                    <div className="w-full bg-surface-secondary rounded-full h-3 overflow-hidden border border-default">
                                        <div className="h-full bg-gradient-to-r from-accent-primary to-accent-primary animate-pulse w-full" />
                                    </div>

                                    {/* Show only executed count */}
                                    <div className="text-center text-sm text-muted">
                                        <span className="font-semibold text-primary">
                                            {progress.statements_executed.toLocaleString()}
                                        </span>{' '}
                                        {t('dump.statementsImported', {
                                            defaultValue: 'statements imported',
                                        })}
                                    </div>
                                </>
                            )}

                            {/* Current Operation */}
                            <div className="text-center text-xs text-muted italic">
                                {progress.current_operation}
                            </div>
                        </div>
                    )}

                    {/* Elapsed Time */}
                    {(isImporting || success || error) && elapsedTime > 0 && (
                        <div className="text-center text-sm text-muted">
                            {t('dump.elapsedTime')}:{' '}
                            <span className="font-mono font-semibold text-primary">
                                {formatElapsedTime(elapsedTime)}
                            </span>
                        </div>
                    )}

                    {/* Success Message */}
                    {success && (
                        <div className="text-center text-accent-success font-medium">
                            {t('dump.importSuccess')}
                        </div>
                    )}

                    {/* Error Message */}
                    {error && !isImporting && (
                        <div className="space-y-2">
                            <div className="text-center text-accent-error text-sm font-medium">
                                {error.includes('cancelled')
                                    ? t('dump.importCancelled')
                                    : t('dump.importFailed')}
                            </div>
                            {!error.includes('cancelled') && (
                                <div
                                    dir="auto"
                                    className="max-h-40 overflow-y-auto bg-accent-error/5 border border-accent-error/20 rounded-lg p-3 text-xs text-accent-error font-mono whitespace-pre-wrap break-words text-start"
                                >
                                    {error}
                                </div>
                            )}
                        </div>
                    )}

                    {/* File Info */}
                    <div className="text-xs text-muted text-center mt-2">
                        {t('dump.importingFrom')}: {inputFile.name}
                    </div>
                </div>

                <div className="p-4 border-t border-default flex justify-end gap-2">
                    {sqlCapabilities && !isImporting && !success && !error && (
                        <button
                            disabled={
                                sqlCapabilities.create_database &&
                                createNewDatabase &&
                                !newDatabase.trim()
                            }
                            onClick={() => {
                                void startImport();
                            }}
                            className="px-4 py-2 bg-accent-primary text-inverse rounded disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                        >
                            {t('dump.startRestore', 'Restore database')}
                        </button>
                    )}
                    {isImporting ? (
                        <button
                            onClick={handleCancel}
                            className="px-4 py-2 bg-accent-error hover:bg-accent-error/90 text-on-accent-error rounded flex items-center gap-2 transition-colors"
                        >
                            <X size={16} />
                            {t('common.cancel')}
                        </button>
                    ) : (
                        <button
                            onClick={onClose}
                            className="px-4 py-2 rounded hover:bg-surface-secondary transition-colors"
                        >
                            {success || error ? t('common.close') : t('common.cancel')}
                        </button>
                    )}
                </div>
            </div>
        </Modal>
    );
};
