import {describe, it, expect, vi, beforeEach, afterEach} from 'vitest';
import {renderHook, waitFor, act} from '@testing-library/react';
import {DatabaseProvider} from '@/contexts/DatabaseProvider';
import {ToastContext} from '@/contexts/ToastContext';
import {useDatabase} from '@/hooks/useDatabase';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {clearAutocompleteCache} from '@/utils/autocomplete';
import {invoke, isTauri} from '@tauri-apps/api/core';
import React from 'react';

vi.mock('@tauri-apps/api/core', () => ({
    invoke: vi.fn(),
    isTauri: vi.fn(() => false),
}));

vi.mock('@tauri-apps/api/event', () => ({
    listen: vi.fn(() => Promise.resolve(() => {})),
}));

vi.mock('@/utils/autocomplete', () => ({
    clearAutocompleteCache: vi.fn(),
}));

vi.mock('@/hooks/useTabularisClient', () => {
    const client = {
        call: (command: string, request: unknown) => invoke(command, request),
        subscribe: vi.fn(() => Promise.resolve(() => {})),
    };
    return {useTabularisClient: () => client};
});

vi.mock('@/hooks/useSettings', () => ({
    useSettings: () => ({
        settings: {activeExternalDrivers: []},
        updateSetting: vi.fn(),
        isLoading: false,
    }),
}));

const mockPostgresManifest = {
    id: 'postgres',
    name: 'PostgreSQL',
    version: '1.0.0',
    description: '',
    default_port: 5432,
    capabilities: {
        schemas: true,
        views: true,
        routines: true,
        file_based: false,
        folder_based: false,
        identifier_quote: '"',
        alter_primary_key: true,
        serial_type: 'SERIAL',
        alter_column: true,
        create_foreign_keys: true,
    },
};

const mockMysqlManifest = {
    id: 'mysql',
    name: 'MySQL',
    version: '1.0.0',
    description: '',
    default_port: 3306,
    capabilities: {
        schemas: false,
        single_database: false,
        file_based: false,
        folder_based: false,
        no_connection_required: false,
        views: true,
        routines: true,
        identifier_quote: '`',
    },
};

