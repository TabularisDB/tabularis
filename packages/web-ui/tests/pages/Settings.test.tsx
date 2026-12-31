import {StrictMode} from 'react';
import {act, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {MemoryRouter, Route, Routes, useSearchParams} from 'react-router-dom';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createInstance} from 'i18next';
import en from '@/i18n/locales/en.json';
import itLocale from '@/i18n/locales/it.json';
import {Settings} from '@/pages/Settings';
import {saveSqlSnippets, SQL_SNIPPETS_STORAGE_KEY} from '@/utils/sqlSnippets';
import {PluginUpdateToast} from '@/components/plugins/PluginUpdateToast';
import {ToastProvider} from '@/contexts/ToastProvider';
import {useAvailableUpdates} from '@/hooks/useAvailableUpdates';
import {NavItem} from '@/components/layout/sidebar/NavItem';
import {UpdateBadge} from '@/components/ui/UpdateBadge';
import {usePluginRegistry} from '@/hooks/usePluginRegistry';
import {useUpdate} from '@/hooks/useUpdate';
import type {RegistryPluginWithStatus} from '@/types/plugins';
import {ConnectionCapabilitiesContext} from '@/contexts/ConnectionCapabilitiesContext';
import {KeybindingsContext} from '@/contexts/KeybindingsContext';
import {STANDALONE_CONNECTION_CAPABILITIES} from '@/api/session';

