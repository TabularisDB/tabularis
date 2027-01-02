import {createContext} from 'react';
import type {QueryHistoryEntry, QueryHistoryRecoveryNotice} from '@/types/queryHistory';

export type {QueryHistoryEntry};

export interface QueryHistoryContextType {
    connectionId: string | null;
    entries: QueryHistoryEntry[];
    isLoading: boolean;
    isPaused: boolean;
    setPaused: (paused: boolean) => void;
    togglePaused: () => void;
    recoveryNotice: QueryHistoryRecoveryNotice | null;
    dismissRecoveryNotice: () => void;
    addEntry: (
        sql: string,
        executionTimeMs: number | null,
        status: 'success' | 'error',
        rowsAffected: number | null,
        error: string | null,
        database?: string | null,
        executionConnectionId?: string,
    ) => Promise<void>;
    deleteEntry: (id: string) => Promise<void>;
    clearHistory: () => Promise<void>;
    refreshHistory: () => Promise<void>;
}

export const QueryHistoryContext = createContext<QueryHistoryContextType | undefined>(undefined);
