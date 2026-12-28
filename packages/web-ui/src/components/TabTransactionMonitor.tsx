import {useEffect} from 'react';
import {useDatabase} from '@/hooks/useDatabase';
import {useTabTransactionEvents} from '@/hooks/useTabTransactionEvents';
import {refreshConnectionTransactions} from '@/hooks/useTabTransactions';
import {useTabularisClient} from '@/hooks/useTabularisClient';

/**
 * Headless component that keeps the editor tabs' transaction state in step
 * with the backend, and reports a transaction rolled back for inactivity.
 * Open connections are reloaded from the backend too, so a page reload does
 * not lose the TX badge of a transaction the backend still holds. Must be
 * rendered inside ToastProvider and DatabaseProvider.
 */
export function TabTransactionMonitor() {
    const client = useTabularisClient();
    const {openConnectionIds} = useDatabase();
    useTabTransactionEvents(client);

    useEffect(() => {
        for (const connectionId of openConnectionIds) {
            refreshConnectionTransactions(client, connectionId).catch((error: unknown) =>
                console.warn('Could not refresh the open transactions:', error),
            );
        }
    }, [client, openConnectionIds]);

    return null;
}