const i18n = createInstance();
await i18n.init({
    lng: 'it',
    fallbackLng: 'en',
    resources: {en: {translation: en}, it: {translation: itLocale}},
});
vi.mock('react-i18next', () => ({
    useTranslation: () => ({t: i18n.t}),
    Trans: () => null,
}));
vi.mock('lucide-react', async () => await vi.importActual('lucide-react'));
vi.mock('@/hooks/usePluginRegistry', () => ({
    usePluginRegistry: vi.fn(),
}));
vi.mock('@/hooks/useUpdate', () => ({useUpdate: vi.fn()}));
vi.mock('@/hooks/useCanManageCredentialProfiles', () => ({
    useCanManageCredentialProfiles: () => true,
}));
vi.mock('@/hooks/useSettings', () => ({
    useSettings: () => ({
        settings: {aiEnabled: true, aiProvider: 'openrouter'},
        isLoading: false,
        updateSetting: vi.fn(),
    }),
}));
const driversMock = vi.hoisted(() => {
    const defaultDrivers = [
        {
            id: 'mysql',
            name: 'MySQL',
            is_builtin: true,
            settings: [{key: 'pool'}],
        },
    ];
    return {
        defaultDrivers,
        allDrivers: defaultDrivers as Array<Record<string, unknown>>,
        installedPlugins: [] as Array<Record<string, unknown>>,
    };
});
vi.mock('@/hooks/useDrivers', () => ({
    useDrivers: () => ({
        allDrivers: driversMock.allDrivers,
        installedPlugins: driversMock.installedPlugins,
        refresh: vi.fn(),
    }),
}));
vi.mock('@/components/modals/ConfigJsonModal', () => ({
    ConfigJsonModal: () => null,
}));
vi.mock('@/components/settings/PluginsTab', () => ({
    PluginsTab: () => {
        const [params] = useSearchParams();
        return <div data-testid="plugins-content">{params.get('filter') ?? 'all'}</div>;
    },
}));
vi.mock('@/components/settings/GeneralTab', () => ({
    GeneralTab: () => <div>GeneralTab</div>,
}));
vi.mock('@/components/settings/PrivacyTab', () => ({
    PrivacyTab: () => <div>PrivacyTab</div>,
}));
vi.mock('@/components/settings/AppearanceTab', () => ({
    AppearanceTab: () => (
        <div>
            <button type="button" data-setting="settings.autocomplete_keywordCase">
                Autocomplete
            </button>
            <button type="button" data-setting="settings.formatter_keywordCase">
                Formatter
            </button>
        </div>
    ),
}));
vi.mock('@/components/settings/LocalizationTab', () => ({
    LocalizationTab: () => <div>LocalizationTab</div>,
}));
vi.mock('@/components/settings/LogsTab', () => ({
    LogsTab: () => <div>LogsTab</div>,
}));
vi.mock('@/hooks/useAlert', () => ({useAlert: () => ({showAlert: vi.fn()})}));
vi.mock('@/components/settings/SshTab', () => ({
    SshTab: () => <div>SshTab</div>,
}));
vi.mock('@/components/settings/CredentialProfilesTab', () => ({
    CredentialProfilesTab: () => <div>CredentialProfilesTab</div>,
}));
vi.mock('@/components/settings/StorageTab', () => ({
    StorageTab: () => <div>StorageTab</div>,
}));
vi.mock('@/components/settings/NetworkTab', () => ({
    NetworkTab: () => <div>NetworkTab</div>,
}));
vi.mock('@/components/settings/AiActivityPanel', () => ({
    AiActivityPanel: () => <div>AiActivityPanel</div>,
}));
vi.mock('@/components/settings/InfoTab', () => ({
    InfoTab: () => (
        <div>
            InfoTab
            <button type="button" data-setting={i18n.t('settings.checkNow')}>
                {i18n.t('settings.checkNow')}
            </button>
        </div>
    ),
}));
vi.mock('@/hooks/useTabularisClient', () => {
    const client = {
        subscribe: vi.fn().mockResolvedValue(() => {}),
        call: vi.fn(async (command: string) => {
            if (command === 'get_plugin_manifest') return {id: 'external', name: 'External'};
            if (command === 'get_ai_providers')
                return {
                    providers: [
                        {
                            id: 'openrouter',
                            name: 'OpenRouter',
                            builtin: true,
                            settings: [],
                            ai_assistant: {
                                api_version: 1,
                                authentication: 'none',
                                default_models: [],
                            },
                        },
                    ],
                    pendingMigration: [],
                };
            if (command === 'get_connections' || command === 'get_registered_drivers') return [];
            if (command === 'get_ai_models') return {};
            if (command.endsWith('_prompt')) return '';
            return null;
        }),
    };
    return {useTabularisClient: () => client};
});
vi.mock('@/hooks/usePlatformCapabilities', () => ({
    usePlatformCapabilities: () => ({negotiation: {environment: 'browser'}}),
}));
vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => ({openConnectionIds: [], connectionDataMap: {}}),
}));
vi.mock('@/hooks/useConnectionCatalogue', () => ({
    useConnectionCatalogue: () => ({registry: []}),
}));
vi.mock('@/components/ui/SlotAnchor', () => ({SlotAnchor: () => null}));

const plugin: RegistryPluginWithStatus = {
    id: 'postgresql',
    name: 'PostgreSQL',
    description: '',
    author: '',
    homepage: '',
    installed_version: '1.0.0',
    latest_version: '2.0.0',
    update_available: true,
    platform_supported: true,
    releases: [],
};

function SettingsLink() {
    const updates = useAvailableUpdates();
    return (
        <NavItem
            to="/settings"
            icon={() => null}
            label="Impostazioni"
            tooltip={updates.summary}
            badge={<UpdateBadge count={updates.totalCount} tooltip={updates.summary} />}
        />
    );
}

function renderApp(path = '/settings', capabilities = STANDALONE_CONNECTION_CAPABILITIES) {
    return render(
        <StrictMode>
            <ConnectionCapabilitiesContext.Provider value={capabilities}>
                <ToastProvider>
                    <MemoryRouter initialEntries={[path]}>
                        <PluginUpdateToast />
                        <SettingsLink />
                        <Routes>
                            <Route path="/connections" element={<div>Connections</div>} />
                            <Route path="/settings" element={<Settings />} />
                        </Routes>
                    </MemoryRouter>
                </ToastProvider>
            </ConnectionCapabilitiesContext.Provider>
        </StrictMode>,
    );
}

