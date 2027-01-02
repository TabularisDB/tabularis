import {fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import '@/i18n/config';
import en from '@/i18n/locales/en.json';
import {McpPage} from '@/pages/McpPage';
import type {SkillState, SkillTarget} from '@/types/agentSkill';

vi.unmock('react-i18next');

const mocks = vi.hoisted(() => {
    const call = vi.fn();
    return {
        call,
        client: {call},
        showAlert: vi.fn(),
        platform: {
            negotiation: {environment: 'tauri'},
            chooseServerPath: vi.fn(),
            openExternalUrl: vi.fn(),
        },
    };
});

vi.mock('@/hooks/usePlatformCapabilities', () => ({
    usePlatformCapabilities: () => mocks.platform,
}));

vi.mock('@/hooks/useTabularisClient', () => ({
    useTabularisClient: () => mocks.client,
}));

vi.mock('@/hooks/useAlert', () => ({
    useAlert: () => ({showAlert: mocks.showAlert}),
}));

vi.mock('@/hooks/useEditorTheme', () => ({
    useEditorTheme: () => ({id: 'tabularis-dark'}),
}));

vi.mock('@/components/settings/AiActivityPanel', () => ({
    AiActivityPanel: () => null,
}));

// Monaco does not render in jsdom.
vi.mock('@/components/ui/CellDiffEditor', () => ({
    CellDiffEditor: ({original, modified}: {original: string; modified: string}) => (
        <pre data-testid="skill-diff">{`${original}>>>${modified}`}</pre>
    ),
}));

vi.mock('@/components/modals/mcp/McpSafetySection', () => ({
    McpSafetySection: () => null,
}));

describe('McpPage transport parity', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.platform.negotiation.environment = 'tauri';
        mocks.call.mockImplementation((command: string) => {
            if (command === 'get_mcp_status') {
                return Promise.resolve([
                    {
                        client_id: 'claude',
                        client_name: 'Claude Desktop',
                        installed: false,
                        config_path: '/home/test/.config/Claude/claude_desktop_config.json',
                        executable_path: '/usr/bin/tabularis',
                        client_type: 'file',
                        manual_command: null,
                    },
                ]);
            }
            if (command === 'install_mcp_config') {
                return Promise.resolve('Claude Desktop');
            }
            return Promise.reject(new Error(`Unexpected command: ${command}`));
        });
    });

    it('loads host status and installs configuration through the shared client', async () => {
        render(<McpPage />);

        await screen.findByText('Claude Desktop');
        expect(mocks.call).toHaveBeenCalledWith('get_mcp_status', undefined);

        fireEvent.click(screen.getByRole('button', {name: en.mcp.install}));

        await waitFor(() => {
            expect(mocks.call).toHaveBeenCalledWith('install_mcp_config', {
                clientId: 'claude',
            });
            expect(mocks.showAlert).toHaveBeenCalled();
        });
    });

    it('updates the restart hint when switching command clients', async () => {
        mocks.call.mockResolvedValueOnce([
            {
                client_id: 'claude_code',
                client_name: 'Claude Code',
                client_type: 'command',
                installed: false,
                manual_command: 'claude mcp add --scope user tabularis tabularis -- --mcp',
            },
            {
                client_id: 'codex',
                client_name: 'Codex',
                client_type: 'command',
                installed: false,
                manual_command: 'codex mcp add tabularis -- tabularis --mcp',
            },
        ]);
        render(<McpPage />);

        fireEvent.click(await screen.findByText('Codex'));
        expect(screen.getByText(/then restart Codex\./)).toBeInTheDocument();

        fireEvent.click(screen.getByText('Claude Code'));
        expect(screen.getByText(/then restart Claude Code\./)).toBeInTheDocument();
    });
});

const destination = '/home/test/.agents/skills/tabularis-database/SKILL.md';

const codex = {
    client_id: 'codex',
    client_name: 'Codex',
    client_type: 'command',
    installed: false,
    config_path: '/home/test/.codex/config.toml',
    executable_path: '/usr/bin/tabularis',
    manual_command: 'codex mcp add tabularis -- tabularis --mcp',
};

