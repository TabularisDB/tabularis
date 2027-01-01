import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {McpSafetySection} from '@/components/modals/mcp/McpSafetySection';
import {useSettings} from '@/hooks/useSettings';
import {DEFAULT_SETTINGS} from '@/contexts/SettingsContext';

const {mockInvoke, mockShowAlert} = vi.hoisted(() => ({
    mockInvoke: vi.fn().mockResolvedValue([]),
    mockShowAlert: vi.fn(),
}));

vi.mock('@/hooks/useTabularisClient', () => import('../../../support/tauriBackedHooks'));
vi.mock('@/hooks/usePlatformCapabilities', () => import('../../../support/tauriBackedHooks'));
vi.mock('@/hooks/useAlert', () => ({
    useAlert: () => ({showAlert: mockShowAlert}),
}));
vi.mock('@/hooks/useSettings', () => ({
    useSettings: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
    invoke: mockInvoke,
}));

vi.mock('react-i18next', () => ({
    useTranslation: () => ({t: (key: string) => key}),
}));

describe('McpSafetySection output format', () => {
    const updateSetting = vi.fn();

    beforeEach(() => {
        vi.clearAllMocks();
        mockInvoke.mockResolvedValue([]);
    });

    it('uses JSON when no persisted preference exists', () => {
        vi.mocked(useSettings).mockReturnValue({
            settings: {},
            updateSetting,
        } as never);

        render(<McpSafetySection />);

        expect(screen.getByRole('button', {name: 'JSON'}).className).toContain('bg-accent-primary');
    });

    it('persists TOON as the default output format', () => {
        vi.mocked(useSettings).mockReturnValue({
            settings: {mcpOutputFormat: 'json'},
            updateSetting,
        } as never);

        render(<McpSafetySection />);
        fireEvent.click(screen.getByRole('button', {name: 'TOON'}));

        expect(updateSetting).toHaveBeenCalledWith('mcpOutputFormat', 'toon');
    });
});

describe('McpSafetySection MCP switch', () => {
    const updateSetting = vi.fn();
    const renderSwitch = (settings: object) => {
        vi.mocked(useSettings).mockReturnValue({settings, updateSetting} as never);
        render(<McpSafetySection />);
        return screen.getByRole('checkbox', {name: 'mcp.safety.accessEnabled'});
    };

    beforeEach(() => {
        vi.clearAllMocks();
        mockInvoke.mockResolvedValue([]);
    });

    it('comes first, is on for profiles without the setting and explains itself', () => {
        const access = renderSwitch({});

        expect(access).toBeChecked();
        expect(access).toHaveAccessibleDescription('mcp.safety.accessEnabledDesc');
        expect(screen.getAllByRole('checkbox')[0]).toBe(access);
        expect(screen.getAllByRole('heading')[0]).toHaveTextContent('mcp.safety.accessTitle');
    });

    it.each([true, false])('changes only the switch when it was %s', async (enabled) => {
        let settings: Record<string, unknown> = {
            mcpEnabled: enabled,
            mcpDisabledConnections: ['prod-1'],
        };
        const applySetting = vi.fn((key: string, value: unknown) => {
            settings = {...settings, [key]: value};
        });
        vi.mocked(useSettings).mockImplementation(
            () => ({settings, updateSetting: applySetting}) as never,
        );
        const {rerender} = render(<McpSafetySection />);
        fireEvent.click(screen.getByRole('checkbox', {name: 'mcp.safety.accessEnabled'}));

        await waitFor(() =>
            expect(applySetting).toHaveBeenCalledWith('mcpEnabled', !enabled, {
                alreadySaved: true,
            }),
        );
        expect(applySetting).toHaveBeenCalledTimes(1);
        expect(mockInvoke).toHaveBeenCalledWith('save_config', {config: {mcpEnabled: !enabled}});

        rerender(<McpSafetySection />);
        const access = screen.getByRole('checkbox', {name: 'mcp.safety.accessEnabled'});
        expect((access as HTMLInputElement).checked).toBe(!enabled);
        expect(settings).toEqual({mcpEnabled: !enabled, mcpDisabledConnections: ['prod-1']});
    });

    it('shows that it is saving and ignores clicks until that is done', async () => {
        let finish = () => {};
        mockInvoke.mockImplementation((command: string) =>
            command === 'save_config'
                ? new Promise<void>((resolve) => (finish = resolve))
                : Promise.resolve([]),
        );
        const saves = () => mockInvoke.mock.calls.filter(([command]) => command === 'save_config');
        const access = renderSwitch({mcpEnabled: true});
        expect(screen.queryByRole('status')).not.toBeInTheDocument();
        fireEvent.click(access);
        expect(await screen.findByRole('status', {name: 'common.loading'})).toBeInTheDocument();
        fireEvent.click(access);
        expect(saves()).toHaveLength(1);

        finish();
        await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
        expect(updateSetting).toHaveBeenCalledTimes(1);
        fireEvent.click(access);
        expect(saves()).toHaveLength(2);
    });

    it('stays on and says why when turning it off cannot be saved', async () => {
        mockInvoke.mockImplementation((command: string) =>
            command === 'save_config' ? Promise.reject('disk full') : Promise.resolve([]),
        );
        const access = renderSwitch({mcpEnabled: true});
        fireEvent.click(access);

        await waitFor(() =>
            expect(mockShowAlert).toHaveBeenCalledWith('disk full', {kind: 'error'}),
        );
        expect(updateSetting).not.toHaveBeenCalled();
        expect(access).toBeChecked();
        await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
    });
});

