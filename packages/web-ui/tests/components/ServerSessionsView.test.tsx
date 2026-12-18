import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import {describe, expect, it, vi} from 'vitest';
import type {ServerSession, ServerSessionWaitsResult} from '@/api/contract';
import {ServerSessionsView} from '@/components/sessions/ServerSessionsView';

const mockCall = vi.fn();

vi.mock('@/hooks/useTabularisClient', () => ({
    useTabularisClient: () => ({
        call: mockCall,
    }),
}));

vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string, params?: Record<string, unknown>) => {
            if (!params) return key;
            return `${key}:${JSON.stringify(params)}`;
        },
    }),
}));

const sampleSessions: ServerSession[] = [
    {
        id: '21',
        user: 'app',
        host: '127.0.0.1:50021',
        database: 'shop',
        command: 'Query',
        state: 'Waiting for lock',
        duration_ms: 12000,
        query: 'UPDATE orders SET status = 1 WHERE id = 42',
        is_current: false,
    },
    {
        id: '14',
        user: 'app',
        host: '127.0.0.1:50014',
        database: 'shop',
        command: 'Query',
        state: 'Waiting for lock',
        duration_ms: 25000,
        query: 'UPDATE orders SET total = 99 WHERE id = 42',
        is_current: false,
    },
    {
        id: '8',
        user: 'admin',
        host: '127.0.0.1:50008',
        database: 'shop',
        command: 'Sleep',
        state: null,
        duration_ms: 60000,
        query: null,
        is_current: false,
    },
];

