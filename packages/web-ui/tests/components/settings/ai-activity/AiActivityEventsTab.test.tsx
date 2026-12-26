import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {AiActivityEventsTab} from '@/components/settings/ai-activity/AiActivityEventsTab';
import type {AiActivityEvent} from '@/types/ai';

const mocks = vi.hoisted(() => ({
    events: [] as AiActivityEvent[],
    explain: vi.fn(),
    undo: vi.fn(),
    refetch: vi.fn(),
    showAlert: vi.fn(),
}));

vi.mock('lucide-react', async (importOriginal) => await importOriginal());
vi.mock('@/hooks/useAiActivity', () => ({
    clearAiActivity: vi.fn(),
    exportAiActivityCsv: vi.fn(),
    exportAiActivityJson: vi.fn(),
    useAiActivityEvents: () => ({events: mocks.events, loading: false, refetch: mocks.refetch}),
    undoAiWrite: (_client: unknown, eventId: string) => mocks.undo(eventId),
}));
vi.mock('@/hooks/useSettings', () => ({
    useSettings: () => ({settings: {displayTimezone: 'UTC'}}),
}));
vi.mock('@/hooks/useAlert', () => ({useAlert: () => ({showAlert: mocks.showAlert})}));
vi.mock('@/hooks/useTabularisClient', () => ({useTabularisClient: () => ({})}));
vi.mock('@/hooks/usePlatformCapabilities', () => ({usePlatformCapabilities: () => ({})}));
vi.mock('@/components/ui/SqlPreview', () => ({SqlPreview: () => null}));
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
        mocks.undo.mockReset();
        mocks.refetch.mockClear();
        mocks.showAlert.mockClear();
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

    it('undoes a captured write after a confirmation', async () => {
        mocks.events = [event({queryKind: 'write', undo: {available: true}})];
        mocks.undo.mockResolvedValue({status: 'undone', rows: 3});
        render(<AiActivityEventsTab />);

        fireEvent.click(screen.getByRole('button', {name: 'aiActivity.undo.action'}));
        expect(mocks.undo).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole('button', {name: 'aiActivity.undo.confirm'}));

        await waitFor(() => expect(mocks.showAlert).toHaveBeenCalledOnce());
        expect(mocks.undo).toHaveBeenCalledExactlyOnceWith('event-1');
        expect(mocks.refetch).toHaveBeenCalledOnce();
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('moves from the details to the confirmation', () => {
        mocks.events = [event({queryKind: 'write', undo: {available: true}})];
        render(<AiActivityEventsTab />);
        fireEvent.click(screen.getByTitle('aiActivity.viewDetails'));
        const [inDetails] = screen
            .getAllByRole('button', {name: 'aiActivity.undo.action'})
            .filter((button) => button.closest('[role="dialog"]'));
        fireEvent.click(inDetails);
        expect(screen.getByRole('dialog', {name: 'aiActivity.undo.title'})).toBeInTheDocument();
        expect(
            screen.queryByRole('dialog', {name: 'aiActivity.detailTitle'}),
        ).not.toBeInTheDocument();
    });

    it('keeps focus in the tab after an undo, whose button goes away', async () => {
        mocks.events = [event({queryKind: 'write', undo: {available: true}})];
        mocks.undo.mockResolvedValue({status: 'undone', rows: 3});
        const {container, rerender} = render(<AiActivityEventsTab />);
        const undo = screen.getByRole('button', {name: 'aiActivity.undo.action'});
        undo.focus();
        fireEvent.click(undo);
        fireEvent.click(screen.getByRole('button', {name: 'aiActivity.undo.confirm'}));
        await waitFor(() => expect(container.firstElementChild).toHaveFocus());

        mocks.events = [event({queryKind: 'write', undo: {available: false, reason: 'undone'}})];
        rerender(<AiActivityEventsTab />);
        expect(container.firstElementChild).toHaveFocus();
    });

    it.each([undefined, {available: false, reason: 'undone'}])(
        'has no undo button for an entry with %o',
        (undo) => {
            mocks.events = [event({queryKind: 'write', undo})];
            render(<AiActivityEventsTab />);
            expect(
                screen.queryByRole('button', {name: 'aiActivity.undo.action'}),
            ).not.toBeInTheDocument();
        },
    );
});
