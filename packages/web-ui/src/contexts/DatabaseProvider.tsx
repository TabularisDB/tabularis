import {useState, useCallback, useEffect, useRef, useMemo} from 'react';
import {useTranslation} from 'react-i18next';
import {invoke} from '@tauri-apps/api/core';
import {getCurrentWindow} from '@tauri-apps/api/window';
import {detectPlatformEnvironment} from '@/platform/environment';
import {
    DatabaseContext,
    type ViewInfo,
    type RoutineInfo,
    type TriggerInfo,
    type SavedConnection,
    type ConnectionData,
    type NestedDatabaseData,
    type SchemaData,
    type ConnectionGroup,
} from './DatabaseContext';
import type {ReactNode} from 'react';
import type {PluginManifest} from '@/types/plugins';
import {clearAutocompleteCache} from '@/utils/autocomplete';
import {createCoalescedRefresh} from '@/utils/coalescedRefresh';
import {loadOptionalMetadata} from '@/utils/connectionMetadata';
import {toErrorMessage} from '@/utils/errors';
import {effectiveConnectionCapabilities} from '@/utils/connectionPolicy';
import {useSettings} from '@/hooks/useSettings';
import {useToast} from '@/hooks/useToast';
import {findConnectionsForDrivers} from '@/utils/connectionManager';
import {
    hasOptedIntoDatabaseSelection,
    isSchemaBasedMultiDb,
    usesMultiDatabaseLayout,
    getEffectiveDatabase,
    getDatabaseList,
    reconcileDatabaseSelection,
    decideMissingDatabase,
    sessionDatabaseNames,
} from '@/utils/database';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {listenTeamShare} from '@/hooks/useTeamShare';
import type {TypedCommandCaller} from '@/api/contract';

/** Label of the main window; Tauri defaults to this when none is configured. */
const MAIN_WINDOW_LABEL = 'main';

const defaultChoiceKey = (connectionId: string, database?: string) =>
    database ? `${connectionId}::${database}` : connectionId;

/**
 * Routine metadata is optional for the object explorer. A server-side metadata
 * failure must not prevent tables and views from loading or trigger an endless
 * retry loop in an expanded database/schema.
 */
interface RoutineMetadataResult {
    routines: RoutineInfo[];
    error?: string;
}

const getRoutinesOrEmpty = async (
    client: TypedCommandCaller,
    connectionId: string,
    schema: string | undefined,
    onError: (error: unknown, schema?: string) => void,
    database?: string,
): Promise<RoutineMetadataResult> => {
    try {
        return {
            routines: await client.call('get_routines', {connectionId, schema, database}),
        };
    } catch (error) {
        onError(error, schema);
        return {routines: [], error: toErrorMessage(error)};
    }
};

const EMPTY_SCHEMA_DATA: SchemaData = {
    tables: [],
    views: [],
    routines: [],
    triggers: [],
    isLoading: false,
    isLoaded: false,
};

const EMPTY_NESTED_DATABASE_DATA: NestedDatabaseData = {
    schemas: [],
    schemasLoaded: false,
    isLoadingSchemas: false,
    selectedSchemas: [],
    activeSchema: null,
    needsSchemaSelection: false,
    schemaDataMap: {},
};

const createEmptyConnectionData = (
    driver: string = '',
    name: string = '',
    dbName: string = '',
): ConnectionData => ({
    driver,
    capabilities: null,
    connectionName: name,
    databaseName: dbName,
    tables: [],
    views: [],
    routines: [],
    triggers: [],
    isLoadingTables: false,
    isLoadingViews: false,
    isLoadingRoutines: false,
    isLoadingTriggers: false,
    schemas: [],
    isLoadingSchemas: false,
    schemaDataMap: {},
    activeSchema: null,
    selectedSchemas: [],
    needsSchemaSelection: false,
    selectedDatabases: [],
    databaseDataMap: {},
    nestedDatabaseDataMap: {},
    allDatabasesMode: false,
    isConnecting: false,
    isConnected: false,
});

