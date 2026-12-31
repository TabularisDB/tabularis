import {useCallback, useContext, useEffect, useRef, useState} from 'react';
import {useSearchParams} from 'react-router-dom';
import {useTranslation} from 'react-i18next';
import {
    Settings as SettingsIcon,
    Palette,
    Languages,
    Sparkles,
    ScrollText,
    Keyboard,
    Plug,
    Info,
    FileJson,
    Shield,
    Cable,
    KeyRound,
    Archive,
    EyeOff,
    FolderCog,
    Network,
    Code2,
    Search,
    X,
} from 'lucide-react';
import clsx from 'clsx';
import {ConfigJsonModal} from '@/components/modals/ConfigJsonModal';
import {GeneralTab} from '@/components/settings/GeneralTab';
import {PrivacyTab} from '@/components/settings/PrivacyTab';
import {AppearanceTab} from '@/components/settings/AppearanceTab';
import {LocalizationTab} from '@/components/settings/LocalizationTab';
import {AiTab} from '@/components/settings/AiTab';
import {LogsTab} from '@/components/settings/LogsTab';
import {ShortcutsTab} from '@/components/settings/ShortcutsTab';
import {PluginsTab} from '@/components/settings/PluginsTab';
import {SshTab} from '@/components/settings/SshTab';
import {CredentialProfilesTab} from '@/components/settings/CredentialProfilesTab';
import {BackupTab} from '@/components/settings/BackupTab';
import {StorageTab} from '@/components/settings/StorageTab';
import {NetworkTab} from '@/components/settings/NetworkTab';
import {AiActivityPanel} from '@/components/settings/AiActivityPanel';
import {InfoTab} from '@/components/settings/InfoTab';
import {SnippetsTab} from '@/components/settings/SnippetsTab';
import {PluginSettingsPage} from '@/components/settings/PluginSettingsPage';
import {SettingsSearchResults} from '@/components/settings/SettingsSearchResults';
import {KeybindingsContext} from '@/contexts/KeybindingsContext';
import {UpdateContext} from '@/contexts/UpdateContext';
import {searchSettings, type SettingMatch} from '@/utils/settingsSearch';
import {loadSqlSnippets} from '@/utils/sqlSnippets';
import {useDrivers} from '@/hooks/useDrivers';
import {useSettings} from '@/hooks/useSettings';
import {useConnectionCapabilities} from '@/hooks/useConnectionCapabilities';
import {useAvailableUpdates} from '@/hooks/useAvailableUpdates';
import {useCanManageCredentialProfiles} from '@/hooks/useCanManageCredentialProfiles';
import {UpdateBadge} from '@/components/ui/UpdateBadge';
import {UpdateTooltip} from '@/components/ui/UpdateTooltip';
import {Chip} from '@/components/ui/Chip';
import type {DeprecationInfo} from '@/types/plugins';

type SettingsTab =
    | 'general'
    | 'network'
    | 'privacy'
    | 'ssh'
    | 'credential-profiles'
    | 'backup'
    | 'storage'
    | 'appearance'
    | 'snippets'
    | 'localization'
    | 'ai'
    | 'ai-activity'
    | 'logs'
    | 'shortcuts'
    | 'plugins'
    | 'info'
    | `plugin:${string}`;

interface PluginSidebarChange {
    type: 'install' | 'remove';
    pluginId: string;
    pluginName?: string;
}

const TAB_ITEMS: Array<{
    id: SettingsTab;
    icon: React.ComponentType<{size: number}>;
    labelKey: string;
}> = [
    {id: 'general', icon: SettingsIcon, labelKey: 'settings.general'},
    {id: 'network', icon: Network, labelKey: 'settings.network.tab'},
    {id: 'ssh', icon: Cable, labelKey: 'sshConnections.title'},
    {id: 'credential-profiles', icon: KeyRound, labelKey: 'credentialProfiles.title'},
    {id: 'storage', icon: FolderCog, labelKey: 'settings.storage.title'},
    {id: 'backup', icon: Archive, labelKey: 'settings.backup.title'},
    {id: 'plugins', icon: Plug, labelKey: 'settings.plugins.title'},
    {id: 'appearance', icon: Palette, labelKey: 'settings.appearance'},
    {id: 'snippets', icon: Code2, labelKey: 'settings.snippets.title'},
    {id: 'privacy', icon: EyeOff, labelKey: 'settings.privacy'},
    {id: 'localization', icon: Languages, labelKey: 'settings.localization'},
    {id: 'ai', icon: Sparkles, labelKey: 'settings.ai.tab'},
    {id: 'ai-activity', icon: Shield, labelKey: 'settings.aiActivity'},
    {id: 'logs', icon: ScrollText, labelKey: 'settings.logs'},
    {id: 'shortcuts', icon: Keyboard, labelKey: 'settings.shortcuts.title'},
    {id: 'info', icon: Info, labelKey: 'settings.info'},
];

