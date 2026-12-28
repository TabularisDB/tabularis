import {useContext} from 'react';
import {TransactionGuardContext} from '@/contexts/TransactionGuardContext';

export const useTransactionGuard = () => useContext(TransactionGuardContext);
