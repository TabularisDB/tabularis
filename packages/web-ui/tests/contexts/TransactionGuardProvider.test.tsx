import {act, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {useContext, useState, type ReactNode} from 'react';
import {TransactionGuardProvider} from '@/contexts/TransactionGuardProvider';
import {TransactionGuardContext, type GuardedTab} from '@/contexts/TransactionGuardContext';
import {resetTabTransactions} from '@/hooks/useTabTransactions';
import type {TabTransactionStateEvent} from '@/api/events';
import type {ManualCommitCloseAction} from '@/contexts/SettingsContext';

const state = vi.hoisted(() => ({
    closeAction: 'ask' as ManualCommitCloseAction,
    open: [] as TabTransactionStateEvent[],
    /** Set to make get_open_transactions fail. */
    checkError: null as Error | null,
    commit: vi.fn(),
    updateSetting: vi.fn(),
}));

vi.mock('@/hooks/useSettings', () => ({
    useSettings: () => ({
        settings: {manualCommitCloseAction: state.closeAction},
        updateSetting: state.updateSetting,
    }),
}));

vi.mock('@/hooks/useTabularisClient', () => {
    const client = {
        call: (command: string, args: unknown) =>
            command === 'get_open_transactions'
                ? state.checkError
                    ? Promise.reject(state.checkError)
                    : Promise.resolve(state.open)
                : state.commit(command, args),
    };
    return {useTabularisClient: () => client};
});

vi.mock('react-i18next', () => ({
    useTranslation: () => ({t: (key: string) => key}),
}));

vi.mock('@/components/ui/Modal', () => ({
    Modal: ({isOpen, children}: {isOpen: boolean; children: ReactNode}) =>
        isOpen ? <div>{children}</div> : null,
}));

const manualTab = (id: string): GuardedTab => ({
    id,
    type: 'console',
    connectionId: 'db',
    transactionMode: 'manual',
});

function holdTransaction(tabId: string, pending: number) {
    state.open.push({
        session_id: tabId,
        connection_id: 'db',
        in_transaction: true,
        pending_statements: pending,
    });
}

function CloseButtons({
    tabs,
    onClose,
    onCancel,
}: {
    tabs: GuardedTab[];
    onClose: () => void;
    onCancel: () => void;
}) {
    const {guardTabs, guardConnection} = useContext(TransactionGuardContext);
    return (
        <>
            <button type="button" onClick={() => guardTabs(tabs, onClose, onCancel)}>
                Close tabs
            </button>
            <button type="button" onClick={() => guardConnection('db', onClose, onCancel)}>
                Disconnect
            </button>
        </>
    );
}

function renderGuard(tabs: GuardedTab[], button = 'Close tabs') {
    const onClose = vi.fn();
    const onCancel = vi.fn();
    render(
        <TransactionGuardProvider>
            <CloseButtons tabs={tabs} onClose={onClose} onCancel={onCancel} />
        </TransactionGuardProvider>,
    );
    fireEvent.click(screen.getByText(button));
    return {onClose, onCancel};
}

describe('TransactionGuardProvider', () => {
    beforeEach(() => {
        state.closeAction = 'ask';
        state.open = [];
        state.checkError = null;
        state.commit.mockReset().mockResolvedValue(undefined);
        state.updateSetting.mockReset();
    });

    afterEach(() => {
        act(() => resetTabTransactions());
    });

    it('closes tabs that are not consoles at once, without asking the backend', () => {
        const tableTab = {...manualTab('table'), type: 'table' as const};
        const {onClose} = renderGuard([tableTab]);
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('lets the backend decide for a console, whatever mode this view resolves', async () => {
        // In a split view the editor may resolve another connection's mode.
        holdTransaction('tab', 1);
        const autoLooking = {...manualTab('tab'), transactionMode: 'auto' as const};
        const {onClose} = renderGuard([autoLooking]);
        expect(await screen.findByRole('dialog')).toBeTruthy();
        expect(onClose).not.toHaveBeenCalled();
    });

    it('closes a Manual commit tab whose transaction only read', async () => {
        holdTransaction('reads-only', 0);
        const {onClose} = renderGuard([manualTab('reads-only')]);
        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
        expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('asks from the backend state, then commits before closing', async () => {
        // No event ever reached this page (a reload): the backend still knows.
        holdTransaction('tab', 2);
        const {onClose} = renderGuard([manualTab('tab')]);

        fireEvent.click(await screen.findByText('editor.transaction.commit'));

        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
        expect(state.commit).toHaveBeenCalledWith('commit_query_session', {
            connectionId: 'db',
            sessionId: 'tab',
        });
    });

    it('leaves the rollback to the session release and remembers the choice', async () => {
        holdTransaction('tab', 1);
        const {onClose} = renderGuard([manualTab('tab')]);

        fireEvent.click(await screen.findByLabelText('editor.transaction.dontAskAgain'));
        fireEvent.click(screen.getByText('editor.transaction.rollback'));

        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
        expect(state.commit).not.toHaveBeenCalled();
        expect(state.updateSetting).toHaveBeenCalledWith('manualCommitCloseAction', 'rollback');
    });

    it('keeps the tab open when the commit fails', async () => {
        holdTransaction('tab', 1);
        state.commit.mockRejectedValue(new Error('deferred constraint violated'));
        const {onClose} = renderGuard([manualTab('tab')]);

        fireEvent.click(await screen.findByText('editor.transaction.commit'));

        expect(await screen.findByRole('alert')).toBeTruthy();
        expect(onClose).not.toHaveBeenCalled();
    });

    it('cancelling keeps the tab open and says so', async () => {
        holdTransaction('tab', 1);
        const {onClose, onCancel} = renderGuard([manualTab('tab')]);
        fireEvent.click(await screen.findByText('common.cancel'));
        expect(onClose).not.toHaveBeenCalled();
        expect(onCancel).toHaveBeenCalledTimes(1);
        expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('cancels an open question that a newer one replaces', async () => {
        holdTransaction('tab', 1);
        const {onCancel} = renderGuard([manualTab('tab')]);
        await screen.findByRole('dialog');

        fireEvent.click(screen.getByText('Disconnect'));

        await waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1));
        expect(screen.getByRole('dialog')).toBeTruthy();
    });

    it('asks before a connection with pending changes disconnects', async () => {
        holdTransaction('tab', 3);
        const {onClose} = renderGuard([], 'Disconnect');
        expect(await screen.findByRole('dialog')).toBeTruthy();
        expect(onClose).not.toHaveBeenCalled();
    });

    it('applies a remembered commit without asking', async () => {
        state.closeAction = 'commit';
        holdTransaction('tab', 1);
        const {onClose} = renderGuard([manualTab('tab')]);
        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
        expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('asks instead of committing when the remembered choice is not a known one', async () => {
        state.closeAction = 'rollback ' as ManualCommitCloseAction;
        holdTransaction('tab', 1);
        const {onClose} = renderGuard([manualTab('tab')]);

        expect(await screen.findByRole('dialog')).toBeTruthy();
        expect(onClose).not.toHaveBeenCalled();
        expect(state.commit).not.toHaveBeenCalled();
    });

    it('asks with the reason when the transaction state cannot be checked', async () => {
        state.checkError = new Error('backend unreachable');
        const {onClose} = renderGuard([manualTab('tab')]);

        expect(await screen.findByRole('alert')).toBeTruthy();
        expect(onClose).not.toHaveBeenCalled();

        fireEvent.click(screen.getByText('editor.transaction.commit'));
        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
        expect(state.commit).toHaveBeenCalledWith('commit_query_session', {
            connectionId: 'db',
            sessionId: 'tab',
        });
    });

    it('does not close the tabs of a question replaced while it commits', async () => {
        holdTransaction('tab', 1);
        let finishCommit = () => {};
        state.commit.mockReturnValue(
            new Promise<void>((resolve) => {
                finishCommit = resolve;
            }),
        );
        const {onClose, onCancel} = renderGuard([manualTab('tab')]);
        fireEvent.click(await screen.findByText('editor.transaction.commit'));

        fireEvent.click(screen.getByText('Disconnect'));
        await waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1));
        await act(async () => finishCommit());

        expect(onClose).not.toHaveBeenCalled();
    });

    it('moves focus to New Console when the answer closed the last tab', async () => {
        holdTransaction('tab', 1);
        function LastTab() {
            const {guardTabs} = useContext(TransactionGuardContext);
            const [open, setOpen] = useState(true);
            return open ? (
                <button
                    type="button"
                    onClick={() => guardTabs([manualTab('tab')], () => setOpen(false))}
                >
                    Close last tab
                </button>
            ) : (
                <button type="button" data-new-console>
                    New console
                </button>
            );
        }
        render(
            <TransactionGuardProvider>
                <LastTab />
            </TransactionGuardProvider>,
        );
        const opener = screen.getByText('Close last tab');
        opener.focus();
        fireEvent.click(opener);

        fireEvent.click(await screen.findByText('editor.transaction.rollback'));

        await waitFor(() => expect(document.activeElement).toBe(screen.getByText('New console')));
    });

    it('offers only Rollback when a disconnect cannot check every tab', async () => {
        state.checkError = new Error('backend unreachable');
        const {onClose} = renderGuard([], 'Disconnect');

        expect(await screen.findByRole('alert')).toBeTruthy();
        expect(screen.queryByText('editor.transaction.commit')).toBeNull();
        fireEvent.click(screen.getByText('editor.transaction.rollback'));
        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
        expect(state.commit).not.toHaveBeenCalled();
    });

    it('asks instead of a remembered commit when a disconnect cannot check', async () => {
        state.closeAction = 'commit';
        state.checkError = new Error('backend unreachable');
        const {onClose} = renderGuard([], 'Disconnect');

        expect(await screen.findByRole('dialog')).toBeTruthy();
        expect(onClose).not.toHaveBeenCalled();
    });

    it('asks again about a tab whose changes appeared after the question', async () => {
        holdTransaction('b', 1);
        // Committing a tab ends its transaction in the backend.
        state.commit.mockImplementation((_command: string, args: {sessionId: string}) => {
            state.open = state.open.filter((open) => open.session_id !== args.sessionId);
            return Promise.resolve();
        });
        const {onClose} = renderGuard([manualTab('a'), manualTab('b')]);
        await screen.findByRole('dialog');
        // A's run registered and wrote while the question was open.
        holdTransaction('a', 1);

        fireEvent.click(screen.getByText('editor.transaction.commit'));

        await waitFor(() =>
            expect(state.commit).toHaveBeenCalledWith('commit_query_session', {
                connectionId: 'db',
                sessionId: 'b',
            }),
        );
        expect(await screen.findByRole('dialog')).toBeTruthy();
        expect(onClose).not.toHaveBeenCalled();
        fireEvent.click(screen.getByText('editor.transaction.commit'));
        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
        expect(state.commit).toHaveBeenCalledWith('commit_query_session', {
            connectionId: 'db',
            sessionId: 'a',
        });
    });

    it('does not ask again about a tab already answered with Rollback', async () => {
        holdTransaction('b', 1);
        const {onClose} = renderGuard([manualTab('a'), manualTab('b')]);
        await screen.findByRole('dialog');
        holdTransaction('a', 1);

        fireEvent.click(screen.getByText('editor.transaction.rollback'));
        await screen.findByRole('dialog');
        fireEvent.click(screen.getByText('editor.transaction.rollback'));

        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    });

    it('keeps the tabs open when the check after the answer fails', async () => {
        holdTransaction('b', 1);
        const {onClose} = renderGuard([manualTab('a'), manualTab('b')]);
        await screen.findByRole('dialog');
        state.checkError = new Error('backend unreachable');

        fireEvent.click(screen.getByText('editor.transaction.commit'));

        expect(await screen.findByRole('alert')).toBeTruthy();
        expect(onClose).not.toHaveBeenCalled();
        expect(state.commit).toHaveBeenCalledTimes(1);
        expect(screen.queryByText('editor.transaction.commit')).toBeNull();

        // Rolling back now goes ahead, without committing B a second time.
        fireEvent.click(screen.getByText('editor.transaction.rollback'));
        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
        expect(state.commit).toHaveBeenCalledTimes(1);
    });
});
