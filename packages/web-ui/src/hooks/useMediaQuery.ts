import {useCallback, useSyncExternalStore} from 'react';

const getServerSnapshot = () => false;

export function useMediaQuery(query: string): boolean {
    const subscribe = useCallback(
        (notify: () => void) => {
            const media = window.matchMedia?.(query);
            media?.addEventListener('change', notify);
            return () => media?.removeEventListener('change', notify);
        },
        [query],
    );
    const getSnapshot = useCallback(() => window.matchMedia?.(query).matches ?? false, [query]);
    return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
