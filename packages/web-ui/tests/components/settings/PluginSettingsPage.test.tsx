import {act, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {invoke} from '@tauri-apps/api/core';
import {PLUGIN_INSTALL_DEADLINE_MS} from '@/api/pluginLifecycle';
import {PluginSettingsPage} from '@/components/settings/PluginSettingsPage';
import {useDrivers} from '@/hooks/useDrivers';
import {useSettings} from '@/hooks/useSettings';
import {useDatabase} from '@/hooks/useDatabase';
import {useConnectionCatalogue} from '@/hooks/useConnectionCatalogue';
import type {PluginManifest, PluginNodeRuntime} from '@/types/plugins';

vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string, options?: Record<string, unknown>) => {
            if (!options) return key;
            return Object.entries(options).reduce(
                (result, [name, value]) => result.replace(`{{${name}}}`, String(value)),
                key,
            );
        },
    }),
}));
vi.mock('@/hooks/useDrivers', () => ({useDrivers: vi.fn()}));
vi.mock('@/hooks/useSettings', () => ({useSettings: vi.fn()}));
vi.mock('@/hooks/useDatabase', () => ({useDatabase: vi.fn()}));
vi.mock('@/hooks/useConnectionCatalogue', () => ({
    useConnectionCatalogue: vi.fn(),
}));
vi.mock('@/components/ui/SlotAnchor', () => ({
    SlotAnchor: () => null,
}));

const manifest: PluginManifest = {
    id: 'test-plugin',
    name: 'Test plugin',
    version: '1.0.0',
    description: 'A test driver',
    default_port: 1234,
    capabilities: {
        schemas: false,
        views: false,
        routines: false,
        file_based: false,
        folder_based: false,
        identifier_quote: '"',
        alter_primary_key: false,
    },
};