export const DatabaseProvider = ({children}: {children: ReactNode}) => {
    const client = useTabularisClient();
    const {settings} = useSettings();
    const {showToast} = useToast();
    const {t} = useTranslation();
    const [activeConnectionId, setActiveConnectionId] = useState<string | null>(null);
    const [openConnectionIds, setOpenConnectionIds] = useState<string[]>([]);
    const [connectionDataMap, setConnectionDataMap] = useState<Record<string, ConnectionData>>({});
    const [activeTable, setActiveTable] = useState<string | null>(null);
    const [connections, setConnections] = useState<SavedConnection[]>([]);
    const [connectionGroups, setConnectionGroups] = useState<ConnectionGroup[]>([]);
    const [isLoadingConnections, setIsLoadingConnections] = useState(false);
    const connectionsLoadRef = useRef<Promise<void> | null>(null);
    const connectionsLoadedRef = useRef(false);
    const connectionsLoadVersionRef = useRef(0);
    // Connection ids open anywhere in the app (shared backend, all windows).
    // Kept in sync via the `connections:active-changed` broadcast so each window
    // can show accurate cross-window connection status.
    const [globallyOpenConnectionIds, setGloballyOpenConnectionIds] = useState<string[]>([]);

    // Refs used in the plugin-disable effect to avoid stale closures
    const openConnectionIdsRef = useRef(openConnectionIds);
    openConnectionIdsRef.current = openConnectionIds;
    const connectionDataMapRef = useRef(connectionDataMap);
    connectionDataMapRef.current = connectionDataMap;
    // Bumped when the user sets or clears a default, so a schema-selection
    // save that started earlier cannot persist over that choice.
    const defaultChoiceRevisionRef = useRef<Record<string, number>>({});
    const connectionAttemptsRef = useRef(new Map<string, symbol>());
    const prevActiveExtRef = useRef<string[] | undefined>(undefined);

    const getActiveConnectionData = useCallback((): ConnectionData | undefined => {
        if (!activeConnectionId) return undefined;
        return connectionDataMap[activeConnectionId];
    }, [activeConnectionId, connectionDataMap]);

    const activeData = getActiveConnectionData();

    const activeDriver = activeData?.driver ?? null;
    const activeReadOnly = connections.find((connection) => connection.id === activeConnectionId)
        ?.params.read_only;
    const activeCapabilities = useMemo(
        () => effectiveConnectionCapabilities(activeData?.capabilities ?? null, activeReadOnly),
        [activeData?.capabilities, activeReadOnly],
    );
    const activeConnectionName = activeData?.connectionName ?? null;
    const activeDatabaseName = activeData?.databaseName ?? null;
    const tables = activeData?.tables ?? [];
    const views = activeData?.views ?? [];
    const routines = activeData?.routines ?? [];
    const triggers = activeData?.triggers ?? [];
    const isLoadingTables = activeData?.isLoadingTables ?? false;
    const isLoadingViews = activeData?.isLoadingViews ?? false;
    const isLoadingRoutines = activeData?.isLoadingRoutines ?? false;
    const isLoadingTriggers = activeData?.isLoadingTriggers ?? false;
    const routineError = activeData?.routineError ?? null;
    const schemas = activeData?.schemas ?? [];
    const isLoadingSchemas = activeData?.isLoadingSchemas ?? false;
    const schemaDataMap = activeData?.schemaDataMap ?? {};
    const activeSchema = activeData?.activeSchema ?? null;
    // Materialized views are schema-scoped (Postgres only), so resolve them from
    // the active schema rather than the connection level (where they never load).
    const materializedViews = activeSchema
        ? (schemaDataMap[activeSchema]?.materializedViews ?? [])
        : [];
    const selectedSchemas = activeData?.selectedSchemas ?? [];
    const needsSchemaSelection = activeData?.needsSchemaSelection ?? false;
    const selectedDatabases = useMemo(
        () => activeData?.selectedDatabases ?? [],
        [activeData?.selectedDatabases],
    );
    const databaseDataMap = activeData?.databaseDataMap ?? {};
    const nestedDatabaseDataMap = activeData?.nestedDatabaseDataMap ?? {};

    useEffect(() => {
        const updateTitle = async () => {
            try {
                let title = 'tabularis';
                if (activeConnectionName && activeDatabaseName) {
                    const schemaSuffix =
                        activeSchema && activeCapabilities?.schemas === true
                            ? `/${activeSchema}`
                            : '';
                    const dbDisplay = usesMultiDatabaseLayout(activeCapabilities, selectedDatabases)
                        ? (activeSchema ?? activeDatabaseName)
                        : activeDatabaseName;
                    title = `tabularis - ${activeConnectionName} (${dbDisplay}${schemaSuffix})`;
                }
                if (detectPlatformEnvironment() === 'tauri') {
                    await invoke('set_window_title', {title});
                } else {
                    document.title = title;
                }
            } catch (e) {
                console.error('Failed to update window title', e);
            }
        };
        updateTitle();
    }, [
        activeConnectionName,
        activeDatabaseName,
        activeSchema,
        activeCapabilities,
        selectedDatabases,
    ]);

    const updateConnectionData = useCallback(
        (connectionId: string, updates: Partial<ConnectionData>) => {
            setConnectionDataMap((prev) => ({
                ...prev,
                [connectionId]: {
                    ...prev[connectionId],
                    ...updates,
                },
            }));
        },
        [],
    );

    const persistSchemaPreference = useCallback(
        (connectionId: string, schema: string | null, database?: string) => {
            client
                .call('set_schema_preference', {
                    connectionId,
                    schema: schema ?? '',
                    ...(database ? {database} : {}),
                })
                .catch((e) => console.error('Failed to persist default schema:', e));
        },
        [client],
    );

    /**
     * Applies a patch to one database's `NestedDatabaseData` within a
     * connection's `nestedDatabaseDataMap`, reading the current value from the
     * live `setConnectionDataMap` snapshot rather than a closure-captured
     * `connectionDataMap`. Several nested-database updates for the same
     * database can be queued back-to-back within one gesture (e.g. confirming
     * a schema selection immediately kicks off loading it) — using a plain
     * `updateConnectionData` call for each would race: every call rebuilds the
     * whole `nestedDatabaseDataMap` from its own stale closure, so a later call
     * can silently undo an earlier one's change (e.g. reverting
     * `needsSchemaSelection` back to `true` right after it was cleared).
     * Accepting a patch or an updater function keeps every write anchored to
     * the latest pending state instead.
     */
    const updateNestedDatabaseData = useCallback(
        (
            connectionId: string,
            database: string,
            patch:
                | Partial<NestedDatabaseData>
                | ((current: NestedDatabaseData) => Partial<NestedDatabaseData>),
        ) => {
            setConnectionDataMap((prev) => {
                const connData = prev[connectionId];
                if (!connData) return prev;
                const currentNested =
                    connData.nestedDatabaseDataMap[database] ?? EMPTY_NESTED_DATABASE_DATA;
                const resolvedPatch = typeof patch === 'function' ? patch(currentNested) : patch;
                return {
                    ...prev,
                    [connectionId]: {
                        ...connData,
                        nestedDatabaseDataMap: {
                            ...connData.nestedDatabaseDataMap,
                            [database]: {
                                ...currentNested,
                                ...resolvedPatch,
                            },
                        },
                    },
                };
            });
        },
        [],
    );

    /**
     * Newest read of each nested database's schema list, keyed by connection
     * and database. A manual Refresh and a `schema-changed` refresh read the
     * same list, and the Refresh waits on saved preferences before it writes,
     * so the older read can finish last and put an outdated list back.
     */
    const nestedSchemaReadsRef = useRef(new Map<string, number>());
    /** Marks a new read of a nested schema list; the result says whether it is still the newest. */
    const startNestedSchemaRead = useCallback((connectionId: string, database: string) => {
        const key = JSON.stringify([connectionId, database]);
        const ticket = (nestedSchemaReadsRef.current.get(key) ?? 0) + 1;
        nestedSchemaReadsRef.current.set(key, ticket);
        return () => nestedSchemaReadsRef.current.get(key) === ticket;
    }, []);

    /**
     * Applies a patch to one database's `SchemaData` within a connection's
     * `databaseDataMap`, reading the current value from the live
     * `setConnectionDataMap` snapshot. A refresh awaits several requests, and
     * `schema-changed` can refresh every loaded database at once, so rebuilding
     * the whole map from a closure captured before the await would let the last
     * response to land drop every other database's result. Does nothing when the
     * connection is gone by the time the write lands.
     */
    const updateDatabaseData = useCallback(
        (
            connectionId: string,
            database: string,
            patch: Partial<SchemaData> | ((current: SchemaData) => Partial<SchemaData>),
        ) => {
            setConnectionDataMap((prev) => {
                const connData = prev[connectionId];
                if (!connData) return prev;
                const current = connData.databaseDataMap[database] ?? EMPTY_SCHEMA_DATA;
                const resolvedPatch = typeof patch === 'function' ? patch(current) : patch;
                return {
                    ...prev,
                    [connectionId]: {
                        ...connData,
                        databaseDataMap: {
                            ...connData.databaseDataMap,
                            [database]: {...current, ...resolvedPatch},
                        },
                    },
                };
            });
        },
        [],
    );

    /**
     * Applies a patch to one schema's `SchemaData` within a connection's
     * `schemaDataMap`, reading the current value from the live
     * `setConnectionDataMap` snapshot rather than a closure-captured
     * `connectionDataMap`. Loading or refreshing several schemas at once (e.g.
     * confirming "Select All" in the schema picker) runs one request per schema
     * concurrently; rebuilding the whole map from a stale closure on each write
     * made the last response to land drop every other schema's data, so the
     * first schema showed no tables until it was refreshed. Does nothing when
     * the connection is gone by the time the write lands.
     */
    const updateSchemaData = useCallback(
        (
            connectionId: string,
            schema: string,
            patch: Partial<SchemaData> | ((current: SchemaData) => Partial<SchemaData>),
        ) => {
            setConnectionDataMap((prev) => {
                const connData = prev[connectionId];
                if (!connData) return prev;
                const current = connData.schemaDataMap[schema] ?? EMPTY_SCHEMA_DATA;
                const resolvedPatch = typeof patch === 'function' ? patch(current) : patch;
                return {
                    ...prev,
                    [connectionId]: {
                        ...connData,
                        schemaDataMap: {
                            ...connData.schemaDataMap,
                            [schema]: {...current, ...resolvedPatch},
                        },
                    },
                };
            });
        },
        [],
    );

    const handleRoutineMetadataError = useCallback(
        (error: unknown, schema?: string) => {
            const details = toErrorMessage(error);
            const message = schema
                ? t('sidebar.routineMetadataLoadErrorFor', {schema})
                : t('sidebar.routineMetadataLoadError');

            console.error(`Failed to load routines${schema ? ` for ${schema}` : ''}:`, error);
            showToast(`${message} ${details}`, {
                title: t('common.error'),
                kind: 'error',
            });
        },
        [showToast, t],
    );

    // Re-runs the same reconciliation that happens on connect (#518), for a
    // connection that's already open. Lets a user recover from a database dropped
    // mid-session without having to disconnect and reconnect.
    //
    // `notifyWhenUnchanged` tells the user the list was already up to date. That
    // closes the loop for someone who pressed refresh, but it is noise when the
    // reconciliation was triggered automatically (#525) — nobody asked, so
    // silence is the right answer when there is nothing to report.
    const refreshDatabaseSelection = useCallback(
        async (
            connectionId: string,
            {notifyWhenUnchanged = true}: {notifyWhenUnchanged?: boolean} = {},
        ) => {
            const conn = connections.find((c) => c.id === connectionId);
            const data = connectionDataMap[connectionId];
            const current = data?.selectedDatabases ?? [];
            if (!conn || current.length === 0) return;

            // "All databases" mode: the server list IS the selection — replace it
            // wholesale (nothing is persisted) so new databases appear and dropped
            // ones disappear.
            if (data?.allDatabasesMode) {
                try {
                    const available = await client.call('get_available_databases', {connectionId});
                    const added = available.filter((db) => !current.includes(db));
                    const removed = current.filter((db) => !available.includes(db));
                    if (added.length > 0 || removed.length > 0) {
                        const prunedDataMap = Object.fromEntries(
                            Object.entries(data.databaseDataMap).filter(([db]) =>
                                available.includes(db),
                            ),
                        );
                        updateConnectionData(connectionId, {
                            selectedDatabases: available,
                            databaseDataMap: prunedDataMap,
                        });
                        const changes = [
                            ...added.map((db) => `+${db}`),
                            ...removed.map((db) => `-${db}`),
                        ].join(', ');
                        showToast(t('sidebar.allDatabasesRefreshed', {names: changes}), {
                            title: t('sidebar.databaseSelectionUpdated'),
                            kind: 'info',
                        });
                    } else if (notifyWhenUnchanged) {
                        showToast(t('sidebar.databaseListUpToDate'), {kind: 'info'});
                    }
                } catch (e) {
                    console.error('Failed to refresh database list:', e);
                    showToast(String(e), {kind: 'error'});
                }
                return;
            }

            try {
                const available = await client.call('get_available_databases', {connectionId});

                // Same guard as the connect-time reconciliation: an incomplete server
                // list (e.g. restricted privileges) must not be mistaken for missing
                // databases.
                if (!available.includes(current[0])) {
                    console.warn(
                        'Skipping database selection reconciliation: server list does not include the primary database',
                    );
                    return;
                }

                const {selection, removed} = reconcileDatabaseSelection(current, available);
                if (removed.length > 0) {
                    // NOTE: if this shrinks the selection down to a single database, the
                    // sidebar correctly switches to the single-database layout (it derives
                    // that from selectedDatabases.length), but the remaining database's
                    // table list is not re-loaded through the single-db code path the way
                    // connect() does it. Same gap as connect-time reconciliation would
                    // have if triggered outside of connect() - flagging rather than
                    // guessing at a fix here.
                    updateConnectionData(connectionId, {selectedDatabases: selection});
                    client
                        .call('set_selected_databases', {
                            connectionId,
                            databases: selection,
                        })
                        .catch((e) =>
                            console.error('Failed to persist reconciled database selection:', e),
                        );
                    showToast(t('sidebar.droppedDatabasesRemoved', {names: removed.join(', ')}), {
                        title: t('sidebar.databaseSelectionUpdated'),
                        kind: 'warning',
                    });
                    client
                        .call('log_frontend_event', {
                            level: 'warn',
                            message: `Connection "${conn.name}": removed ${removed.join(', ')} from the database selection (no longer on the server)`,
                        })
                        .catch(() => {});
                } else {
                    if (notifyWhenUnchanged) {
                        showToast(t('sidebar.databaseListUpToDate'), {kind: 'info'});
                    }
                }
            } catch (e) {
                console.error('Failed to refresh database selection:', e);
                showToast(String(e), {kind: 'error'});
            }
        },
        [client, connections, connectionDataMap, updateConnectionData, showToast, t],
    );

    // Lets the listener below subscribe once: `refreshDatabaseSelection` is
    // recreated whenever connection state changes, so depending on it directly
    // would tear the subscription down and rebuild it constantly, with a window
    // in between where an event would be missed.
    const refreshDatabaseSelectionRef = useRef(refreshDatabaseSelection);
    refreshDatabaseSelectionRef.current = refreshDatabaseSelection;

    const refreshTables = async (targetConnectionId?: string) => {
        const connId = targetConnectionId ?? activeConnectionId;
        if (!connId) return;
        // A reload says the schema may have changed: completion reads its
        // columns and foreign keys again instead of serving what it cached.
        clearAutocompleteCache(connId);
        updateConnectionData(connId, {isLoadingTables: true});
        try {
            const result = await client.call('get_tables', {connectionId: connId});
            updateConnectionData(connId, {tables: result, isLoadingTables: false});
        } catch (e) {
            console.error('Failed to refresh tables:', e);
            updateConnectionData(connId, {isLoadingTables: false, error: toErrorMessage(e)});
        }
    };

    const refreshViews = async (targetConnectionId?: string) => {
        const connId = targetConnectionId ?? activeConnectionId;
        if (!connId) return;
        updateConnectionData(connId, {isLoadingViews: true});
        try {
            const result = await loadOptionalMetadata(
                connectionDataMap[connId]?.metadata?.capabilities.views,
                () => client.call('get_views', {connectionId: connId}),
                [],
            );
            updateConnectionData(connId, {views: result, isLoadingViews: false});
        } catch (e) {
            console.error('Failed to refresh views:', e);
            updateConnectionData(connId, {isLoadingViews: false, error: toErrorMessage(e)});
        }
    };

    const refreshRoutines = async (targetConnectionId?: string) => {
        const connId = targetConnectionId ?? activeConnectionId;
        if (!connId) return;
        updateConnectionData(connId, {isLoadingRoutines: true});
        try {
            const result = await loadOptionalMetadata(
                connectionDataMap[connId]?.metadata?.capabilities.routines,
                () => client.call('get_routines', {connectionId: connId}),
                [],
            );
            updateConnectionData(connId, {
                routines: result,
                isLoadingRoutines: false,
                routineError: undefined,
            });
        } catch (e) {
            handleRoutineMetadataError(e);
            updateConnectionData(connId, {
                isLoadingRoutines: false,
                routineError: toErrorMessage(e),
            });
        }
    };

    const refreshTriggers = async (targetConnectionId?: string) => {
        const connId = targetConnectionId ?? activeConnectionId;
        if (!connId) return;
        updateConnectionData(connId, {isLoadingTriggers: true});
        try {
            const result = await loadOptionalMetadata(
                connectionDataMap[connId]?.metadata?.capabilities.triggers,
                () => client.call('get_triggers', {connectionId: connId}),
                [],
            );
            updateConnectionData(connId, {triggers: result, isLoadingTriggers: false});
        } catch (e) {
            console.error('Failed to refresh triggers:', e);
            updateConnectionData(connId, {isLoadingTriggers: false, error: toErrorMessage(e)});
        }
    };

    const loadSchemaData = useCallback(
        async (schema: string, targetConnectionId?: string) => {
            const connId = targetConnectionId ?? activeConnectionId;
            if (!connId) return;

            const currentData = connectionDataMap[connId];
            if (!currentData) return;

            const existingSchemaData = currentData.schemaDataMap[schema];
            if (existingSchemaData?.isLoaded || existingSchemaData?.isLoading) return;

            updateSchemaData(connId, schema, {...EMPTY_SCHEMA_DATA, isLoading: true});

            try {
                const [
                    tablesResult,
                    viewsResult,
                    materializedViewsResult,
                    routineMetadata,
                    triggersResult,
                ] = await Promise.all([
                    client.call('get_tables', {connectionId: connId, schema}),
                    loadOptionalMetadata(
                        currentData.metadata?.capabilities.views,
                        () => client.call('get_views', {connectionId: connId, schema}),
                        [] as ViewInfo[],
                    ),
                    currentData.capabilities?.materialized_views
                        ? client
                              .call('get_materialized_views', {connectionId: connId, schema})
                              .catch(() => [] as ViewInfo[])
                        : Promise.resolve([] as ViewInfo[]),
                    loadOptionalMetadata(
                        currentData.metadata?.capabilities.routines,
                        () =>
                            getRoutinesOrEmpty(client, connId, schema, handleRoutineMetadataError),
                        {routines: []},
                    ),
                    loadOptionalMetadata(
                        currentData.metadata?.capabilities.triggers,
                        () =>
                            client
                                .call('get_triggers', {connectionId: connId, schema})
                                .catch(() => [] as TriggerInfo[]),
                        [] as TriggerInfo[],
                    ),
                ]);

                updateSchemaData(connId, schema, {
                    tables: tablesResult,
                    views: viewsResult,
                    materializedViews: materializedViewsResult,
                    routines: routineMetadata.routines,
                    triggers: triggersResult,
                    routineError: routineMetadata.error,
                    isLoading: false,
                    isLoaded: true,
                });
            } catch (e) {
                console.error(`Failed to load schema data for ${schema}:`, e);
                updateSchemaData(connId, schema, {...EMPTY_SCHEMA_DATA, isLoaded: true});
            }
        },
        [
            client,
            activeConnectionId,
            connectionDataMap,
            updateSchemaData,
            handleRoutineMetadataError,
        ],
    );

    const refreshSchemaData = useCallback(
        async (schema: string, targetConnectionId?: string) => {
            const connId = targetConnectionId ?? activeConnectionId;
            if (!connId) return;

            const currentData = connectionDataMap[connId];
            if (!currentData) return;

            clearAutocompleteCache(connId);
            updateSchemaData(connId, schema, {isLoading: true});

            try {
                const [
                    tablesResult,
                    viewsResult,
                    materializedViewsResult,
                    routineMetadata,
                    triggersResult,
                ] = await Promise.all([
                    client.call('get_tables', {connectionId: connId, schema}),
                    loadOptionalMetadata(
                        currentData.metadata?.capabilities.views,
                        () => client.call('get_views', {connectionId: connId, schema}),
                        [] as ViewInfo[],
                    ),
                    currentData.capabilities?.materialized_views
                        ? client
                              .call('get_materialized_views', {connectionId: connId, schema})
                              .catch(() => [] as ViewInfo[])
                        : Promise.resolve([] as ViewInfo[]),
                    loadOptionalMetadata(
                        currentData.metadata?.capabilities.routines,
                        () =>
                            getRoutinesOrEmpty(client, connId, schema, handleRoutineMetadataError),
                        {routines: []},
                    ),
                    loadOptionalMetadata(
                        currentData.metadata?.capabilities.triggers,
                        () =>
                            client
                                .call('get_triggers', {connectionId: connId, schema})
                                .catch(() => [] as TriggerInfo[]),
                        [] as TriggerInfo[],
                    ),
                ]);

                updateSchemaData(connId, schema, {
                    tables: tablesResult,
                    views: viewsResult,
                    materializedViews: materializedViewsResult,
                    routines: routineMetadata.routines,
                    triggers: triggersResult,
                    routineError: routineMetadata.error,
                    isLoading: false,
                    isLoaded: true,
                });
            } catch (e) {
                console.error(`Failed to refresh schema data for ${schema}:`, e);
                updateSchemaData(connId, schema, {isLoading: false});
            }
        },
        [
            client,
            activeConnectionId,
            connectionDataMap,
            updateSchemaData,
            handleRoutineMetadataError,
        ],
    );

    const loadDatabaseData = useCallback(
        async (database: string, targetConnectionId?: string) => {
            const connId = targetConnectionId ?? activeConnectionId;
            if (!connId) return;

            const currentData = connectionDataMap[connId];
            if (!currentData) return;

            const existing = currentData.databaseDataMap[database];
            if (existing?.isLoaded || existing?.isLoading) return;

            updateConnectionData(connId, {
                databaseDataMap: {
                    ...currentData.databaseDataMap,
                    [database]: {
                        tables: [],
                        views: [],
                        routines: [],
                        triggers: [],
                        isLoading: true,
                        isLoaded: false,
                    },
                },
            });

            try {
                const [tablesResult, viewsResult, routineMetadata, triggersResult] =
                    await Promise.all([
                        client.call('get_tables', {connectionId: connId, schema: database}),
                        loadOptionalMetadata(
                            currentData.metadata?.capabilities.views,
                            () =>
                                client.call('get_views', {connectionId: connId, schema: database}),
                            [] as ViewInfo[],
                        ),
                        loadOptionalMetadata(
                            currentData.metadata?.capabilities.routines,
                            () =>
                                getRoutinesOrEmpty(
                                    client,
                                    connId,
                                    database,
                                    handleRoutineMetadataError,
                                ),
                            {routines: []},
                        ),
                        loadOptionalMetadata(
                            currentData.metadata?.capabilities.triggers,
                            () =>
                                client
                                    .call('get_triggers', {connectionId: connId, schema: database})
                                    .catch(() => [] as TriggerInfo[]),
                            [] as TriggerInfo[],
                        ),
                    ]);

                const freshData = connectionDataMap[connId];
                if (freshData) {
                    updateConnectionData(connId, {
                        databaseDataMap: {
                            ...freshData.databaseDataMap,
                            [database]: {
                                tables: tablesResult,
                                views: viewsResult,
                                routines: routineMetadata.routines,
                                triggers: triggersResult,
                                routineError: routineMetadata.error,
                                isLoading: false,
                                isLoaded: true,
                            },
                        },
                    });
                }
            } catch (e) {
                console.error(`Failed to load database data for ${database}:`, e);
                const freshData = connectionDataMap[connId];
                if (freshData) {
                    updateConnectionData(connId, {
                        databaseDataMap: {
                            ...freshData.databaseDataMap,
                            [database]: {
                                tables: [],
                                views: [],
                                routines: [],
                                triggers: [],
                                isLoading: false,
                                isLoaded: true,
                            },
                        },
                    });
                }
            }
        },
        [
            client,
            activeConnectionId,
            connectionDataMap,
            updateConnectionData,
            handleRoutineMetadataError,
        ],
    );

    const refreshDatabaseData = useCallback(
        async (database: string, targetConnectionId?: string) => {
            const connId = targetConnectionId ?? activeConnectionId;
            if (!connId) return;

            const currentData = connectionDataMap[connId];
            if (!currentData) return;

            clearAutocompleteCache(connId);
            updateDatabaseData(connId, database, {isLoading: true});

            try {
                const [tablesResult, viewsResult, routineMetadata, triggersResult] =
                    await Promise.all([
                        client.call('get_tables', {connectionId: connId, schema: database}),
                        loadOptionalMetadata(
                            currentData.metadata?.capabilities.views,
                            () =>
                                client.call('get_views', {connectionId: connId, schema: database}),
                            [] as ViewInfo[],
                        ),
                        loadOptionalMetadata(
                            currentData.metadata?.capabilities.routines,
                            () =>
                                getRoutinesOrEmpty(
                                    client,
                                    connId,
                                    database,
                                    handleRoutineMetadataError,
                                ),
                            {routines: []},
                        ),
                        loadOptionalMetadata(
                            currentData.metadata?.capabilities.triggers,
                            () =>
                                client
                                    .call('get_triggers', {connectionId: connId, schema: database})
                                    .catch(() => [] as TriggerInfo[]),
                            [] as TriggerInfo[],
                        ),
                    ]);

                updateDatabaseData(connId, database, {
                    tables: tablesResult,
                    views: viewsResult,
                    routines: routineMetadata.routines,
                    triggers: triggersResult,
                    routineError: routineMetadata.error,
                    isLoading: false,
                    isLoaded: true,
                });
            } catch (e) {
                console.error(`Failed to refresh database data for ${database}:`, e);
                updateDatabaseData(connId, database, {isLoading: false});
            }
        },
        [
            client,
            activeConnectionId,
            connectionDataMap,
            updateDatabaseData,
            handleRoutineMetadataError,
        ],
    );

    const setSelectedSchemas = useCallback(
        async (newSchemas: string[], targetConnectionId?: string) => {
            const connId = targetConnectionId ?? activeConnectionId;
            if (!connId) return;

            const currentData = connectionDataMap[connId];
            if (!currentData) return;

            updateConnectionData(connId, {
                selectedSchemas: newSchemas,
                needsSchemaSelection: false,
            });
            const seenDefault = defaultChoiceRevisionRef.current[defaultChoiceKey(connId)] ?? 0;

            try {
                await client.call('set_selected_schemas', {
                    connectionId: connId,
                    schemas: newSchemas,
                });
            } catch (e) {
                console.error('Failed to persist selected schemas:', e);
            }

            for (const schema of newSchemas) {
                const existing = currentData.schemaDataMap[schema];
                if (!existing?.isLoaded && !existing?.isLoading) {
                    loadSchemaData(schema, connId);
                }
            }

            if (!currentData.activeSchema || !newSchemas.includes(currentData.activeSchema)) {
                const nextSchema = newSchemas[0] || null;
                updateConnectionData(connId, {activeSchema: nextSchema});
                if (
                    (defaultChoiceRevisionRef.current[defaultChoiceKey(connId)] ?? 0) ===
                    seenDefault
                ) {
                    persistSchemaPreference(connId, nextSchema);
                }
            }
        },
        [
            client,
            activeConnectionId,
            connectionDataMap,
            updateConnectionData,
            loadSchemaData,
            persistSchemaPreference,
        ],
    );

    const refreshSchemas = useCallback(
        async (targetConnectionId?: string) => {
            const connId = targetConnectionId ?? activeConnectionId;
            if (!connId) return [];
            const schemasResult = await client.call('get_schemas', {connectionId: connId});
            updateConnectionData(connId, {schemas: schemasResult});
            return schemasResult;
        },
        [client, activeConnectionId, updateConnectionData],
    );

    const loadNestedSchemaData = useCallback(
        async (database: string, schema: string, targetConnectionId?: string) => {
            const connId = targetConnectionId ?? activeConnectionId;
            if (!connId) return;

            const currentData = connectionDataMap[connId];
            if (!currentData) return;

            const currentNested =
                currentData.nestedDatabaseDataMap[database] ?? EMPTY_NESTED_DATABASE_DATA;
            const existingSchemaData = currentNested.schemaDataMap[schema];
            if (existingSchemaData?.isLoaded || existingSchemaData?.isLoading) return;

            updateNestedDatabaseData(connId, database, (nested) => ({
                schemaDataMap: {
                    ...nested.schemaDataMap,
                    [schema]: {
                        tables: [],
                        views: [],
                        routines: [],
                        triggers: [],
                        isLoading: true,
                        isLoaded: false,
                    },
                },
            }));

            try {
                const [
                    tablesResult,
                    viewsResult,
                    materializedViewsResult,
                    routineMetadata,
                    triggersResult,
                ] = await Promise.all([
                    client.call('get_tables', {connectionId: connId, schema, database}),
                    loadOptionalMetadata(
                        currentData.metadata?.capabilities.views,
                        () => client.call('get_views', {connectionId: connId, schema, database}),
                        [] as ViewInfo[],
                    ),
                    currentData.capabilities?.materialized_views
                        ? client
                              .call('get_materialized_views', {
                                  connectionId: connId,
                                  schema,
                                  database,
                              })
                              .catch(() => [] as ViewInfo[])
                        : Promise.resolve([] as ViewInfo[]),
                    loadOptionalMetadata(
                        currentData.metadata?.capabilities.routines,
                        () =>
                            getRoutinesOrEmpty(
                                client,
                                connId,
                                schema,
                                handleRoutineMetadataError,
                                database,
                            ),
                        {routines: []},
                    ),
                    loadOptionalMetadata(
                        currentData.metadata?.capabilities.triggers,
                        () =>
                            client
                                .call('get_triggers', {connectionId: connId, schema, database})
                                .catch(() => [] as TriggerInfo[]),
                        [] as TriggerInfo[],
                    ),
                ]);

                updateNestedDatabaseData(connId, database, (nested) => ({
                    schemaDataMap: {
                        ...nested.schemaDataMap,
                        [schema]: {
                            tables: tablesResult,
                            views: viewsResult,
                            materializedViews: materializedViewsResult,
                            routines: routineMetadata.routines,
                            triggers: triggersResult,
                            routineError: routineMetadata.error,
                            isLoading: false,
                            isLoaded: true,
                        },
                    },
                }));
            } catch (e) {
                console.error(`Failed to load schema data for ${database}.${schema}:`, e);
                updateNestedDatabaseData(connId, database, (nested) => ({
                    schemaDataMap: {
                        ...nested.schemaDataMap,
                        [schema]: {
                            tables: [],
                            views: [],
                            routines: [],
                            triggers: [],
                            isLoading: false,
                            isLoaded: true,
                        },
                    },
                }));
            }
        },
        [
            client,
            activeConnectionId,
            connectionDataMap,
            updateNestedDatabaseData,
            handleRoutineMetadataError,
        ],
    );

    const refreshNestedSchemaData = useCallback(
        async (database: string, schema: string, targetConnectionId?: string) => {
            const connId = targetConnectionId ?? activeConnectionId;
            if (!connId) return;

            const currentData = connectionDataMap[connId];
            if (!currentData) return;

            clearAutocompleteCache(connId);
            updateNestedDatabaseData(connId, database, (nested) => ({
                schemaDataMap: {
                    ...nested.schemaDataMap,
                    [schema]: {
                        ...(nested.schemaDataMap[schema] || {
                            tables: [],
                            views: [],
                            routines: [],
                            triggers: [],
                            isLoaded: false,
                        }),
                        isLoading: true,
                    },
                },
            }));

            try {
                const [
                    tablesResult,
                    viewsResult,
                    materializedViewsResult,
                    routineMetadata,
                    triggersResult,
                ] = await Promise.all([
                    client.call('get_tables', {connectionId: connId, schema, database}),
                    loadOptionalMetadata(
                        currentData.metadata?.capabilities.views,
                        () => client.call('get_views', {connectionId: connId, schema, database}),
                        [] as ViewInfo[],
                    ),
                    currentData.capabilities?.materialized_views
                        ? client
                              .call('get_materialized_views', {
                                  connectionId: connId,
                                  schema,
                                  database,
                              })
                              .catch(() => [] as ViewInfo[])
                        : Promise.resolve([] as ViewInfo[]),
                    loadOptionalMetadata(
                        currentData.metadata?.capabilities.routines,
                        () =>
                            getRoutinesOrEmpty(
                                client,
                                connId,
                                schema,
                                handleRoutineMetadataError,
                                database,
                            ),
                        {routines: []},
                    ),
                    loadOptionalMetadata(
                        currentData.metadata?.capabilities.triggers,
                        () =>
                            client
                                .call('get_triggers', {connectionId: connId, schema, database})
                                .catch(() => [] as TriggerInfo[]),
                        [] as TriggerInfo[],
                    ),
                ]);

                updateNestedDatabaseData(connId, database, (nested) => ({
                    schemaDataMap: {
                        ...nested.schemaDataMap,
                        [schema]: {
                            tables: tablesResult,
                            views: viewsResult,
                            materializedViews: materializedViewsResult,
                            routines: routineMetadata.routines,
                            triggers: triggersResult,
                            routineError: routineMetadata.error,
                            isLoading: false,
                            isLoaded: true,
                        },
                    },
                }));
            } catch (e) {
                console.error(`Failed to refresh schema data for ${database}.${schema}:`, e);
                updateNestedDatabaseData(connId, database, (nested) => ({
                    schemaDataMap: {
                        ...nested.schemaDataMap,
                        [schema]: {
                            ...(nested.schemaDataMap[schema] || {
                                tables: [],
                                views: [],
                                routines: [],
                                triggers: [],
                                isLoaded: false,
                            }),
                            isLoading: false,
                        },
                    },
                }));
            }
        },
        [
            client,
            activeConnectionId,
            connectionDataMap,
            updateNestedDatabaseData,
            handleRoutineMetadataError,
        ],
    );

    const setSelectedSchemasForDatabase = useCallback(
        async (database: string, newSchemas: string[], targetConnectionId?: string) => {
            const connId = targetConnectionId ?? activeConnectionId;
            if (!connId) return;

            const currentData = connectionDataMap[connId];
            if (!currentData) return;

            const currentNested =
                currentData.nestedDatabaseDataMap[database] ?? EMPTY_NESTED_DATABASE_DATA;

            const activeSchemaNeedsChange =
                !currentNested.activeSchema || !newSchemas.includes(currentNested.activeSchema);
            const nextSchema = activeSchemaNeedsChange
                ? newSchemas[0] || null
                : currentNested.activeSchema;

            updateNestedDatabaseData(connId, database, {
                selectedSchemas: newSchemas,
                needsSchemaSelection: false,
                activeSchema: nextSchema,
            });
            const seenDefault =
                defaultChoiceRevisionRef.current[defaultChoiceKey(connId, database)] ?? 0;

            try {
                await client.call('set_selected_schemas', {
                    connectionId: connId,
                    schemas: newSchemas,
                    database,
                });
            } catch (e) {
                console.error(`Failed to persist selected schemas for ${database}:`, e);
            }

            for (const schema of newSchemas) {
                const existing = currentNested.schemaDataMap[schema];
                if (!existing?.isLoaded && !existing?.isLoading) {
                    loadNestedSchemaData(database, schema, connId);
                }
            }

            if (
                activeSchemaNeedsChange &&
                (defaultChoiceRevisionRef.current[defaultChoiceKey(connId, database)] ?? 0) ===
                    seenDefault
            ) {
                persistSchemaPreference(connId, nextSchema, database);
            }
        },
        [
            client,
            activeConnectionId,
            connectionDataMap,
            updateNestedDatabaseData,
            loadNestedSchemaData,
            persistSchemaPreference,
        ],
    );

    /**
     * Fetches the schema list for one database of a schema-based multi-db
     * connection, then applies its saved selection/preference (or marks
     * `needsSchemaSelection` when there is none), mirroring `connect()`'s own
     * schema-based branch but scoped to a single database.
     */
    const loadNestedSchemas = useCallback(
        async (database: string, targetConnectionId?: string, force = false) => {
            const connId = targetConnectionId ?? activeConnectionId;
            if (!connId) return;

            const currentData = connectionDataMap[connId];
            if (!currentData) return;

            const currentNested =
                currentData.nestedDatabaseDataMap[database] ?? EMPTY_NESTED_DATABASE_DATA;
            // `schemasLoaded` only means "loaded at least once" — without `force`,
            // this is the normal lazy-load-on-first-expand guard. The database
            // row's own Refresh button passes `force: true` so it can pick up a
            // schema created after the first load (e.g. via a console), which
            // `schemasLoaded` would otherwise make a permanent no-op.
            if ((currentNested.schemasLoaded && !force) || currentNested.isLoadingSchemas) return;

            updateNestedDatabaseData(connId, database, {isLoadingSchemas: true});
            const isNewestRead = startNestedSchemaRead(connId, database);

            try {
                const schemasResult = await client.call('get_schemas', {
                    connectionId: connId,
                    database,
                });

                let savedSelection: string[] = [];
                try {
                    savedSelection = await client.call('get_selected_schemas', {
                        connectionId: connId,
                        database,
                    });
                } catch {
                    // Ignore - no saved selection exists yet
                }

                const validSelection = savedSelection.filter((s) => schemasResult.includes(s));

                // A newer read of the list wins: this one still settles the
                // loading flag and the selection, but leaves the list alone.
                if (validSelection.length === 0) {
                    updateNestedDatabaseData(connId, database, {
                        ...(isNewestRead() ? {schemas: schemasResult} : {}),
                        schemasLoaded: true,
                        isLoadingSchemas: false,
                        selectedSchemas: [],
                        needsSchemaSelection: true,
                    });
                    return;
                }

                let preferredSchema = validSelection[0];
                try {
                    const saved = await client.call('get_schema_preference', {
                        connectionId: connId,
                        database,
                    });
                    if (saved && validSelection.includes(saved)) {
                        preferredSchema = saved;
                    }
                } catch {
                    // Ignore - no saved preference exists yet
                }

                updateNestedDatabaseData(connId, database, {
                    ...(isNewestRead() ? {schemas: schemasResult} : {}),
                    schemasLoaded: true,
                    isLoadingSchemas: false,
                    selectedSchemas: validSelection,
                    needsSchemaSelection: false,
                    activeSchema: preferredSchema,
                });

                const existingSchemaData = currentNested.schemaDataMap[preferredSchema];
                if (!existingSchemaData?.isLoaded && !existingSchemaData?.isLoading) {
                    loadNestedSchemaData(database, preferredSchema, connId);
                }
            } catch (e) {
                console.error(`Failed to fetch schemas for database ${database}:`, e);
                updateNestedDatabaseData(connId, database, {
                    isLoadingSchemas: false,
                    schemasLoaded: true,
                    ...(isNewestRead() ? {schemas: []} : {}),
                });
            }
        },
        [
            client,
            activeConnectionId,
            connectionDataMap,
            updateNestedDatabaseData,
            startNestedSchemaRead,
            loadNestedSchemaData,
        ],
    );

    const setSelectedDatabases = useCallback(
        (newDatabases: string[], targetConnectionId?: string) => {
            const connId = targetConnectionId ?? activeConnectionId;
            if (!connId) return;
            const currentData = connectionDataMap[connId];
            if (!currentData) return;

            if (currentData.capabilities?.schemas === true) {
                // Schema-based multi-db (PostgreSQL): drop cached data for databases
                // that left the selection, then lazily fetch schemas for any newly
                // selected database.
                const prunedNestedMap = Object.fromEntries(
                    Object.entries(currentData.nestedDatabaseDataMap).filter(([db]) =>
                        newDatabases.includes(db),
                    ),
                );

                updateConnectionData(connId, {
                    selectedDatabases: newDatabases,
                    nestedDatabaseDataMap: prunedNestedMap,
                    allDatabasesMode: false,
                });

                if (newDatabases.length > 0) {
                    client
                        .call('set_selected_databases', {
                            connectionId: connId,
                            databases: newDatabases,
                        })
                        .catch((e) => console.error('Failed to persist selected databases:', e));
                }

                for (const db of newDatabases) {
                    const existing = currentData.nestedDatabaseDataMap[db];
                    if (!existing?.schemasLoaded && !existing?.isLoadingSchemas) {
                        loadNestedSchemas(db, connId);
                    }
                }
                return;
            }

            // Drop cached data for databases that left the selection.
            const prunedDataMap = Object.fromEntries(
                Object.entries(currentData.databaseDataMap).filter(([db]) =>
                    newDatabases.includes(db),
                ),
            );

            const activeStillListed =
                !!currentData.activeSchema && newDatabases.includes(currentData.activeSchema);
            updateConnectionData(connId, {
                selectedDatabases: newDatabases,
                databaseDataMap: prunedDataMap,
                // Picking an explicit subset persists it and leaves "all databases"
                // mode; the connection modal is the way back.
                allDatabasesMode: false,
                // A default database that left Manage Databases must not stay the
                // database unqualified queries run against.
                activeSchema: activeStillListed ? currentData.activeSchema : null,
            });
            if (currentData.activeSchema && !activeStillListed) {
                persistSchemaPreference(connId, null);
            }

            if (newDatabases.length > 0) {
                client
                    .call('set_selected_databases', {
                        connectionId: connId,
                        databases: newDatabases,
                    })
                    .catch((e) => console.error('Failed to persist selected databases:', e));
            }

            for (const db of newDatabases) {
                const existing = currentData.databaseDataMap[db];
                if (!existing?.isLoaded && !existing?.isLoading) {
                    loadDatabaseData(db, connId);
                }
            }
        },
        [
            client,
            activeConnectionId,
            connectionDataMap,
            updateConnectionData,
            loadDatabaseData,
            loadNestedSchemas,
            persistSchemaPreference,
        ],
    );

    const setDefaultDatabase = useCallback(
        (name: string | null, database?: string, targetConnectionId?: string) => {
            const connId = targetConnectionId ?? activeConnectionId;
            if (!connId) return;
            if (!connectionDataMap[connId]) return;

            const choiceKey = defaultChoiceKey(connId, database);
            defaultChoiceRevisionRef.current[choiceKey] =
                (defaultChoiceRevisionRef.current[choiceKey] ?? 0) + 1;

            if (database) {
                updateNestedDatabaseData(connId, database, {activeSchema: name});
            } else {
                updateConnectionData(connId, {activeSchema: name});
            }
            persistSchemaPreference(connId, name, database);
        },
        [
            activeConnectionId,
            connectionDataMap,
            persistSchemaPreference,
            updateConnectionData,
            updateNestedDatabaseData,
        ],
    );

    const connect = async (connectionId: string, options?: {activate?: boolean}) => {
        const activate = options?.activate !== false;
        const attempt = Symbol(connectionId);
        connectionAttemptsRef.current.set(connectionId, attempt);
        const isCurrentAttempt = () => connectionAttemptsRef.current.get(connectionId) === attempt;
        const updateCurrentConnection = (id: string, updates: Partial<ConnectionData>) => {
            if (isCurrentAttempt()) updateConnectionData(id, updates);
        };
        // Capture previous state so we can restore it on failure
        const prevActiveConnectionId = activeConnectionId;

        // Set loading state synchronously before any await so UI reflects loading immediately
        if (!openConnectionIds.includes(connectionId)) {
            setOpenConnectionIds((prev) => [...prev, connectionId]);
        }

        setConnectionDataMap((prev) => ({
            ...prev,
            [connectionId]: {
                ...createEmptyConnectionData(),
                isConnecting: true,
                isConnected: false,
                isLoadingTables: true,
                isLoadingViews: true,
                isLoadingRoutines: true,
            },
        }));

        if (activate) {
            setActiveConnectionId(connectionId);
            setActiveTable(null);
        }

        try {
            const allConnections = await client.call('get_connections', undefined);
            const conn = allConnections.find((c) => c.id === connectionId);
            if (!conn) {
                throw new Error('Connection not found');
            }

            const driver = conn.params.driver;

            // Fetch driver manifest to access capabilities (driver-agnostic feature detection)
            let driverManifest: PluginManifest | null = null;
            try {
                driverManifest = await client.call('get_driver_manifest', {driverId: driver});
            } catch {
                // Manifest not found; capabilities will be null and features will degrade gracefully
            }

            let capabilities = driverManifest?.capabilities ?? null;
            const dbParam = conn.params.database; // string | string[]
            const primaryDb = getEffectiveDatabase(dbParam);

            updateCurrentConnection(connectionId, {
                driver,
                capabilities,
                usesConnectionMetadata: driverManifest?.connection_metadata === true,
                connectionName: conn.name,
                databaseName: primaryDb,
            });

            try {
                // By id: caller-supplied tests are blocked in managed mode.
                await client.call('open_saved_connection', {connectionId});
            } catch (testError) {
                const errorMsg = toErrorMessage(testError);
                updateCurrentConnection(connectionId, {
                    isConnecting: false,
                    isConnected: false,
                    isLoadingTables: false,
                    isLoadingViews: false,
                    isLoadingRoutines: false,
                    error: errorMsg,
                });
                setOpenConnectionIds((prev) => prev.filter((id) => id !== connectionId));
                throw new Error(errorMsg);
            }

            if (!isCurrentAttempt()) return;
            const metadata = driverManifest?.connection_metadata
                ? await client.call('get_connection_metadata', {connectionId})
                : null;
            if (!isCurrentAttempt()) return;
            if (metadata) {
                capabilities = metadata.capabilities;
                updateCurrentConnection(connectionId, {capabilities, metadata});
            }

            // Register for health-check pinging.
            await client.call('register_active_connection', {connectionId});

            // Whether this saved connection has explicitly opted into database
            // selection browsing — see hasOptedIntoDatabaseSelection for why this
            // isn't a plain capability check: an ordinary single-database Postgres
            // connection's `database` is indistinguishable from a one-element
            // selection unless the opt-in signal (array or empty string) is
            // checked explicitly.
            const optedIntoDbSelection = hasOptedIntoDatabaseSelection(capabilities, dbParam);
            const savedDbList = optedIntoDbSelection ? getDatabaseList(dbParam) : [];
            // Empty selection on a multi-db driver = "all databases" mode: the list
            // comes from the server on every connect, so databases created/dropped
            // outside the app show up without editing the connection.
            const allDatabasesMode = optedIntoDbSelection && savedDbList.length === 0;
            // `>= 1`, not `> 1`: a connection saved with a single database is still a
            // database *selection*, and `usesMultiDatabaseLayout` already accepts one.
            // Gating here at `> 1` left `selectedDatabases` empty for that case, so
            // the layout function's `>= 1` was unreachable and the sidebar lost the
            // manage/refresh controls — leaving no way to pick another database
            // without reopening the connection settings.
            let isMultiDb = savedDbList.length >= 1;
            let dbList = isMultiDb ? savedDbList : [];

            if (allDatabasesMode) {
                try {
                    dbList = await client.call('get_available_databases', {connectionId});
                    isMultiDb = dbList.length > 0;
                } catch (e) {
                    // Without a database list the connection is unusable (it has no
                    // default schema) — fail the connect with the real error.
                    const errorMsg = toErrorMessage(e);
                    updateCurrentConnection(connectionId, {
                        isConnecting: false,
                        isConnected: false,
                        isLoadingTables: false,
                        isLoadingViews: false,
                        isLoadingRoutines: false,
                        error: errorMsg,
                    });
                    setOpenConnectionIds((prev) => prev.filter((id) => id !== connectionId));
                    throw new Error(errorMsg);
                }
            } else if (isMultiDb) {
                // Reconcile the saved selection against the server so databases
                // dropped outside the app don't linger in the sidebar (#518).
                try {
                    const available = await client.call('get_available_databases', {connectionId});
                    // The primary database must exist while this connection is open: if
                    // the server list doesn't include it, the list is unreliable (e.g.
                    // filtered by privileges) and pruning from it would drop valid
                    // entries. This also guarantees the selection never ends up empty.
                    if (available.includes(dbList[0])) {
                        const {selection, removed} = reconcileDatabaseSelection(dbList, available);
                        if (removed.length > 0) {
                            dbList = selection;
                            isMultiDb = selection.length >= 1;
                            client
                                .call('set_selected_databases', {
                                    connectionId,
                                    databases: selection,
                                })
                                .catch((e) =>
                                    console.error(
                                        'Failed to persist reconciled database selection:',
                                        e,
                                    ),
                                );
                            showToast(
                                t('sidebar.droppedDatabasesRemoved', {names: removed.join(', ')}),
                                {
                                    title: t('sidebar.databaseSelectionUpdated'),
                                    kind: 'warning',
                                },
                            );
                            client
                                .call('log_frontend_event', {
                                    level: 'warn',
                                    message: `Connection "${conn.name}": removed ${removed.join(', ')} from the database selection (no longer on the server)`,
                                })
                                .catch(() => {});
                        }
                    } else {
                        console.warn(
                            'Skipping database selection reconciliation: server list does not include the primary database',
                        );
                    }
                } catch (e) {
                    // Server list unavailable: keep the saved selection.
                    console.error('Failed to reconcile database selection:', e);
                }
            }

            // Nested (database -> schema -> table) applies to schema-based
            // multi-db drivers (PostgreSQL); flat (database -> table) is
            // everything else that reaches here (MySQL).
            const isNestedMultiDb = isMultiDb && capabilities?.schemas === true;
            const isFlatMultiDb = isMultiDb && !isNestedMultiDb;

            if (isFlatMultiDb) {
                const firstDb = dbList[0] ?? '';

                // Pre-load first database inline
                let initialDbMap: Record<string, import('./DatabaseContext').SchemaData> = {};
                if (firstDb) {
                    try {
                        const [tablesResult, viewsResult, routineMetadata, triggersResult] =
                            await Promise.all([
                                client.call('get_tables', {connectionId, schema: firstDb}),
                                loadOptionalMetadata(
                                    metadata?.capabilities.views,
                                    () => client.call('get_views', {connectionId, schema: firstDb}),
                                    [] as ViewInfo[],
                                ),
                                loadOptionalMetadata(
                                    metadata?.capabilities.routines,
                                    () =>
                                        getRoutinesOrEmpty(
                                            client,
                                            connectionId,
                                            firstDb,
                                            handleRoutineMetadataError,
                                        ),
                                    {routines: []},
                                ),
                                loadOptionalMetadata(
                                    metadata?.capabilities.triggers,
                                    () =>
                                        client
                                            .call('get_triggers', {connectionId, schema: firstDb})
                                            .catch(() => [] as TriggerInfo[]),
                                    [] as TriggerInfo[],
                                ),
                            ]);
                        initialDbMap = {
                            [firstDb]: {
                                tables: tablesResult,
                                views: viewsResult,
                                routines: routineMetadata.routines,
                                triggers: triggersResult,
                                routineError: routineMetadata.error,
                                isLoading: false,
                                isLoaded: true,
                            },
                        };
                    } catch (e) {
                        console.error(`Failed to pre-load database ${firstDb}:`, e);
                    }
                }

                // A lone database is the default: the tree expands it, and leaving it
                // collapsed would put its tables one click further away than the flat
                // single-database layout this replaces. A saved preference wins when
                // it is still in the sidebar. A preference for a database that was
                // deselected is dropped, so reconnecting does not keep resolving
                // unqualified names there.
                let defaultDatabase: string | null =
                    dbList.length === 1 && firstDb ? firstDb : null;
                try {
                    const saved = await client.call('get_schema_preference', {connectionId});
                    if (saved && dbList.includes(saved)) {
                        defaultDatabase = saved;
                    } else if (saved) {
                        persistSchemaPreference(connectionId, defaultDatabase);
                    }
                } catch {
                    // No saved default database yet.
                }

                updateCurrentConnection(connectionId, {
                    selectedDatabases: dbList,
                    databaseDataMap: initialDbMap,
                    allDatabasesMode,
                    ...(allDatabasesMode ? {databaseName: firstDb} : {}),
                    activeSchema: defaultDatabase,
                    isLoadingTables: false,
                    isLoadingViews: false,
                    isLoadingRoutines: false,
                    isLoadingTriggers: false,
                    isConnecting: false,
                    isConnected: true,
                });
            } else if (isNestedMultiDb) {
                const firstDb = dbList[0] ?? '';

                // Pre-load the first database's schema list and its preferred (or
                // first selected) schema's tables, mirroring both the flat multi-db
                // preload above and the plain schema-only branch below, combined:
                // this driver needs both a database AND a schema picked before any
                // table data can be fetched.
                let initialNestedMap: Record<string, NestedDatabaseData> = {};

                if (firstDb) {
                    try {
                        const schemasResult = await client.call('get_schemas', {
                            connectionId,
                            database: firstDb,
                        });

                        let savedSelection: string[] = [];
                        try {
                            savedSelection = await client.call('get_selected_schemas', {
                                connectionId,
                                database: firstDb,
                            });
                        } catch {
                            // Ignore - no saved selection exists yet
                        }
                        const validSelection = savedSelection.filter((s) =>
                            schemasResult.includes(s),
                        );

                        if (validSelection.length > 0) {
                            let preferredSchema = validSelection[0];
                            try {
                                const saved = await client.call('get_schema_preference', {
                                    connectionId,
                                    database: firstDb,
                                });
                                if (saved && validSelection.includes(saved)) {
                                    preferredSchema = saved;
                                }
                            } catch {
                                // Ignore - no saved preference exists yet
                            }

                            const [
                                tablesResult,
                                viewsResult,
                                materializedViewsResult,
                                routineMetadata,
                                triggersResult,
                            ] = await Promise.all([
                                client.call('get_tables', {
                                    connectionId,
                                    schema: preferredSchema,
                                    database: firstDb,
                                }),
                                loadOptionalMetadata(
                                    metadata?.capabilities.views,
                                    () =>
                                        client.call('get_views', {
                                            connectionId,
                                            schema: preferredSchema,
                                            database: firstDb,
                                        }),
                                    [] as ViewInfo[],
                                ),
                                capabilities?.materialized_views
                                    ? client
                                          .call('get_materialized_views', {
                                              connectionId,
                                              schema: preferredSchema,
                                              database: firstDb,
                                          })
                                          .catch(() => [] as ViewInfo[])
                                    : Promise.resolve([] as ViewInfo[]),
                                loadOptionalMetadata(
                                    metadata?.capabilities.routines,
                                    () =>
                                        getRoutinesOrEmpty(
                                            client,
                                            connectionId,
                                            preferredSchema,
                                            handleRoutineMetadataError,
                                            firstDb,
                                        ),
                                    {routines: []},
                                ),
                                loadOptionalMetadata(
                                    metadata?.capabilities.triggers,
                                    () =>
                                        client
                                            .call('get_triggers', {
                                                connectionId,
                                                schema: preferredSchema,
                                                database: firstDb,
                                            })
                                            .catch(() => [] as TriggerInfo[]),
                                    [] as TriggerInfo[],
                                ),
                            ]);

                            initialNestedMap = {
                                [firstDb]: {
                                    schemas: schemasResult,
                                    schemasLoaded: true,
                                    isLoadingSchemas: false,
                                    selectedSchemas: validSelection,
                                    needsSchemaSelection: false,
                                    activeSchema: preferredSchema,
                                    schemaDataMap: {
                                        [preferredSchema]: {
                                            tables: tablesResult,
                                            views: viewsResult,
                                            materializedViews: materializedViewsResult,
                                            routines: routineMetadata.routines,
                                            triggers: triggersResult,
                                            routineError: routineMetadata.error,
                                            isLoading: false,
                                            isLoaded: true,
                                        },
                                    },
                                },
                            };
                        } else {
                            initialNestedMap = {
                                [firstDb]: {
                                    schemas: schemasResult,
                                    schemasLoaded: true,
                                    isLoadingSchemas: false,
                                    selectedSchemas: [],
                                    needsSchemaSelection: true,
                                    activeSchema: null,
                                    schemaDataMap: {},
                                },
                            };
                        }
                    } catch (e) {
                        console.error(`Failed to pre-load database ${firstDb}:`, e);
                    }
                }

                updateCurrentConnection(connectionId, {
                    selectedDatabases: dbList,
                    nestedDatabaseDataMap: initialNestedMap,
                    allDatabasesMode,
                    ...(allDatabasesMode ? {databaseName: firstDb} : {}),
                    isLoadingTables: false,
                    isLoadingViews: false,
                    isLoadingRoutines: false,
                    isLoadingTriggers: false,
                    isConnecting: false,
                    isConnected: true,
                });
            } else if (capabilities?.schemas === true) {
                updateCurrentConnection(connectionId, {isLoadingSchemas: true});

                try {
                    const schemasResult = await client.call('get_schemas', {connectionId});
                    updateCurrentConnection(connectionId, {schemas: schemasResult});

                    let savedSelection: string[] = [];
                    try {
                        savedSelection = await client.call('get_selected_schemas', {connectionId});
                    } catch {
                        // Ignore - no saved selection exists yet
                    }

                    const validSelection = savedSelection.filter((s) => schemasResult.includes(s));

                    if (validSelection.length > 0) {
                        let preferredSchema = validSelection[0];
                        try {
                            const saved = await client.call('get_schema_preference', {
                                connectionId,
                            });
                            if (saved && validSelection.includes(saved)) {
                                preferredSchema = saved;
                            }
                        } catch {
                            // Ignore - no saved preference exists yet
                        }

                        const [
                            tablesResult,
                            viewsResult,
                            materializedViewsResult,
                            routineMetadata,
                            triggersResult,
                        ] = await Promise.all([
                            client.call('get_tables', {connectionId, schema: preferredSchema}),
                            loadOptionalMetadata(
                                metadata?.capabilities.views,
                                () =>
                                    client.call('get_views', {
                                        connectionId,
                                        schema: preferredSchema,
                                    }),
                                [] as ViewInfo[],
                            ),
                            capabilities?.materialized_views
                                ? client
                                      .call('get_materialized_views', {
                                          connectionId,
                                          schema: preferredSchema,
                                      })
                                      .catch(() => [] as ViewInfo[])
                                : Promise.resolve([] as ViewInfo[]),
                            loadOptionalMetadata(
                                metadata?.capabilities.routines,
                                () =>
                                    getRoutinesOrEmpty(
                                        client,
                                        connectionId,
                                        preferredSchema,
                                        handleRoutineMetadataError,
                                    ),
                                {routines: []},
                            ),
                            loadOptionalMetadata(
                                metadata?.capabilities.triggers,
                                () =>
                                    client
                                        .call('get_triggers', {
                                            connectionId,
                                            schema: preferredSchema,
                                        })
                                        .catch(() => [] as TriggerInfo[]),
                                [] as TriggerInfo[],
                            ),
                        ]);

                        updateCurrentConnection(connectionId, {
                            selectedSchemas: validSelection,
                            needsSchemaSelection: false,
                            activeSchema: preferredSchema,
                            schemaDataMap: {
                                [preferredSchema]: {
                                    tables: tablesResult,
                                    views: viewsResult,
                                    materializedViews: materializedViewsResult,
                                    routines: routineMetadata.routines,
                                    triggers: triggersResult,
                                    routineError: routineMetadata.error,
                                    isLoading: false,
                                    isLoaded: true,
                                },
                            },
                            isLoadingSchemas: false,
                            isLoadingTables: false,
                            isLoadingViews: false,
                            isLoadingRoutines: false,
                            isLoadingTriggers: false,
                            isConnecting: false,
                            isConnected: true,
                        });
                    } else {
                        updateCurrentConnection(connectionId, {
                            selectedSchemas: [],
                            needsSchemaSelection: true,
                            isLoadingSchemas: false,
                            isLoadingTables: false,
                            isLoadingViews: false,
                            isLoadingRoutines: false,
                            isLoadingTriggers: false,
                            isConnecting: false,
                            isConnected: true,
                        });
                    }
                } catch (e) {
                    console.error('Failed to fetch schemas:', e);
                    updateCurrentConnection(connectionId, {
                        isLoadingSchemas: false,
                        isLoadingTables: false,
                        isLoadingViews: false,
                        isLoadingRoutines: false,
                        isLoadingTriggers: false,
                        isConnecting: false,
                        isConnected: true,
                        error: toErrorMessage(e),
                        schemas: [],
                        needsSchemaSelection: false,
                    });
                }
            } else {
                const [tablesResult, viewsResult, routineMetadata, triggersResult] =
                    await Promise.all([
                        client.call('get_tables', {connectionId}),
                        loadOptionalMetadata(
                            metadata?.capabilities.views,
                            () => client.call('get_views', {connectionId}),
                            [] as ViewInfo[],
                        ),
                        loadOptionalMetadata(
                            metadata?.capabilities.routines,
                            () =>
                                getRoutinesOrEmpty(
                                    client,
                                    connectionId,
                                    undefined,
                                    handleRoutineMetadataError,
                                ),
                            {routines: []},
                        ),
                        loadOptionalMetadata(
                            metadata?.capabilities.triggers,
                            () =>
                                client
                                    .call('get_triggers', {connectionId})
                                    .catch(() => [] as TriggerInfo[]),
                            [] as TriggerInfo[],
                        ),
                    ]);

                updateCurrentConnection(connectionId, {
                    tables: tablesResult,
                    views: viewsResult,
                    routines: routineMetadata.routines,
                    triggers: triggersResult,
                    routineError: routineMetadata.error,
                    isLoadingTables: false,
                    isLoadingViews: false,
                    isLoadingRoutines: false,
                    isLoadingTriggers: false,
                    isConnecting: false,
                    isConnected: true,
                });
            }
        } catch (error) {
            if (!isCurrentAttempt()) return;
            console.error('Failed to connect:', error);
            setConnectionDataMap((prev) => {
                const newMap = {...prev};
                delete newMap[connectionId];
                return newMap;
            });
            setOpenConnectionIds((prev) => prev.filter((id) => id !== connectionId));
            if (activate) {
                setActiveConnectionId((current) =>
                    current === connectionId ? prevActiveConnectionId : current,
                );
            }
            throw error;
        }
    };

    const disconnect = async (connectionId?: string) => {
        const targetId = connectionId || activeConnectionId;
        if (!targetId) return;

        connectionAttemptsRef.current.delete(targetId);
        clearAutocompleteCache(targetId);

        try {
            await client.call('disconnect_connection', {connectionId: targetId});
        } catch (error) {
            console.error(`[DatabaseProvider] Failed to disconnect from ${targetId}:`, error);
        }

        const remainingIds = openConnectionIds.filter((id) => id !== targetId);

        setOpenConnectionIds(remainingIds);
        setConnectionDataMap((prev) => {
            const newMap = {...prev};
            delete newMap[targetId];
            return newMap;
        });

        // Persist the updated session immediately. A disconnect is an explicit user
        // action, so we can't rely on the reactive persistence effect below (it skips
        // the empty list to protect the startup state) — otherwise disconnecting the
        // last connection would leave it in `last_open_connection_ids` and the app
        // would auto-reconnect it (and restore its tabs) on next launch.
        client.call('set_last_open_connections', {connectionIds: remainingIds}).catch(() => {});

        if (activeConnectionId === targetId) {
            if (remainingIds.length > 0) {
                setActiveConnectionId(remainingIds[0]);
            } else {
                setActiveConnectionId(null);
                setActiveTable(null);
                client.call('set_last_active_connection', {connectionId: null}).catch(() => {});
            }
        }
    };

    const detachConnection = useCallback(
        (connectionId: string) => {
            connectionAttemptsRef.current.delete(connectionId);
            clearAutocompleteCache(connectionId);

            setOpenConnectionIds((prev) => prev.filter((id) => id !== connectionId));
            setConnectionDataMap((prev) => {
                const newMap = {...prev};
                delete newMap[connectionId];
                return newMap;
            });

            setActiveConnectionId((prev) => {
                if (prev !== connectionId) return prev;
                const remaining = openConnectionIds.filter((id) => id !== connectionId);
                if (remaining.length > 0) return remaining[0];
                setActiveTable(null);
                return null;
            });
        },
        [openConnectionIds],
    );

    const switchConnection = useCallback(
        (connectionId: string) => {
            if (openConnectionIds.includes(connectionId)) {
                setActiveConnectionId(connectionId);
                setActiveTable(null);
            }
        },
        [openConnectionIds],
    );

    const setActiveTableWithSchema = useCallback(
        (table: string | null, schema?: string | null) => {
            setActiveTable(table);
            if (schema !== undefined && schema !== null && activeConnectionId) {
                updateConnectionData(activeConnectionId, {activeSchema: schema});
                client
                    .call('set_schema_preference', {connectionId: activeConnectionId, schema})
                    .catch(() => {});
            }
        },
        [client, activeConnectionId, updateConnectionData],
    );

    const loadConnections = useCallback(
        (options?: {ifNeeded?: boolean}) => {
            if (options?.ifNeeded) {
                if (connectionsLoadRef.current) return connectionsLoadRef.current;
                if (connectionsLoadedRef.current) return Promise.resolve();
            }
            const version = ++connectionsLoadVersionRef.current;
            connectionsLoadRef.current = (async () => {
                setIsLoadingConnections(true);
                try {
                    const result = await client.call('get_connections_with_groups', undefined);
                    if (version === connectionsLoadVersionRef.current) {
                        setConnections(result.connections);
                        setConnectionGroups(result.groups);
                        connectionsLoadedRef.current = true;
                    }
                } catch (e) {
                    console.error('Failed to load connections:', e);
                } finally {
                    if (version === connectionsLoadVersionRef.current) {
                        setIsLoadingConnections(false);
                        connectionsLoadRef.current = null;
                    }
                }
            })();
            return connectionsLoadRef.current;
        },
        [client],
    );

    const connectionDataWithPolicy = useMemo(() => {
        const effective = {...connectionDataMap};
        for (const connection of connections) {
            const data = effective[connection.id];
            if (data && connection.params.read_only) {
                effective[connection.id] = {
                    ...data,
                    capabilities: effectiveConnectionCapabilities(data.capabilities, true),
                };
            }
        }
        return effective;
    }, [connectionDataMap, connections]);

    const getConnectionData = useCallback(
        (connectionId: string): ConnectionData | undefined =>
            connectionDataWithPolicy[connectionId],
        [connectionDataWithPolicy],
    );

    const isConnectionOpen = useCallback(
        (connectionId: string): boolean => {
            return openConnectionIds.includes(connectionId);
        },
        [openConnectionIds],
    );

    // True when the connection is open in ANY window (this one or another), based
    // on the shared backend registry. Falls back to local state so a just-opened
    // connection reflects immediately, before the broadcast round-trips.
    const isConnectionOpenAnywhere = useCallback(
        (connectionId: string): boolean => {
            return (
                openConnectionIds.includes(connectionId) ||
                globallyOpenConnectionIds.includes(connectionId)
            );
        },
        [openConnectionIds, globallyOpenConnectionIds],
    );

    // Auto-disconnect open connections when their plugin is disabled
    useEffect(() => {
        const currActiveExt = settings.activeExternalDrivers ?? [];
        const prevActiveExt = prevActiveExtRef.current;
        prevActiveExtRef.current = currActiveExt;

        // Skip on first render — no change to detect
        if (prevActiveExt === undefined) return;

        const removedDrivers = prevActiveExt.filter((id) => !currActiveExt.includes(id));
        if (removedDrivers.length === 0) return;

        const toDisconnect = findConnectionsForDrivers(
            openConnectionIdsRef.current,
            connectionDataMapRef.current,
            removedDrivers,
        );
        toDisconnect.forEach((id) => disconnect(id));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [settings.activeExternalDrivers]);

    // Persist the active connection so the app can reconnect to it on next launch.
    // Skip null so a fresh launch (activeConnectionId starts null) doesn't wipe
    // the value before the startup auto-connect gets a chance to read it.
    useEffect(() => {
        if (!activeConnectionId) return;
        client
            .call('set_last_active_connection', {connectionId: activeConnectionId})
            .catch(() => {});
    }, [activeConnectionId, client]);

    // Persist the full set of open connections so the app can reopen all of them
    // on next launch. Skip the empty startup state so the saved list isn't wiped
    // before the startup auto-connect gets a chance to read it.
    //
    // Disconnecting the *last* connection is covered by the explicit persist
    // call inside `disconnect()` — the reactive effect below skips the empty
    // list, so we persist the cleared state directly from the user action.
    // (#467 — the Rust `save_config` merge treats any `Some` as authoritative,
    // which used to let `SettingsProvider` clobber the session list on the next
    // settings change. The clobber chain is now severed by stripping the
    // session fields in `SettingsProvider.updateSetting`, so this effect no
    // longer needs to chase the empty state for correctness.)
    useEffect(() => {
        if (openConnectionIds.length === 0) return;
        client
            .call('set_last_open_connections', {connectionIds: openConnectionIds})
            .catch(() => {});
    }, [client, openConnectionIds]);

    // Invalidate open dynamic contexts when their saved parameters or plugin change.
    useEffect(() => {
        const unlisten = client.subscribe('connection-metadata-invalidated', (payload) => {
            const ids = Object.entries(connectionDataMapRef.current)
                .filter(
                    ([id, data]) =>
                        data.usesConnectionMetadata &&
                        (id === payload.connectionId || data.driver === payload.driverId),
                )
                .map(([id]) => id);
            if (ids.length === 0) return;
            for (const id of ids) {
                connectionAttemptsRef.current.delete(id);
                clearAutocompleteCache(id);
                void client.call('disconnect_connection', {connectionId: id}).catch((error) => {
                    console.error('Failed to release invalidated connection:', error);
                });
            }
            setOpenConnectionIds((previous) => previous.filter((id) => !ids.includes(id)));
            setConnectionDataMap((previous) =>
                Object.fromEntries(Object.entries(previous).filter(([id]) => !ids.includes(id))),
            );
            setActiveConnectionId((previous) =>
                previous && ids.includes(previous)
                    ? (openConnectionIdsRef.current.find((id) => !ids.includes(id)) ?? null)
                    : previous,
            );
        });
        return () => {
            unlisten.then((fn) => fn());
        };
    }, [client]);

    // A plugin installed in the background may have moved saved connections off
    // a built-in driver id; reload them so the list shows the new id.
    useEffect(() => {
        const unlisten = client.subscribe('tabularis://plugin-activated', () => {
            void loadConnections();
        });
        return () => {
            unlisten.then((fn) => fn());
        };
    }, [client, loadConnections]);

    // A team share sync rewrites connections.json behind our back (it adds the
    // connections a teammate shared and drops the ones they removed), so the
    // list has to be re-read rather than patched.
    useEffect(
        () => listenTeamShare(client, 'team-share-synced', () => void loadConnections()),
        [client, loadConnections],
    );

    // Listen for backend health-check failures and clean up dead connections.
    useEffect(() => {
        const unlisten = client.subscribe('connection-health-failed', (payload) => {
            const {connectionId} = payload;
            connectionAttemptsRef.current.delete(connectionId);
            console.warn(
                `[DatabaseProvider] Connection health check failed for ${connectionId}: ${payload.error}`,
            );

            clearAutocompleteCache(connectionId);

            setOpenConnectionIds((prev) => prev.filter((id) => id !== connectionId));
            setConnectionDataMap((prev) => {
                const next = {...prev};
                delete next[connectionId];
                return next;
            });

            setActiveConnectionId((prev) => {
                if (prev !== connectionId) return prev;
                const remaining = openConnectionIdsRef.current.filter((id) => id !== connectionId);
                if (remaining.length > 0) return remaining[0];
                setActiveTable(null);
                return null;
            });
        });
        return () => {
            unlisten.then((fn) => fn());
        };
    }, [client]);

    // Track the set of connections open anywhere (across all windows). Seed from
    // the backend snapshot, then keep in sync via the broadcast event.
    useEffect(() => {
        client
            .call('get_active_connections', undefined)
            .then(setGloballyOpenConnectionIds)
            .catch(() => {});
        const unlisten = client.subscribe('connections:active-changed', (payload) => {
            setGloballyOpenConnectionIds(payload);
        });
        return () => {
            unlisten.then((fn) => fn());
        };
    }, [client]);

    // Reloads the object lists the Explorer already shows for `connId`. Anything
    // not loaded yet is left alone: it is fetched fresh when first expanded.
    const refreshLoadedObjects = async (connId: string) => {
        const data = connectionDataMap[connId];
        if (!data) return;

        const jobs: Promise<unknown>[] = [];
        // `CREATE SCHEMA` and `DROP SCHEMA` change the list the schema picker
        // offers, not only what the schemas hold. A connection with several
        // databases keeps one schema list per database instead, and filling the
        // top-level one would switch the Explorer to its single-database layout.
        const keepsNestedSchemaLists = isSchemaBasedMultiDb(
            data.capabilities,
            data.selectedDatabases,
        );
        if (data.capabilities?.schemas && !keepsNestedSchemaLists) {
            jobs.push(
                refreshSchemas(connId).catch((error) =>
                    console.error('Failed to refresh the schema list:', error),
                ),
            );
        }
        for (const [schema, schemaData] of Object.entries(data.schemaDataMap)) {
            if (schemaData.isLoaded) jobs.push(refreshSchemaData(schema, connId));
        }
        for (const [database, databaseData] of Object.entries(data.databaseDataMap)) {
            if (databaseData.isLoaded) jobs.push(refreshDatabaseData(database, connId));
        }
        for (const [database, nested] of Object.entries(data.nestedDatabaseDataMap)) {
            // Only the list is replaced. The saved selection stays as the user
            // left it, and a failed read leaves the picker as it was.
            if (nested.schemasLoaded) {
                const isNewestRead = startNestedSchemaRead(connId, database);
                jobs.push(
                    client
                        .call('get_schemas', {connectionId: connId, database})
                        .then((schemas) => {
                            // A Refresh started after this read has its own, newer list.
                            if (isNewestRead())
                                updateNestedDatabaseData(connId, database, {schemas});
                        })
                        .catch((error) =>
                            console.error(`Failed to refresh the schemas of ${database}:`, error),
                        ),
                );
            }
            for (const [schema, schemaData] of Object.entries(nested.schemaDataMap)) {
                if (schemaData.isLoaded) {
                    jobs.push(refreshNestedSchemaData(database, schema, connId));
                }
            }
        }

        // A flat connection keeps its objects at the top level, with no schema or
        // database layer above them.
        const isFlat =
            !data.capabilities?.schemas &&
            data.selectedDatabases.length === 0 &&
            !data.allDatabasesMode;
        if (isFlat) {
            jobs.push(
                refreshTables(connId),
                refreshViews(connId),
                refreshRoutines(connId),
                refreshTriggers(connId),
            );
        }
        await Promise.all(jobs);
    };
    // Same reason as `refreshDatabaseSelectionRef`: the helpers above are rebuilt
    // on every state change, and the subscription below must outlive them.
    const refreshLoadedObjectsRef = useRef(refreshLoadedObjects);
    refreshLoadedObjectsRef.current = refreshLoadedObjects;

    // DDL run from a SQL console moves the schema without the Explorer noticing.
    // The backend reports it once the statement is visible to other connections:
    // after it succeeds, or after the transaction around it ends (#1787). A
    // refresh only reads, so every window may act on it, unlike `database-dropped`
    // below, which rewrites the saved selection.
    useEffect(() => {
        // Several statements in a row raise several events, and every refresh
        // costs a few requests per loaded schema. One pass at a time, plus one
        // follow-up for whatever arrived meanwhile, keeps the last answer last.
        const refresh = createCoalescedRefresh(
            (connectionId) => refreshLoadedObjectsRef.current(connectionId),
            (error) => console.error('Failed to refresh after a schema change:', error),
        );
        const unlisten = client.subscribe('schema-changed', (payload) => {
            const {connectionId} = payload;
            if (!connectionDataMapRef.current[connectionId]) return;
            clearAutocompleteCache(connectionId);
            refresh.trigger(connectionId);
        });
        return () => {
            refresh.dispose();
            unlisten.then((fn) => fn());
        };
    }, [client]);

    // A `DROP DATABASE` inside the app, or a driver error / health check that
    // says the database is gone (#525, #526). The named database is pruned
    // from a multi-database session. When it was the only one, the session is
    // closed and the saved connection is left unchanged.
    //
    // Only the main window acts on it. `emit` broadcasts to every window and each
    // one mounts its own provider, but reconciling persists through
    // `set_selected_databases`, which reloads and rewrites the whole connections
    // file — so letting several windows react risks one overwriting another's
    // changes. The main window is the stable anchor: dedicated connection windows
    // close with their connection. Other windows pick the change up on their next
    // refresh.
    const disconnectRef = useRef(disconnect);
    disconnectRef.current = disconnect;
    const setSelectedDatabasesRef = useRef(setSelectedDatabases);
    setSelectedDatabasesRef.current = setSelectedDatabases;
    const showToastRef = useRef(showToast);
    showToastRef.current = showToast;
    const translateRef = useRef(t);
    translateRef.current = t;
    useEffect(() => {
        if (
            detectPlatformEnvironment() === 'tauri' &&
            getCurrentWindow().label !== MAIN_WINDOW_LABEL
        ) {
            return;
        }
        const unlisten = client.subscribe('database-dropped', (payload) => {
            const data = connectionDataMapRef.current[payload.connectionId];
            const selected = data
                ? sessionDatabaseNames(data.selectedDatabases, data.databaseName)
                : [];
            const decision = decideMissingDatabase(
                selected,
                payload.database,
                data?.allDatabasesMode === true,
            );
            if (decision.kind === 'tear-down') {
                showToastRef.current(
                    translateRef.current('sidebar.databaseSessionClosed', {name: payload.database}),
                    {
                        title: translateRef.current('sidebar.databaseSelectionUpdated'),
                        kind: 'warning',
                    },
                );
                void disconnectRef.current(payload.connectionId);
                return;
            }
            if (decision.kind === 'prune') {
                if (decision.persist) {
                    setSelectedDatabasesRef.current(decision.remaining, payload.connectionId);
                } else if (data) {
                    updateConnectionData(payload.connectionId, {
                        selectedDatabases: decision.remaining,
                        databaseDataMap: Object.fromEntries(
                            Object.entries(data.databaseDataMap).filter(([db]) =>
                                decision.remaining.includes(db),
                            ),
                        ),
                        nestedDatabaseDataMap: Object.fromEntries(
                            Object.entries(data.nestedDatabaseDataMap).filter(([db]) =>
                                decision.remaining.includes(db),
                            ),
                        ),
                    });
                }
                showToastRef.current(
                    translateRef.current('sidebar.droppedDatabasesRemoved', {
                        names: payload.database,
                    }),
                    {
                        title: translateRef.current('sidebar.databaseSelectionUpdated'),
                        kind: 'warning',
                    },
                );
                void client
                    .call('log_frontend_event', {
                        level: 'warn',
                        message: `Removed ${payload.database} from the open session (no longer on the server)`,
                    })
                    .catch(() => {});
                return;
            }
            void refreshDatabaseSelectionRef.current(payload.connectionId, {
                notifyWhenUnchanged: false,
            });
        });
        return () => {
            unlisten.then((fn) => fn());
        };
    }, [client, updateConnectionData]);

    // Connection Group methods
    const createGroup = useCallback(
        async (name: string, parentId?: string | null): Promise<ConnectionGroup> => {
            // The Tauri command expects `parent_id: Option<String>`. Passing
            // `null` directly is fine — Tauri serialises it as `null` in JSON
            // and the Rust deserializer maps it to `None`. Passing `undefined`
            // would also work because serde's default attribute treats it the
            // same, but we normalise to `null` for explicitness.
            const group = await client.call('create_connection_group', {
                name,
                parentId: parentId ?? null,
            });
            setConnectionGroups((prev) => [...prev, group]);
            return group;
        },
        [client],
    );

    const createGroupPath = useCallback(
        async (path: string, parentId?: string | null): Promise<ConnectionGroup> => {
            const group = await client.call('create_group_path', {
                path,
                parentId: parentId ?? null,
            });
            // Re-fetch the full group list because the backend may have reused
            // existing segments and created new ones we don't yet know about.
            const fresh = await client.call('get_connection_groups', undefined);
            setConnectionGroups(fresh);
            return group;
        },
        [client],
    );

    const updateGroup = useCallback(
        async (
            id: string,
            updates: {name?: string; collapsed?: boolean; sort_order?: number},
        ): Promise<void> => {
            await client.call('update_connection_group', {
                id,
                name: updates.name,
                collapsed: updates.collapsed,
                sortOrder: updates.sort_order,
            });
            setConnectionGroups((prev) => prev.map((g) => (g.id === id ? {...g, ...updates} : g)));
        },
        [client],
    );

    const moveGroupToParent = useCallback(
        async (id: string, parentId: string | null): Promise<void> => {
            await client.call('move_group_to_parent', {id, parentId});
            setConnectionGroups((prev) =>
                prev.map((g) => (g.id === id ? {...g, parent_id: parentId} : g)),
            );
        },
        [client],
    );

    const deleteGroup = useCallback(
        async (id: string): Promise<void> => {
            // The backend cascade-deletes the target group, every nested child
            // group, and all connections belonging to any group in that subtree.
            // Re-load from the backend instead of mirroring the cascade in
            // optimistic state — this keeps the optimistic update trivial and
            // guarantees the UI matches the persisted file even if the cascade
            // behaviour evolves.
            await client.call('delete_connection_group', {id});
            const fresh = await client.call('get_connections_with_groups', undefined);
            setConnections(fresh.connections);
            setConnectionGroups(fresh.groups);
        },
        [client],
    );

    const moveConnectionToGroup = useCallback(
        async (connectionId: string, groupId: string | null, sortOrder?: number): Promise<void> => {
            await client.call('move_connection_to_group', {connectionId, groupId, sortOrder});
            setConnections((prev) =>
                prev.map((c) =>
                    c.id === connectionId
                        ? {
                              ...c,
                              group_id: groupId ?? undefined,
                              sort_order: sortOrder ?? c.sort_order,
                          }
                        : c,
                ),
            );
        },
        [client],
    );

    const reorderGroups = useCallback(
        async (groupOrders: Array<[string, number]>): Promise<void> => {
            await client.call('reorder_groups', {groupOrders});
            setConnectionGroups((prev) => {
                const orderMap = new Map(groupOrders);
                return prev
                    .map((g) => ({
                        ...g,
                        sort_order: orderMap.get(g.id) ?? g.sort_order,
                    }))
                    .sort((a, b) => a.sort_order - b.sort_order);
            });
        },
        [client],
    );

    const reorderConnectionsInGroup = useCallback(
        async (connectionOrders: Array<[string, number]>): Promise<void> => {
            await client.call('reorder_connections_in_group', {connectionOrders});
            setConnections((prev) => {
                const orderMap = new Map(connectionOrders);
                return prev.map((c) => ({
                    ...c,
                    sort_order: orderMap.get(c.id) ?? c.sort_order,
                }));
            });
        },
        [client],
    );

    const toggleGroupCollapsed = useCallback(
        async (groupId: string): Promise<void> => {
            const group = connectionGroups.find((g) => g.id === groupId);
            if (group) {
                await updateGroup(groupId, {collapsed: !group.collapsed});
            }
        },
        [connectionGroups, updateGroup],
    );

    return (
        <DatabaseContext.Provider
            value={{
                activeConnectionId,
                openConnectionIds,
                connectionDataMap: connectionDataWithPolicy,
                activeTable,
                activeDriver,
                activeCapabilities,
                activeConnectionName,
                activeDatabaseName,
                tables,
                views,
                materializedViews,
                routines,
                triggers,
                isLoadingTables,
                isLoadingViews,
                isLoadingRoutines,
                isLoadingTriggers,
                routineError,
                schemas,
                isLoadingSchemas,
                schemaDataMap,
                activeSchema,
                selectedSchemas,
                needsSchemaSelection,
                selectedDatabases,
                databaseDataMap,
                nestedDatabaseDataMap,
                connections,
                connectionGroups,
                loadConnections,
                isLoadingConnections,
                connect,
                disconnect,
                detachConnection,
                switchConnection,
                setActiveTable: setActiveTableWithSchema,
                refreshTables,
                refreshViews,
                refreshRoutines,
                refreshTriggers,
                loadSchemaData,
                refreshSchemaData,
                setSelectedSchemas,
                refreshSchemas,
                loadDatabaseData,
                refreshDatabaseData,
                setSelectedDatabases,
                setDefaultDatabase,
                loadNestedSchemas,
                setSelectedSchemasForDatabase,
                loadNestedSchemaData,
                refreshNestedSchemaData,
                refreshDatabaseSelection,
                getConnectionData,
                isConnectionOpen,
                isConnectionOpenAnywhere,
                globallyOpenConnectionIds,
                createGroup,
                createGroupPath,
                updateGroup,
                moveGroupToParent,
                deleteGroup,
                moveConnectionToGroup,
                reorderGroups,
                reorderConnectionsInGroup,
                toggleGroupCollapsed,
            }}
        >
            {children}
        </DatabaseContext.Provider>
    );
};
