import {createContext} from 'react';

export interface TransactionGuardContextType {
    /**
     * Runs `proceed` once the Manual commit transactions of `tabIds` that
     * hold changes are settled: committed, or left to the rollback that
     * releasing a tab session does. Runs it at once when none holds changes.
     * Runs `cancel` instead when the user keeps them open.
     */
    guardTransactions: (
        tabIds: readonly string[],
        proceed: () => void,
        cancel?: () => void,
    ) => void;
}

export const TransactionGuardContext = createContext<TransactionGuardContextType>({
    guardTransactions: (_tabIds, proceed) => proceed(),
});