function skillTarget(state: SkillState, overrides: Partial<SkillTarget> = {}): SkillTarget {
    const exists = state !== 'missing';
    return {
        destination,
        linked_to: null,
        state,
        installed_revision: state === 'current' ? 2 : null,
        available_revision: 2,
        diff: exists && state !== 'current' ? {installed: 'old', bundled: 'new'} : null,
        shared_with: [],
        existing_digest: exists ? 'abc123' : null,
        ...overrides,
    };
}

function mockHost({
    state = 'missing' as SkillState,
    install = () => Promise.resolve({outcome: 'installed', target: skillTarget('current')}),
    status = () => Promise.resolve([codex]) as Promise<unknown>,
    inspect = () => Promise.resolve(skillTarget(state)) as Promise<unknown>,
} = {}) {
    mocks.call.mockImplementation((command: string) => {
        if (command === 'get_mcp_status') return status();
        if (command === 'inspect_agent_skill') return inspect();
        if (command === 'install_agent_skill') return install();
        return Promise.reject(new Error(`Unexpected command: ${command}`));
    });
}

const called = (command: string) => mocks.call.mock.calls.filter(([name]) => name === command);

async function openSkillDialog(action: string = en.mcp.skill.install) {
    fireEvent.click(await screen.findByRole('button', {name: action}));
    return screen.getByRole('dialog', {name: en.mcp.skill.title});
}

const confirmButton = (dialog: HTMLElement, name: string = en.mcp.skill.install) =>
    within(dialog).getByRole('button', {name});