/** These tabs choose where connections go, which login they share, or what leaves the server. */
const MANAGED_HIDDEN_TABS: ReadonlySet<SettingsTab> = new Set([
    'ssh',
    'backup',
    'credential-profiles',
]);

const TAB_COMPONENTS: Partial<Record<SettingsTab, React.ComponentType>> = {
    general: GeneralTab,
    network: NetworkTab,
    privacy: PrivacyTab,
    ssh: SshTab,
    'credential-profiles': CredentialProfilesTab,
    backup: BackupTab,
    storage: StorageTab,
    snippets: SnippetsTab,
    localization: LocalizationTab,
    'ai-activity': AiActivityPanel,
    logs: LogsTab,
    info: InfoTab,
};

const LOCAL_ADMIN_SETTINGS_TABS = new Set<SettingsTab>(['credential-profiles']);

export const Settings = () => {
    const {t} = useTranslation();
    const updates = useAvailableUpdates();
    const update = useContext(UpdateContext);
    const keybindings = useContext(KeybindingsContext);
    const [query, setQuery] = useState('');
    const [hasSnippets, setHasSnippets] = useState(false);
    const [selectedGroup, setSelectedGroup] = useState<SettingsTab>();
    const [destination, setDestination] = useState<{
        tab: SettingsTab;
        entry: SettingMatch;
        visit: number;
    }>();
    const panel = useRef<HTMLDivElement>(null);
    const searchInput = useRef<HTMLInputElement>(null);
    const content = useRef<HTMLDivElement>(null);
    const canManageCredentialProfiles = useCanManageCredentialProfiles();
    const [searchParams, setSearchParams] = useSearchParams();
    const {allDrivers, installedPlugins, refresh: refreshDrivers} = useDrivers();
    const {settings} = useSettings();
    const {managed} = useConnectionCapabilities();
    const activeExternalDrivers =
        settings.activeExternalDrivers ?? installedPlugins.map((p) => p.id);
    const tabItems = TAB_ITEMS.filter(
        ({id}) =>
            !(managed && MANAGED_HIDDEN_TABS.has(id)) &&
            (!LOCAL_ADMIN_SETTINGS_TABS.has(id) || canManageCredentialProfiles),
    );
    const tabParam = searchParams.get('tab');
    const requestedTab: SettingsTab =
        tabParam && (tabItems.some(({id}) => id === tabParam) || tabParam.startsWith('plugin:'))
            ? (tabParam as SettingsTab)
            : 'general';
    const searching = query.trim().length > 0;
    const changeQuery = useCallback(
        (text: string) => {
            if (!searching && text.trim()) setHasSnippets(loadSqlSnippets().length > 0);
            setQuery(text);
            setSelectedGroup(undefined);
        },
        [searching],
    );
    const setRequestedTab = (tab: SettingsTab, entry?: SettingMatch) => {
        changeQuery('');
        setDestination((previous) =>
            entry ? {tab, entry, visit: (previous?.visit ?? 0) + 1} : undefined,
        );
        setSearchParams(
            (previous) => {
                const next = new URLSearchParams(previous);
                next.set('tab', tab);
                next.delete('filter');
                next.delete('kind');
                return next;
            },
            {replace: true},
        );
    };
    const [isConfigJsonModalOpen, setIsConfigJsonModalOpen] = useState(false);
    const [pluginSidebarOverrides, setPluginSidebarOverrides] = useState<
        Record<string, string | null>
    >({});

    const handlePluginsChanged = useCallback(
        (change: PluginSidebarChange) => {
            setPluginSidebarOverrides((prev) => {
                const next = {...prev};
                if (change.type === 'install') {
                    next[change.pluginId] = change.pluginName ?? change.pluginId;
                } else {
                    next[change.pluginId] = null;
                }
                return next;
            });
            refreshDrivers();
        },
        [refreshDrivers],
    );

    const pluginSettingItems = new Map<
        string,
        {id: string; name: string; deprecated?: DeprecationInfo}
    >();

    for (const driver of allDrivers) {
        const hasSettings = (driver.settings?.length ?? 0) > 0;
        if (driver.is_builtin && !hasSettings) continue;
        if (!driver.is_builtin && !activeExternalDrivers.includes(driver.id)) continue;
        pluginSettingItems.set(driver.id, {
            id: driver.id,
            name: driver.name,
            deprecated: driver.deprecated,
        });
    }

    for (const plugin of installedPlugins) {
        if (pluginSidebarOverrides[plugin.id] === null) continue;
        if (!activeExternalDrivers.includes(plugin.id)) continue;
        pluginSettingItems.set(plugin.id, {
            id: plugin.id,
            name: plugin.name,
        });
    }

    for (const [pluginId, pluginName] of Object.entries(pluginSidebarOverrides)) {
        if (
            pluginName !== null &&
            !installedPlugins.some((plugin) => plugin.id === pluginId) &&
            activeExternalDrivers.includes(pluginId)
        ) {
            pluginSettingItems.set(pluginId, {
                id: pluginId,
                name: pluginName,
            });
        }
    }

    const pluginTabs = Array.from(pluginSettingItems.values()).sort((a, b) =>
        a.name.localeCompare(b.name),
    );
    const requestedPluginId = requestedTab.startsWith('plugin:')
        ? requestedTab.slice('plugin:'.length)
        : null;
    const activeTab =
        requestedPluginId !== null && !pluginTabs.some((plugin) => plugin.id === requestedPluginId)
            ? 'plugins'
            : requestedTab;
    const ActiveComponent = TAB_COMPONENTS[activeTab];
    const activePluginId = activeTab === requestedTab ? requestedPluginId : null;

    const groups = searching
        ? searchSettings(
              query,
              [
                  ...tabItems.map(({id, labelKey}) => ({id, title: t(labelKey)})),
                  ...pluginTabs.map((plugin) => ({
                      id: `plugin:${plugin.id}` as const,
                      title: plugin.name,
                  })),
              ],
              t,
              {
                  settings,
                  drivers: allDrivers,
                  shortcuts: keybindings?.shortcuts ?? [],
                  canUpdate:
                      !update?.installationSource && update?.updaterMode !== 'server-managed',
                  hasUpdate: !!update?.updateInfo,
                  hasSnippets,
              },
          )
        : [];
    const matchingTabs = new Set(groups.map((group) => group.id));
    const visiblePlugins = searching
        ? pluginTabs.filter((plugin) => matchingTabs.has(`plugin:${plugin.id}`))
        : pluginTabs;
    if (visiblePlugins.length) matchingTabs.add('plugins');
    const visibleTabs = searching ? tabItems.filter(({id}) => matchingTabs.has(id)) : tabItems;
    const results =
        selectedGroup && matchingTabs.has(selectedGroup)
            ? groups.filter(
                  (group) =>
                      group.id === selectedGroup ||
                      (selectedGroup === 'plugins' && group.id.startsWith('plugin:')),
              )
            : groups;
    const selectedTab = searching ? selectedGroup : activeTab;

    const selectTab = (id: SettingsTab) => {
        if (searching) {
            setSelectedGroup(selectedGroup === id ? undefined : id);
        } else {
            setRequestedTab(id);
        }
    };

    const revealSetting = useCallback(() => {
        if (!destination || activeTab !== destination.tab || !content.current) return;
        const {target: id, label} = destination.entry;
        const elements = Array.from(
            content.current.querySelectorAll<HTMLElement>('[data-setting], [aria-label]'),
        );
        const target =
            elements.find((element) => element.dataset.setting === id) ??
            elements.reverse().find((element) => element.dataset.setting === label) ??
            elements.find((element) => element.getAttribute('aria-label') === label);
        if (!target) return;
        const control =
            target.querySelector<HTMLElement>(
                'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), [tabindex="0"]',
            ) ?? target;
        if (control.tabIndex < 0) control.tabIndex = -1;
        control.focus({preventScroll: true});
        target.scrollIntoView?.({block: 'center'});
        target.dataset.settingMatch = '';
        return () => {
            delete target.dataset.settingMatch;
        };
    }, [activeTab, destination]);

    const waitForModel =
        activeTab === 'ai' && destination?.entry.target === 'settings.ai.defaultModel';
    useEffect(() => {
        if (!activePluginId && !waitForModel) return revealSetting();
    }, [activePluginId, waitForModel, revealSetting]);

    useEffect(() => {
        if (!searching) return;
        const handleEscape = (event: KeyboardEvent) => {
            if (
                event.key !== 'Escape' ||
                event.defaultPrevented ||
                event.isComposing ||
                !panel.current?.contains(event.target as Node)
            )
                return;
            event.preventDefault();
            event.stopPropagation();
            changeQuery('');
            searchInput.current?.focus();
        };
        document.addEventListener('keydown', handleEscape);
        return () => document.removeEventListener('keydown', handleEscape);
    }, [searching, changeQuery]);

    return (
        <div ref={panel} className="h-full flex bg-base">
            {/* Sidebar */}
            <nav className="w-52 flex flex-col border-e border-default bg-elevated shrink-0">
                <div className="px-2 pt-7 pb-2">
                    <div className="relative">
                        <Search
                            aria-hidden="true"
                            size={14}
                            className="absolute start-2.5 top-1/2 -translate-y-1/2 text-muted pointer-events-none"
                        />
                        <input
                            ref={searchInput}
                            type="search"
                            value={query}
                            aria-label={t('settings.searchSettings')}
                            placeholder={t('settings.searchSettings')}
                            autoComplete="off"
                            spellCheck={false}
                            onChange={(event) => changeQuery(event.target.value)}
                            onKeyDown={(event) => {
                                if (event.nativeEvent.isComposing || !searching) return;
                                if (event.key === 'Enter' && results.length) {
                                    event.preventDefault();
                                    setRequestedTab(results[0].id, results[0].entries[0]);
                                }
                            }}
                            className="w-full rounded-lg border border-default bg-base py-2 ps-8 pe-8 placeholder-shown:pe-2 text-sm text-primary placeholder:text-muted focus:border-focus focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus [&::-webkit-search-cancel-button]:hidden"
                        />
                        {query && (
                            <button
                                type="button"
                                aria-label={t('common.clear')}
                                onClick={() => {
                                    changeQuery('');
                                    searchInput.current?.focus();
                                }}
                                className="absolute end-1 top-1/2 -translate-y-1/2 rounded p-1 text-muted hover:text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus"
                            >
                                <X size={14} aria-hidden="true" />
                            </button>
                        )}
                    </div>
                </div>
                <div className="flex-1 pb-2 px-2 overflow-y-auto space-y-0.5">
                    {visibleTabs.map(({id, icon: Icon, labelKey}) => (
                        <div key={id} className="space-y-1">
                            <UpdateTooltip
                                className="flex"
                                disabled={
                                    !(
                                        (id === 'plugins' && updates.pluginCount > 0) ||
                                        (id === 'info' && updates.coreCount > 0)
                                    )
                                }
                                label={
                                    id === 'plugins' ? updates.pluginsTooltip : updates.coreTooltip
                                }
                                details={id === 'plugins' ? updates.pluginDetails : undefined}
                            >
                                <button
                                    onClick={() => selectTab(id)}
                                    aria-pressed={selectedTab === id}
                                    className={clsx(
                                        'w-full flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium transition-colors text-start',
                                        selectedTab === id ||
                                            (id === 'plugins' && selectedTab?.startsWith('plugin:'))
                                            ? 'bg-surface-secondary text-primary'
                                            : 'text-muted hover:text-primary hover:bg-surface-secondary/50',
                                    )}
                                >
                                    <Icon size={16} />
                                    <span className="truncate">{t(labelKey)}</span>
                                    {id === 'plugins' && (
                                        <UpdateBadge
                                            count={updates.pluginCount}
                                            tooltip={updates.pluginsTooltip}
                                            className="ms-auto"
                                        />
                                    )}
                                    {id === 'info' && (
                                        <UpdateBadge
                                            count={updates.coreCount}
                                            tooltip={updates.coreTooltip}
                                            className="ms-auto"
                                        />
                                    )}
                                </button>
                            </UpdateTooltip>

                            {id === 'plugins' && visiblePlugins.length > 0 && (
                                <div className="ps-4 space-y-0.5">
                                    {visiblePlugins.map((plugin) => {
                                        const pluginTabId = `plugin:${plugin.id}` as const;
                                        const deprecation = plugin.deprecated;
                                        const deprecatedTitle = deprecation
                                            ? deprecation.removal_date
                                                ? t('settings.plugins.deprecatedTooltipDate', {
                                                      replacement: deprecation.replacement_id ?? '',
                                                      date: deprecation.removal_date,
                                                  })
                                                : t('settings.plugins.deprecatedTooltip', {
                                                      replacement: deprecation.replacement_id ?? '',
                                                  })
                                            : undefined;
                                        return (
                                            <button
                                                key={plugin.id}
                                                onClick={() => selectTab(pluginTabId)}
                                                aria-pressed={selectedTab === pluginTabId}
                                                className={clsx(
                                                    'w-full px-3 py-1.5 rounded-lg text-xs text-start transition-colors',
                                                    deprecation
                                                        ? 'flex items-center gap-1.5'
                                                        : 'truncate',
                                                    selectedTab === pluginTabId
                                                        ? 'bg-surface-secondary text-primary'
                                                        : 'text-muted hover:text-primary hover:bg-surface-secondary/50',
                                                )}
                                                title={deprecatedTitle ?? plugin.name}
                                            >
                                                {deprecation ? (
                                                    <>
                                                        <span className="truncate">
                                                            {plugin.name}
                                                        </span>
                                                        <Chip tone="warning" size="sm">
                                                            {t('settings.plugins.deprecated')}
                                                        </Chip>
                                                    </>
                                                ) : (
                                                    plugin.name
                                                )}
                                            </button>
                                        );
                                    })}
                                </div>
                            )}
                        </div>
                    ))}
                </div>

                {/* Config JSON button */}
                <div hidden={searching} className="p-2 border-t border-default">
                    <button
                        onClick={() => setIsConfigJsonModalOpen(true)}
                        className="w-full flex items-center gap-2 px-3 py-2 rounded-lg text-xs text-muted hover:text-primary hover:bg-surface-secondary/50 transition-colors"
                    >
                        <FileJson size={14} />
                        {t('settings.editConfigJson')}
                    </button>
                </div>
            </nav>

            {/* Content */}
            <div className="flex-1 min-w-0">
                {searching && (
                    <div className="h-full overflow-auto">
                        <div className="max-w-5xl mx-auto p-8">
                            <SettingsSearchResults groups={results} onOpen={setRequestedTab} />
                        </div>
                    </div>
                )}
                <div
                    hidden={searching}
                    className={clsx(
                        'h-full overflow-auto',
                        activeTab === 'shortcuts' && '[scrollbar-gutter:stable]',
                    )}
                >
                    <div
                        ref={content}
                        className="max-w-5xl mx-auto p-8 [&_[data-setting-match]]:outline-2 [&_[data-setting-match]]:outline-offset-2 [&_[data-setting-match]]:outline-focus"
                    >
                        {activePluginId ? (
                            <PluginSettingsPage
                                key={activePluginId}
                                pluginId={activePluginId}
                                onReady={revealSetting}
                            />
                        ) : activeTab === 'plugins' ? (
                            <PluginsTab
                                onOpenPluginSettings={(pluginId) =>
                                    setRequestedTab(`plugin:${pluginId}`)
                                }
                                onPluginsChanged={handlePluginsChanged}
                            />
                        ) : activeTab === 'ai' ? (
                            <AiTab onModelReady={waitForModel ? revealSetting : undefined} />
                        ) : activeTab === 'appearance' ? (
                            <AppearanceTab
                                key={destination?.visit}
                                initialTab={destination?.entry.editor ? 'editor' : 'general'}
                            />
                        ) : activeTab === 'shortcuts' ? (
                            // A local filter can hide the shortcut selected by a global search.
                            <ShortcutsTab key={destination?.visit} />
                        ) : (
                            ActiveComponent && <ActiveComponent />
                        )}
                    </div>
                </div>
            </div>

            <ConfigJsonModal
                isOpen={isConfigJsonModalOpen}
                onClose={() => setIsConfigJsonModalOpen(false)}
            />
        </div>
    );
};
