import {act, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {createInstance} from 'i18next';
import {invoke} from '@tauri-apps/api/core';
import {listen} from '@tauri-apps/api/event';
import {PluginsTab} from '@/components/settings/PluginsTab';
import en from '@/i18n/locales/en.json';
import type {PluginInstallProgress, RegistryPluginWithStatus} from '@/types/plugins';

vi.mock('@/hooks/useTabularisClient', () => import('../../support/tauriBackedHooks'));
vi.mock('@/hooks/usePlatformCapabilities', () => import('../../support/tauriBackedHooks'));
const i18n = createInstance();
await i18n.init({lng: 'en', resources: {en: {translation: en}}});
vi.mock('react-i18next', () => ({useTranslation: () => ({t: i18n.t.bind(i18n)})}));
vi.mock('lucide-react', async () => await vi.importActual('lucide-react'));
vi.mock('@tauri-apps/api/event', () => ({listen: vi.fn()}));
vi.mock('@/platform/dialogs', () => ({
    choosePlatformServerPath: vi.fn().mockResolvedValue('/opt/node/bin/node'),
}));
const mocks = vi.hoisted(() => ({updateSetting: vi.fn().mockResolvedValue(undefined)}));
const neon: RegistryPluginWithStatus = {
    id: 'neon',
    name: 'Neon',
    description: 'Neon driver',
    author: 'Tabularis',
    homepage: '',
    installed_version: null,
    latest_version: '1.0.0',
    update_available: false,
    platform_supported: true,
    releases: [{version: '1.0.0', platform_supported: true, min_tabularis_version: null}],
};
vi.mock('@/hooks/useAiProviders', () => ({
    useAiProviders: () => ({providers: [], refresh: vi.fn()}),
}));
vi.mock('@/hooks/usePluginRegistry', () => ({
    usePluginRegistry: () => ({plugins: [neon], loading: false, error: null, refresh: vi.fn()}),
}));
vi.mock('@/hooks/useConnectionCatalogue', () => ({
    useConnectionCatalogue: () => ({refresh: vi.fn()}),
}));
vi.mock('@/hooks/useDrivers', () => ({
    useDrivers: () => ({allDrivers: [], installedPlugins: [], refresh: vi.fn()}),
}));
vi.mock('@/hooks/useSettings', () => ({
    useSettings: () => ({
        settings: {
            activeExternalDrivers: ['neon', 'redis'],
            plugins: {neon: {callTimeoutSeconds: 5}},
        },
        updateSetting: mocks.updateSetting,
    }),
}));
vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => ({
        openConnectionIds: [],
        connectionDataMap: {},
        disconnect: vi.fn(),
        connections: [],
    }),
}));
vi.mock('@/components/ui/SlotAnchor', () => ({SlotAnchor: () => null}));
vi.mock('@/hooks/useTheme', () => ({
    useTheme: () => ({refreshCatalog: vi.fn(), catalog: {themes: [], issues: []}}),
}));

const NODE_ERROR = 'NODE_RUNTIME_UNAVAILABLE: Could not download Node.js: offline.';

function renderTab() {
    render(
        <MemoryRouter initialEntries={['/settings?tab=plugins&filter=all']}>
            <PluginsTab />
        </MemoryRouter>,
    );
}
function announce(over: Partial<PluginInstallProgress>) {
    const [, handler] = vi
        .mocked(listen)
        .mock.calls.find(([event]) => event === 'plugin-install-progress')!;
    const payload: PluginInstallProgress = {
        pluginId: 'neon',
        phase: 'downloading',
        version: '24.1.0',
        downloadedBytes: 1,
        totalBytes: 4,
        ...over,
    };
    act(() => handler({event: 'plugin-install-progress', id: 1, payload}));
}
function calls(command: string) {
    return vi.mocked(invoke).mock.calls.filter(([name]) => name === command);
}

