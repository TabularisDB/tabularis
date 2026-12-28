import {describe, it, expect, vi, beforeEach} from 'vitest';
import {render, screen, fireEvent, waitFor} from '@testing-library/react';
import {invoke} from '@tauri-apps/api/core';
import {SshConnectionsManager} from '@/components/ssh/SshConnectionsManager';
import type {SshConnection} from '@/utils/ssh';

const sshMocks = vi.hoisted(() => ({
    loadSshConnections: vi.fn(),
    saveSshConnection: vi.fn(),
    updateSshConnection: vi.fn(),
    deleteSshConnection: vi.fn(),
    testSshConnection: vi.fn(),
    validateSshConnection: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
    invoke: vi.fn(),
}));

vi.mock('@/hooks/useTabularisClient', () => ({
    useTabularisClient: () => ({
        call: (command: string, request: unknown) => invoke(command, request),
    }),
}));

// The global setup mock doesn't cover every icon this component uses.
vi.mock('lucide-react', () => ({
    Plus: () => null,
    Edit2: () => null,
    Trash2: () => null,
    Check: () => null,
    Loader2: () => null,
    Zap: () => null,
    XCircle: () => null,
    Eye: () => null,
    EyeOff: () => null,
    X: () => null,
    AlertTriangle: () => null,
    ChevronDown: () => null,
    Search: () => null,
}));

vi.mock('@/utils/ssh', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/utils/ssh')>();
    return {
        ...actual,
        loadSshConnections: () => sshMocks.loadSshConnections(),
        saveSshConnection: (name: string, ssh: unknown) => sshMocks.saveSshConnection(name, ssh),
        updateSshConnection: (id: string, name: string, ssh: unknown) =>
            sshMocks.updateSshConnection(id, name, ssh),
        deleteSshConnection: (id: string) => sshMocks.deleteSshConnection(id),
        testSshConnection: (ssh: unknown, options: unknown) =>
            sshMocks.testSshConnection(ssh, options),
        validateSshConnection: sshMocks.validateSshConnection,
    };
});

const CONNECTIONS: SshConnection[] = [
    {
        id: 'ssh-1',
        name: 'Prod bastion',
        host: 'bastion.example.com',
        port: 22,
        user: 'deploy',
        auth_type: 'password',
    } as SshConnection,
];

function mockSavedConnections(sshUsage: Array<string | undefined>) {
    vi.mocked(invoke).mockImplementation((cmd: string) => {
        if (cmd === 'get_connections') {
            return Promise.resolve(
                sshUsage.map((sshId, i) => ({
                    id: `db-${i}`,
                    name: `db-${i}`,
                    params: {ssh_connection_id: sshId},
                })),
            );
        }
        return Promise.resolve(null);
    });
}