describe('McpPage database skill', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.platform.negotiation.environment = 'tauri';
    });

    it('shows the skill status apart from the MCP configuration', async () => {
        mockHost({state: 'current'});
        render(<McpPage />);

        await screen.findByText(new RegExp(en.mcp.skill.status.current));
        expect(screen.getByRole('button', {name: en.mcp.install})).toBeInTheDocument();
    });

    it('offers no skill for a client without a supported destination', async () => {
        mockHost({status: () => Promise.resolve([{...codex, client_id: 'windsurf'}])});
        render(<McpPage />);

        await screen.findByText('Codex');
        expect(screen.queryByRole('button', {name: en.mcp.skill.install})).not.toBeInTheDocument();
    });

    it('shows the destination first and writes nothing on cancel', async () => {
        mockHost();
        render(<McpPage />);

        const dialog = await openSkillDialog();
        expect(await within(dialog).findByText(destination)).toBeInTheDocument();
        fireEvent.click(within(dialog).getByRole('button', {name: en.common.cancel}));

        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        expect(called('install_agent_skill')).toHaveLength(0);
        expect(called('install_mcp_config')).toHaveLength(0);
    });

    it('installs after confirmation without touching the MCP configuration', async () => {
        mockHost();
        render(<McpPage />);

        const dialog = await openSkillDialog();
        await within(dialog).findByText(destination);
        fireEvent.click(confirmButton(dialog));

        await within(dialog).findByText(en.mcp.skill.done.replace('{{client}}', 'Codex'));
        expect(mocks.call).toHaveBeenCalledWith('install_agent_skill', {
            clientId: 'codex',
            scope: 'user',
            reviewedPath: destination,
        });
        expect(called('install_mcp_config')).toHaveLength(0);
    });

    it('does nothing for a skill that is already installed', async () => {
        mockHost({state: 'current'});
        render(<McpPage />);

        const dialog = await openSkillDialog();
        await within(dialog).findByText(en.mcp.skill.alreadyInstalled);
        expect(confirmButton(dialog)).toBeDisabled();
    });

    it('needs an explicit choice before replacing a modified file', async () => {
        mockHost({
            inspect: () => Promise.resolve(skillTarget('modified', {installed_revision: 1})),
        });
        render(<McpPage />);

        const dialog = await openSkillDialog(en.mcp.skill.review);
        await within(dialog).findByText(en.mcp.skill.notice.modified);
        expect(within(dialog).getByRole('alert')).toHaveTextContent(en.mcp.skill.notice.modified);
        expect(within(dialog).getByTestId('skill-diff')).toHaveTextContent('old>>>new');
        expect(confirmButton(dialog, en.mcp.skill.replace)).toBeDisabled();

        fireEvent.click(within(dialog).getByRole('checkbox'));
        fireEvent.click(confirmButton(dialog, en.mcp.skill.replace));

        await waitFor(() => {
            expect(mocks.call).toHaveBeenCalledWith('install_agent_skill', {
                clientId: 'codex',
                scope: 'user',
                reviewedPath: destination,
                replaceDigest: 'abc123',
            });
        });
    });

    it('asks for a project folder, spaces included, before writing to a project', async () => {
        mockHost();
        mocks.platform.chooseServerPath.mockResolvedValue({reference: '/work/my project'});
        render(<McpPage />);

        const dialog = await openSkillDialog();
        await within(dialog).findByText(destination);
        fireEvent.click(within(dialog).getByRole('radio', {name: en.mcp.skill.scopes.project}));
        expect(confirmButton(dialog)).toBeDisabled();

        fireEvent.click(within(dialog).getByRole('button', {name: en.mcp.skill.browse}));
        await waitFor(() => expect(confirmButton(dialog)).toBeEnabled());
        fireEvent.click(confirmButton(dialog));

        await waitFor(() => {
            expect(mocks.call).toHaveBeenCalledWith('install_agent_skill', {
                clientId: 'codex',
                scope: 'project',
                reviewedPath: destination,
                projectDir: '/work/my project',
            });
        });
    });

    it('reads a folder again when it is chosen a second time', async () => {
        const inspect = vi.fn().mockResolvedValue(skillTarget('missing'));
        mockHost({inspect});
        mocks.platform.chooseServerPath.mockResolvedValue({reference: '/work/project'});
        render(<McpPage />);

        const dialog = await openSkillDialog();
        await within(dialog).findByText(destination);
        inspect.mockRejectedValueOnce(new Error('Permission denied'));
        fireEvent.click(within(dialog).getByRole('radio', {name: en.mcp.skill.scopes.project}));
        const browse = within(dialog).getByRole('button', {name: en.mcp.skill.browse});
        fireEvent.click(browse);
        await within(dialog).findByText(/Permission denied/);
        fireEvent.click(browse);

        await waitFor(() => expect(confirmButton(dialog)).toBeEnabled());
        expect(within(dialog).queryByText(/Permission denied/)).not.toBeInTheDocument();
    });

    it('keeps the dialog open while the MCP status reloads', async () => {
        let finishInstall: (name: string) => void = () => {};
        mocks.call.mockImplementation((command: string) => {
            if (command === 'get_mcp_status') return Promise.resolve([codex]);
            if (command === 'inspect_agent_skill') {
                return Promise.resolve(skillTarget('missing'));
            }
            return new Promise((resolve) => {
                finishInstall = resolve;
            });
        });
        render(<McpPage />);

        fireEvent.click(await screen.findByRole('button', {name: en.mcp.install}));
        const dialog = await openSkillDialog();
        finishInstall('Codex');

        await waitFor(() => expect(called('get_mcp_status')).toHaveLength(2));
        expect(screen.getByRole('dialog', {name: en.mcp.skill.title})).toBe(dialog);
    });

    it('falls back to the manual command when the host is denied access', async () => {
        mockHost({inspect: () => Promise.reject(new Error('Permission denied'))});
        render(<McpPage />);

        const dialog = await openSkillDialog();
        await within(dialog).findByText(/Permission denied/);
        expect(within(dialog).getByText(/npx skills add .*--agent codex/)).toBeInTheDocument();
        expect(
            within(dialog).getByText('~/.agents/skills/tabularis-database/SKILL.md'),
        ).toBeInTheDocument();
        expect(confirmButton(dialog)).toBeDisabled();
    });

    it('lets a failed install be tried again', async () => {
        const install = vi
            .fn()
            .mockRejectedValueOnce(new Error('Disk full'))
            .mockResolvedValue({outcome: 'installed', target: skillTarget('current')});
        mockHost({install});
        render(<McpPage />);

        const dialog = await openSkillDialog();
        await within(dialog).findByText(destination);
        fireEvent.click(confirmButton(dialog));
        await within(dialog).findByText(/Disk full/);
        await waitFor(() => expect(confirmButton(dialog)).toBeEnabled());
        fireEvent.click(confirmButton(dialog));

        await within(dialog).findByText(en.mcp.skill.done.replace('{{client}}', 'Codex'));
        expect(within(dialog).queryByText(/Disk full/)).not.toBeInTheDocument();
    });

    it('explains a sandboxed package in the user language', async () => {
        mockHost({inspect: () => Promise.reject(new Error('SKILL_SANDBOXED_HOME'))});
        render(<McpPage />);

        const dialog = await openSkillDialog();
        await within(dialog).findByText(
            en.mcp.skill.sandboxed.replace('{{scope}}', en.mcp.skill.scopes.project),
        );
        expect(within(dialog).queryByText(/SKILL_SANDBOXED_HOME/)).not.toBeInTheDocument();
        expect(within(dialog).getByText(/npx skills add .*--global/)).toBeInTheDocument();
    });

    it('never asks a web server to write, even when its status call is refused', async () => {
        mocks.platform.negotiation.environment = 'browser';
        mockHost({status: () => Promise.reject(new Error('MCP host configuration is disabled'))});
        vi.spyOn(console, 'error').mockImplementation(() => {});
        render(<McpPage />);

        const [, codexButton] = await screen.findAllByRole('button', {
            name: en.mcp.skill.install,
        });
        fireEvent.click(codexButton);
        const dialog = screen.getByRole('dialog');

        expect(
            within(dialog).getByText(
                'npx skills add TabularisDB/tabularis --skill tabularis-database --agent codex --copy --global',
            ),
        ).toBeInTheDocument();
        expect(
            within(dialog).queryByRole('button', {name: en.mcp.skill.install}),
        ).not.toBeInTheDocument();
        fireEvent.click(within(dialog).getByRole('button', {name: en.mcp.skill.guide}));
        expect(mocks.platform.openExternalUrl).toHaveBeenCalledWith(
            expect.stringContaining('/issues/2177'),
        );
        expect(called('inspect_agent_skill')).toHaveLength(0);
        expect(called('install_agent_skill')).toHaveLength(0);
    });

    it('updates an untouched install after showing the changes', async () => {
        mockHost({
            inspect: () =>
                Promise.resolve(skillTarget('update_available', {installed_revision: 1})),
        });
        render(<McpPage />);

        await screen.findByText(new RegExp(en.mcp.skill.status.update_available));
        expect(screen.getByText(/Revision 1/)).toBeInTheDocument();
        const dialog = await openSkillDialog(en.mcp.skill.update);
        await within(dialog).findByText(en.mcp.skill.notice.update_available);
        expect(within(dialog).getByTestId('skill-diff')).toHaveTextContent('old>>>new');
        expect(within(dialog).queryByRole('checkbox')).not.toBeInTheDocument();
        expect(called('install_agent_skill')).toHaveLength(0);
        fireEvent.click(confirmButton(dialog, en.mcp.skill.update));

        await waitFor(() => {
            expect(mocks.call).toHaveBeenCalledWith('install_agent_skill', {
                clientId: 'codex',
                scope: 'user',
                reviewedPath: destination,
                replaceDigest: 'abc123',
            });
        });
    });

    it.each(['unknown', 'newer'] as const)(
        'asks before replacing a file in the %s state',
        async (state) => {
            const revision = state === 'newer' ? 3 : null;
            mockHost({
                inspect: () => Promise.resolve(skillTarget(state, {installed_revision: revision})),
            });
            render(<McpPage />);

            const dialog = await openSkillDialog(en.mcp.skill.review);
            await within(dialog).findByText(en.mcp.skill.notice[state]);
            expect(
                within(dialog).getByText(String(revision ?? en.mcp.skill.noRevision)),
            ).toBeInTheDocument();
            expect(confirmButton(dialog, en.mcp.skill.replace)).toBeDisabled();
        },
    );

    it('names the other clients that use the same file', async () => {
        mockHost({
            inspect: () => Promise.resolve(skillTarget('current', {shared_with: ['claude_code']})),
        });
        render(<McpPage />);

        await screen.findByText('Shared with Claude Code');
        const dialog = await openSkillDialog();
        expect(await within(dialog).findByText(/^Same file as Claude Code/)).toBeInTheDocument();
    });

    it('does not guess a status for a file it cannot read', async () => {
        mockHost({inspect: () => Promise.reject(new Error('Permission denied'))});
        render(<McpPage />);

        await screen.findByText(new RegExp(en.mcp.skill.status.unavailable));
        expect(screen.queryByText(/Revision/)).not.toBeInTheDocument();
    });
});