describe('PluginsTab and the Node.js of plugins', () => {
    let startupErrors: Array<{plugin_id: string; error: string}>;
    let installError: Error | null;
    let enableError: Error | null;

    beforeEach(() => {
        vi.clearAllMocks();
        startupErrors = [];
        installError = null;
        enableError = null;
        vi.mocked(listen).mockResolvedValue(() => {});
        vi.mocked(invoke).mockImplementation(async (command) => {
            if (command === 'get_plugin_startup_errors') return startupErrors.splice(0);
            if (command === 'install_plugin' && installError) throw installError;
            if (command === 'enable_plugin' && enableError) throw enableError;
        });
    });

    it('keeps a plugin without Node.js enabled and starts it again on request', async () => {
        startupErrors = [
            {plugin_id: 'neon', error: NODE_ERROR},
            {plugin_id: 'redis', error: 'Broken pipe'},
            {plugin_id: 'supabase', error: NODE_ERROR},
        ];
        renderTab();
        const dialog = await screen.findByRole('dialog');
        expect(mocks.updateSetting).toHaveBeenCalledExactlyOnceWith('activeExternalDrivers', [
            'neon',
        ]);

        fireEvent.click(within(dialog).getByRole('button', {name: 'Try again'}));
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith('enable_plugin', {pluginId: 'neon'}),
        );
        // The others that were waiting for it start too.
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith('enable_plugin', {pluginId: 'supabase'}),
        );
        expect(calls('enable_plugin')).toHaveLength(2);
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('stops at the first plugin that still cannot start', async () => {
        startupErrors = ['neon', 'supabase'].map((plugin_id) => ({plugin_id, error: NODE_ERROR}));
        enableError = new Error(NODE_ERROR);
        renderTab();
        const retry = async () =>
            fireEvent.click(await screen.findByRole('button', {name: 'Try again'}));
        await retry();
        await waitFor(() => expect(calls('enable_plugin')).toHaveLength(1));
        enableError = null;
        await retry();
        await waitFor(() => expect(calls('enable_plugin')).toHaveLength(3));
        expect(calls('enable_plugin').map(([, request]) => request)).toEqual([
            {pluginId: 'neon'},
            {pluginId: 'neon'},
            {pluginId: 'supabase'},
        ]);
    });

    it('shows the download on the card of the plugin', async () => {
        renderTab();
        await act(async () => {});
        expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
        announce({});
        expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '25');
        announce({phase: 'ready'});
        expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    });

    it('reports a background start that failed', async () => {
        renderTab();
        await act(async () => {});
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        startupErrors = [{plugin_id: 'neon', error: NODE_ERROR}];
        announce({phase: 'failed'});
        expect(await screen.findByRole('dialog')).toHaveTextContent('offline');
    });

    it('retries a failed install on the executable the user chose', async () => {
        installError = new Error(NODE_ERROR);
        renderTab();
        fireEvent.click(screen.getByRole('button', {name: 'Install v1.0.0'}));
        const dialog = await screen.findByRole('dialog');
        // The install reports the failure: nothing else is looked up.
        announce({phase: 'failed'});

        installError = null;
        fireEvent.click(within(dialog).getByRole('button', {name: 'Choose Node.js…'}));
        await waitFor(() => expect(calls('install_plugin')).toHaveLength(2));
        expect(mocks.updateSetting).toHaveBeenCalledWith('plugins', {
            neon: {callTimeoutSeconds: 5, interpreter: '/opt/node/bin/node'},
        });
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    });

    it('retries a failed install as it was', async () => {
        installError = new Error(NODE_ERROR);
        renderTab();
        fireEvent.click(screen.getByRole('button', {name: 'Install v1.0.0'}));
        const dialog = await screen.findByRole('dialog');
        installError = null;
        fireEvent.click(within(dialog).getByRole('button', {name: 'Try again'}));
        await waitFor(() => expect(calls('install_plugin')).toHaveLength(2));
        expect(calls('install_plugin')[1]).toEqual(calls('install_plugin')[0]);
    });
});
