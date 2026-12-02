import {act, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {useContext, type ReactNode} from 'react';
import {TransactionGuardProvider} from '@/contexts/TransactionGuardProvider';
import {TransactionGuardContext} from '@/contexts/TransactionGuardContext';
import {recordTabTransactionState, resetTabTransactions} from '@/hooks/useTabTransactions';
import type {ManualCommitCloseAction} from '@/contexts/SettingsContext';

const state = vi.hoisted(() => ({
    closeAction: 'ask' as ManualCommitCloseAction,
    call: vi.fn(),
    updateSetting: vi.fn(),
}));

vi.mock('@/hooks/useSettings', () => ({
    useSettings: () => ({
        settings: {manualCommitCloseAction: state.closeAction},
        updateSetting: state.updateSetting,
    }),
}));

vi.mock('@/hooks/useTabularisClient', () => ({
    useTabularisClient: () => ({call: state.call}),
}));

vi.mock('react-i18next', () => ({
    useTranslation: () => ({t: (key: string) => key}),
}));

vi.mock('@/components/ui/Modal', () => ({
    Modal: ({isOpen, children}: {isOpen: boolean; children: ReactNode}) =>
        isOpen ? <div>{children}</div> : null,
}));

function CloseButton({tabIds, onClose}: {tabIds: string[]; onClose: () => void}) {
    const {guardTransactions} = useContext(TransactionGuardContext);
    return (
        <button type="button" onClick={() => guardTransactions(tabIds, onClose)}>
            Close tabs
        </button>
    );
}

function holdTransaction(tabId: string, pending: number) {
    recordTabTransactionState({
        session_id: tabId,
        connection_id: 'db',
        in_transaction: true,
        pending_statements: pending,
    });
}

function renderGuard(tabIds: string[]) {
    const onClose = vi.fn();
    render(
        <TransactionGuardProvider>
            <CloseButton tabIds={tabIds} onClose={onClose} />
        </TransactionGuardProvider>,
    );
    fireEvent.click(screen.getByText('Close tabs'));
    return onClose;
}

describe('TransactionGuardProvider', () => {
    beforeEach(() => {
        state.closeAction = 'ask';
        state.call.mockReset().mockResolvedValue(undefined);
        state.updateSetting.mockReset();
    });

    afterEach(() => {
        act(() => resetTabTransactions());
    });

    it('closes at once when no transaction holds changes', () => {
        holdTransaction('reads-only', 0);
        const onClose = renderGuard(['reads-only', 'auto-commit']);
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('asks, then commits before closing', async () => {
        holdTransaction('tab', 2);
        const onClose = renderGuard(['tab']);
        expect(onClose).not.toHaveBeenCalled();

        fireEvent.click(screen.getByText('editor.transaction.commit'));

        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
        expect(state.call).toHaveBeenCalledWith('commit_query_session', {
            connectionId: 'db',
            sessionId: 'tab',
        });
    });

    it('leaves the rollback to the session release and remembers the choice', () => {
        holdTransaction('tab', 1);
        const onClose = renderGuard(['tab']);

        fireEvent.click(screen.getByLabelText('editor.transaction.dontAskAgain'));
        fireEvent.click(screen.getByText('editor.transaction.rollback'));

        return waitFor(() => {
            expect(onClose).toHaveBeenCalledTimes(1);
            expect(state.call).not.toHaveBeenCalled();
            expect(state.updateSetting).toHaveBeenCalledWith('manualCommitCloseAction', 'rollback');
        });
    });

    it('keeps the tab open when the commit fails', async () => {
        holdTransaction('tab', 1);
        state.call.mockRejectedValue(new Error('deferred constraint violated'));
        const onClose = renderGuard(['tab']);

        fireEvent.click(screen.getByText('editor.transaction.commit'));

        expect(await screen.findByRole('alert')).toBeTruthy();
        expect(onClose).not.toHaveBeenCalled();
    });

    it('cancelling keeps the tab open', () => {
        holdTransaction('tab', 1);
        const onClose = renderGuard(['tab']);
        fireEvent.click(screen.getByText('common.cancel'));
        expect(onClose).not.toHaveBeenCalled();
        expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('applies a remembered commit without asking', async () => {
        state.closeAction = 'commit';
        holdTransaction('tab', 1);
        const onClose = renderGuard(['tab']);
        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
        expect(screen.queryByRole('dialog')).toBeNull();
    });
});