describe('SshConnectionsManager', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        sshMocks.loadSshConnections.mockResolvedValue(CONNECTIONS);
        sshMocks.deleteSshConnection.mockResolvedValue(undefined);
        mockSavedConnections([]);
    });

    it('shows the empty state when no connections exist', async () => {
        sshMocks.loadSshConnections.mockResolvedValue([]);
        render(<SshConnectionsManager />);
        expect(await screen.findByText('sshConnections.noConnections')).toBeInTheDocument();
    });

    it('lists loaded connections with user@host:port', async () => {
        render(<SshConnectionsManager />);
        expect(await screen.findByText('Prod bastion')).toBeInTheDocument();
        expect(screen.getByText('deploy@bastion.example.com:22')).toBeInTheDocument();
    });

    it('opens the editor form when Create New is clicked', async () => {
        render(<SshConnectionsManager />);
        await screen.findByText('Prod bastion');
        fireEvent.click(screen.getByText('sshConnections.createNew'));
        expect(screen.getByPlaceholderText('sshConnections.namePlaceholder')).toBeInTheDocument();
    });

    it('themes create, edit, save, update, focus and checkboxes without changing delete semantics', async () => {
        render(<SshConnectionsManager />);
        await screen.findByText('Prod bastion');
        const create = screen.getByRole('button', {name: 'sshConnections.createNew'});
        expect(create).toHaveClass(
            'bg-accent-primary',
            'hover:bg-accent-primary/90',
            'text-inverse',
        );
        expect(screen.getByTitle('sshConnections.edit')).toHaveClass(
            'text-accent',
            'hover:bg-accent-primary/10',
        );
        expect(screen.getByTitle('sshConnections.delete')).toHaveClass('text-accent-error');
        fireEvent.click(create);
        expect(screen.getByPlaceholderText('sshConnections.namePlaceholder')).toHaveClass(
            'focus:border-focus',
        );
        expect(screen.getByRole('button', {name: 'sshConnections.save'})).toHaveClass(
            'bg-accent-primary',
            'text-inverse',
        );
        for (const checkbox of screen.getAllByRole('checkbox'))
            expect(checkbox).toHaveClass('accent-accent-primary');
        fireEvent.click(screen.getByRole('button', {name: 'sshConnections.cancel'}));
        fireEvent.click(screen.getByTitle('sshConnections.edit'));
        expect(screen.getByRole('button', {name: 'sshConnections.update'})).toHaveClass(
            'bg-accent-primary',
            'text-inverse',
        );
        expect(sshMocks.saveSshConnection).not.toHaveBeenCalled();
        expect(sshMocks.updateSshConnection).not.toHaveBeenCalled();
    });

    it('warns about plain-text secrets when the keychain box is unticked', async () => {
        render(<SshConnectionsManager />);
        await waitFor(() => screen.getByText('Prod bastion'));
        fireEvent.click(screen.getByText('sshConnections.createNew'));

        const toggle = screen.getByLabelText('newConnection.saveKeychain');
        expect(toggle).toBeChecked();
        expect(toggle).not.toHaveAttribute('aria-describedby');
        expect(
            screen.queryByText('newConnection.secretsStoredInPlainText'),
        ).not.toBeInTheDocument();

        fireEvent.click(toggle);

        expect(toggle).not.toBeChecked();
        const warning = screen.getByText('newConnection.secretsStoredInPlainText');
        expect(warning).toHaveAttribute('id', 'ssh-secrets-plaintext-warning');
        expect(toggle).toHaveAttribute('aria-describedby', 'ssh-secrets-plaintext-warning');
        expect(toggle).toHaveAccessibleDescription('newConnection.secretsStoredInPlainText');
    });

    it('asks for confirmation before deleting and deletes on confirm', async () => {
        render(<SshConnectionsManager />);
        await screen.findByText('Prod bastion');

        fireEvent.click(screen.getByTitle('sshConnections.delete'));
        expect(await screen.findByText('sshConnections.confirmDelete')).toBeInTheDocument();
        expect(sshMocks.deleteSshConnection).not.toHaveBeenCalled();

        fireEvent.click(screen.getByText('common.delete'));
        await waitFor(() => {
            expect(sshMocks.deleteSshConnection).toHaveBeenCalledWith('ssh-1');
        });
    });

    it('warns how many database connections use the tunnel being deleted', async () => {
        mockSavedConnections(['ssh-1', 'ssh-1', 'other-ssh', undefined]);
        render(<SshConnectionsManager />);
        await screen.findByText('Prod bastion');

        fireEvent.click(screen.getByTitle('sshConnections.delete'));
        // The i18n test mock returns the key itself, so assert the key is present
        // in the confirmation message (the real string interpolates {{count}}).
        expect(await screen.findByText(/sshConnections\.deleteInUse/)).toBeInTheDocument();
    });

    it('does not show the usage warning when no connection uses the tunnel', async () => {
        render(<SshConnectionsManager />);
        await screen.findByText('Prod bastion');

        fireEvent.click(screen.getByTitle('sshConnections.delete'));
        await screen.findByText('sshConnections.confirmDelete');
        expect(screen.queryByText(/deleteInUse/)).not.toBeInTheDocument();
    });

    it('renders jump-host chain on cards and blocks deleting referenced jump hosts', async () => {
        const bastion: SshConnection = {
            id: 'ssh-bastion',
            name: 'Corp Bastion',
            host: 'bastion.internal',
            port: 22,
            user: 'jump',
            auth_type: 'ssh_key',
        };
        const target: SshConnection = {
            id: 'ssh-target',
            name: 'Prod DB Gate',
            host: 'db-gate.internal',
            port: 22,
            user: 'dbuser',
            auth_type: 'password',
            jump_host_id: 'ssh-bastion',
        };
        sshMocks.loadSshConnections.mockResolvedValue([bastion, target]);

        render(<SshConnectionsManager />);
        expect(await screen.findByText('Corp Bastion')).toBeInTheDocument();
        expect(screen.getByText('Prod DB Gate')).toBeInTheDocument();
        expect(screen.getByText('sshConnections.viaJumpHost')).toBeInTheDocument();

        const blockedBtn = screen.getByRole('button', {
            name: 'sshConnections.deleteBlockedByJumpHost',
        });
        expect(blockedBtn).toHaveAttribute('aria-disabled', 'true');
        expect(blockedBtn).not.toBeDisabled();

        // Clicking a blocked delete button surfaces the reason inline without opening ConfirmModal.
        fireEvent.click(blockedBtn);
        expect(screen.getByText('sshConnections.deleteBlockedByJumpHost')).toBeInTheDocument();
        expect(screen.queryByText('sshConnections.confirmDelete')).not.toBeInTheDocument();

        const allowedBtn = screen.getByRole('button', {name: 'sshConnections.delete'});
        expect(allowedBtn).not.toHaveAttribute('aria-disabled');
    });

    it('preserves an unavailable saved jump_host_id as a labeled option when editing', async () => {
        const broken: SshConnection = {
            id: 'ssh-broken',
            name: 'Broken Gate',
            host: 'gate.internal',
            port: 22,
            user: 'deploy',
            auth_type: 'password',
            jump_host_id: 'deleted-bastion-id',
        };
        sshMocks.loadSshConnections.mockResolvedValue([broken]);

        render(<SshConnectionsManager />);
        await screen.findByText('Broken Gate');
        fireEvent.click(screen.getByTitle('sshConnections.edit'));

        const jumpSelect = screen.getByLabelText('sshConnections.jumpHost');
        expect(jumpSelect).toHaveTextContent('sshConnections.jumpHostUnavailable');
    });

    it('clears and ignores stale SSH test results when the jump host changes', async () => {
        let resolveFirstTest: ((value: string) => void) | undefined;
        sshMocks.testSshConnection.mockImplementationOnce(
            () =>
                new Promise<string>((resolve) => {
                    resolveFirstTest = resolve;
                }),
        );

        render(<SshConnectionsManager />);
        await screen.findByText('Prod bastion');
        fireEvent.click(screen.getByText('sshConnections.createNew'));

        fireEvent.click(screen.getByRole('button', {name: 'newConnection.testConnection'}));

        // Change jump host while the first test is still in flight.
        fireEvent.click(screen.getByLabelText('sshConnections.jumpHost'));
        fireEvent.click(screen.getByText('Prod bastion (deploy@bastion.example.com:22)'));

        resolveFirstTest?.('Direct route succeeded');
        await waitFor(() => {
            expect(screen.queryByText('Direct route succeeded')).not.toBeInTheDocument();
        });
    });

    it('saves selected jump_host_id when creating a profile', async () => {
        sshMocks.validateSshConnection.mockReturnValue({isValid: true});
        sshMocks.saveSshConnection.mockResolvedValue({
            id: 'ssh-2',
            name: 'DB Gate',
            host: 'db-gate.internal',
            port: 22,
            user: 'deploy',
            auth_type: 'password',
            jump_host_id: 'ssh-1',
        });

        render(<SshConnectionsManager />);
        await screen.findByText('Prod bastion');

        fireEvent.click(screen.getByText('sshConnections.createNew'));
        fireEvent.change(screen.getByPlaceholderText('sshConnections.namePlaceholder'), {
            target: {value: 'DB Gate'},
        });
        fireEvent.change(screen.getByPlaceholderText('example.com'), {
            target: {value: 'db-gate.internal'},
        });
        fireEvent.change(screen.getByPlaceholderText('username'), {
            target: {value: 'deploy'},
        });
        fireEvent.change(screen.getByPlaceholderText('newConnection.sshPasswordPlaceholder'), {
            target: {value: 'secret'},
        });

        // Open jump-host Select and choose Prod bastion
        fireEvent.click(screen.getByLabelText('sshConnections.jumpHost'));
        fireEvent.click(screen.getByText('Prod bastion (deploy@bastion.example.com:22)'));

        fireEvent.click(screen.getByRole('button', {name: 'sshConnections.save'}));

        await waitFor(() => {
            expect(sshMocks.saveSshConnection).toHaveBeenCalledWith(
                'DB Gate',
                expect.objectContaining({
                    host: 'db-gate.internal',
                    jump_host_id: 'ssh-1',
                }),
            );
        });
    });
});
