import {useEffect, useSyncExternalStore} from 'react';
import type {InstalledPluginInfo, PluginManifest} from '@/types/plugins';
import {getDriverStore, useDriverManifests} from './useDriverManifests';
import {useSettings} from './useSettings';
import {useTabularisClient} from './useTabularisClient';

export {useDriverManifests};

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
