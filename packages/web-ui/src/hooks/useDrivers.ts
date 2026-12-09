import {useContext, useEffect, useSyncExternalStore} from 'react';
import type {TabularisClient} from '@/api/client';
import {TabularisClientContext} from '@/contexts/TabularisClientContext';
import {createAsyncResource, type ResourceSnapshot} from '@/utils/asyncResource';

import type {InstalledPluginInfo, PluginManifest} from '@/types/plugins';
import {useSettings} from './useSettings';
import {useTabularisClient} from './useTabularisClient';

const FALLBACK_DRIVERS: PluginManifest[] = [
    {
        id: 'mysql',
        name: 'MySQL',
        version: '1.0.0',
        description: 'MySQL and MariaDB databases',
        default_port: 3306,
        is_builtin: true,
        default_username: 'root',
        color: '#f97316',
        icon: 'mysql',
        settings: [
            {
                key: 'maxAllowedPacket',
                label: 'Max Allowed Packet',
                type: 'number',
                default: 1073741824,
                description: 'Maximum packet size used by the MySQL connector.',
            },
            {
                key: 'socketTimeout',
                label: 'Socket Timeout',
                type: 'number',
                default: 600000,
                description: 'Socket timeout in milliseconds.',
            },
            {
                key: 'connectTimeout',
                label: 'Connect Timeout',
                type: 'number',
                default: 60000,
                description: 'Connection timeout in milliseconds.',
            },
            {
                key: 'timezone',
                label: 'Timezone',
                type: 'string',
                description:
                    "Session timezone sent to MySQL after connect. Leave empty to use the server's default.",
            },
        ],
        capabilities: {
            schemas: false,
            views: true,
            routines: true,
            file_based: false,
            folder_based: false,
            connection_string: true,
            connection_string_example: 'mysql://user:pass@localhost:3306/db',
            identifier_quote: '`',
            alter_primary_key: true,
            auto_increment_keyword: 'AUTO_INCREMENT',
            serial_type: '',
            inline_pk: false,
            alter_column: true,
            create_foreign_keys: true,
            supports_ssl: true,
            sql_dialect: 'mysql',
            read_only_queries: true,
        },
    },
    {
        id: 'sqlite',
        name: 'SQLite',
        version: '1.0.0',
        description: 'SQLite file-based databases',
        default_port: null,
        is_builtin: true,
        default_username: '',
        color: '#06b6d4',
        icon: 'sqlite',
        capabilities: {
            schemas: false,
            views: true,
            routines: false,
            file_based: true,
            folder_based: false,
            connection_string: false,
            identifier_quote: '"',
            alter_primary_key: true,
            auto_increment_keyword: 'AUTOINCREMENT',
            serial_type: '',
            inline_pk: true,
            alter_column: false,
            create_foreign_keys: false,
            sql_dialect: 'sqlite',
            read_only_queries: true,
        },
    },
];

type DriverData = {
    allDrivers: PluginManifest[];
    installedPlugins: InstalledPluginInfo[];
};

function createDriverStore(client: TabularisClient) {
    const resource = createAsyncResource<DriverData>(
        {allDrivers: FALLBACK_DRIVERS, installedPlugins: []},
        async () => {
            const [allDrivers, installedPlugins] = await Promise.all([
                client.call('get_registered_drivers', undefined),
                client.call('get_installed_plugins', undefined),
            ]);
            return {allDrivers, installedPlugins};
        },
    );

    let subscribers = 0;
    let stopListening: (() => void) | undefined;

    const subscribe = (listener: () => void): (() => void) => {
        const unsubscribe = resource.subscribe(listener);
        if (++subscribers === 1) {
            let disposed = false;
            let unlisten: (() => void) | undefined;
            void client
                .subscribe('tabularis://plugin-activated', () => {
                    void resource.refresh();
                })
                .then((cleanup) => {
                    if (disposed) cleanup();
                    else unlisten = cleanup;
                })
                .catch((error: unknown) => {
                    console.warn('Failed to subscribe to plugin activation:', error);
                });
            stopListening = () => {
                disposed = true;
                unlisten?.();
            };
        }
        return () => {
            unsubscribe();
            if (--subscribers === 0) {
                stopListening?.();
                stopListening = undefined;
            }
        };
    };

    return {...resource, subscribe};
}

// One shared store per client, so concurrent readers share requests and refreshes.
const driverStores = new WeakMap<TabularisClient, ReturnType<typeof createDriverStore>>();

function getDriverStore(client: TabularisClient) {
    let store = driverStores.get(client);
    if (!store) {
        store = createDriverStore(client);
        driverStores.set(client, store);
    }
    return store;
}

const FALLBACK_SNAPSHOT: ResourceSnapshot<DriverData> = {
    data: {allDrivers: FALLBACK_DRIVERS, installedPlugins: []},
    loading: false,
    error: null,
};
const NOOP_SUBSCRIBE = () => () => {};
const getFallbackSnapshot = () => FALLBACK_SNAPSHOT;

/**
 * Returns registered driver manifests when a `TabularisClientProvider` is
 * present, or built-in fallback manifests otherwise so guard hooks remain safe
 * in isolated unit tests without the client/settings providers.
 */
export function useDriverManifests(): PluginManifest[] {
    const client = useContext(TabularisClientContext);
    const driverStore = client ? getDriverStore(client) : null;
    const {data} = useSyncExternalStore(
        driverStore ? driverStore.subscribe : NOOP_SUBSCRIBE,
        driverStore ? driverStore.getSnapshot : getFallbackSnapshot,
    );
    useEffect(() => {
        if (driverStore) {
            void driverStore.load();
        }
    }, [driverStore]);
    return data.allDrivers;
}

export function useDrivers(): {
    drivers: PluginManifest[];
    allDrivers: PluginManifest[];
    installedPlugins: InstalledPluginInfo[];
    loading: boolean;
    error: string | null;
    refresh: () => Promise<void>;
} {
    const client = useTabularisClient();
    const driverStore = getDriverStore(client);
    const {data, loading, error} = useSyncExternalStore(
        driverStore.subscribe,
        driverStore.getSnapshot,
    );
    const {settings} = useSettings();
    useEffect(() => {
        void driverStore.load();
    }, [driverStore]);
    const activeExt = settings.activeExternalDrivers;
    // Match the backend: an absent preference enables installed external drivers.
    const drivers = data.allDrivers.filter(
        (driver) =>
            driver.is_builtin === true || activeExt == null || activeExt.includes(driver.id),
    );
    return {...data, drivers, loading, error, refresh: driverStore.refresh};
}
