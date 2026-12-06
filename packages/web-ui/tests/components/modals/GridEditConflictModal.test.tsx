import {describe, it, expect, vi, beforeEach} from 'vitest';
import {render, screen, fireEvent} from '@testing-library/react';
import {GridEditConflictModal} from '@/components/modals/GridEditConflictModal';
import type {RowEditConflict} from '@/utils/gridConflicts';

vi.mock('@/components/ui/Modal', () => ({
    Modal: ({isOpen, children}: {isOpen: boolean; children: React.ReactNode}) =>
        isOpen ? <div data-testid="modal">{children}</div> : null,
}));

describe('GridEditConflictModal', () => {
    const conflicts: RowEditConflict[] = [
        {
            rowKey: '{"id":2}',
            pkVal: {id: 2},
            kind: 'modified',
            allChanges: {name: 'EditedBob'},
            cells: [
                {
                    colName: 'name',
                    originalValue: 'Bob',
                    editedValue: 'EditedBob',
                    serverValue: 'ServerBob',
                },
            ],
        },
        {
            rowKey: '{"id":3}',
            pkVal: {id: 3},
            kind: 'deleted',
            allChanges: {name: 'EditedCharlie'},
            cells: [
                {
                    colName: 'name',
                    originalValue: 'Charlie',
                    editedValue: 'EditedCharlie',
                    serverValue: undefined,
                },
            ],
        },
    ];

    const onClose = vi.fn();
    const onResolve = vi.fn();

    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('shows original, edited, and server values for conflicting and deleted rows', () => {
        render(
            <GridEditConflictModal
                isOpen
                conflicts={conflicts}
                savedCount={1}
                onClose={onClose}
                onResolve={onResolve}
            />,
        );

        const dialog = screen.getByRole('dialog');
        expect(dialog).toHaveAttribute('aria-modal', 'true');
        expect(screen.getByText('Bob')).toBeInTheDocument();
        expect(screen.getByText('EditedBob')).toBeInTheDocument();
        expect(screen.getByText('ServerBob')).toBeInTheDocument();
        expect(screen.getByText('dataGrid.conflict.deletedValue')).toBeInTheDocument();
    });

    it('allows per-row overwrite, discard, and skip while disabling overwrite on deleted rows', () => {
        render(
            <GridEditConflictModal
                isOpen
                conflicts={conflicts}
                savedCount={0}
                onClose={onClose}
                onResolve={onResolve}
            />,
        );

        const overwriteButtons = screen.getAllByRole('button', {
            name: 'dataGrid.conflict.actionOverwrite',
        });
        expect(overwriteButtons[0]).not.toBeDisabled();
        expect(overwriteButtons[1]).toBeDisabled();

        fireEvent.click(overwriteButtons[0]);
        expect(overwriteButtons[0]).toHaveAttribute('aria-pressed', 'true');

        const discardButtons = screen.getAllByRole('button', {
            name: 'dataGrid.conflict.actionDiscard',
        });
        fireEvent.click(discardButtons[1]);
        expect(discardButtons[1]).toHaveAttribute('aria-pressed', 'true');

        fireEvent.click(screen.getByRole('button', {name: 'dataGrid.conflict.applyResolutions'}));
        expect(onResolve).toHaveBeenCalledWith({
            '{"id":2}': 'overwrite',
            '{"id":3}': 'discard',
        });
    });

    it('bulk-applies skip/discard/overwrite safely without selecting overwrite on deleted rows', () => {
        render(
            <GridEditConflictModal
                isOpen
                conflicts={conflicts}
                savedCount={0}
                onClose={onClose}
                onResolve={onResolve}
            />,
        );

        fireEvent.click(screen.getByRole('button', {name: 'dataGrid.conflict.overwriteAll'}));
        fireEvent.click(screen.getByRole('button', {name: 'dataGrid.conflict.applyResolutions'}));
        expect(onResolve).toHaveBeenCalledWith({
            '{"id":2}': 'overwrite',
            '{"id":3}': 'skip',
        });

        fireEvent.click(screen.getByRole('button', {name: 'common.cancel'}));
        expect(onClose).toHaveBeenCalledTimes(1);
    });
});