describe('McpSafetySection connection access', () => {
    const updateSetting = vi.fn();

    beforeEach(() => {
        vi.clearAllMocks();
        mockInvoke.mockResolvedValue([
            {id: 'prod-1', name: 'Production'},
            {id: 'stage-1', name: 'Staging'},
        ]);
    });

    it('toggles default disabled mode and opts connections out by default', async () => {
        vi.mocked(useSettings).mockReturnValue({
            settings: {
                mcpDisabledDefault: false,
                mcpDisabledConnections: [],
            },
            updateSetting,
        } as never);

        render(<McpSafetySection />);

        const defaultToggle = screen.getByLabelText('mcp.safety.connectionAccessDefault');
        fireEvent.click(defaultToggle);
        expect(updateSetting).toHaveBeenCalledWith('mcpDisabledDefault', true);

        await waitFor(() => {
            expect(screen.getByText('mcp.safety.disabledConnectionsList')).toBeInTheDocument();
        });

        const checkboxes = screen.getAllByRole('checkbox', {name: 'Production'});
        fireEvent.click(checkboxes[0]);
        expect(updateSetting).toHaveBeenCalledWith('mcpDisabledConnections', ['prod-1']);
    });

    it('switches to opt-in mode without inheriting disabled connections', async () => {
        vi.mocked(useSettings).mockReturnValue({
            settings: {
                mcpDisabledDefault: true,
                mcpDisabledConnections: ['prod-1'],
                mcpAllowedConnections: ['stage-1'],
            },
            updateSetting,
        } as never);

        render(<McpSafetySection />);

        await waitFor(() => {
            expect(screen.getByText('mcp.safety.allowedConnectionsList')).toBeInTheDocument();
        });

        const prodCheckbox = screen.getAllByRole('checkbox', {name: 'Production'})[0];
        const stageCheckbox = screen.getAllByRole('checkbox', {name: 'Staging'})[0];
        expect(prodCheckbox).not.toBeChecked();
        expect(stageCheckbox).toBeChecked();

        fireEvent.click(prodCheckbox);
        expect(updateSetting).toHaveBeenCalledWith('mcpAllowedConnections', ['stage-1', 'prod-1']);
    });

    it('reports an error and allows retrying when loading connections fails', async () => {
        mockInvoke
            .mockRejectedValueOnce(new Error('connections offline'))
            .mockResolvedValueOnce([{id: 'prod-1', name: 'Production'}]);
        vi.mocked(useSettings).mockReturnValue({
            settings: {
                mcpDisabledDefault: false,
                mcpDisabledConnections: [],
            },
            updateSetting,
        } as never);

        render(<McpSafetySection />);

        await waitFor(() => {
            expect(mockShowAlert).toHaveBeenCalledWith('Error: connections offline', {
                kind: 'error',
            });
            expect(screen.getByRole('alert')).toHaveTextContent('Error: connections offline');
        });

        fireEvent.click(screen.getByRole('button', {name: 'sidebar.retry'}));

        await waitFor(() => {
            expect(screen.queryByRole('alert')).not.toBeInTheDocument();
            expect(screen.getAllByRole('checkbox', {name: 'Production'})[0]).toBeInTheDocument();
        });
    });
});

