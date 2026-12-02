import {createContext} from 'react';
import type {Tab} from '@/types/editor';

export type GuardedTab = Pick<Tab, 'id' | 'type' | 'connectionId' | 'transactionMode'>;

export interface TransactionGuardContextType {
    /**
     * Runs `proceed` once the Manual commit transactions of `tabs` that hold
     * changes are settled: committed, or left to the rollback that releasing
     * a tab session does. Runs it at once when no tab is a SQL console, the
     * only tabs that can run in Manual commit. Runs `cancel` instead when
     * the user keeps them open.
     */
    guardTabs: (tabs: readonly GuardedTab[], proceed: () => void, cancel?: () => void) => void;
    /** The same, for every tab of a connection about to disconnect. */
    guardConnection: (connectionId: string, proceed: () => void, cancel?: () => void) => void;
}

export const TransactionGuardContext = createContext<TransactionGuardContextType>({
    guardTabs: (_tabs, proceed) => proceed(),
    guardConnection: (_connectionId, proceed) => proceed(),
});