describe('update navigation', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(usePluginRegistry).mockReturnValue({
            plugins: [],
            updates: [],
            loading: false,
            error: null,
            refresh: vi.fn(),
        });
        vi.mocked(useUpdate).mockReturnValue({
            updateInfo: null,
            availableUpdate: null,
            isChecking: false,
            isDownloading: false,
            downloadProgress: 0,
            checkForUpdates: vi.fn(),
            downloadAndInstall: vi.fn(),
            dismissUpdate: vi.fn(),
            error: null,
            isUpToDate: true,
            installationSource: null,
        });
    });

    it('hides update badges even when built-in driver settings exist', () => {
        renderApp();
        expect(screen.getByRole('button', {name: 'MySQL'})).toBeInTheDocument();
        expect(screen.queryByRole('status')).not.toBeInTheDocument();
        expect(
            screen.getByRole('link', {name: 'Impostazioni'}).querySelector('[title]'),
        ).toBeNull();
        expect(screen.getByRole('button', {name: 'Plugin'}).querySelector('[title]')).toBeNull();
    });

    it('filters categories, opens an unopened setting and focuses its control', () => {
        renderApp();
        const search = screen.getByRole('searchbox', {name: 'Cerca impostazioni'});
        const sidebar = within(screen.getByRole('navigation'));
        fireEvent.change(search, {target: {value: 'aggiornamenti ora'}});
        expect(sidebar.getByRole('button', {name: 'Info'})).toBeInTheDocument();
        expect(sidebar.queryByRole('button', {name: 'Generali'})).not.toBeInTheDocument();
        expect(screen.queryByText('InfoTab')).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', {name: 'Controlla Aggiornamenti Ora'}));
        expect(screen.getByText('InfoTab')).toBeVisible();
        expect(screen.getByRole('button', {name: 'Controlla Aggiornamenti Ora'})).toHaveFocus();
        expect(search).toHaveValue('');
        expect(sidebar.getByRole('button', {name: 'Generali'})).toBeInTheDocument();
    });

    it('focuses the selected control when two results share the same translated name', () => {
        renderApp();
        const search = screen.getByRole('searchbox');
        for (const [description, control] of [
            [/Maiuscole parole chiave.*autocompletamento/i, 'Autocomplete'],
            [/Maiuscole parole chiave.*formattazione/i, 'Formatter'],
        ] as const) {
            fireEvent.change(search, {target: {value: 'maiuscole parole chiave'}});
            fireEvent.click(screen.getByRole('button', {name: description}));
            expect(screen.getByRole('button', {name: control})).toHaveFocus();
        }
    });

    it('reveals a shortcut hidden by local filters, even on a repeated visit', () => {
        const match = {key: 'Enter', ctrlKey: true};
        render(
            <MemoryRouter initialEntries={['/settings?tab=shortcuts']}>
                <KeybindingsContext.Provider
                    value={{
                        shortcuts: [
                            {
                                id: 'run_query',
                                category: 'editor',
                                i18nKey: 'settings.shortcuts.runQuery',
                                match,
                                winMatch: match,
                                macMatch: match,
                                defaultMac: '⌘+Enter',
                                defaultWin: 'Ctrl+Enter',
                                overridable: true,
                            },
                        ],
                        isMac: false,
                        overrides: {},
                        matchesShortcut: vi.fn(),
                        saveOverride: vi.fn(),
                        resetOverride: vi.fn(),
                    }}
                >
                    <Settings />
                </KeybindingsContext.Provider>
            </MemoryRouter>,
        );
        const search = screen.getByRole('searchbox', {name: 'Cerca impostazioni'});
        const localFilter = () =>
            screen.getByRole('searchbox', {name: 'Cerca azioni o scorciatoie'});
        fireEvent.change(localFilter(), {target: {value: 'absent'}});
        fireEvent.change(search, {target: {value: 'Esegui query'}});
        fireEvent.keyDown(search, {key: 'Escape'});
        expect(localFilter()).toHaveValue('absent');
        for (const filter of ['text', 'customized']) {
            if (filter === 'customized') {
                fireEvent.click(screen.getByRole('checkbox', {name: 'Solo personalizzate'}));
            }
            expect(screen.queryByText('Esegui query')).not.toBeInTheDocument();
            fireEvent.change(search, {target: {value: 'Esegui query'}});
            fireEvent.click(screen.getByRole('button', {name: 'Esegui query'}));
            expect(screen.getByText('Esegui query')).toBeVisible();
            expect(screen.getByRole('button', {name: i18n.t('common.edit')})).toHaveFocus();
        }
    });

    it('focuses each real backup directory with the same translated label', async () => {
        renderApp();
        const search = screen.getByRole('searchbox');
        const label = i18n.t('settings.backup.directory');
        expect(label).toBe(i18n.t('settings.backup.dbBackupDirectory'));
        for (const [index, key] of ['directory', 'dbBackupDirectory'].entries()) {
            fireEvent.change(search, {target: {value: label}});
            const description = i18n.t(`settings.backup.${key}Desc`);
            fireEvent.click(screen.getByRole('button', {name: new RegExp(description)}));
            const inputs = await screen.findAllByRole('textbox', {name: label});
            expect(inputs[index]).toHaveFocus();
            expect(inputs[index].closest('[data-setting-match]')).toBeInTheDocument();
        }
    });

    it('reveals the default model after the provider loads from another tab', async () => {
        renderApp();
        const search = screen.getByRole('searchbox');
        fireEvent.change(search, {target: {value: 'generazione e la spiegazione'}});
        fireEvent.keyDown(search, {key: 'Enter'});
        const name = i18n.t('settings.ai.defaultModel');
        expect(screen.queryByRole('button', {name})).not.toBeInTheDocument();
        const control = await screen.findByRole('button', {name});
        expect(control).toHaveFocus();
        expect(control.closest('[data-setting-match]')).toBeInTheDocument();
    });

    it('omits snippet filters while the library is empty', () => {
        saveSqlSnippets([]);
        try {
            renderApp();
            const search = screen.getByRole('searchbox');
            for (const key of ['search', 'filterScope']) {
                fireEvent.change(search, {target: {value: i18n.t(`settings.snippets.${key}`)}});
                expect(screen.getByRole('status')).toHaveTextContent(i18n.t('common.noResults'));
            }
            fireEvent.change(search, {target: {value: 'Nuovo snippet'}});
            expect(screen.getByRole('button', {name: 'Nuovo snippet'})).toBeInTheDocument();
        } finally {
            localStorage.removeItem(SQL_SNIPPETS_STORAGE_KEY);
        }
    });

    it('focuses the interpreter after an uncached plugin manifest loads', async () => {
        driversMock.installedPlugins = [{id: 'external', name: 'External'}];
        try {
            renderApp();
            const search = screen.getByRole('searchbox');
            fireEvent.change(search, {target: {value: 'Interprete'}});
            fireEvent.keyDown(search, {key: 'Enter'});
            expect(screen.getByText(i18n.t('common.loading'))).toBeVisible();
            const input = await screen.findByPlaceholderText(
                i18n.t('settings.plugins.pluginSettings.interpreterPlaceholder'),
            );
            expect(input).toHaveFocus();
            expect(input.closest('[data-setting-match]')).toBeInTheDocument();
        } finally {
            driversMock.installedPlugins = [];
        }
    });

    it('clears search from a category or a result and restores keyboard focus', () => {
        renderApp();
        const search = screen.getByRole('searchbox');
        for (const name of ['Info', 'Controlla Aggiornamenti Ora']) {
            fireEvent.change(search, {target: {value: 'aggiornamenti ora'}});
            const button =
                name === 'Info'
                    ? within(screen.getByRole('navigation')).getByRole('button', {name})
                    : screen.getByRole('button', {name});
            button.focus();
            fireEvent.keyDown(button, {key: 'Escape', isComposing: true});
            expect(search).toHaveValue('aggiornamenti ora');
            fireEvent.keyDown(button, {key: 'Escape'});
            expect(search).toHaveValue('');
            expect(search).toHaveFocus();
            expect(screen.getByText('GeneralTab')).toBeVisible();
        }
    });

    it('restores the previous tab on Escape and supports Enter on a result', () => {
        renderApp('/settings?tab=info');
        const search = screen.getByRole('searchbox');
        fireEvent.change(search, {target: {value: 'zzzzzzz'}});
        expect(screen.getByRole('status')).toHaveTextContent(i18n.t('common.noResults'));
        fireEvent.keyDown(search, {key: 'Escape'});
        expect(screen.getByText('InfoTab')).toBeVisible();
        fireEvent.change(search, {target: {value: 'righe caricate'}});
        fireEvent.keyDown(search, {key: 'Enter'});
        expect(screen.getByText('GeneralTab')).toBeVisible();
    });

    it('aggregates the rail counter and splits core/plugin counts in the settings navigation', () => {
        vi.mocked(useUpdate).mockReturnValue({
            ...useUpdate(),
            availableUpdate: {
                hasUpdate: true,
                currentVersion: '0.24.0',
                latestVersion: '0.25.0',
                releaseNotes: '',
                releaseUrl: '',
                publishedAt: '',
                downloadUrls: [],
            },
        });
        vi.mocked(usePluginRegistry).mockReturnValue({
            ...usePluginRegistry(),
            updates: [plugin, {...plugin, id: 'redis', name: 'Redis'}],
        });
        renderApp();
        const link = screen.getByRole('link', {name: /^Impostazioni:/});
        expect(link).not.toHaveAttribute('title');
        expect(link.querySelector('[title]')).toBeNull();
        const railBadge = within(link).getByLabelText(
            '1 aggiornamento core disponibile, 2 aggiornamenti plugins disponibili',
        );
        expect(railBadge).toHaveTextContent('3');
        expect(railBadge.style.backgroundColor).toContain('--accent-primary');
        const pluginsButton = screen.getByRole('button', {name: /^Plugin/});
        const pluginBadge = within(pluginsButton).getByLabelText(
            '2 aggiornamenti plugins disponibili',
        );
        fireEvent.mouseEnter(pluginBadge);
        expect(screen.getByRole('tooltip')).toHaveTextContent('PostgreSQL 1.0.0 → 2.0.0');
        expect(screen.getByRole('tooltip')).toHaveTextContent('Redis 1.0.0 → 2.0.0');
        expect(within(screen.getByRole('tooltip')).getAllByRole('listitem')).toHaveLength(2);
        fireEvent.mouseLeave(pluginBadge);
        const infoButton = screen.getByRole('button', {name: /^Info/});
        const coreBadge = within(infoButton).getByText('1');
        fireEvent.focus(infoButton);
        expect(screen.getByRole('tooltip')).toHaveTextContent('Tabularis 0.25.0 è disponibile');
        // Same pill everywhere: the rail, Info and Plugins counters share tone and shape.
        for (const badge of [railBadge, coreBadge, pluginBadge]) {
            expect(badge).toHaveClass('rounded-full');
            expect(badge.style.backgroundColor).toBe(railBadge.style.backgroundColor);
        }
        expect(screen.getAllByRole('status')).toHaveLength(1);
    });

    it('bounds a long plugin list and closes the tooltip with Escape', () => {
        vi.mocked(usePluginRegistry).mockReturnValue({
            ...usePluginRegistry(),
            updates: Array.from({length: 12}, (_, index) => ({
                ...plugin,
                id: `plugin-${index}`,
                name: `Plugin ${index}`,
            })),
        });
        renderApp();
        const button = screen.getByRole('button', {name: /^Plugin/});
        fireEvent.focus(button);
        const tooltip = screen.getByRole('tooltip');
        expect(button).toHaveAttribute('aria-describedby', tooltip.id);
        expect(within(tooltip).getAllByRole('listitem')).toHaveLength(6);
        expect(tooltip).toHaveTextContent('Plugin 4 1.0.0 → 2.0.0');
        expect(tooltip).not.toHaveTextContent('Plugin 5');
        expect(tooltip).toHaveTextContent('Altri 7');
        expect(tooltip.parentElement).toBe(document.body);
        fireEvent.keyDown(button, {key: 'Escape'});
        expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
        expect(button).not.toHaveAttribute('aria-describedby');
    });

    it('opens the updates filter by clicking the startup toast and does not repeat on navigation', async () => {
        vi.mocked(usePluginRegistry).mockReturnValue({
            ...usePluginRegistry(),
            updates: [plugin],
        });
        renderApp('/connections');
        const toast = screen.getByRole('status');
        expect(toast.parentElement).toHaveClass('bottom-4', 'end-4');
        fireEvent.click(
            within(toast).getByRole('button', {
                name: /Aggiornamenti dei plugin disponibili/,
            }),
        );
        expect(await screen.findByTestId('plugins-content')).toHaveTextContent('updates');
        expect(screen.queryByRole('status')).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', {name: 'Info'}));
        fireEvent.click(screen.getByRole('button', {name: /^Plugin/}));
        expect(screen.getByTestId('plugins-content')).toHaveTextContent('all');
        expect(screen.queryByRole('status')).not.toBeInTheDocument();
    });

    it('navigates to Plugins from the toast even when Settings is already open', async () => {
        vi.mocked(usePluginRegistry).mockReturnValue({
            ...usePluginRegistry(),
            updates: [plugin],
        });
        renderApp('/settings?tab=info');
        expect(screen.getByText('InfoTab')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', {name: 'Apri Plugins'}));
        expect(await screen.findByTestId('plugins-content')).toHaveTextContent('updates');
    });

    it('waits for the registry and can notify after recovery from a failed startup check', async () => {
        vi.mocked(usePluginRegistry).mockReturnValue({
            ...usePluginRegistry(),
            loading: true,
        });
        const app = renderApp();
        expect(screen.queryByRole('status')).not.toBeInTheDocument();
        vi.mocked(usePluginRegistry).mockReturnValue({
            ...usePluginRegistry(),
            loading: false,
            error: 'Offline',
        });
        app.rerender(
            <ToastProvider>
                <MemoryRouter>
                    <PluginUpdateToast />
                </MemoryRouter>
            </ToastProvider>,
        );
        expect(screen.queryByRole('status')).not.toBeInTheDocument();
        vi.mocked(usePluginRegistry).mockReturnValue({
            ...usePluginRegistry(),
            error: null,
            updates: [plugin],
        });
        await act(async () =>
            app.rerender(
                <ToastProvider>
                    <MemoryRouter>
                        <PluginUpdateToast />
                    </MemoryRouter>
                </ToastProvider>,
            ),
        );
        await waitFor(() =>
            expect(screen.getByRole('status')).toHaveTextContent(
                '1 aggiornamento plugin disponibile',
            ),
        );
    });
});

