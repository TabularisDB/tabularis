import {fireEvent, render, screen} from '@testing-library/react';
import {describe, expect, it, vi} from 'vitest';
import {useState} from 'react';
import {TransactionControls} from '@/components/ui/TransactionControls';
import type {TabTransaction} from '@/utils/tabTransactions';
import type {ManualCommitSupport, TransactionMode} from '@/utils/transactionMode';

vi.mock('react-i18next', () => ({
    useTranslation: () => ({t: (key: string) => key}),
}));

interface HarnessProps {
    busy?: boolean;
    transaction?: TabTransaction;
    hasStagedGridEdits?: boolean;
    support?: ManualCommitSupport;
    initialMode?: TransactionMode;
}

/** The toolbar as the editor wires it: the toggle changes the tab's mode. */
function Harness({
    busy = false,
    transaction,
    hasStagedGridEdits = false,
    support = 'supported',
    initialMode = 'manual',
}: HarnessProps) {
    const [mode, setMode] = useState<TransactionMode>(initialMode);
    return (
        <TransactionControls
            mode={mode}
            support={support}
            transaction={transaction}
            busy={busy}
            hasStagedGridEdits={hasStagedGridEdits}
            onModeChange={setMode}
            onCommit={vi.fn()}
            onRollback={vi.fn()}
        />
    );
}

const toggle = () => screen.getByRole('button', {name: 'editor.transaction.manualCommit'});
const openTransaction: TabTransaction = {connectionId: 'db', pendingStatements: 1};

describe('TransactionControls', () => {
    it('keeps Commit and Rollback through the first Manual commit run', () => {
        // The first query runs: no transaction is known yet.
        const {rerender} = render(<Harness busy />);
        expect(toggle()).toHaveProperty('disabled', true);
        fireEvent.click(toggle());
        expect(toggle().getAttribute('aria-pressed')).toBe('true');

        // The run returns with the transaction it opened.
        rerender(<Harness transaction={openTransaction} />);
        expect(toggle()).toHaveProperty('disabled', true);
        expect(toggle().getAttribute('title')).toBe('editor.transaction.endFirst');
        expect(screen.getByRole('button', {name: 'editor.transaction.commit'})).toHaveProperty(
            'disabled',
            false,
        );
        expect(screen.getByRole('button', {name: 'editor.transaction.rollback'})).toHaveProperty(
            'disabled',
            false,
        );
    });

    it('switches modes only when nothing is open, running or staged', () => {
        render(<Harness />);
        fireEvent.click(toggle());
        expect(toggle().getAttribute('aria-pressed')).toBe('false');
        expect(screen.queryByRole('button', {name: 'editor.transaction.commit'})).toBeNull();
    });

    it('keeps a tab with staged grid edits out of Manual commit', () => {
        render(<Harness initialMode="auto" hasStagedGridEdits />);
        expect(toggle()).toHaveProperty('disabled', true);
        expect(toggle().getAttribute('title')).toBe('editor.transaction.submitGridEditsFirst');
    });

    it('lets a Manual commit tab with edits restored by Undo go back to auto-commit', () => {
        render(<Harness hasStagedGridEdits />);
        fireEvent.click(toggle());
        expect(toggle().getAttribute('aria-pressed')).toBe('false');
    });

    it('explains why a driver without the capability cannot switch', () => {
        render(<Harness support="unsupported" />);
        expect(toggle()).toHaveProperty('disabled', true);
        expect(toggle().getAttribute('title')).toBe('editor.transaction.unsupported');
    });

    it('is hidden on a read-only connection', () => {
        render(<Harness support="read-only" />);
        expect(screen.queryByRole('button')).toBeNull();
    });

    it('offers Commit and Rollback for a transaction held in auto-commit', () => {
        // A rerun closed while it ran opened it after the switch went to Auto.
        render(<Harness initialMode="auto" transaction={openTransaction} />);
        expect(screen.getByRole('button', {name: 'editor.transaction.commit'})).toHaveProperty(
            'disabled',
            false,
        );
        expect(screen.getByRole('button', {name: 'editor.transaction.rollback'})).toBeTruthy();
    });
});
