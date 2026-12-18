import {useEffect} from 'react';
import {useTranslation} from 'react-i18next';
import type {TabularisClient} from '@/api/client';
import {recordTabTransactionState} from './useTabTransactions';
import {useToast} from './useToast';

/**
 * Keeps the tab transaction store in step with the backend, and tells the
 * user when the host rolled back a transaction left idle. Mounted once, by
 * TabTransactionMonitor.
 */
export function useTabTransactionEvents(client: TabularisClient) {
    const {t} = useTranslation();
    const {showToast} = useToast();

    useEffect(() => {
        const unlisten = client.subscribe('session-transaction-state', recordTabTransactionState);
        return () => {
            void unlisten.then((stop) => stop());
        };
    }, [client]);

    useEffect(() => {
        const unlisten = client.subscribe('session-transaction-ended', (event) => {
            showToast(t('editor.transaction.idleRolledBack', {minutes: event.idle_minutes}), {
                kind: 'warning',
                duration: 0,
            });
        });
        return () => {
            void unlisten.then((stop) => stop());
        };
    }, [client, showToast, t]);
}