describe('managed connections', () => {
    const managed = {...STANDALONE_CONNECTION_CAPABILITIES, managed: true};

    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(usePluginRegistry).mockReturnValue({
            plugins: [],
            updates: [],
            loading: false,
            error: null,
            refresh: vi.fn(),
        });
        vi.mocked(useUpdate).mockReturnValue({
            updateInfo: null,
            availableUpdate: null,
            isChecking: false,
            isDownloading: false,
            downloadProgress: 0,
            checkForUpdates: vi.fn(),
            downloadAndInstall: vi.fn(),
            dismissUpdate: vi.fn(),
            error: null,
            isUpToDate: true,
            installationSource: null,
        });
    });

    it('offers the tunnel and backup tabs outside managed mode', () => {
        renderApp('/settings');

        expect(screen.getByRole('button', {name: 'Connessioni SSH'})).toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'Backup'})).toBeInTheDocument();
    });

    it('hides the tunnel and backup tabs, which would retarget or export connections', () => {
        renderApp('/settings', managed);

        expect(screen.queryByRole('button', {name: 'Connessioni SSH'})).not.toBeInTheDocument();
        expect(screen.queryByRole('button', {name: 'Backup'})).not.toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'MySQL'})).toBeInTheDocument();
    });

    it('keeps unavailable sections out of search results', () => {
        renderApp('/settings', managed);
        fireEvent.change(screen.getByRole('searchbox'), {target: {value: 'backup'}});
        expect(screen.queryByRole('button', {name: 'Backup'})).not.toBeInTheDocument();
    });

    it('does not open a hidden tab from its URL', () => {
        renderApp('/settings?tab=ssh', managed);

        expect(screen.queryByText('SshTab')).not.toBeInTheDocument();
        expect(screen.getByText('GeneralTab')).toBeInTheDocument();
    });

    it('hides credential profiles in managed mode, including a direct tab URL', () => {
        renderApp('/settings', managed);
        expect(screen.queryByRole('button', {name: 'Profili credenziali'})).not.toBeInTheDocument();

        renderApp('/settings?tab=credential-profiles', managed);
        expect(screen.queryByText('CredentialProfilesTab')).not.toBeInTheDocument();
        expect(screen.getAllByText('GeneralTab').length).toBeGreaterThan(0);
    });

    it('still opens the tab from its URL outside managed mode', () => {
        renderApp('/settings?tab=ssh');

        expect(screen.getByText('SshTab')).toBeInTheDocument();
    });
});

