import {fireEvent, render, screen} from '@testing-library/react';
import {describe, expect, it, vi} from 'vitest';
import {EventDetailModal} from '@/components/settings/ai-activity/EventDetailModal';
import type {AiActivityEvent} from '@/types/ai';

vi.mock('@/hooks/useSettings', () => ({
    useSettings: () => ({settings: {displayTimezone: 'UTC'}}),
}));

const event: AiActivityEvent = {
    id: 'event-1',
    sessionId: 'mcp-session',
    timestamp: '2026-12-17T10:00:00Z',
    tool: 'run_query',
    connectionId: 'connection-1',
    connectionName: 'Fixture',
    query: "DELETE FROM customers WHERE country = 'FR'",
    queryKind: 'write',
    durationMs: 5,
    status: 'success',
    rows: 0,
    error: null,
    clientHint: null,
    approvalId: 'approval-1',
};
const PREVIEW_SQL = 'SELECT "counted"."matching_rows" FROM previewed';

describe('EventDetailModal preview SQL', () => {
    it('shows the preview the reviewer saw', () => {
        render(
            <EventDetailModal
                event={{...event, previewSql: PREVIEW_SQL, previewStale: false}}
                onClose={vi.fn()}
                onUndo={vi.fn()}
            />,
        );
        expect(screen.getByText('editor.dmlPreview.previewSql')).toBeInTheDocument();
        expect(screen.getByText(PREVIEW_SQL)).toBeInTheDocument();
        expect(screen.queryByText('aiActivity.previewStale')).not.toBeInTheDocument();
    });

    it('says when the preview was for a different text', () => {
        render(
            <EventDetailModal
                event={{...event, previewSql: PREVIEW_SQL, previewStale: true}}
                onClose={vi.fn()}
                onUndo={vi.fn()}
            />,
        );
        expect(screen.getByText('aiActivity.previewStale')).toBeInTheDocument();
    });

    it('has no preview section for an event without one', () => {
        render(<EventDetailModal event={event} onClose={vi.fn()} onUndo={vi.fn()} />);
        expect(screen.queryByText('editor.dmlPreview.previewSql')).not.toBeInTheDocument();
        expect(screen.queryByText('aiActivity.previewStale')).not.toBeInTheDocument();
    });
});

describe('EventDetailModal undo', () => {
    it('offers the undo of a captured write', () => {
        const onUndo = vi.fn();
        render(
            <EventDetailModal
                event={{...event, undo: {available: true}}}
                onClose={vi.fn()}
                onUndo={onUndo}
            />,
        );
        expect(screen.getByText('aiActivity.undo.available')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', {name: 'aiActivity.undo.action'}));
        expect(onUndo).toHaveBeenCalledOnce();
    });

    it.each([
        ['triggers', 'aiActivity.undo.reasons.triggers'],
        ['someReasonOfANewerBuild', 'aiActivity.undo.reasons.unknown'],
    ])('says why there is no undo for %s', (reason, text) => {
        render(
            <EventDetailModal
                event={{...event, undo: {available: false, reason}}}
                onClose={vi.fn()}
                onUndo={vi.fn()}
            />,
        );
        expect(screen.getByText(text)).toBeInTheDocument();
        expect(
            screen.queryByRole('button', {name: 'aiActivity.undo.action'}),
        ).not.toBeInTheDocument();
    });

    it('says nothing about undo for an entry from before this feature', () => {
        render(<EventDetailModal event={event} onClose={vi.fn()} onUndo={vi.fn()} />);
        expect(screen.queryByText('aiActivity.undo.label')).not.toBeInTheDocument();
    });

    it('names the entry that an undo reverted', () => {
        render(
            <EventDetailModal
                event={{...event, tool: 'undo_write', rows: 2, undoOf: 'event-0'}}
                onClose={vi.fn()}
                onUndo={vi.fn()}
            />,
        );
        expect(screen.getByText('event-0')).toBeInTheDocument();
        expect(screen.getByText('aiActivity.undo.rowsRestored')).toBeInTheDocument();
        expect(screen.queryByText('aiActivity.rowsReturned')).not.toBeInTheDocument();
    });

    it('is a named dialog that takes focus and closes on Escape', () => {
        const onClose = vi.fn();
        render(<EventDetailModal event={event} onClose={onClose} onUndo={vi.fn()} />);
        expect(screen.getByRole('dialog', {name: 'aiActivity.detailTitle'})).toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'common.close'})).toHaveFocus();
        fireEvent.keyDown(document, {key: 'Escape'});
        expect(onClose).toHaveBeenCalledOnce();
    });
});
