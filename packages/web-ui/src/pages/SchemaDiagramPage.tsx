import {useState, useEffect, useCallback} from 'react';
import {Select} from '@/components/ui/Select';
import {useSearchParams} from 'react-router-dom';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {SchemaDiagram} from '@/components/ui/SchemaDiagram';
import {useDiagramLayout} from '@/hooks/useDiagramLayout';
import {resolveDiagramSchema, toggleFullscreen} from '@/utils/schemaDiagram';
import {resolveCanonicalRelationshipScope} from '@/utils/localRelationships';
import {Maximize2, Minimize2, RefreshCw} from 'lucide-react';
import {useTranslation} from 'react-i18next';
import {DatabaseProvider} from '@/contexts/DatabaseProvider';
import {EditorProvider} from '@/contexts/EditorProvider';

export const SchemaDiagramPage = () => {
    const client = useTabularisClient();
    const {t} = useTranslation();
    const [isFullscreen, setIsFullscreen] = useState(false);
    const [refreshTrigger, setRefreshTrigger] = useState(0);
    const [searchParams] = useSearchParams();
    const connectionId = searchParams.get('connectionId');
    const connectionName = searchParams.get('connectionName') || 'Unknown';
    const databaseName = searchParams.get('databaseName') || 'Unknown';
    const initialSchema = searchParams.get('schema') || undefined;
    // Distinct from `databaseName` (display-only label / MySQL flat-driver
    // fallback via resolveDiagramSchema below) — set only for a schema-based
    // multi-db connection (PostgreSQL browsing several databases), where both
    // a real schema AND a database are needed to route the snapshot request.
    const database = searchParams.get('database') || undefined;

    // On a single connection that exposes multiple databases (e.g. MySQL), the
    // diagram must be scoped to the selected database rather than the connection's
    // primary one. See resolveDiagramSchema for the full rationale.
    const effectiveSchema = resolveDiagramSchema(initialSchema, databaseName);

    // Schema picker is only meaningful for schema-based drivers (Postgres) —
    // identified by the presence of an explicit `schema` URL param. MySQL's
    // "schema" is actually the database name (flat, no schema concept), so
    // showing a schema switcher there would be misleading.
    const isSchemaCapable = !!initialSchema;

    const [selectedSchema, setSelectedSchema] = useState<string | undefined>(effectiveSchema);
    const [availableSchemas, setAvailableSchemas] = useState<string[]>(
        effectiveSchema ? [effectiveSchema] : [],
    );
    const [loadingSchemas, setLoadingSchemas] = useState(false);

    const fetchSchemas = useCallback(async () => {
        if (!connectionId || !isSchemaCapable) return;
        setLoadingSchemas(true);
        try {
            const schemas = await client.call('get_schemas', {
                connectionId,
                ...(database ? {database} : {}),
            });
            setAvailableSchemas(schemas);
        } catch (e) {
            console.error('Failed to fetch schemas for ER diagram picker:', e);
        } finally {
            setLoadingSchemas(false);
        }
    }, [client, connectionId, isSchemaCapable, database]);

    useEffect(() => {
        fetchSchemas();
    }, [fetchSchemas]);

    const handleSchemaChange = (schema: string) => {
        setSelectedSchema(schema);
        setRefreshTrigger((prev) => prev + 1);
    };

    const relationshipScope = resolveCanonicalRelationshipScope({
        database,
        activeDatabaseName: databaseName !== 'Unknown' ? databaseName : undefined,
        schema: isSchemaCapable ? selectedSchema : undefined,
        isFlatMultiDb: false,
    });

    const {ref, visible} = useDiagramLayout(!!connectionId);
    const [fullscreenFailed, setFullscreenFailed] = useState(false);
    const canFullscreen =
        !fullscreenFailed &&
        document.fullscreenEnabled &&
        typeof document.documentElement.requestFullscreen === 'function' &&
        typeof document.exitFullscreen === 'function';

    const handleRefresh = () => {
        setRefreshTrigger((prev) => prev + 1);
    };

    // Listen for fullscreen changes (e.g., ESC key)
    useEffect(() => {
        const handleFullscreenChange = () => {
            setIsFullscreen(!!document.fullscreenElement);
        };

        document.addEventListener('fullscreenchange', handleFullscreenChange);
        return () => {
            document.removeEventListener('fullscreenchange', handleFullscreenChange);
        };
    }, []);

    // Show error if no connectionId
    if (!connectionId) {
        return (
            <div className="w-full h-dvh flex items-center justify-center bg-base">
                <div className="text-center">
                    <h1 className="text-xl font-semibold text-primary mb-2">
                        {t('erDiagram.noConnection')}
                    </h1>
                    <p className="text-secondary">{t('erDiagram.noConnectionDesc')}</p>
                </div>
            </div>
        );
    }

    return (
        <DatabaseProvider>
            <EditorProvider>
                <div ref={ref} className="w-full h-dvh flex flex-col overflow-hidden bg-base">
                    {/* Minimal Header */}
                    <div className="h-12 bg-elevated border-b border-default flex items-center justify-between gap-2 px-4 max-lg:px-2 shrink-0">
                        <div className="flex items-center gap-2 min-w-0">
                            <h1 className="text-primary font-semibold truncate">
                                {databaseName} ({connectionName})
                            </h1>
                            {visible && isSchemaCapable && availableSchemas.length > 0 && (
                                <Select
                                    variant="compact"
                                    value={selectedSchema ?? null}
                                    options={availableSchemas}
                                    onChange={handleSchemaChange}
                                    disabled={loadingSchemas}
                                    placeholder={t('sidebar.schemas')}
                                    ariaLabel={t('sidebar.schemas')}
                                    className="min-w-0 max-w-[180px] shrink-0 max-lg:max-w-[40vw]"
                                    triggerClassName="pointer-coarse:min-h-touch"
                                />
                            )}
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                            <button
                                onClick={handleRefresh}
                                aria-label={t('sidebar.refresh')}
                                className="flex items-center gap-2 px-3 py-1.5 bg-surface-secondary hover:bg-surface-tertiary text-primary rounded-lg border border-strong transition-colors text-sm pointer-coarse:min-h-touch pointer-coarse:min-w-touch justify-center focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                                title={t('sidebar.refresh')}
                            >
                                <RefreshCw size={16} />
                                <span className="max-lg:hidden">{t('sidebar.refresh')}</span>
                            </button>
                            {canFullscreen && (
                                <button
                                    onClick={() =>
                                        toggleFullscreen().catch(() => setFullscreenFailed(true))
                                    }
                                    className="flex items-center justify-center gap-2 px-3 py-1.5 pointer-coarse:min-h-touch pointer-coarse:min-w-touch bg-surface-secondary hover:bg-surface-tertiary text-primary rounded-lg border border-strong transition-colors text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                                    aria-label={t(
                                        isFullscreen
                                            ? 'erDiagram.exitFullscreen'
                                            : 'erDiagram.enterFullscreen',
                                    )}
                                >
                                    {isFullscreen ? (
                                        <Minimize2 size={16} />
                                    ) : (
                                        <Maximize2 size={16} />
                                    )}
                                    <span className="max-lg:hidden">
                                        {t(
                                            isFullscreen
                                                ? 'erDiagram.exitFullscreen'
                                                : 'erDiagram.enterFullscreen',
                                        )}
                                    </span>
                                </button>
                            )}
                        </div>
                    </div>

                    {/* Diagram Canvas */}
                    <div className="flex-1 overflow-hidden">
                        <SchemaDiagram
                            connectionId={connectionId}
                            refreshTrigger={refreshTrigger}
                            schema={selectedSchema}
                            database={database}
                            relationshipDatabase={relationshipScope.database}
                            relationshipSchema={relationshipScope.schema ?? null}
                        />
                    </div>
                </div>
            </EditorProvider>
        </DatabaseProvider>
    );
};
