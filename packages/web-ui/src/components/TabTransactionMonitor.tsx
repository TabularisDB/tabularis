import {useTabTransactionEvents} from '@/hooks/useTabTransactionEvents';
import {useTabularisClient} from '@/hooks/useTabularisClient';

/**
 * Headless component that keeps the editor tabs' transaction state in step
 * with the backend, and reports a transaction rolled back for inactivity.
 * Must be rendered inside ToastProvider.
 */
export function TabTransactionMonitor() {
    useTabTransactionEvents(useTabularisClient());
    return null;
}
