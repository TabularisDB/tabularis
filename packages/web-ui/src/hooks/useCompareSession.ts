import {useCallback, useEffect, useSyncExternalStore} from 'react';
import {useTabularisClient} from './useTabularisClient';
import {
    getCompareSession,
    reportCompareProgress,
    subscribeCompareSessions,
    type CompareSession,
} from '@/utils/dataCompareStore';

/** The comparison of a tab, and its progress while one runs. */
export function useCompareSession(tabId: string): CompareSession {
    const client = useTabularisClient();
    const session = useSyncExternalStore(
        subscribeCompareSessions,
        useCallback(() => getCompareSession(tabId), [tabId]),
    );
    const running = session.run !== null;

    useEffect(() => {
        if (!running) return;
        const subscription = client.subscribe('data_compare_progress', reportCompareProgress);
        return () => {
            void subscription.then((unsubscribe) => unsubscribe());
        };
    }, [client, running]);

    return session;
}
