import {useCallback, useEffect, useRef, useState, type ReactNode} from 'react';
import {useDatabase} from '@/hooks/useDatabase';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {QueryHistoryContext, type QueryHistoryEntry} from '@/contexts/QueryHistoryContext';
import type {QueryHistoryRecoveryNotice} from '@/types/queryHistory';

export const QueryHistoryProvider = ({children}: {children: ReactNode}) => {
    const {activeConnectionId} = useDatabase();
    const client = useTabularisClient();
    const activeConnectionIdRef = useRef(activeConnectionId);
    activeConnectionIdRef.current = activeConnectionId;
    const [historyState, setHistoryState] = useState<{
        connectionId: string | null;
        entries: QueryHistoryEntry[];
    }>({
        connectionId: activeConnectionId,
        entries: [],
    });
    const [isLoading, setIsLoading] = useState(false);
    // Session-only pause toggle: survives opening/closing the history section
    // within the same provider session, and restores capture on app restart.
    const [isPaused, setIsPaused] = useState(false);
    const isPausedRef = useRef(false);
    const [recoveryNotice, setRecoveryNotice] = useState<QueryHistoryRecoveryNotice | null>(null);

    const setPaused = useCallback((paused: boolean) => {
        isPausedRef.current = paused;
        setIsPaused(paused);
    }, []);

    const togglePaused = useCallback(() => {
        const next = !isPausedRef.current;
        isPausedRef.current = next;
        setIsPaused(next);
    }, []);

    const refreshHistory = useCallback(async () => {
        const connectionId = activeConnectionIdRef.current;
        if (!connectionId) {
            setHistoryState({connectionId: null, entries: []});
            setRecoveryNotice(null);
            setIsLoading(false);
            return;
        }

        // Drop entries owned by a previous connection before awaiting the fetch
        // so `connectionId` and `entries` never disagree during loading or on error.
        setHistoryState((previous) =>
            previous.connectionId === connectionId ? previous : {connectionId, entries: []},
        );
        setRecoveryNotice((previous) =>
            previous && previous.connectionId === connectionId ? previous : null,
        );
        setIsLoading(true);
        try {
            const result = await client.call('get_query_history', {connectionId});
            if (activeConnectionIdRef.current !== connectionId) return;
            setHistoryState({connectionId, entries: result.entries});
            if (result.recoveredBackupPath) {
                setRecoveryNotice({
                    connectionId,
                    backupPath: result.recoveredBackupPath,
                });
            } else {
                setRecoveryNotice((previous) =>
                    previous && previous.connectionId === connectionId ? previous : null,
                );
            }
        } catch (error) {
            console.error('Failed to load query history:', error);
        } finally {
            if (activeConnectionIdRef.current === connectionId) {
                setIsLoading(false);
            }
        }
    }, [client]);

    useEffect(() => {
        void refreshHistory();
    }, [activeConnectionId, refreshHistory]);

    const addEntry = useCallback(
        async (
            sql: string,
            executionTimeMs: number | null,
            status: 'success' | 'error',
            rowsAffected: number | null,
            error: string | null,
            database?: string | null,
            executionConnectionId?: string,
        ) => {
            // Split panes share this provider but execute on their own connections.
            const connectionId = executionConnectionId ?? activeConnectionId;
            if (!connectionId || isPausedRef.current) return;
            try {
                const entry = await client.call('add_query_history_entry', {
                    connectionId,
                    sql,
                    executedAt: new Date().toISOString(),
                    executionTimeMs,
                    status,
                    rowsAffected,
                    error,
                    database: database ?? null,
                });
                if (activeConnectionIdRef.current !== connectionId) return;
                setHistoryState((previous) => {
                    const baseEntries =
                        previous.connectionId === connectionId ? previous.entries : [];
                    if (baseEntries.length > 0 && baseEntries[0].id === entry.id) {
                        return {connectionId, entries: [entry, ...baseEntries.slice(1)]};
                    }
                    return {connectionId, entries: [entry, ...baseEntries]};
                });
            } catch (caught) {
                console.error('Failed to add query history entry:', caught);
            }
        },
        [activeConnectionId, client],
    );

    const deleteEntry = async (id: string) => {
        const connectionId = activeConnectionIdRef.current;
        if (!connectionId) return;
        try {
            await client.call('delete_query_history_entry', {connectionId, id});
            if (activeConnectionIdRef.current === connectionId) {
                setHistoryState((previous) =>
                    previous.connectionId === connectionId
                        ? {
                              connectionId,
                              entries: previous.entries.filter((entry) => entry.id !== id),
                          }
                        : previous,
                );
            }
        } catch (error) {
            console.error('Failed to delete query history entry:', error);
            throw error;
        }
    };

    const clearHistory = async () => {
        const connectionId = activeConnectionIdRef.current;
        if (!connectionId) return;
        try {
            await client.call('clear_query_history', {connectionId});
            if (activeConnectionIdRef.current === connectionId) {
                setHistoryState((previous) =>
                    previous.connectionId === connectionId ? {connectionId, entries: []} : previous,
                );
            }
        } catch (error) {
            console.error('Failed to clear query history:', error);
            throw error;
        }
    };

    const dismissRecoveryNotice = useCallback(() => {
        setRecoveryNotice(null);
    }, []);

    return (
        <QueryHistoryContext.Provider
            value={{
                connectionId: historyState.connectionId,
                entries: historyState.entries,
                isLoading,
                isPaused,
                setPaused,
                togglePaused,
                recoveryNotice,
                dismissRecoveryNotice,
                addEntry,
                deleteEntry,
                clearHistory,
                refreshHistory,
            }}
        >
            {children}
        </QueryHistoryContext.Provider>
    );
};
