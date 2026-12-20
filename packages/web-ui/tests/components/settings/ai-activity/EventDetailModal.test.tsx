import {render, screen} from '@testing-library/react';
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
            />,
        );
        expect(screen.getByText('aiActivity.previewStale')).toBeInTheDocument();
    });

    it('has no preview section for an event without one', () => {
        render(<EventDetailModal event={event} onClose={vi.fn()} />);
        expect(screen.queryByText('editor.dmlPreview.previewSql')).not.toBeInTheDocument();
        expect(screen.queryByText('aiActivity.previewStale')).not.toBeInTheDocument();
    });
});
