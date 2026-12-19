import {useEffect, useSyncExternalStore} from 'react';
import type {InstalledPluginInfo, PluginManifest} from '@/types/plugins';
import {getDriverStore, useDriverManifests} from './useDriverManifests';
import {useSettings} from './useSettings';
import {useTabularisClient} from './useTabularisClient';

const FALLBACK_DRIVER_COLORS: Record<string, string> = {
    mysql: '#f97316',
    sqlite: '#06b6d4',
};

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
    const allDrivers = data.allDrivers.map((d) =>
        d.color || !FALLBACK_DRIVER_COLORS[d.id] ? d : {...d, color: FALLBACK_DRIVER_COLORS[d.id]},
    );
    const activeExt = settings.activeExternalDrivers;
    // Match the backend: an absent preference enables installed external drivers.
    const drivers = allDrivers.filter(
        (driver) =>
            driver.is_builtin === true || activeExt == null || activeExt.includes(driver.id),
    );
    return {...data, allDrivers, drivers, loading, error, refresh: driverStore.refresh};
}