describe('plugin sidebar with a deprecated built-in driver', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(usePluginRegistry).mockReturnValue({
            plugins: [],
            updates: [],
            loading: false,
            error: null,
            refresh: vi.fn(),
        });
        vi.mocked(useUpdate).mockReturnValue({
            updateInfo: null,
            availableUpdate: null,
            isChecking: false,
            isDownloading: false,
            downloadProgress: 0,
            checkForUpdates: vi.fn(),
            downloadAndInstall: vi.fn(),
            dismissUpdate: vi.fn(),
            error: null,
            isUpToDate: true,
            installationSource: null,
        });
        driversMock.allDrivers = [
            ...driversMock.defaultDrivers,
            {
                id: 'postgres',
                name: 'PostgreSQL',
                is_builtin: true,
                settings: [{key: 'pool'}],
                deprecated: {replacement_id: 'postgresql', removal_date: '2026-10-05'},
            },
            {id: 'postgresql', name: 'PostgreSQL', is_builtin: false, settings: []},
        ];
        driversMock.installedPlugins = [{id: 'postgresql', name: 'PostgreSQL'}];
    });

    afterEach(() => {
        driversMock.allDrivers = driversMock.defaultDrivers;
        driversMock.installedPlugins = [];
    });

    it('marks the deprecated built-in entry so it can be told apart from its plugin replacement', () => {
        renderApp();

        const entries = screen.getAllByRole('button', {name: /^PostgreSQL/});
        expect(entries).toHaveLength(2);
        const [builtin, replacement] = entries;
        expect(builtin).toHaveTextContent('Deprecato');
        expect(builtin).toHaveAttribute(
            'title',
            expect.stringContaining('viene sostituito dal plugin postgresql'),
        );
        expect(replacement).toHaveAccessibleName('PostgreSQL');
        expect(replacement).not.toHaveTextContent('Deprecato');
    });

    it('leaves non-deprecated entries unchanged', () => {
        renderApp();

        expect(screen.getByRole('button', {name: 'MySQL'})).not.toHaveTextContent('Deprecato');
    });
});
