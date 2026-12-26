import {act, fireEvent, render, screen} from '@testing-library/react';
import {describe, expect, it, vi} from 'vitest';
import {SshAskpassModal} from '@/components/modals/SshAskpassModal';
import {BrowserPlatformDialogs} from '@/components/modals/BrowserPlatformDialogs';
import {requestBrowserServerPath} from '@/platform/browserDialogs';
import {EventDetailModal} from '@/components/settings/ai-activity/EventDetailModal';
import {AiApprovalModal} from '@/components/modals/AiApprovalModal';
import {TabularisClientContext} from '@/contexts/TabularisClientContext';
import type {AiActivityEvent, PendingApproval} from '@/types/ai';

vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string) => key,
        i18n: {language: 'en'},
    }),
}));
vi.mock('lucide-react', async (importOriginal) => importOriginal());
vi.mock('@/hooks/useEditorTheme', () => ({useEditorTheme: () => ({id: 'test'})}));
vi.mock('@/hooks/useSettings', () => ({
    useSettings: () => ({settings: {displayTimezone: 'UTC'}}),
}));
vi.mock('@/themes/themeUtils', () => ({loadMonacoTheme: vi.fn()}));
vi.mock('@/themes/themeRuntime', () => ({getMonacoThemeId: () => 'test'}));
vi.mock('@/components/explain/VisualExplainView', () => ({VisualExplainView: () => null}));
vi.mock('@/components/ui/LazyMonaco', () => ({
    MonacoEditor: () => <textarea data-testid="query" readOnly />,
}));
const call = vi.fn();
vi.mock('@/hooks/useTabularisClient', () => ({
    useTabularisClient: () => ({call}),
}));
vi.mock('@/hooks/useAlert', () => ({
    useAlert: () => ({showAlert: vi.fn()}),
}));

const event: AiActivityEvent = {
    id: 'event-1',
    sessionId: 'mcp-session',
    timestamp: '2026-12-17T10:00:00Z',
    tool: 'run_query',
    connectionId: 'connection-1',
    connectionName: 'Fixture',
    query: 'DELETE FROM customers',
    queryKind: 'write',
    durationMs: 5,
    status: 'success',
    rows: 0,
    error: null,
    clientHint: null,
    approvalId: 'approval-1',
};

const approval: PendingApproval = {
    id: 'approval-1',
    createdAt: '2026-12-17T10:00:00Z',
    sessionId: 'mcp-session',
    connectionId: 'connection-1',
    connectionName: 'Fixture',
    query: 'UPDATE customers SET country = 1',
    queryKind: 'write',
    clientHint: null,
    explainPlan: null,
    explainError: 'no plan',
};

describe('dialog accessible names (#1983 review)', () => {
    it('SshAskpassModal is labelled by its title', () => {
        render(
            <SshAskpassModal
                isOpen
                onClose={vi.fn()}
                onSubmit={vi.fn()}
                request={{id: 1, kind: 'secret', prompt: 'Passphrase'}}
            />,
        );
        expect(screen.getByRole('dialog', {name: 'sshAskpass.title'})).toBeInTheDocument();
    });

    it('BrowserPlatformDialogs is labelled by its title', async () => {
        call.mockResolvedValue({path: '/srv', parent: null, entries: []});
        render(<BrowserPlatformDialogs />);
        act(() => {
            void requestBrowserServerPath({kind: 'file', title: 'Choose database'});
        });
        expect(await screen.findByRole('dialog', {name: 'Choose database'})).toBeInTheDocument();
    });

    it('EventDetailModal is labelled by its title', () => {
        render(<EventDetailModal event={event} onClose={vi.fn()} />);
        expect(screen.getByRole('dialog', {name: 'aiActivity.detailTitle'})).toBeInTheDocument();
    });

    it('AiApprovalModal is labelled by its title and ignores Escape on the main panel', () => {
        call.mockResolvedValue(null);
        const onClose = vi.fn();
        render(
            <TabularisClientContext.Provider value={{call} as never}>
                <AiApprovalModal
                    approval={approval}
                    onApprove={vi.fn()}
                    onDeny={vi.fn()}
                    onClose={onClose}
                />
            </TabularisClientContext.Provider>,
        );
        expect(screen.getByRole('dialog', {name: 'aiApproval.title'})).toBeInTheDocument();
        fireEvent.keyDown(window, {key: 'Escape'});
        expect(onClose).not.toHaveBeenCalled();
    });
});

describe('expanded plan escape (#1983 review)', () => {
    it('Escape closes only the expanded plan, then leaves the approval pending', async () => {
        call.mockResolvedValue(null);
        const onClose = vi.fn();
        render(
            <TabularisClientContext.Provider value={{call} as never}>
                <AiApprovalModal
                    approval={{
                        ...approval,
                        explainError: null,
                        explainPlan: {
                            root: {
                                id: 'n1',
                                node_type: 'Seq Scan',
                                relation: 'customers',
                                extra: {},
                                children: [],
                            },
                        } as never,
                    }}
                    onApprove={vi.fn()}
                    onDeny={vi.fn()}
                    onClose={onClose}
                />
            </TabularisClientContext.Provider>,
        );
        fireEvent.click(await screen.findByRole('button', {name: 'aiApproval.expandPlan'}));
        expect(screen.getByRole('dialog', {name: 'aiApproval.preflightPlan'})).toBeInTheDocument();
        fireEvent.keyDown(window, {key: 'Escape'});
        expect(screen.queryByRole('dialog', {name: 'aiApproval.preflightPlan'})).toBeNull();
        expect(screen.getByRole('dialog', {name: 'aiApproval.title'})).toBeInTheDocument();
        expect(onClose).not.toHaveBeenCalled();
        fireEvent.keyDown(window, {key: 'Escape'});
        expect(onClose).not.toHaveBeenCalled();
    });
});