describe('ServerSessionsView blocking chains', () => {
    it('navigates a blocking chain (21 -> 14 -> 8) by keyboard and click to inspect head session 8', async () => {
        const waitsResult: ServerSessionWaitsResult = {
            status: 'available',
            waits: [
                {waiting_session_id: '21', blocking_session_id: '14'},
                {waiting_session_id: '14', blocking_session_id: '8'},
            ],
        };
        mockCall.mockImplementation(async (command: string) => {
            if (command === 'list_server_sessions') return sampleSessions;
            if (command === 'list_server_session_waits') return waitsResult;
            return undefined;
        });

        render(
            <ServerSessionsView
                connectionId="conn-mysql"
                isActive={true}
                supportsBlockingChains={true}
            />,
        );

        const waitingBtn = await screen.findByRole('button', {
            name: /serverSessions\.blocking\.waitingOnSingle:\{"id":"14"\}/,
        });
        fireEvent.click(waitingBtn);

        const link14 = await screen.findByRole('button', {
            name: /serverSessions\.blocking\.inspectSession:\{"id":"14"\}/,
        });
        const link8 = screen.getByRole('button', {
            name: /serverSessions\.blocking\.inspectSession:\{"id":"8"\}/,
        });

        // Keyboard arrow navigation between chain links
        link14.focus();
        fireEvent.keyDown(link14, {key: 'ArrowRight'});
        expect(document.activeElement).toBe(link8);

        // Follow link to head session #8
        fireEvent.click(link8);
        await waitFor(() => {
            expect(
                screen.getByText(/serverSessions\.queryModal\.title:\{"id":"8"\}/),
            ).toBeInTheDocument();
        });
        expect(screen.getByText('serverSessions.blocking.noActiveStatement')).toBeInTheDocument();
    });

    it('renders cycle warning without inventing a root', async () => {
        const waitsResult: ServerSessionWaitsResult = {
            status: 'available',
            waits: [
                {waiting_session_id: '21', blocking_session_id: '14'},
                {waiting_session_id: '14', blocking_session_id: '21'},
            ],
        };
        mockCall.mockImplementation(async (command: string) => {
            if (command === 'list_server_sessions') return sampleSessions.slice(0, 2);
            if (command === 'list_server_session_waits') return waitsResult;
            return undefined;
        });

        render(
            <ServerSessionsView
                connectionId="conn-mysql"
                isActive={true}
                supportsBlockingChains={true}
            />,
        );

        const waitingBtn = await screen.findByRole('button', {
            name: /serverSessions\.blocking\.waitingOnSingle:\{"id":"14"\}/,
        });
        fireEvent.click(waitingBtn);

        expect(await screen.findByText('serverSessions.blocking.cycleNotice')).toBeInTheDocument();
        expect(screen.queryByText('serverSessions.blocking.headLabel')).not.toBeInTheDocument();
    });

    it('shows insufficient privileges notice while keeping the session list usable', async () => {
        mockCall.mockImplementation(async (command: string) => {
            if (command === 'list_server_sessions') return sampleSessions;
            if (command === 'list_server_session_waits') {
                return {
                    status: 'insufficient_privileges',
                    waits: [],
                    message: 'SELECT command denied',
                } satisfies ServerSessionWaitsResult;
            }
            return undefined;
        });

        render(
            <ServerSessionsView
                connectionId="conn-mysql"
                isActive={true}
                supportsBlockingChains={true}
            />,
        );

        expect(
            await screen.findByText('serverSessions.blocking.insufficientPrivilegesNotice'),
        ).toBeInTheDocument();
        expect(screen.getByText('21')).toBeInTheDocument();
    });

    it('shows unsupported notice without calling list_server_session_waits when driver lacks capability', async () => {
        mockCall.mockReset();
        mockCall.mockImplementation(async (command: string) => {
            if (command === 'list_server_sessions') return sampleSessions;
            return undefined;
        });

        render(
            <ServerSessionsView
                connectionId="conn-pg"
                isActive={true}
                supportsBlockingChains={false}
            />,
        );

        expect(
            await screen.findByText('serverSessions.blocking.unsupportedNotice'),
        ).toBeInTheDocument();
        expect(mockCall).not.toHaveBeenCalledWith('list_server_session_waits', expect.anything());
    });

    it('renders explicit wait edges for branching graphs without fabricating sibling arrows', async () => {
        const dagSessions: ServerSession[] = [
            ...sampleSessions,
            {
                id: '15',
                user: 'app',
                host: '127.0.0.1:40004',
                database: 'shop',
                command: 'Query',
                duration_ms: 8000,
                state: 'executing',
                query: 'UPDATE products SET stock = stock - 1',
                is_current: false,
            },
        ];
        mockCall.mockImplementation(async (command: string) => {
            if (command === 'list_server_sessions') return dagSessions;
            if (command === 'list_server_session_waits') {
                return {
                    status: 'available',
                    waits: [
                        {waiting_session_id: '21', blocking_session_id: '14'},
                        {waiting_session_id: '21', blocking_session_id: '15'},
                        {waiting_session_id: '14', blocking_session_id: '8'},
                    ],
                };
            }
            return undefined;
        });

        render(
            <ServerSessionsView
                connectionId="conn-mysql"
                isActive={true}
                supportsBlockingChains={true}
            />,
        );

        const waitingBtn = await screen.findByRole('button', {
            name: /serverSessions\.blocking\.waitingOnMultiple:\{"count":2\}/,
        });
        fireEvent.click(waitingBtn);

        const group = await screen.findByRole('group', {
            name: 'serverSessions.blocking.upstreamGroupLabel',
        });
        const rows = Array.from(group.children);
        expect(rows).toHaveLength(2);
        expect(rows[0].textContent).toContain('#21');
        expect(rows[0].textContent).toContain('#14');
        expect(rows[0].textContent).toContain('#15');
        expect(rows[1].textContent).toContain('#14');
        expect(rows[1].textContent).toContain('#8');
        expect(rows[1].textContent).not.toContain('#15');
    });

    it('hides Cancel query while keeping Terminate available when supportsCancel is false', async () => {
        mockCall.mockImplementation(async (command: string) => {
            if (command === 'list_server_sessions') {
                return [
                    {
                        id: '55',
                        user: 'sa',
                        host: '127.0.0.1:50000',
                        database: 'master',
                        command: 'SELECT',
                        duration_ms: 1500,
                        state: 'running',
                        query: 'SELECT * FROM dbo.orders',
                        is_current: false,
                    },
                ];
            }
            return undefined;
        });

        render(
            <ServerSessionsView
                connectionId="conn-sqlserver"
                isActive={true}
                supportsCancel={false}
            />,
        );

        await screen.findByText('SELECT * FROM dbo.orders');
        expect(
            screen.queryByRole('button', {name: 'serverSessions.cancelQuery'}),
        ).toBeNull();
        expect(
            screen.getByRole('button', {name: 'serverSessions.terminateSession'}),
        ).toBeTruthy();
    });
});