describe('DatabaseProvider', () => {
    const mockConnections = [
        {
            id: 'conn-123',
            name: 'Local MySQL',
            params: {
                driver: 'mysql',
                host: 'localhost',
                database: 'testdb',
            },
        },
    ];

    const mockTables = [{name: 'users'}, {name: 'posts'}, {name: 'comments'}];

    const mockViews = [{name: 'active_users'}, {name: 'user_posts_summary'}];

    const mockRoutines = [
        {name: 'calculate_total', type: 'FUNCTION'},
        {name: 'update_user', type: 'PROCEDURE'},
    ];

    beforeEach(() => {
        vi.resetAllMocks();
        // Default mock implementation that handles all invoke calls
        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'get_connections') return Promise.resolve(mockConnections);
            if (cmd === 'open_saved_connection') return Promise.resolve('Connection successful!');
            if (cmd === 'get_tables') return Promise.resolve(mockTables);
            if (cmd === 'get_views') return Promise.resolve(mockViews);
            if (cmd === 'get_routines') return Promise.resolve(mockRoutines);
            if (cmd === 'set_window_title') return Promise.resolve(undefined);
            if (cmd === 'disconnect_connection') return Promise.resolve(undefined);
            if (cmd === 'register_active_connection') return Promise.resolve(undefined);
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('scopes read-only capabilities per connection and keeps their identity stable', async () => {
        const records = [
            {
                ...mockConnections[0],
                id: 'protected',
                params: {...mockConnections[0].params, read_only: true},
            },
            {...mockConnections[0], id: 'writable'},
        ];
        const manifest = {
            ...mockMysqlManifest,
            capabilities: {
                ...mockMysqlManifest.capabilities,
                single_database: true,
                read_only_queries: true,
                manage_tables: true,
            },
        };
        vi.mocked(invoke).mockImplementation(async (command) => {
            if (command === 'get_connections') return records;
            if (command === 'get_connections_with_groups')
                return {
                    connections: records.map((connection) => ({
                        ...connection,
                        params: {...connection.params},
                    })),
                    groups: [],
                };
            if (command === 'get_driver_manifest') return manifest;
            return [];
        });
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(DatabaseProvider, null, children);
        const {result} = renderHook(useDatabase, {wrapper});
        await act(async () => {
            await result.current.loadConnections();
            await result.current.connect('protected');
        });
        const protectedData = result.current.getConnectionData('protected');
        expect(result.current.connectionDataMap.protected).toBe(protectedData);
        expect(protectedData?.capabilities).toMatchObject({readonly: true, manage_tables: false});
        expect(result.current.getConnectionData('protected')).toBe(protectedData);
        expect(result.current.activeCapabilities?.readonly).toBe(true);
        await act(async () => {
            await result.current.connect('writable', {activate: false});
        });
        expect(result.current.getConnectionData('writable')?.capabilities?.readonly).not.toBe(true);
        expect(result.current.activeCapabilities?.readonly).toBe(true);
        expect(manifest.capabilities.manage_tables).toBe(true);
        records[0].params.read_only = false;
        await act(async () => {
            await result.current.loadConnections();
        });
        expect(result.current.getConnectionData('protected')?.capabilities?.readonly).not.toBe(
            true,
        );
    });

    it('shares concurrent connection-list loads but refreshes on a later call', async () => {
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(DatabaseProvider, null, children);
        vi.mocked(invoke).mockImplementation(async (command) =>
            command === 'get_connections_with_groups'
                ? {connections: mockConnections, groups: []}
                : [],
        );
        const {result} = renderHook(() => useDatabase(), {wrapper});
        await act(async () => {
            await Promise.all([
                result.current.loadConnections({ifNeeded: true}),
                result.current.loadConnections({ifNeeded: true}),
                result.current.loadConnections({ifNeeded: true}),
            ]);
        });
        expect(
            vi
                .mocked(invoke)
                .mock.calls.filter(([command]) => command === 'get_connections_with_groups'),
        ).toHaveLength(1);
        await act(async () => {
            await result.current.loadConnections();
        });
        expect(
            vi
                .mocked(invoke)
                .mock.calls.filter(([command]) => command === 'get_connections_with_groups'),
        ).toHaveLength(2);
    });

    it('reloads saved connections when a plugin is activated in the background', async () => {
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(DatabaseProvider, null, children);
        vi.mocked(invoke).mockImplementation(async (command) =>
            command === 'get_connections_with_groups'
                ? {connections: mockConnections, groups: []}
                : [],
        );
        const client = useTabularisClient();
        const {result} = renderHook(() => useDatabase(), {wrapper});
        await waitFor(() => expect(client.subscribe).toHaveBeenCalled());
        const loads = () =>
            vi
                .mocked(invoke)
                .mock.calls.filter(([command]) => command === 'get_connections_with_groups').length;
        const before = loads();
        const activated = vi
            .mocked(client.subscribe)
            .mock.calls.find(([event]) => event === 'tabularis://plugin-activated');
        expect(activated).toBeDefined();
        await act(async () => {
            (activated![1] as (payload: {pluginId: string}) => void)({pluginId: 'postgresql'});
        });
        await waitFor(() => expect(loads()).toBe(before + 1));
        expect(result.current).toBeDefined();
    });

    it('does not reuse or publish a stale bootstrap read after an explicit refresh', async () => {
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(DatabaseProvider, null, children);
        let finishInitial!: (value: {connections: typeof mockConnections; groups: []}) => void;
        let reads = 0;
        vi.mocked(invoke).mockImplementation(async (command) => {
            if (command !== 'get_connections_with_groups') return [];
            if (++reads === 1)
                return new Promise((resolve) => {
                    finishInitial = resolve;
                });
            return {connections: [{...mockConnections[0], name: 'Updated'}], groups: []};
        });
        const {result} = renderHook(() => useDatabase(), {wrapper});
        let initial!: Promise<void>;
        act(() => {
            initial = result.current.loadConnections({ifNeeded: true});
        });
        await act(async () => {
            await result.current.loadConnections();
        });
        expect(reads).toBe(2);
        expect(result.current.connections[0].name).toBe('Updated');
        await act(async () => {
            finishInitial({connections: mockConnections, groups: []});
            await initial;
        });
        expect(result.current.connections[0].name).toBe('Updated');
    });

    it('keeps the active connection and table when a background restore succeeds or fails', async () => {
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(DatabaseProvider, null, children);
        const records = ['active', 'background', 'broken'].map((id) => ({
            ...mockConnections[0],
            id,
        }));
        vi.mocked(invoke).mockImplementation(async (command, args) => {
            if (command === 'get_connections') return records;
            if (command === 'get_driver_manifest')
                return {
                    ...mockMysqlManifest,
                    capabilities: {...mockMysqlManifest.capabilities, single_database: true},
                };
            if (
                command === 'open_saved_connection' &&
                (args as {connectionId: string}).connectionId === 'broken'
            )
                throw new Error('offline');
            if (command === 'get_tables') return mockTables;
            if (command === 'get_views') return mockViews;
            if (command === 'get_routines') return mockRoutines;
            return [];
        });
        const {result} = renderHook(() => useDatabase(), {wrapper});
        await act(async () => {
            await result.current.connect('active');
        });
        act(() => result.current.setActiveTable('users'));
        await act(async () => {
            await result.current.connect('background', {activate: false});
        });
        expect(result.current.activeConnectionId).toBe('active');
        expect(result.current.activeTable).toBe('users');
        expect(result.current.openConnectionIds).toEqual(['active', 'background']);
        await act(async () => {
            await expect(result.current.connect('broken', {activate: false})).rejects.toThrow(
                'offline',
            );
        });
        expect(result.current.activeConnectionId).toBe('active');
        expect(result.current.activeTable).toBe('users');
        expect(result.current.openConnectionIds).toEqual(['active', 'background']);
    });

    it('should persist empty connection list after connections have been opened', async () => {
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(DatabaseProvider, null, children);

        const {result} = renderHook(() => useDatabase(), {wrapper});

        // Initially, should not persist empty state
        await waitFor(() => {
            expect(result.current.openConnectionIds).toEqual([]);
        });
        expect(vi.mocked(invoke)).not.toHaveBeenCalledWith(
            'set_last_open_connections',
            expect.anything(),
        );

        // Connect to a database
        await act(async () => {
            await result.current.connect('conn-123');
        });

        await waitFor(() => {
            expect(result.current.openConnectionIds).toEqual(['conn-123']);
        });
        expect(vi.mocked(invoke)).toHaveBeenCalledWith('set_last_open_connections', {
            connectionIds: ['conn-123'],
        });

        // Clear mock to track next call
        vi.mocked(invoke).mockClear();

        // Disconnect - should persist empty list
        await act(async () => {
            await result.current.disconnect();
        });

        await waitFor(() => {
            expect(result.current.openConnectionIds).toEqual([]);
        });
        expect(vi.mocked(invoke)).toHaveBeenCalledWith('set_last_open_connections', {
            connectionIds: [],
        });
    });

    it('should provide initial state', () => {
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(DatabaseProvider, null, children);

        const {result} = renderHook(() => useDatabase(), {wrapper});

        expect(result.current.activeConnectionId).toBeNull();
        expect(result.current.activeDriver).toBeNull();
        expect(result.current.activeTable).toBeNull();
        expect(result.current.tables).toHaveLength(0);
        expect(result.current.views).toHaveLength(0);
        expect(result.current.isLoadingTables).toBe(false);
        expect(result.current.isLoadingViews).toBe(false);
    });

    it('should connect and load tables', async () => {
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(DatabaseProvider, null, children);

        const {result} = renderHook(() => useDatabase(), {wrapper});

        await act(async () => {
            await result.current.connect('conn-123');
        });

        await waitFor(() => {
            expect(result.current.activeConnectionId).toBe('conn-123');
            expect(result.current.activeDriver).toBe('mysql');
            expect(result.current.activeConnectionName).toBe('Local MySQL');
            expect(result.current.activeDatabaseName).toBe('testdb');
            expect(result.current.tables).toHaveLength(3);
            expect(result.current.views).toHaveLength(2);
            expect(result.current.isLoadingTables).toBe(false);
            expect(result.current.isLoadingViews).toBe(false);
        });

        expect(invoke).toHaveBeenCalledWith('get_connections', undefined);
        expect(invoke).toHaveBeenCalledWith('get_tables', {connectionId: 'conn-123'});
        expect(invoke).toHaveBeenCalledWith('get_views', {connectionId: 'conn-123'});
    });

    it('exposes a single saved database as a selection, not as a flat connection', async () => {
        // A connection saved with one database is still a database *selection*:
        // `usesMultiDatabaseLayout` accepts one, so `selectedDatabases` must be
        // populated for it, otherwise the sidebar drops the manage/refresh controls
        // and there is no way to pick another database without editing the
        // connection.
        const singleDbConnection = [
            {
                id: 'conn-single',
                name: 'Single DB MySQL',
                params: {driver: 'mysql', host: 'localhost', database: 'onlydb'},
            },
        ];

        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'get_connections') return Promise.resolve(singleDbConnection);
            if (cmd === 'get_driver_manifest') return Promise.resolve(mockMysqlManifest);
            if (cmd === 'open_saved_connection') return Promise.resolve('Connection successful!');
            if (cmd === 'register_active_connection') return Promise.resolve(undefined);
            if (cmd === 'get_available_databases') return Promise.resolve(['onlydb', 'otherdb']);
            if (cmd === 'get_tables') return Promise.resolve(mockTables);
            if (cmd === 'get_views') return Promise.resolve(mockViews);
            if (cmd === 'get_routines') return Promise.resolve(mockRoutines);
            if (cmd === 'get_triggers') return Promise.resolve([]);
            if (cmd === 'set_window_title') return Promise.resolve(undefined);
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });

        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(DatabaseProvider, null, children);

        const {result} = renderHook(() => useDatabase(), {wrapper});

        await act(async () => {
            await result.current.connect('conn-single');
        });

        await waitFor(() => {
            expect(result.current.selectedDatabases).toEqual(['onlydb']);
            // Marked active so the tree expands it: a lone database should not sit
            // collapsed behind an extra click.
            expect(result.current.activeSchema).toBe('onlydb');
        });
    });

    it.each([
        ['firstdb', 'seconddb'],
        ['seconddb', 'firstdb'],
    ])('preserves the saved default %s when connecting', async (first, second) => {
        // The sidebar has no active database, but query tabs use the saved order.
        const twoDbConnection = [
            {
                id: 'conn-two',
                name: 'Two DB MySQL',
                params: {driver: 'mysql', host: 'localhost', database: [first, second]},
            },
        ];

        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'get_connections') return Promise.resolve(twoDbConnection);
            if (cmd === 'get_driver_manifest') return Promise.resolve(mockMysqlManifest);
            if (cmd === 'open_saved_connection') return Promise.resolve('Connection successful!');
            if (cmd === 'register_active_connection') return Promise.resolve(undefined);
            if (cmd === 'get_available_databases') return Promise.resolve(['firstdb', 'seconddb']);
            if (cmd === 'get_tables') return Promise.resolve(mockTables);
            if (cmd === 'get_views') return Promise.resolve(mockViews);
            if (cmd === 'get_routines') return Promise.resolve(mockRoutines);
            if (cmd === 'get_triggers') return Promise.resolve([]);
            if (cmd === 'set_window_title') return Promise.resolve(undefined);
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });

        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(DatabaseProvider, null, children);

        const {result} = renderHook(() => useDatabase(), {wrapper});

        await act(async () => {
            await result.current.connect('conn-two');
        });

        await waitFor(() => {
            expect(result.current.selectedDatabases).toEqual([first, second]);
            expect(result.current.activeSchema).toBeNull();
            expect(invoke).toHaveBeenCalledWith('get_tables', {
                connectionId: 'conn-two',
                schema: first,
            });
        });
    });

    it('should keep object browsing available when routine metadata fails', async () => {
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'get_connections') return Promise.resolve(mockConnections);
            if (cmd === 'open_saved_connection') return Promise.resolve('Connection successful!');
            if (cmd === 'get_tables') return Promise.resolve(mockTables);
            if (cmd === 'get_views') return Promise.resolve(mockViews);
            if (cmd === 'get_routines')
                return Promise.reject(new Error('Routine metadata unavailable'));
            if (cmd === 'set_window_title') return Promise.resolve(undefined);
            if (cmd === 'register_active_connection') return Promise.resolve(undefined);
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });

        const showToast = vi.fn();
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(
                ToastContext.Provider,
                {value: {showToast}},
                React.createElement(DatabaseProvider, null, children),
            );

        const {result} = renderHook(() => useDatabase(), {wrapper});

        await act(async () => {
            await result.current.connect('conn-123');
        });

        await waitFor(() => {
            expect(result.current.activeConnectionId).toBe('conn-123');
            expect(result.current.tables).toEqual(mockTables);
            expect(result.current.views).toEqual(mockViews);
            expect(result.current.routines).toEqual([]);
            expect(result.current.routineError).toBe('Routine metadata unavailable');
        });

        expect(invoke).toHaveBeenCalledWith('get_routines', {
            connectionId: 'conn-123',
            schema: undefined,
        });
        expect(consoleError).toHaveBeenCalledWith('Failed to load routines:', expect.any(Error));
        expect(showToast).toHaveBeenCalledWith(
            expect.stringContaining('Routine metadata unavailable'),
            expect.objectContaining({kind: 'error'}),
        );
    });

    it('should handle connection failure', async () => {
        vi.mocked(invoke).mockRejectedValue(new Error('Connection failed'));

        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(DatabaseProvider, null, children);

        const {result} = renderHook(() => useDatabase(), {wrapper});

        await act(async () => {
            await expect(result.current.connect('conn-123')).rejects.toThrow('Connection failed');
        });

        await waitFor(() => {
            expect(result.current.activeConnectionId).toBeNull();
            expect(result.current.activeDriver).toBeNull();
            expect(result.current.isLoadingTables).toBe(false);
        });
    });

    it('should disconnect and reset state', async () => {
        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'get_connections') return Promise.resolve(mockConnections);
            if (cmd === 'open_saved_connection') return Promise.resolve('Connection successful!');
            if (cmd === 'get_tables') return Promise.resolve(mockTables);
            if (cmd === 'get_views') return Promise.resolve(mockViews);
            if (cmd === 'get_routines') return Promise.resolve(mockRoutines);
            if (cmd === 'set_window_title') return Promise.resolve(undefined);
            if (cmd === 'disconnect_connection') return Promise.resolve(undefined);
            if (cmd === 'register_active_connection') return Promise.resolve(undefined);
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });

        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(DatabaseProvider, null, children);

        const {result} = renderHook(() => useDatabase(), {wrapper});

        await act(async () => {
            await result.current.connect('conn-123');
        });

        await waitFor(() => expect(result.current.activeConnectionId).toBe('conn-123'));

        await act(async () => {
            await result.current.disconnect();
        });

        // Should call disconnect_connection command
        expect(invoke).toHaveBeenCalledWith('disconnect_connection', {connectionId: 'conn-123'});

        // Should reset all state
        expect(result.current.activeConnectionId).toBeNull();
        expect(result.current.activeDriver).toBeNull();
        expect(result.current.activeTable).toBeNull();
        expect(result.current.tables).toHaveLength(0);
        expect(result.current.views).toHaveLength(0);
    });

    it('should keep previous connection open when connecting to a new one', async () => {
        vi.mocked(invoke).mockImplementation((cmd: string, args?: Record<string, unknown>) => {
            if (cmd === 'get_connections') return Promise.resolve(mockConnections);
            if (cmd === 'open_saved_connection') return Promise.resolve('Connection successful!');
            if (cmd === 'get_tables') return Promise.resolve(mockTables);
            if (cmd === 'get_views') return Promise.resolve(mockViews);
            if (cmd === 'get_routines') return Promise.resolve(mockRoutines);
            if (cmd === 'set_window_title') return Promise.resolve(undefined);
            if (cmd === 'disconnect_connection') return Promise.resolve(undefined);
            if (cmd === 'register_active_connection') return Promise.resolve(undefined);
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });

        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(DatabaseProvider, null, children);

        const {result} = renderHook(() => useDatabase(), {wrapper});

        // Connect to first connection
        await act(async () => {
            await result.current.connect('conn-123');
        });

        await waitFor(() => expect(result.current.activeConnectionId).toBe('conn-123'));

        // Reset mock call counts
        vi.mocked(invoke).mockClear();

        // Connect to second connection
        const secondConnection = {
            id: 'conn-456',
            name: 'Second DB',
            params: {
                driver: 'postgres',
                host: 'localhost',
                database: 'seconddb',
            },
        };

        vi.mocked(invoke).mockImplementation((cmd: string, args?: Record<string, unknown>) => {
            if (cmd === 'get_connections')
                return Promise.resolve([...mockConnections, secondConnection]);
            if (cmd === 'open_saved_connection') return Promise.resolve('Connection successful!');
            if (cmd === 'get_schemas') return Promise.resolve(['public']);
            if (cmd === 'get_selected_schemas') return Promise.resolve(['public']);
            if (cmd === 'get_schema_preference') return Promise.resolve('public');
            if (cmd === 'get_tables') return Promise.resolve(mockTables);
            if (cmd === 'get_views') return Promise.resolve(mockViews);
            if (cmd === 'get_routines') return Promise.resolve(mockRoutines);
            if (cmd === 'set_window_title') return Promise.resolve(undefined);
            if (cmd === 'disconnect_connection') return Promise.resolve(undefined);
            if (cmd === 'register_active_connection') return Promise.resolve(undefined);
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });

        await act(async () => {
            await result.current.connect('conn-456');
        });

        // Should NOT have disconnected the previous connection (multiple connections supported)
        expect(invoke).not.toHaveBeenCalledWith('disconnect_connection', {
            connectionId: 'conn-123',
        });

        // Should be connected to the new connection
        await waitFor(() => {
            expect(result.current.activeConnectionId).toBe('conn-456');
            expect(result.current.activeConnectionName).toBe('Second DB');
            expect(result.current.activeDatabaseName).toBe('seconddb');
        });
    });

    it('should refresh tables', async () => {
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(DatabaseProvider, null, children);

        const {result} = renderHook(() => useDatabase(), {wrapper});

        await act(async () => {
            await result.current.connect('conn-123');
        });

        await waitFor(() => expect(result.current.tables).toHaveLength(3));

        // Update mock to return additional table
        const updatedTables = [...mockTables, {name: 'new_table'}];
        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'get_connections') return Promise.resolve(mockConnections);
            if (cmd === 'open_saved_connection') return Promise.resolve('Connection successful!');
            if (cmd === 'get_tables') return Promise.resolve(updatedTables);
            if (cmd === 'get_views') return Promise.resolve(mockViews);
            if (cmd === 'get_routines') return Promise.resolve(mockRoutines);
            if (cmd === 'set_window_title') return Promise.resolve(undefined);
            if (cmd === 'disconnect_connection') return Promise.resolve(undefined);
            if (cmd === 'register_active_connection') return Promise.resolve(undefined);
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });

        await act(async () => {
            await result.current.refreshTables();
        });

        await waitFor(() => {
            expect(result.current.tables).toHaveLength(4);
        });
        expect(result.current.tables.map((t) => t.name)).toContain('new_table');
    });

    // A refresh is how the user says the schema changed: the columns and
    // foreign keys cached for completion must be read again.
    it.each([
        ['refreshTables', (db: ReturnType<typeof useDatabase>) => db.refreshTables()],
        ['refreshSchemaData', (db: ReturnType<typeof useDatabase>) => db.refreshSchemaData('main')],
        [
            'refreshDatabaseData',
            (db: ReturnType<typeof useDatabase>) => db.refreshDatabaseData('main'),
        ],
        [
            'refreshNestedSchemaData',
            (db: ReturnType<typeof useDatabase>) => db.refreshNestedSchemaData('main', 'public'),
        ],
    ] as const)('should empty the completion caches on %s', async (_name, refresh) => {
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(DatabaseProvider, null, children);

        const {result} = renderHook(() => useDatabase(), {wrapper});

        await act(async () => {
            await result.current.connect('conn-123');
        });
        await waitFor(() => expect(result.current.tables).toHaveLength(3));
        vi.mocked(clearAutocompleteCache).mockClear();

        await act(async () => {
            // The metadata calls of a scope this connection does not have may fail;
            // the caches are emptied before any of them is made.
            await Promise.resolve(refresh(result.current)).catch(() => {});
        });

        expect(clearAutocompleteCache).toHaveBeenCalledWith('conn-123');
    });

    it('should not refresh tables when disconnected', async () => {
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(DatabaseProvider, null, children);

        const {result} = renderHook(() => useDatabase(), {wrapper});

        await act(async () => {
            await result.current.refreshTables();
        });

        // Should not invoke get_tables when disconnected
        expect(invoke).not.toHaveBeenCalledWith('get_tables', expect.anything());
    });

    it('should set active table', async () => {
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(DatabaseProvider, null, children);

        const {result} = renderHook(() => useDatabase(), {wrapper});

        await act(async () => {
            await result.current.connect('conn-123');
        });

        await waitFor(() => expect(result.current.activeConnectionId).toBe('conn-123'));

        act(() => {
            result.current.setActiveTable('users');
        });

        expect(result.current.activeTable).toBe('users');

        act(() => {
            result.current.setActiveTable(null);
        });

        expect(result.current.activeTable).toBeNull();
    });

    it('should update window title on connection', async () => {
        vi.mocked(isTauri).mockReturnValue(true);
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(DatabaseProvider, null, children);

        const {result} = renderHook(() => useDatabase(), {wrapper});

        await act(async () => {
            await result.current.connect('conn-123');
        });

        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith('set_window_title', {
                title: 'tabularis - Local MySQL (testdb)',
            });
        });
    });

    it('updates the browser document title without invoking the native window command', async () => {
        vi.mocked(isTauri).mockReturnValue(false);
        document.title = 'Previous page';
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(DatabaseProvider, null, children);
        const {result} = renderHook(() => useDatabase(), {wrapper});

        expect(document.title).toBe('tabularis');
        await act(async () => {
            await result.current.connect('conn-123');
        });
        expect(document.title).toBe('tabularis - Local MySQL (testdb)');
        expect(invoke).not.toHaveBeenCalledWith('set_window_title', expect.anything());
    });

    describe('Views Management', () => {
        it('should load views on connection', async () => {
            const wrapper = ({children}: {children: React.ReactNode}) =>
                React.createElement(DatabaseProvider, null, children);

            const {result} = renderHook(() => useDatabase(), {wrapper});

            await act(async () => {
                await result.current.connect('conn-123');
            });

            await waitFor(() => {
                expect(result.current.views).toHaveLength(2);
                expect(result.current.views[0].name).toBe('active_users');
                expect(result.current.views[1].name).toBe('user_posts_summary');
                expect(result.current.isLoadingViews).toBe(false);
            });
        });

        it('should refresh views', async () => {
            const wrapper = ({children}: {children: React.ReactNode}) =>
                React.createElement(DatabaseProvider, null, children);

            const {result} = renderHook(() => useDatabase(), {wrapper});

            await act(async () => {
                await result.current.connect('conn-123');
            });

            await waitFor(() => expect(result.current.views).toHaveLength(2));

            // Update mock to return additional view
            const updatedViews = [...mockViews, {name: 'new_view'}];
            vi.mocked(invoke).mockImplementation((cmd: string) => {
                if (cmd === 'get_connections') return Promise.resolve(mockConnections);
                if (cmd === 'open_saved_connection')
                    return Promise.resolve('Connection successful!');
                if (cmd === 'get_tables') return Promise.resolve(mockTables);
                if (cmd === 'get_views') return Promise.resolve(updatedViews);
                if (cmd === 'get_routines') return Promise.resolve(mockRoutines);
                if (cmd === 'set_window_title') return Promise.resolve(undefined);
                if (cmd === 'disconnect_connection') return Promise.resolve(undefined);
                return Promise.reject(new Error(`Unexpected command: ${cmd}`));
            });

            await act(async () => {
                await result.current.refreshViews();
            });

            await waitFor(() => {
                expect(result.current.views).toHaveLength(3);
            });
            expect(result.current.views.map((v) => v.name)).toContain('new_view');
        });

        it('should not refresh views when disconnected', async () => {
            const wrapper = ({children}: {children: React.ReactNode}) =>
                React.createElement(DatabaseProvider, null, children);

            const {result} = renderHook(() => useDatabase(), {wrapper});

            await act(async () => {
                await result.current.refreshViews();
            });

            // Should not invoke get_views when disconnected
            expect(invoke).not.toHaveBeenCalledWith('get_views', expect.anything());
        });

        it('should handle views loading state during connection', async () => {
            const wrapper = ({children}: {children: React.ReactNode}) =>
                React.createElement(DatabaseProvider, null, children);

            const {result} = renderHook(() => useDatabase(), {wrapper});

            // Start connection
            act(() => {
                result.current.connect('conn-123');
            });

            // Should be loading immediately after starting connection
            expect(result.current.isLoadingViews).toBe(true);

            await waitFor(() => {
                expect(result.current.isLoadingViews).toBe(false);
            });
        });

        it('should clear views on disconnect', async () => {
            const wrapper = ({children}: {children: React.ReactNode}) =>
                React.createElement(DatabaseProvider, null, children);

            const {result} = renderHook(() => useDatabase(), {wrapper});

            await act(async () => {
                await result.current.connect('conn-123');
            });

            await waitFor(() => expect(result.current.views).toHaveLength(2));

            await act(async () => {
                await result.current.disconnect();
            });

            expect(result.current.views).toHaveLength(0);
        });
    });

    describe('PostgreSQL Schema Selection', () => {
        const mockPgConnections = [
            {
                id: 'pg-conn',
                name: 'Local Postgres',
                params: {
                    driver: 'postgres',
                    host: 'localhost',
                    database: 'mydb',
                },
            },
        ];

        const mockSchemas = ['public', 'analytics', 'staging'];
        const mockPgTables = [{name: 'users'}, {name: 'orders'}];
        const mockPgViews = [{name: 'active_users'}];
        const mockPgRoutines = [{name: 'calc', routine_type: 'FUNCTION'}];

        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(DatabaseProvider, null, children);

        it('should set needsSchemaSelection=true when no saved selection exists', async () => {
            vi.mocked(invoke).mockImplementation((cmd: string) => {
                if (cmd === 'get_connections') return Promise.resolve(mockPgConnections);
                if (cmd === 'open_saved_connection')
                    return Promise.resolve('Connection successful!');
                if (cmd === 'get_driver_manifest') return Promise.resolve(mockPostgresManifest);
                if (cmd === 'get_schemas') return Promise.resolve(mockSchemas);
                if (cmd === 'get_selected_schemas') return Promise.resolve([]);
                if (cmd === 'set_window_title') return Promise.resolve(undefined);
                if (cmd === 'disconnect_connection') return Promise.resolve(undefined);
                return Promise.resolve([]);
            });

            const {result} = renderHook(() => useDatabase(), {wrapper});

            await act(async () => {
                await result.current.connect('pg-conn');
            });

            await waitFor(() => {
                expect(result.current.needsSchemaSelection).toBe(true);
                expect(result.current.selectedSchemas).toEqual([]);
            });

            // Should NOT load tables/views when no schemas selected
            expect(invoke).not.toHaveBeenCalledWith(
                'get_tables',
                expect.objectContaining({connectionId: 'pg-conn'}),
            );
        });

        it('should load only selected schemas when saved selection exists', async () => {
            vi.mocked(invoke).mockImplementation((cmd: string, args?: Record<string, unknown>) => {
                if (cmd === 'get_connections') return Promise.resolve(mockPgConnections);
                if (cmd === 'open_saved_connection')
                    return Promise.resolve('Connection successful!');
                if (cmd === 'get_driver_manifest') return Promise.resolve(mockPostgresManifest);
                if (cmd === 'get_schemas') return Promise.resolve(mockSchemas);
                if (cmd === 'get_selected_schemas') return Promise.resolve(['public']);
                if (cmd === 'get_schema_preference') return Promise.resolve('public');
                if (cmd === 'get_tables') return Promise.resolve(mockPgTables);
                if (cmd === 'get_views') return Promise.resolve(mockPgViews);
                if (cmd === 'get_routines') return Promise.resolve(mockPgRoutines);
                if (cmd === 'set_window_title') return Promise.resolve(undefined);
                if (cmd === 'disconnect_connection') return Promise.resolve(undefined);
                return Promise.resolve(undefined);
            });

            const {result} = renderHook(() => useDatabase(), {wrapper});

            await act(async () => {
                await result.current.connect('pg-conn');
            });

            await waitFor(() => {
                expect(result.current.needsSchemaSelection).toBe(false);
                expect(result.current.selectedSchemas).toEqual(['public']);
                expect(result.current.activeSchema).toBe('public');
            });

            // Should have loaded tables for 'public' schema
            expect(invoke).toHaveBeenCalledWith('get_tables', {
                connectionId: 'pg-conn',
                schema: 'public',
            });
        });

        it('should persist and load data when setSelectedSchemas is called', async () => {
            // Start with no saved selection (needsSchemaSelection=true)
            vi.mocked(invoke).mockImplementation((cmd: string) => {
                if (cmd === 'get_connections') return Promise.resolve(mockPgConnections);
                if (cmd === 'open_saved_connection')
                    return Promise.resolve('Connection successful!');
                if (cmd === 'get_driver_manifest') return Promise.resolve(mockPostgresManifest);
                if (cmd === 'get_schemas') return Promise.resolve(mockSchemas);
                if (cmd === 'get_selected_schemas') return Promise.resolve([]);
                if (cmd === 'set_selected_schemas') return Promise.resolve(undefined);
                if (cmd === 'set_schema_preference') return Promise.resolve(undefined);
                if (cmd === 'set_window_title') return Promise.resolve(undefined);
                if (cmd === 'get_tables') return Promise.resolve(mockPgTables);
                if (cmd === 'get_views') return Promise.resolve(mockPgViews);
                if (cmd === 'get_routines') return Promise.resolve(mockPgRoutines);
                return Promise.resolve(undefined);
            });

            const {result} = renderHook(() => useDatabase(), {wrapper});

            await act(async () => {
                await result.current.connect('pg-conn');
            });

            await waitFor(() => {
                expect(result.current.needsSchemaSelection).toBe(true);
            });

            // User selects schemas
            await act(async () => {
                await result.current.setSelectedSchemas(['public', 'analytics']);
            });

            await waitFor(() => {
                expect(result.current.needsSchemaSelection).toBe(false);
                expect(result.current.selectedSchemas).toEqual(['public', 'analytics']);
            });

            // Should have persisted
            expect(invoke).toHaveBeenCalledWith('set_selected_schemas', {
                connectionId: 'pg-conn',
                schemas: ['public', 'analytics'],
            });
        });

        it('keeps every schema loaded when several are selected at once', async () => {
            // Each schema resolves at its own pace: the first selected one finishes
            // first, so a later write built from a stale snapshot would drop it.
            const tablesBySchema: Record<string, {name: string}[]> = {
                analytics: [{name: 'daily_events'}],
                public: [{name: 'users'}],
            };
            const delayBySchema: Record<string, number> = {analytics: 0, public: 20};
            vi.mocked(invoke).mockImplementation((cmd: string, args?: Record<string, unknown>) => {
                if (cmd === 'get_connections') return Promise.resolve(mockPgConnections);
                if (cmd === 'open_saved_connection')
                    return Promise.resolve('Connection successful!');
                if (cmd === 'get_driver_manifest') return Promise.resolve(mockPostgresManifest);
                if (cmd === 'get_schemas') return Promise.resolve(mockSchemas);
                if (cmd === 'get_selected_schemas') return Promise.resolve([]);
                if (cmd === 'get_tables') {
                    const schema = String(args?.schema);
                    return new Promise((resolve) =>
                        setTimeout(
                            () => resolve(tablesBySchema[schema] ?? []),
                            delayBySchema[schema] ?? 0,
                        ),
                    );
                }
                if (cmd === 'get_views' || cmd === 'get_routines' || cmd === 'get_triggers') {
                    return Promise.resolve([]);
                }
                return Promise.resolve(undefined);
            });

            const {result} = renderHook(() => useDatabase(), {wrapper});

            await act(async () => {
                await result.current.connect('pg-conn');
            });
            await waitFor(() => {
                expect(result.current.needsSchemaSelection).toBe(true);
            });

            await act(async () => {
                await result.current.setSelectedSchemas(['analytics', 'public']);
            });

            await waitFor(() => {
                expect(result.current.schemaDataMap.public?.isLoaded).toBe(true);
            });
            expect(result.current.schemaDataMap.analytics).toMatchObject({
                tables: [{name: 'daily_events'}],
                isLoaded: true,
                isLoading: false,
            });
            expect(result.current.schemaDataMap.public).toMatchObject({
                tables: [{name: 'users'}],
                isLoaded: true,
                isLoading: false,
            });
        });

        it('keeps other schemas when refreshing schemas concurrently', async () => {
            const tablesBySchema: Record<string, {name: string}[]> = {
                public: [{name: 'users'}],
                analytics: [{name: 'daily_events'}],
            };
            const delayBySchema: Record<string, number> = {public: 0, analytics: 20};
            vi.mocked(invoke).mockImplementation((cmd: string, args?: Record<string, unknown>) => {
                if (cmd === 'get_connections') return Promise.resolve(mockPgConnections);
                if (cmd === 'open_saved_connection')
                    return Promise.resolve('Connection successful!');
                if (cmd === 'get_driver_manifest') return Promise.resolve(mockPostgresManifest);
                if (cmd === 'get_schemas') return Promise.resolve(mockSchemas);
                if (cmd === 'get_selected_schemas') return Promise.resolve(['public', 'analytics']);
                if (cmd === 'get_schema_preference') return Promise.resolve('public');
                if (cmd === 'get_tables') {
                    const schema = String(args?.schema);
                    return new Promise((resolve) =>
                        setTimeout(
                            () => resolve(tablesBySchema[schema] ?? []),
                            delayBySchema[schema] ?? 0,
                        ),
                    );
                }
                if (cmd === 'get_views' || cmd === 'get_routines' || cmd === 'get_triggers') {
                    return Promise.resolve([]);
                }
                return Promise.resolve(undefined);
            });

            const {result} = renderHook(() => useDatabase(), {wrapper});

            await act(async () => {
                await result.current.connect('pg-conn');
            });
            await waitFor(() => {
                expect(result.current.schemaDataMap.public?.isLoaded).toBe(true);
            });
            // Only the active schema is preloaded on connect; load the other one.
            await act(async () => {
                await result.current.loadSchemaData('analytics');
            });
            expect(result.current.schemaDataMap.analytics?.isLoaded).toBe(true);
            expect(result.current.schemaDataMap.public?.isLoaded).toBe(true);

            tablesBySchema.public = [{name: 'users'}, {name: 'orders'}];
            tablesBySchema.analytics = [{name: 'daily_events'}, {name: 'sessions'}];
            await act(async () => {
                await Promise.all([
                    result.current.refreshSchemaData('public'),
                    result.current.refreshSchemaData('analytics'),
                ]);
            });

            expect(result.current.schemaDataMap.public?.tables).toEqual([
                {name: 'users'},
                {name: 'orders'},
            ]);
            expect(result.current.schemaDataMap.analytics?.tables).toEqual([
                {name: 'daily_events'},
                {name: 'sessions'},
            ]);
            expect(result.current.schemaDataMap.public?.isLoading).toBe(false);
            expect(result.current.schemaDataMap.analytics?.isLoading).toBe(false);
        });

        it('should update activeSchema when removed from selection', async () => {
            vi.mocked(invoke).mockImplementation((cmd: string) => {
                if (cmd === 'get_connections') return Promise.resolve(mockPgConnections);
                if (cmd === 'open_saved_connection')
                    return Promise.resolve('Connection successful!');
                if (cmd === 'get_driver_manifest') return Promise.resolve(mockPostgresManifest);
                if (cmd === 'get_schemas') return Promise.resolve(mockSchemas);
                if (cmd === 'get_selected_schemas') return Promise.resolve(['public', 'analytics']);
                if (cmd === 'get_schema_preference') return Promise.resolve('analytics');
                if (cmd === 'set_selected_schemas') return Promise.resolve(undefined);
                if (cmd === 'set_schema_preference') return Promise.resolve(undefined);
                if (cmd === 'set_window_title') return Promise.resolve(undefined);
                if (cmd === 'get_tables') return Promise.resolve(mockPgTables);
                if (cmd === 'get_views') return Promise.resolve(mockPgViews);
                if (cmd === 'get_routines') return Promise.resolve(mockPgRoutines);
                return Promise.resolve(undefined);
            });

            const {result} = renderHook(() => useDatabase(), {wrapper});

            await act(async () => {
                await result.current.connect('pg-conn');
            });

            await waitFor(() => {
                expect(result.current.activeSchema).toBe('analytics');
            });

            // Remove analytics from selection
            await act(async () => {
                await result.current.setSelectedSchemas(['public']);
            });

            await waitFor(() => {
                expect(result.current.activeSchema).toBe('public');
            });
        });

        it('should reset schema selection state on disconnect', async () => {
            vi.mocked(invoke).mockImplementation((cmd: string) => {
                if (cmd === 'get_connections') return Promise.resolve(mockPgConnections);
                if (cmd === 'open_saved_connection')
                    return Promise.resolve('Connection successful!');
                if (cmd === 'get_driver_manifest') return Promise.resolve(mockPostgresManifest);
                if (cmd === 'get_schemas') return Promise.resolve(mockSchemas);
                if (cmd === 'get_selected_schemas') return Promise.resolve(['public']);
                if (cmd === 'get_schema_preference') return Promise.resolve('public');
                if (cmd === 'set_window_title') return Promise.resolve(undefined);
                if (cmd === 'get_tables') return Promise.resolve(mockPgTables);
                if (cmd === 'get_views') return Promise.resolve(mockPgViews);
                if (cmd === 'get_routines') return Promise.resolve(mockPgRoutines);
                return Promise.resolve(undefined);
            });

            const {result} = renderHook(() => useDatabase(), {wrapper});

            await act(async () => {
                await result.current.connect('pg-conn');
            });

            await waitFor(() => {
                expect(result.current.selectedSchemas).toEqual(['public']);
            });

            await act(async () => {
                await result.current.disconnect();
            });

            expect(result.current.selectedSchemas).toEqual([]);
            expect(result.current.needsSchemaSelection).toBe(false);
        });

        it('should filter saved selection against available schemas', async () => {
            vi.mocked(invoke).mockImplementation((cmd: string) => {
                if (cmd === 'get_connections') return Promise.resolve(mockPgConnections);
                if (cmd === 'open_saved_connection')
                    return Promise.resolve('Connection successful!');
                if (cmd === 'get_driver_manifest') return Promise.resolve(mockPostgresManifest);
                if (cmd === 'get_schemas') return Promise.resolve(['public', 'analytics']); // 'deleted_schema' not available
                if (cmd === 'get_selected_schemas')
                    return Promise.resolve(['public', 'deleted_schema']); // saved has stale entry
                if (cmd === 'get_schema_preference') return Promise.resolve('public');
                if (cmd === 'set_window_title') return Promise.resolve(undefined);
                if (cmd === 'get_tables') return Promise.resolve(mockPgTables);
                if (cmd === 'get_views') return Promise.resolve(mockPgViews);
                if (cmd === 'get_routines') return Promise.resolve(mockPgRoutines);
                return Promise.resolve(undefined);
            });

            const {result} = renderHook(() => useDatabase(), {wrapper});

            await act(async () => {
                await result.current.connect('pg-conn');
            });

            await waitFor(() => {
                // Only 'public' should remain (deleted_schema filtered out)
                expect(result.current.selectedSchemas).toEqual(['public']);
                expect(result.current.needsSchemaSelection).toBe(false);
            });
        });
    });

    describe('PostgreSQL Nested Multi-Database Selection', () => {
        // An array `database` (as opposed to a plain string) is the explicit
        // opt-in signal for a schema-based multi-db connection — see
        // hasOptedIntoDatabaseSelection. This is what NewConnectionModal now
        // persists when the user picks 2+ databases via the Databases tab.
        const mockNestedPgConnections = [
            {
                id: 'pg-nested-conn',
                name: 'Multi-DB Postgres',
                params: {
                    driver: 'postgres',
                    host: 'localhost',
                    database: ['analytics', 'reporting'],
                },
            },
        ];

        const mockSchemas = ['public', 'internal'];
        const mockPgTables = [{name: 'events'}];
        const mockPgViews = [{name: 'daily_totals'}];
        const mockPgRoutines = [{name: 'refresh_totals', routine_type: 'PROCEDURE'}];

        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(DatabaseProvider, null, children);

        it("pre-loads the first database's schemas and tables into nestedDatabaseDataMap", async () => {
            vi.mocked(invoke).mockImplementation((cmd: string, args?: Record<string, unknown>) => {
                if (cmd === 'get_connections') return Promise.resolve(mockNestedPgConnections);
                if (cmd === 'open_saved_connection')
                    return Promise.resolve('Connection successful!');
                if (cmd === 'get_driver_manifest') return Promise.resolve(mockPostgresManifest);
                if (cmd === 'get_available_databases')
                    return Promise.resolve(['analytics', 'reporting']);
                if (cmd === 'get_schemas') {
                    expect(args).toMatchObject({database: 'analytics'});
                    return Promise.resolve(mockSchemas);
                }
                if (cmd === 'get_selected_schemas') return Promise.resolve(['public']);
                if (cmd === 'get_schema_preference') return Promise.resolve('public');
                if (cmd === 'get_tables') {
                    expect(args).toMatchObject({schema: 'public', database: 'analytics'});
                    return Promise.resolve(mockPgTables);
                }
                if (cmd === 'get_views') return Promise.resolve(mockPgViews);
                if (cmd === 'get_routines') return Promise.resolve(mockPgRoutines);
                if (cmd === 'set_window_title') return Promise.resolve(undefined);
                if (cmd === 'disconnect_connection') return Promise.resolve(undefined);
                return Promise.resolve(undefined);
            });

            const {result} = renderHook(() => useDatabase(), {wrapper});

            await act(async () => {
                await result.current.connect('pg-nested-conn');
            });

            await waitFor(() => {
                expect(result.current.selectedDatabases).toEqual(['analytics', 'reporting']);
            });

            const nested = result.current.nestedDatabaseDataMap['analytics'];
            expect(nested).toBeDefined();
            expect(nested.schemasLoaded).toBe(true);
            expect(nested.schemas).toEqual(mockSchemas);
            expect(nested.selectedSchemas).toEqual(['public']);
            expect(nested.activeSchema).toBe('public');
            expect(nested.needsSchemaSelection).toBe(false);
            expect(nested.schemaDataMap['public']?.tables).toEqual(mockPgTables);
            expect(nested.schemaDataMap['public']?.isLoaded).toBe(true);

            // The connection-level (non-nested) schema fields must stay untouched —
            // this connection never takes the plain schema-only branch.
            expect(result.current.schemas).toEqual([]);
            expect(result.current.selectedSchemas).toEqual([]);
            expect(result.current.needsSchemaSelection).toBe(false);
            expect(result.current.schemaDataMap).toEqual({});
        });

        it('marks needsSchemaSelection on the nested database when it has no saved schema selection', async () => {
            vi.mocked(invoke).mockImplementation((cmd: string) => {
                if (cmd === 'get_connections') return Promise.resolve(mockNestedPgConnections);
                if (cmd === 'open_saved_connection')
                    return Promise.resolve('Connection successful!');
                if (cmd === 'get_driver_manifest') return Promise.resolve(mockPostgresManifest);
                if (cmd === 'get_available_databases')
                    return Promise.resolve(['analytics', 'reporting']);
                if (cmd === 'get_schemas') return Promise.resolve(mockSchemas);
                if (cmd === 'get_selected_schemas') return Promise.resolve([]);
                if (cmd === 'set_window_title') return Promise.resolve(undefined);
                if (cmd === 'disconnect_connection') return Promise.resolve(undefined);
                return Promise.resolve(undefined);
            });

            const {result} = renderHook(() => useDatabase(), {wrapper});

            await act(async () => {
                await result.current.connect('pg-nested-conn');
            });

            await waitFor(() => {
                const nested = result.current.nestedDatabaseDataMap['analytics'];
                expect(nested?.needsSchemaSelection).toBe(true);
                expect(nested?.selectedSchemas).toEqual([]);
            });
        });

        it('confirming a schema selection on a nested database clears needsSchemaSelection and loads the schema (regression: stale-closure overwrite)', async () => {
            // Reproduces the reported bug: on a database with no saved schema
            // selection, checking a schema and clicking "Confirm" called
            // setSelectedSchemasForDatabase, which immediately triggers
            // loadNestedSchemaData for the same database. Both used to rebuild
            // `nestedDatabaseDataMap` from independently stale closures, so the
            // load's own update clobbered `needsSchemaSelection` back to `true`
            // right after Confirm had cleared it -- the picker reappeared with
            // nothing checked and no schema ever loaded.
            vi.mocked(invoke).mockImplementation((cmd: string, args?: Record<string, unknown>) => {
                if (cmd === 'get_connections') return Promise.resolve(mockNestedPgConnections);
                if (cmd === 'open_saved_connection')
                    return Promise.resolve('Connection successful!');
                if (cmd === 'get_driver_manifest') return Promise.resolve(mockPostgresManifest);
                if (cmd === 'get_available_databases')
                    return Promise.resolve(['analytics', 'reporting']);
                if (cmd === 'get_schemas') return Promise.resolve(mockSchemas);
                if (cmd === 'get_selected_schemas') return Promise.resolve([]);
                if (cmd === 'get_tables') {
                    expect(args).toMatchObject({schema: 'public', database: 'analytics'});
                    return Promise.resolve(mockPgTables);
                }
                if (cmd === 'get_views') return Promise.resolve(mockPgViews);
                if (cmd === 'get_routines') return Promise.resolve(mockPgRoutines);
                if (cmd === 'set_selected_schemas') return Promise.resolve(undefined);
                if (cmd === 'set_schema_preference') return Promise.resolve(undefined);
                if (cmd === 'set_window_title') return Promise.resolve(undefined);
                if (cmd === 'disconnect_connection') return Promise.resolve(undefined);
                return Promise.resolve(undefined);
            });

            const {result} = renderHook(() => useDatabase(), {wrapper});

            await act(async () => {
                await result.current.connect('pg-nested-conn');
            });

            await waitFor(() => {
                expect(
                    result.current.nestedDatabaseDataMap['analytics']?.needsSchemaSelection,
                ).toBe(true);
            });

            await act(async () => {
                await result.current.setSelectedSchemasForDatabase(
                    'analytics',
                    ['public'],
                    'pg-nested-conn',
                );
            });

            await waitFor(() => {
                const nested = result.current.nestedDatabaseDataMap['analytics'];
                expect(nested?.needsSchemaSelection).toBe(false);
                expect(nested?.selectedSchemas).toEqual(['public']);
                expect(nested?.activeSchema).toBe('public');
                expect(nested?.schemaDataMap['public']?.isLoaded).toBe(true);
                expect(nested?.schemaDataMap['public']?.tables).toEqual(mockPgTables);
            });

            // The other nested database must be untouched by this call.
            expect(result.current.nestedDatabaseDataMap['reporting']).toBeUndefined();
        });

        it(
            "regression: the database row's Refresh button must force a real re-fetch of the schema " +
                'list, since schemasLoaded otherwise makes loadNestedSchemas a permanent no-op after ' +
                'the first load — a schema created afterwards (e.g. via the new per-schema console) ' +
                'would never appear no matter how many times Refresh was clicked',
            async () => {
                let schemaListCallCount = 0;
                vi.mocked(invoke).mockImplementation((cmd: string) => {
                    if (cmd === 'get_connections') return Promise.resolve(mockNestedPgConnections);
                    if (cmd === 'open_saved_connection')
                        return Promise.resolve('Connection successful!');
                    if (cmd === 'get_driver_manifest') return Promise.resolve(mockPostgresManifest);
                    if (cmd === 'get_available_databases')
                        return Promise.resolve(['analytics', 'reporting']);
                    if (cmd === 'get_schemas') {
                        schemaListCallCount += 1;
                        return Promise.resolve(
                            schemaListCallCount === 1 ? ['public'] : ['public', 'store'],
                        );
                    }
                    if (cmd === 'get_selected_schemas') return Promise.resolve(['public']);
                    if (cmd === 'get_schema_preference') return Promise.resolve('public');
                    if (cmd === 'get_tables') return Promise.resolve([]);
                    if (cmd === 'get_views') return Promise.resolve([]);
                    if (cmd === 'get_routines') return Promise.resolve([]);
                    if (cmd === 'set_window_title') return Promise.resolve(undefined);
                    if (cmd === 'disconnect_connection') return Promise.resolve(undefined);
                    return Promise.resolve(undefined);
                });

                const {result} = renderHook(() => useDatabase(), {wrapper});

                await act(async () => {
                    await result.current.connect('pg-nested-conn');
                });

                await waitFor(() => {
                    expect(result.current.nestedDatabaseDataMap['analytics']?.schemas).toEqual([
                        'public',
                    ]);
                });

                // Without force: the guard makes this a no-op even though the
                // mocked server response has since changed underneath it.
                await act(async () => {
                    await result.current.loadNestedSchemas('analytics', 'pg-nested-conn');
                });
                expect(result.current.nestedDatabaseDataMap['analytics']?.schemas).toEqual([
                    'public',
                ]);

                // With force: the new schema shows up, and the existing selection
                // (confirmed via get_selected_schemas, unaffected by the new schema
                // appearing) is preserved rather than reset.
                await act(async () => {
                    await result.current.loadNestedSchemas('analytics', 'pg-nested-conn', true);
                });
                await waitFor(() => {
                    expect(result.current.nestedDatabaseDataMap['analytics']?.schemas).toEqual([
                        'public',
                        'store',
                    ]);
                });
                expect(result.current.nestedDatabaseDataMap['analytics']?.selectedSchemas).toEqual([
                    'public',
                ]);
            },
        );
    });

    describe('schema-changed (#1787)', () => {
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(DatabaseProvider, null, children);

        const pgConnections = [
            {
                id: 'pg-conn',
                name: 'Local Postgres',
                params: {driver: 'postgres', host: 'localhost', database: 'mydb'},
            },
        ];
        const nestedConnections = [
            {
                id: 'pg-nested-conn',
                name: 'Multi-DB Postgres',
                params: {
                    driver: 'postgres',
                    host: 'localhost',
                    database: ['analytics', 'reporting'],
                },
            },
        ];

        /** The handler the provider registered for `schema-changed`. */
        const schemaChangedHandler = () => {
            const call = vi
                .mocked(useTabularisClient().subscribe)
                .mock.calls.find(([name]) => name === 'schema-changed');
            expect(call, 'the provider subscribes to schema-changed').toBeDefined();
            return call![1] as (payload: {connectionId: string}) => void;
        };

        const answers = (
            tables: (schema?: string) => unknown[],
            extra: Record<string, unknown> = {},
        ) =>
            vi.mocked(invoke).mockImplementation((cmd: string, args?: unknown) => {
                if (cmd === 'get_connections')
                    return Promise.resolve(extra.connections ?? mockConnections);
                if (cmd === 'open_saved_connection')
                    return Promise.resolve('Connection successful!');
                if (cmd === 'get_driver_manifest')
                    return extra.manifest
                        ? Promise.resolve(extra.manifest)
                        : Promise.reject(new Error('no manifest'));
                if (cmd === 'get_available_databases')
                    return Promise.resolve(['analytics', 'reporting']);
                if (cmd === 'get_schemas')
                    return Promise.resolve(
                        typeof extra.schemas === 'function'
                            ? (
                                  extra.schemas as (
                                      database?: string,
                                  ) => string[] | Promise<string[]>
                              )((args as {database?: string} | undefined)?.database)
                            : ['public'],
                    );
                if (cmd === 'get_selected_schemas')
                    return Promise.resolve(
                        typeof extra.selected === 'function'
                            ? (extra.selected as () => string[] | Promise<string[]>)()
                            : ['public'],
                    );
                if (cmd === 'get_schema_preference') return Promise.resolve('public');
                if (cmd === 'get_tables')
                    return Promise.resolve(tables((args as {schema?: string} | undefined)?.schema));
                if (cmd === 'get_views') return Promise.resolve(mockViews);
                if (cmd === 'get_routines') return Promise.resolve(mockRoutines);
                if (cmd === 'set_window_title') return Promise.resolve(undefined);
                if (cmd === 'disconnect_connection') return Promise.resolve(undefined);
                if (cmd === 'register_active_connection') return Promise.resolve(undefined);
                return Promise.resolve(undefined);
            });

        it('reloads the lists of a flat connection and drops its autocomplete cache', async () => {
            let tables: unknown[] = mockTables;
            answers(() => tables);
            const {result} = renderHook(() => useDatabase(), {wrapper});
            await act(async () => {
                await result.current.connect('conn-123');
            });
            await waitFor(() => expect(result.current.tables).toHaveLength(3));

            tables = [...mockTables, {name: 'created_in_console'}];
            await act(async () => {
                schemaChangedHandler()({connectionId: 'conn-123'});
            });

            await waitFor(() => expect(result.current.tables).toHaveLength(4));
            expect(result.current.tables.map((t) => t.name)).toContain('created_in_console');
            expect(clearAutocompleteCache).toHaveBeenCalledWith('conn-123');
        });

        it('reloads each schema the Explorer has already loaded', async () => {
            let tables: unknown[] = [{name: 'users'}];
            answers(() => tables, {connections: pgConnections, manifest: mockPostgresManifest});
            const {result} = renderHook(() => useDatabase(), {wrapper});
            await act(async () => {
                await result.current.connect('pg-conn');
            });
            await waitFor(() =>
                expect(result.current.schemaDataMap['public']?.isLoaded).toBe(true),
            );

            tables = [{name: 'users'}, {name: 'created_in_console'}];
            await act(async () => {
                schemaChangedHandler()({connectionId: 'pg-conn'});
            });

            await waitFor(() =>
                expect(result.current.schemaDataMap['public']?.tables).toHaveLength(2),
            );
        });

        it('reloads each schema loaded under a nested database', async () => {
            let tables: unknown[] = [{name: 'events'}];
            answers(() => tables, {
                connections: nestedConnections,
                manifest: mockPostgresManifest,
            });
            const {result} = renderHook(() => useDatabase(), {wrapper});
            await act(async () => {
                await result.current.connect('pg-nested-conn');
            });
            await waitFor(() =>
                expect(
                    result.current.nestedDatabaseDataMap['analytics']?.schemaDataMap['public']
                        ?.isLoaded,
                ).toBe(true),
            );

            tables = [{name: 'events'}, {name: 'created_in_console'}];
            await act(async () => {
                schemaChangedHandler()({connectionId: 'pg-nested-conn'});
            });

            await waitFor(() =>
                expect(
                    result.current.nestedDatabaseDataMap['analytics']?.schemaDataMap['public']
                        ?.tables,
                ).toHaveLength(2),
            );
        });

        it('reloads the schema list of a nested database and keeps the selection', async () => {
            let schemas = ['public'];
            answers(() => [{name: 'events'}], {
                connections: nestedConnections,
                manifest: mockPostgresManifest,
                schemas: () => schemas,
            });
            const {result} = renderHook(() => useDatabase(), {wrapper});
            await act(async () => {
                await result.current.connect('pg-nested-conn');
            });
            await waitFor(() =>
                expect(result.current.nestedDatabaseDataMap['analytics']?.schemasLoaded).toBe(true),
            );

            schemas = ['public', 'audit'];
            await act(async () => {
                schemaChangedHandler()({connectionId: 'pg-nested-conn'});
            });

            await waitFor(() =>
                expect(result.current.nestedDatabaseDataMap['analytics']?.schemas).toEqual([
                    'public',
                    'audit',
                ]),
            );
            const nested = result.current.nestedDatabaseDataMap['analytics'];
            expect(nested?.selectedSchemas).toEqual(['public']);
            expect(nested?.needsSchemaSelection).toBe(false);
        });

        it('keeps a newer schema list when an older Refresh of the database finishes last', async () => {
            let schemas = ['public'];
            let releaseSelection: (() => void) | undefined;
            let holdSelection = false;
            answers(() => [{name: 'events'}], {
                connections: nestedConnections,
                manifest: mockPostgresManifest,
                schemas: () => schemas,
                // The Refresh reads the list, then waits on the saved selection.
                selected: () =>
                    holdSelection
                        ? new Promise<string[]>((resolve) => {
                              releaseSelection = () => resolve(['public']);
                          })
                        : ['public'],
            });
            const {result} = renderHook(() => useDatabase(), {wrapper});
            await act(async () => {
                await result.current.connect('pg-nested-conn');
            });
            await waitFor(() =>
                expect(result.current.nestedDatabaseDataMap['analytics']?.schemasLoaded).toBe(true),
            );

            // The database row's Refresh reads ['public'] and then stalls.
            holdSelection = true;
            let refresh: Promise<void> | undefined;
            act(() => {
                refresh = result.current.loadNestedSchemas('analytics', 'pg-nested-conn', true);
            });
            await waitFor(() => expect(releaseSelection).toBeDefined());

            // CREATE SCHEMA audit runs in a console and its refresh finishes first.
            schemas = ['public', 'audit'];
            await act(async () => {
                schemaChangedHandler()({connectionId: 'pg-nested-conn'});
            });
            await waitFor(() =>
                expect(result.current.nestedDatabaseDataMap['analytics']?.schemas).toEqual([
                    'public',
                    'audit',
                ]),
            );

            await act(async () => {
                releaseSelection?.();
                await refresh;
            });

            const nested = result.current.nestedDatabaseDataMap['analytics'];
            expect(nested?.schemas).toEqual(['public', 'audit']);
            // The older Refresh still settles its own flag and the selection.
            expect(nested?.isLoadingSchemas).toBe(false);
            expect(nested?.selectedSchemas).toEqual(['public']);
        });

        it('keeps a newer schema list when an older event refresh finishes last', async () => {
            let schemas = ['public'];
            let releaseEventRead: (() => void) | undefined;
            let holdNextRead = false;
            answers(() => [{name: 'events'}], {
                connections: nestedConnections,
                manifest: mockPostgresManifest,
                schemas: () => {
                    if (!holdNextRead) return schemas;
                    holdNextRead = false;
                    const outdated = schemas;
                    return new Promise<string[]>((resolve) => {
                        releaseEventRead = () => resolve(outdated);
                    });
                },
            });
            const {result} = renderHook(() => useDatabase(), {wrapper});
            await act(async () => {
                await result.current.connect('pg-nested-conn');
            });
            await waitFor(() =>
                expect(result.current.nestedDatabaseDataMap['analytics']?.schemasLoaded).toBe(true),
            );

            // The event refresh reads ['public'] and stalls on the wire.
            holdNextRead = true;
            await act(async () => {
                schemaChangedHandler()({connectionId: 'pg-nested-conn'});
            });
            await waitFor(() => expect(releaseEventRead).toBeDefined());

            // A Refresh started afterwards sees the new schema and finishes first.
            schemas = ['public', 'audit'];
            await act(async () => {
                await result.current.loadNestedSchemas('analytics', 'pg-nested-conn', true);
            });
            expect(result.current.nestedDatabaseDataMap['analytics']?.schemas).toEqual([
                'public',
                'audit',
            ]);

            await act(async () => {
                releaseEventRead?.();
            });
            await act(async () => {});

            expect(result.current.nestedDatabaseDataMap['analytics']?.schemas).toEqual([
                'public',
                'audit',
            ]);
        });

        it('leaves the top-level schema list of a multi-database connection empty', async () => {
            answers(() => [{name: 'events'}], {
                connections: nestedConnections,
                manifest: mockPostgresManifest,
            });
            const {result} = renderHook(() => useDatabase(), {wrapper});
            await act(async () => {
                await result.current.connect('pg-nested-conn');
            });
            await waitFor(() =>
                expect(result.current.nestedDatabaseDataMap['analytics']?.schemasLoaded).toBe(true),
            );
            expect(result.current.schemas).toEqual([]);
            vi.mocked(invoke).mockClear();

            await act(async () => {
                schemaChangedHandler()({connectionId: 'pg-nested-conn'});
            });
            await waitFor(() =>
                expect(vi.mocked(invoke)).toHaveBeenCalledWith(
                    'get_schemas',
                    expect.objectContaining({database: 'analytics'}),
                ),
            );

            // A filled top-level list would switch the Explorer to its
            // single-database layout and hide both database trees.
            expect(result.current.schemas).toEqual([]);
            const withoutDatabase = vi
                .mocked(invoke)
                .mock.calls.filter(
                    ([cmd, args]) =>
                        cmd === 'get_schemas' &&
                        !(args as {database?: string} | undefined)?.database,
                );
            expect(withoutDatabase).toEqual([]);
        });

        it('reloads each database a multi-database connection has loaded', async () => {
            let tables: unknown[] = [{name: 'users'}];
            answers(() => tables, {manifest: mockMysqlManifest});
            const {result} = renderHook(() => useDatabase(), {wrapper});
            await act(async () => {
                await result.current.connect('conn-123');
            });
            await waitFor(() =>
                expect(result.current.databaseDataMap['testdb']?.isLoaded).toBe(true),
            );

            tables = [{name: 'users'}, {name: 'created_in_console'}];
            await act(async () => {
                schemaChangedHandler()({connectionId: 'conn-123'});
            });

            await waitFor(() =>
                expect(result.current.databaseDataMap['testdb']?.tables).toHaveLength(2),
            );
        });

        it('keeps every database refreshed when several finish at once', async () => {
            // Each refresh used to rebuild the whole database map from the state it
            // captured before its requests, so the last one to land put every other
            // database back to its old tables.
            let created = false;
            answers(
                (schema) =>
                    created ? [{name: `${schema}_old`}, {name: 'made'}] : [{name: `${schema}_old`}],
                {
                    manifest: mockMysqlManifest,
                },
            );
            const {result} = renderHook(() => useDatabase(), {wrapper});
            await act(async () => {
                await result.current.connect('conn-123');
            });
            await waitFor(() =>
                expect(result.current.databaseDataMap['testdb']?.isLoaded).toBe(true),
            );
            await act(async () => {
                await result.current.loadDatabaseData('otherdb');
            });
            await waitFor(() =>
                expect(result.current.databaseDataMap['otherdb']?.isLoaded).toBe(true),
            );

            created = true;
            await act(async () => {
                schemaChangedHandler()({connectionId: 'conn-123'});
            });

            await waitFor(() => {
                expect(result.current.databaseDataMap['testdb']?.tables).toHaveLength(2);
                expect(result.current.databaseDataMap['otherdb']?.tables).toHaveLength(2);
            });
            expect(result.current.databaseDataMap['testdb']?.isLoading).toBe(false);
            expect(result.current.databaseDataMap['otherdb']?.isLoading).toBe(false);
        });

        it('runs one refresh at a time and folds extra events into one follow-up', async () => {
            let tables: unknown[] = mockTables;
            answers(() => tables);
            const {result} = renderHook(() => useDatabase(), {wrapper});
            await act(async () => {
                await result.current.connect('conn-123');
            });
            await waitFor(() => expect(result.current.tables).toHaveLength(3));

            const answer = vi.mocked(invoke).getMockImplementation()!;
            const gates: Array<() => void> = [];
            vi.mocked(invoke).mockImplementation(((cmd: string, args?: unknown) =>
                cmd === 'get_tables'
                    ? new Promise((resolve) => gates.push(() => resolve(answer(cmd, args))))
                    : answer(cmd, args)) as typeof invoke);
            const tableReads = () =>
                vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'get_tables').length;
            const before = tableReads();

            await act(async () => {
                schemaChangedHandler()({connectionId: 'conn-123'});
                schemaChangedHandler()({connectionId: 'conn-123'});
                schemaChangedHandler()({connectionId: 'conn-123'});
            });
            expect(tableReads() - before, 'a second pass must wait for the first').toBe(1);

            tables = [...mockTables, {name: 'created_in_console'}];
            await act(async () => gates.shift()!());
            await waitFor(() => expect(tableReads() - before).toBe(2));
            await act(async () => gates.shift()!());

            await waitFor(() => expect(result.current.tables).toHaveLength(4));
            expect(tableReads() - before, 'three events, one follow-up').toBe(2);
        });

        it('reloads the schema list so a created or dropped schema reaches the picker', async () => {
            answers(() => [{name: 'users'}], {
                connections: pgConnections,
                manifest: mockPostgresManifest,
            });
            const {result} = renderHook(() => useDatabase(), {wrapper});
            await act(async () => {
                await result.current.connect('pg-conn');
            });
            await waitFor(() => expect(result.current.schemas).toEqual(['public']));

            const answer = vi.mocked(invoke).getMockImplementation()!;
            vi.mocked(invoke).mockImplementation(((cmd: string, args?: unknown) =>
                cmd === 'get_schemas'
                    ? Promise.resolve(['public', 'made_in_console'])
                    : answer(cmd, args)) as typeof invoke);
            await act(async () => {
                schemaChangedHandler()({connectionId: 'pg-conn'});
            });

            await waitFor(() =>
                expect(result.current.schemas).toEqual(['public', 'made_in_console']),
            );
        });

        it('ignores a connection this window does not have open', async () => {
            answers(() => mockTables);
            const {result} = renderHook(() => useDatabase(), {wrapper});
            await act(async () => {
                await result.current.connect('conn-123');
            });
            await waitFor(() => expect(result.current.tables).toHaveLength(3));
            vi.mocked(invoke).mockClear();
            vi.mocked(clearAutocompleteCache).mockClear();

            await act(async () => {
                schemaChangedHandler()({connectionId: 'someone-elses-connection'});
            });

            expect(invoke).not.toHaveBeenCalled();
            expect(clearAutocompleteCache).not.toHaveBeenCalled();
        });
    });
});

