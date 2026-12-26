import {fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {UndoWriteModal} from '@/components/settings/ai-activity/UndoWriteModal';
import type {AiActivityEvent} from '@/types/ai';

const mocks = vi.hoisted(() => ({undo: vi.fn()}));

vi.mock('@/hooks/useAiActivity', () => ({
    undoAiWrite: (_client: unknown, eventId: string) => mocks.undo(eventId),
}));
vi.mock('@/hooks/useTabularisClient', () => ({useTabularisClient: () => ({})}));
vi.mock('@/components/ui/SqlPreview', () => ({
    SqlPreview: ({sql}: {sql: string}) => <pre>{sql}</pre>,
}));

const event: AiActivityEvent = {
    id: 'event-1',
    sessionId: 'mcp-session',
    timestamp: '2026-12-25T10:00:00Z',
    tool: 'run_query',
    connectionId: 'connection-1',
    connectionName: 'Production',
    query: 'DELETE FROM orders WHERE id = 42',
    queryKind: 'write',
    durationMs: 5,
    status: 'success',
    rows: 1,
    error: null,
    clientHint: null,
    approvalId: 'approval-1',
    undo: {available: true},
};

const confirmButton = () => screen.getByRole('button', {name: /aiActivity\.undo\.confirm/});

describe('UndoWriteModal', () => {
    const onClose = vi.fn();
    const onUndone = vi.fn();
    const onSettled = vi.fn();
    const open = () =>
        render(
            <UndoWriteModal
                event={event}
                onClose={onClose}
                onUndone={onUndone}
                onSettled={onSettled}
            />,
        );

    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('shows the statement and starts on Cancel', () => {
        open();
        expect(screen.getByRole('dialog', {name: 'aiActivity.undo.title'})).toBeInTheDocument();
        expect(screen.getByText(event.query!)).toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'common.cancel'})).toHaveFocus();
        fireEvent.keyDown(document, {key: 'Escape'});
        expect(onClose).toHaveBeenCalledOnce();
        expect(mocks.undo).not.toHaveBeenCalled();
    });

    it('sends one undo and stays open while it runs', async () => {
        let finish: (outcome: unknown) => void = () => {};
        mocks.undo.mockReturnValue(new Promise((resolve) => (finish = resolve)));
        open();
        fireEvent.click(confirmButton());
        fireEvent.click(confirmButton());
        expect(confirmButton()).toBeDisabled();
        fireEvent.keyDown(document, {key: 'Escape'});
        expect(onClose).not.toHaveBeenCalled();

        finish({status: 'undone', rows: 1});
        await waitFor(() => expect(onUndone).toHaveBeenCalledExactlyOnceWith(1));
        expect(mocks.undo).toHaveBeenCalledExactlyOnceWith('event-1');
        expect(onSettled).toHaveBeenCalledOnce();
    });

    it('lists the rows that changed after the write', async () => {
        mocks.undo.mockResolvedValue({
            status: 'conflict',
            keys: ['id = 42', 'id = 43'],
            total: 5,
        });
        open();
        fireEvent.click(confirmButton());

        const alert = await screen.findByRole('alert');
        expect(
            within(alert)
                .getAllByRole('listitem')
                .map((item) => item.textContent),
        ).toEqual(['id = 42', 'id = 43']);
        expect(alert).toHaveTextContent('aiActivity.undo.conflictShown');
        expect(confirmButton()).toBeDisabled();
        expect(onUndone).not.toHaveBeenCalled();
        expect(onSettled).toHaveBeenCalledOnce();
    });

    it('gives the reason when the undo was refused', async () => {
        mocks.undo.mockResolvedValue({status: 'refused', reason: 'tableChanged'});
        open();
        fireEvent.click(confirmButton());
        expect(await screen.findByRole('alert')).toHaveTextContent(
            'aiActivity.undo.reasons.tableChanged',
        );
        expect(screen.queryByRole('list')).not.toBeInTheDocument();
    });

    it('shows an error and still refreshes the entry', async () => {
        mocks.undo.mockRejectedValue('This connection is read-only');
        open();
        fireEvent.click(confirmButton());
        expect(await screen.findByRole('alert')).toHaveTextContent('This connection is read-only');
        expect(onSettled).toHaveBeenCalledOnce();
        expect(onUndone).not.toHaveBeenCalled();
    });
});