describe('McpSafetySection CLI access', () => {
    const updateSetting = vi.fn();
    const connections = [
        {id: 'prod-1', name: 'Production'},
        {id: 'stage-1', name: 'Staging'},
    ];

    beforeEach(() => {
        vi.clearAllMocks();
        mockInvoke.mockImplementation((command: string, args?: {allowed?: boolean}) => {
            if (command === 'get_connections') return Promise.resolve(connections);
            if (command === 'set_cli_connection_access') {
                return Promise.resolve(args?.allowed ? ['stage-1'] : []);
            }
            return Promise.resolve([]);
        });
    });

    it('is off by default and toggles the separate CLI allow-list', async () => {
        vi.mocked(useSettings).mockReturnValue({
            settings: {},
            updateSetting,
        } as never);

        render(<McpSafetySection />);
        await waitFor(() =>
            expect(
                screen.getByRole('checkbox', {name: 'mcp.safety.cliAccessTitle: Staging'}),
            ).toBeInTheDocument(),
        );

        expect(DEFAULT_SETTINGS.cliAllowedConnections).toEqual([]);
        const staging = screen.getByRole('checkbox', {
            name: 'mcp.safety.cliAccessTitle: Staging',
        });
        expect(staging).not.toBeChecked();
        fireEvent.click(staging);
        await waitFor(() =>
            expect(updateSetting).toHaveBeenCalledWith('cliAllowedConnections', ['stage-1'], {
                alreadySaved: true,
            }),
        );
        expect(mockInvoke).toHaveBeenCalledWith('set_cli_connection_access', {
            connectionId: 'stage-1',
            allowed: true,
        });
        expect(updateSetting.mock.calls).toEqual([
            ['cliAllowedConnections', ['stage-1'], {alreadySaved: true}],
        ]);
    });

    it('keeps the CLI allow-list independent from MCP connection access', async () => {
        vi.mocked(useSettings).mockReturnValue({
            settings: {mcpDisabledConnections: ['prod-1'], cliAllowedConnections: ['stage-1']},
            updateSetting,
        } as never);

        render(<McpSafetySection />);
        await waitFor(() =>
            expect(
                screen.getByRole('checkbox', {name: 'mcp.safety.cliAccessTitle: Staging'}),
            ).toBeInTheDocument(),
        );
        expect(screen.getAllByRole('checkbox', {name: 'Staging'})[0]).not.toBeChecked();
        expect(
            screen.getByRole('checkbox', {name: 'mcp.safety.cliAccessTitle: Staging'}),
        ).toBeChecked();
        fireEvent.click(screen.getByRole('checkbox', {name: 'mcp.safety.cliAccessTitle: Staging'}));
        await waitFor(() => expect(updateSetting).toHaveBeenCalledTimes(1));
        expect(updateSetting.mock.calls).toEqual([
            ['cliAllowedConnections', [], {alreadySaved: true}],
        ]);
    });

    it('toggles a connection off and preserves the other allow-listed ids', async () => {
        mockInvoke.mockImplementation((command: string) =>
            command === 'set_cli_connection_access'
                ? Promise.resolve(['prod-1'])
                : Promise.resolve(connections),
        );
        vi.mocked(useSettings).mockReturnValue({
            settings: {cliAllowedConnections: ['stage-1', 'prod-1']},
            updateSetting,
        } as never);

        render(<McpSafetySection />);
        const stage = await screen.findByRole('checkbox', {
            name: 'mcp.safety.cliAccessTitle: Staging',
        });
        expect(stage).toBeChecked();
        fireEvent.click(stage);
        await waitFor(() =>
            expect(updateSetting).toHaveBeenCalledWith('cliAllowedConnections', ['prod-1'], {
                alreadySaved: true,
            }),
        );
        expect(mockInvoke).toHaveBeenCalledWith('set_cli_connection_access', {
            connectionId: 'stage-1',
            allowed: false,
        });
    });

    it('leaves the checkbox unchanged and shows an error when saving fails', async () => {
        mockInvoke.mockImplementation((command: string) =>
            command === 'set_cli_connection_access'
                ? Promise.reject('disk full')
                : Promise.resolve(connections),
        );
        vi.mocked(useSettings).mockReturnValue({
            settings: {},
            updateSetting,
        } as never);

        render(<McpSafetySection />);
        const staging = await screen.findByRole('checkbox', {
            name: 'mcp.safety.cliAccessTitle: Staging',
        });
        expect(staging).not.toBeChecked();
        fireEvent.click(staging);

        await waitFor(() =>
            expect(mockShowAlert).toHaveBeenCalledWith('disk full', {kind: 'error'}),
        );
        expect(updateSetting).not.toHaveBeenCalled();
        expect(staging).not.toBeChecked();
        expect(mockInvoke).toHaveBeenCalledWith('set_cli_connection_access', {
            connectionId: 'stage-1',
            allowed: true,
        });
    });

    it('disables CLI checkboxes until saved settings loaded', async () => {
        vi.mocked(useSettings).mockReturnValue({
            settings: {cliAllowedConnections: ['stage-1']},
            updateSetting,
            settingsLoaded: false,
        } as never);

        render(<McpSafetySection />);
        const staging = await screen.findByRole('checkbox', {
            name: 'mcp.safety.cliAccessTitle: Staging',
        });
        expect(staging).toBeDisabled();
        fireEvent.click(staging);
        expect(updateSetting).not.toHaveBeenCalled();
        expect(mockInvoke).not.toHaveBeenCalledWith('set_cli_connection_access', expect.anything());
    });

    it('shows a loading status in the CLI section while saving', async () => {
        let finish!: (allowed: string[]) => void;
        mockInvoke.mockImplementation((command: string) =>
            command === 'set_cli_connection_access'
                ? new Promise<string[]>((resolve) => (finish = resolve))
                : Promise.resolve(connections),
        );
        vi.mocked(useSettings).mockReturnValue({
            settings: {},
            updateSetting,
        } as never);

        render(<McpSafetySection />);
        const staging = await screen.findByRole('checkbox', {
            name: 'mcp.safety.cliAccessTitle: Staging',
        });
        fireEvent.click(staging);
        expect(await screen.findByRole('status', {name: 'common.loading'})).toBeInTheDocument();
        finish(['stage-1']);
        await waitFor(() =>
            expect(updateSetting).toHaveBeenCalledWith('cliAllowedConnections', ['stage-1'], {
                alreadySaved: true,
            }),
        );
        await waitFor(() =>
            expect(screen.queryByRole('status', {name: 'common.loading'})).not.toBeInTheDocument(),
        );
    });
});

describe('McpSafetySection undo capture', () => {
    const updateSetting = vi.fn();

    beforeEach(() => {
        vi.clearAllMocks();
        mockInvoke.mockResolvedValue([]);
    });

    it('is on by default and can be turned off', () => {
        vi.mocked(useSettings).mockReturnValue({settings: {}, updateSetting} as never);
        render(<McpSafetySection />);

        const toggle = screen.getByRole('checkbox', {name: 'mcp.safety.undoCapture'});
        expect(toggle).toBeChecked();
        fireEvent.click(toggle);
        expect(updateSetting).toHaveBeenCalledWith('mcpUndoCapture', false);
    });
});
