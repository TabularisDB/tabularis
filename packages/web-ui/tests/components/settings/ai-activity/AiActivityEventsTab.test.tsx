import {fireEvent, render, screen} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {AiActivityEventsTab} from '@/components/settings/ai-activity/AiActivityEventsTab';
import type {AiActivityEvent} from '@/types/ai';

const mocks = vi.hoisted(() => ({
    events: [] as AiActivityEvent[],
    explain: vi.fn(),
}));

vi.mock('lucide-react', async (importOriginal) => await importOriginal());
vi.mock('@/hooks/useAiActivity', () => ({
    clearAiActivity: vi.fn(),
    exportAiActivityCsv: vi.fn(),
    exportAiActivityJson: vi.fn(),
    useAiActivityEvents: () => ({events: mocks.events, loading: false, refetch: vi.fn()}),
}));
vi.mock('@/hooks/useSettings', () => ({
    useSettings: () => ({settings: {displayTimezone: 'UTC'}}),
}));
vi.mock('@/hooks/useAlert', () => ({useAlert: () => ({showAlert: vi.fn()})}));
vi.mock('@/hooks/useTabularisClient', () => ({useTabularisClient: () => ({})}));
vi.mock('@/hooks/usePlatformCapabilities', () => ({usePlatformCapabilities: () => ({})}));
vi.mock('@/components/modals/VisualExplainModal', () => ({
    VisualExplainModal: (props: {isOpen: boolean}) => {
        if (props.isOpen) mocks.explain(props);
        return null;
    },
}));

const event = (overrides: Partial<AiActivityEvent>): AiActivityEvent => ({
    id: 'event-1',
    sessionId: 'mcp-session',
    timestamp: '2026-12-23T10:00:00Z',
    tool: 'start_query',
    connectionId: 'connection-1',
    connectionName: 'Production',
    query: 'SELECT * FROM orders',
    queryKind: 'select',
    durationMs: 5,
    status: 'success',
    rows: 1,
    error: null,
    clientHint: null,
    approvalId: null,
    ...overrides,
});

describe('AiActivityEventsTab', () => {
    beforeEach(() => {
        mocks.explain.mockClear();
    });

    it.each([
        ['start_query', 'reporting', 'reporting'],
        ['run_query', 'reporting', 'reporting'],
        ['start_query', null, undefined],
    ])('explains a %s on database %s where it ran', (tool, database, expected) => {
        mocks.events = [event({tool, database})];
        render(<AiActivityEventsTab />);
        fireEvent.click(screen.getByTitle('aiActivity.openVisualExplain'));
        expect(mocks.explain).toHaveBeenLastCalledWith(
            expect.objectContaining({connectionId: 'connection-1', database: expected}),
        );
    });
});