describe('PluginSettingsPage restart during save', () => {
    const refresh = vi.fn();
    const updateSetting = vi.fn().mockResolvedValue(undefined);
    const updateSettings = vi.fn().mockResolvedValue(undefined);

    beforeEach(() => {
        vi.clearAllMocks();
        updateSetting.mockResolvedValue(undefined);
        updateSettings.mockResolvedValue(undefined);
        vi.mocked(useDrivers).mockReturnValue({
            allDrivers: [manifest],
            installedPlugins: [manifest],
            refresh,
        } as ReturnType<typeof useDrivers>);
        vi.mocked(useSettings).mockReturnValue({
            settings: {plugins: {}, pluginCallTimeoutSeconds: 120},
            updateSetting,
            updateSettings,
            isLoading: false,
            isLanguageReady: true,
            isLanguageSettled: true,
        } as ReturnType<typeof useSettings>);
        vi.mocked(useDatabase).mockReturnValue({
            openConnectionIds: [],
            connectionDataMap: {},
            disconnect: vi.fn(),
        } as unknown as ReturnType<typeof useDatabase>);
        vi.mocked(useConnectionCatalogue).mockReturnValue({
            registry: [],
        } as ReturnType<typeof useConnectionCatalogue>);
    });

    it('keeps Save busy while disable drains, then enables the driver once', async () => {
        let finishDisable!: () => void;
        const pendingDisable = new Promise<void>((resolve) => {
            finishDisable = resolve;
        });
        vi.mocked(invoke).mockImplementation(async (command) => {
            if (command === 'disable_plugin') return pendingDisable;
            if (command === 'enable_plugin') return;
            throw new Error(`Unexpected command: ${command}`);
        });

        render(<PluginSettingsPage pluginId="test-plugin" />);
        const save = screen.getByRole('button', {name: 'common.save'});
        fireEvent.click(save);
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith('disable_plugin', {pluginId: 'test-plugin'}),
        );
        expect(save).toBeDisabled();
        expect(save).toHaveAttribute('aria-busy', 'true');
        expect(invoke).not.toHaveBeenCalledWith('enable_plugin', expect.anything());

        fireEvent.click(save);
        expect(
            vi.mocked(invoke).mock.calls.filter(([command]) => command === 'disable_plugin'),
        ).toHaveLength(1);

        await act(async () => finishDisable());
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith(
                'enable_plugin',
                {pluginId: 'test-plugin'},
                // It may have to download its Node.js first.
                {deadlineMs: PLUGIN_INSTALL_DEADLINE_MS},
            ),
        );
        await waitFor(() => expect(save).toHaveAttribute('aria-busy', 'false'));
        expect(save).toBeEnabled();
        expect(refresh).toHaveBeenCalledTimes(1);
        expect(screen.getByText('settings.plugins.pluginSettings.saved')).toBeInTheDocument();
    });

    it('saves a per-plugin shutdown grace and clears it to inherit the global value', async () => {
        vi.mocked(invoke).mockResolvedValue(undefined);
        render(<PluginSettingsPage pluginId="test-plugin" />);

        const grace = screen.getByRole('spinbutton', {
            name: 'settings.plugins.pluginSettings.shutdownGrace',
        });
        expect(grace).toHaveValue(null);
        expect(grace).toHaveAttribute(
            'placeholder',
            'settings.plugins.pluginSettings.shutdownGracePlaceholder',
        );

        fireEvent.change(grace, {target: {value: '15'}});
        const save = screen.getByRole('button', {name: 'common.save'});
        fireEvent.click(save);
        await waitFor(() =>
            expect(updateSetting).toHaveBeenCalledWith('plugins', {
                'test-plugin': expect.objectContaining({shutdownGraceSeconds: 15}),
            }),
        );
        await waitFor(() => expect(save).toHaveAttribute('aria-busy', 'false'));

        fireEvent.click(
            screen.getByRole('button', {
                name: 'settings.plugins.pluginSettings.shutdownGraceInherit',
            }),
        );
        fireEvent.click(save);
        await waitFor(() => {
            const saved = updateSetting.mock.calls.at(-1)?.[1] as {
                'test-plugin': {shutdownGraceSeconds?: number};
            };
            expect(saved['test-plugin'].shutdownGraceSeconds).toBeUndefined();
        });
    });

    describe('of a plugin that runs on Node.js', () => {
        const text = 'settings.plugins.nodeRuntime';
        const nodeRuntime: PluginNodeRuntime = {
            minVersion: '22.0.0',
            system: {version: '22.3.0', path: '/usr/bin/node'},
            managed: null,
            downloadVersion: '24.1.0',
        };
        const savedConfig = () => {
            const saved = updateSetting.mock.calls.at(-1)?.[1] as Record<string, object>;
            return saved['test-plugin'];
        };
        let startError: Error | null;

        beforeEach(() => {
            startError = null;
            vi.mocked(invoke).mockImplementation(async (command) => {
                if (command === 'get_plugin_node_runtime') return nodeRuntime;
                if (command === 'enable_plugin' && startError) throw startError;
            });
        });

        it('offers the choice of the Node.js instead of an interpreter', async () => {
            render(<PluginSettingsPage pluginId="test-plugin" />);
            expect(await screen.findByText(`${text}.outcomes.system`)).toBeInTheDocument();
            expect(
                screen.queryByText('settings.plugins.pluginSettings.interpreter'),
            ).not.toBeInTheDocument();

            const managed = screen.getByRole('button', {name: `${text}.choices.managed`});
            fireEvent.click(managed);
            expect(managed).toHaveAttribute('aria-pressed', 'true');
            expect(screen.getByText(`${text}.outcomes.download`)).toBeInTheDocument();
            fireEvent.click(screen.getByRole('button', {name: 'common.save'}));
            await waitFor(() => expect(savedConfig()).toMatchObject({managedNode: true}));
        });

        it('saves the path of an executable', async () => {
            render(<PluginSettingsPage pluginId="test-plugin" />);
            fireEvent.click(await screen.findByRole('button', {name: `${text}.choices.custom`}));
            fireEvent.change(screen.getByRole('textbox', {name: `${text}.choices.custom`}), {
                target: {value: '/opt/node'},
            });
            fireEvent.click(screen.getByRole('button', {name: 'common.save'}));
            await waitFor(() => expect(savedConfig()).toMatchObject({interpreter: '/opt/node'}));
        });

        it('says why the plugin did not start and tries again on the next save', async () => {
            // Enabled, but not running: it is not among the registered drivers.
            vi.mocked(useDrivers).mockReturnValue({
                allDrivers: [],
                installedPlugins: [manifest],
                refresh,
            } as unknown as ReturnType<typeof useDrivers>);
            vi.mocked(invoke).mockImplementation(async (command) => {
                if (command === 'get_plugin_manifest') return manifest;
                if (command === 'get_plugin_node_runtime') return nodeRuntime;
                if (command === 'enable_plugin' && startError) throw startError;
            });
            startError = new Error('NODE_RUNTIME_UNAVAILABLE: Offline.');
            render(<PluginSettingsPage pluginId="test-plugin" />);
            await screen.findByText(`${text}.outcomes.system`);
            const save = screen.getByRole('button', {name: 'common.save'});
            fireEvent.click(save);
            expect(await screen.findByRole('alert')).toHaveTextContent(`${text}.notStarted`);
            await waitFor(() => expect(save).toBeEnabled());

            startError = null;
            fireEvent.click(save);
            await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
            await waitFor(() => expect(save).toBeEnabled());
            expect(
                vi.mocked(invoke).mock.calls.filter(([command]) => command === 'enable_plugin'),
            ).toHaveLength(2);
        });
    });
});

vi.mock('@/hooks/useTabularisClient', () => {
    const client = {
        call: (...args: unknown[]) => invoke(...args),
        subscribe: vi.fn().mockResolvedValue(() => {}),
    };
    return {useTabularisClient: () => client};
});

vi.mock('@/hooks/usePlatformCapabilities', () => {
    const platform = {negotiation: {environment: 'tauri'}};
    return {usePlatformCapabilities: () => platform};
});