describe('DatabaseProvider connection-health-failed', () => {
    const connection = {
        id: 'conn-123',
        name: 'Local MySQL',
        params: {driver: 'mysql', host: 'localhost', database: 'testdb'},
    };
    let generation = 0;
    let registered: Promise<number> | null = null;

    beforeEach(() => {
        vi.resetAllMocks();
        generation = 0;
        registered = null;
        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'get_connections') return Promise.resolve([connection]);
            if (cmd === 'get_driver_manifest') return Promise.resolve(mockMysqlManifest);
            if (cmd === 'open_saved_connection') return Promise.resolve('Connection successful!');
            if (cmd === 'register_active_connection') {
                generation += 1;
                return registered ?? Promise.resolve(generation);
            }
            if (cmd === 'get_databases') return Promise.resolve([]);
            return Promise.resolve([]);
        });
    });

    const renderProvider = () =>
        renderHook(useDatabase, {
            wrapper: ({children}: {children: React.ReactNode}) =>
                React.createElement(DatabaseProvider, null, children),
        });

    const failure = (hold: number) => {
        const client = useTabularisClient();
        const handler = vi
            .mocked(client.subscribe)
            .mock.calls.filter(([event]) => event === 'connection-health-failed')
            .at(-1)?.[1] as (payload: {
            connectionId: string;
            error: string;
            generation?: number;
        }) => void;
        act(() => handler({connectionId: 'conn-123', error: 'gone', generation: hold}));
    };

    const isOpen = (result: {current: ReturnType<typeof useDatabase>}) =>
        result.current.openConnectionIds.includes('conn-123') &&
        result.current.connectionDataMap['conn-123'] !== undefined;

    it('keeps a reopened connection when the failure of the earlier hold arrives, and closes it on its own', async () => {
        const {result} = renderProvider();
        await act(async () => {
            await result.current.connect('conn-123');
        });
        await act(async () => {
            await result.current.connect('conn-123');
        });
        expect(isOpen(result)).toBe(true);

        failure(1);
        expect(isOpen(result)).toBe(true);
        expect(result.current.connectionDataMap['conn-123']?.isConnected).toBe(true);
        expect(result.current.activeConnectionId).toBe('conn-123');

        failure(2);
        expect(isOpen(result)).toBe(false);
        expect(result.current.activeConnectionId).toBeNull();
    });

    it('lets a reopen still in flight finish when the failure of the earlier hold arrives', async () => {
        const {result} = renderProvider();
        await act(async () => {
            await result.current.connect('conn-123');
        });
        let resolveHold: (hold: number) => void = () => {};
        registered = new Promise((resolve) => {
            resolveHold = resolve;
        });
        let reopen: Promise<void> = Promise.resolve();
        await act(async () => {
            reopen = result.current.connect('conn-123');
            await vi.waitFor(() => expect(generation).toBe(2));
        });

        failure(1);
        await act(async () => {
            resolveHold(2);
            await reopen;
        });
        expect(isOpen(result)).toBe(true);
        expect(result.current.connectionDataMap['conn-123']?.isConnected).toBe(true);
    });

    it('keeps the newest hold when the registration of an earlier hold answers last', async () => {
        const holds = new Map<number, (hold: number) => void>();
        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'get_connections') return Promise.resolve([connection]);
            if (cmd === 'get_driver_manifest') return Promise.resolve(mockMysqlManifest);
            if (cmd === 'open_saved_connection') return Promise.resolve('Connection successful!');
            if (cmd === 'register_active_connection') {
                generation += 1;
                if (generation !== 1) return Promise.resolve(generation);
                return new Promise((resolve) => holds.set(1, resolve));
            }
            return Promise.resolve([]);
        });
        const {result} = renderProvider();
        let first: Promise<void> = Promise.resolve();
        await act(async () => {
            first = result.current.connect('conn-123').catch(() => {});
            await vi.waitFor(() => expect(holds.has(1)).toBe(true));
        });
        await act(async () => {
            await result.current.connect('conn-123');
        });
        await act(async () => {
            await result.current.connect('conn-123');
        });
        expect(generation).toBe(3);
        await act(async () => {
            holds.get(1)?.(1);
            await first;
        });
        expect(isOpen(result)).toBe(true);

        failure(2);
        expect(isOpen(result)).toBe(true);
        expect(result.current.connectionDataMap['conn-123']?.isConnected).toBe(true);

        failure(3);
        expect(isOpen(result)).toBe(false);
    });

    describe('while the registration of the current reopen is pending', () => {
        // Hold 1 is connected; two reopens register holds 2 and 3, and both
        // responses are held back until the test releases them.
        const reopenTwiceWithHeldRegistrations = async () => {
            const holds = new Map<number, (hold: number) => void>();
            vi.mocked(invoke).mockImplementation((cmd: string) => {
                if (cmd === 'get_connections') return Promise.resolve([connection]);
                if (cmd === 'get_driver_manifest') return Promise.resolve(mockMysqlManifest);
                if (cmd === 'open_saved_connection')
                    return Promise.resolve('Connection successful!');
                if (cmd === 'register_active_connection') {
                    generation += 1;
                    if (generation === 1) return Promise.resolve(1);
                    const hold = generation;
                    return new Promise((resolve) => holds.set(hold, resolve));
                }
                return Promise.resolve([]);
            });
            const rendered = renderProvider();
            const {result} = rendered;
            await act(async () => {
                await result.current.connect('conn-123');
            });
            const reopens: Promise<void>[] = [];
            await act(async () => {
                reopens.push(result.current.connect('conn-123').catch(() => {}));
                await vi.waitFor(() => expect(holds.has(2)).toBe(true));
                reopens.push(result.current.connect('conn-123').catch(() => {}));
                await vi.waitFor(() => expect(holds.has(3)).toBe(true));
            });
            const release = async (hold: number) => {
                await act(async () => {
                    holds.get(hold)?.(hold);
                    await Promise.resolve();
                });
            };
            return {
                result,
                release,
                settle: () => act(async () => void (await Promise.all(reopens))),
            };
        };

        it('keeps hold 3 open when the failure of hold 2 arrives before both responses', async () => {
            const {result, release, settle} = await reopenTwiceWithHeldRegistrations();

            failure(2);
            expect(isOpen(result)).toBe(true);
            await release(3);
            await release(2);
            await settle();

            expect(isOpen(result)).toBe(true);
            expect(result.current.connectionDataMap['conn-123']?.isConnected).toBe(true);
            failure(3);
            expect(isOpen(result)).toBe(false);
        });

        it('still closes the connection when the failure of hold 3 arrives before its response', async () => {
            const {result, release, settle} = await reopenTwiceWithHeldRegistrations();

            failure(3);
            await release(3);
            await release(2);
            await settle();

            expect(isOpen(result)).toBe(false);
            expect(result.current.activeConnectionId).toBeNull();
        });
    });

    it('closes the connection on a failure without a generation (desktop)', async () => {
        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'get_connections') return Promise.resolve([connection]);
            if (cmd === 'get_driver_manifest') return Promise.resolve(mockMysqlManifest);
            if (cmd === 'open_saved_connection') return Promise.resolve('Connection successful!');
            if (cmd === 'register_active_connection') return Promise.resolve(null);
            return Promise.resolve([]);
        });
        const {result} = renderProvider();
        await act(async () => {
            await result.current.connect('conn-123');
        });
        const client = useTabularisClient();
        const handler = vi
            .mocked(client.subscribe)
            .mock.calls.filter(([event]) => event === 'connection-health-failed')
            .at(-1)?.[1] as (payload: {connectionId: string; error: string}) => void;
        act(() => handler({connectionId: 'conn-123', error: 'gone'}));
        expect(isOpen(result)).toBe(false);
    });
});
