import {useCallback, useState} from 'react';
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
    appearance: AppearanceTab,
    snippets: SnippetsTab,
    localization: LocalizationTab,
    ai: AiTab,
    'ai-activity': AiActivityPanel,
    logs: LogsTab,
    shortcuts: ShortcutsTab,
    plugins: PluginsTab,
    info: InfoTab,
};

const LOCAL_ADMIN_SETTINGS_TABS = new Set<SettingsTab>(['credential-profiles']);

export const Settings = () => {
    const {t} = useTranslation();
    const updates = useAvailableUpdates();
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
    const setRequestedTab = (tab: SettingsTab) => {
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
    const isRequestedPluginTab = requestedTab.startsWith('plugin:');
    const requestedPluginId = isRequestedPluginTab ? requestedTab.slice('plugin:'.length) : null;
    const hasRequestedPluginTab =
        requestedPluginId !== null && pluginTabs.some((plugin) => plugin.id === requestedPluginId);
    let activeTab = isRequestedPluginTab && !hasRequestedPluginTab ? 'plugins' : requestedTab;
    if (activeTab === 'credential-profiles' && !canManageCredentialProfiles) {
        activeTab = 'general';
    }
    const ActiveComponent = TAB_COMPONENTS[activeTab];
    const activePluginId = activeTab.startsWith('plugin:')
        ? activeTab.slice('plugin:'.length)
        : null;

    return (
        <div className="h-full flex bg-base">
            {/* Sidebar */}
            <nav className="w-52 flex flex-col border-r border-default bg-elevated shrink-0">
                <div className="flex-1 py-2 px-2 overflow-y-auto space-y-0.5">
                    {tabItems.map(({id, icon: Icon, labelKey}) => (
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
                                    onClick={() => setRequestedTab(id)}
                                    className={clsx(
                                        'w-full flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium transition-colors text-left',
                                        activeTab === id ||
                                            (id === 'plugins' && activePluginId !== null)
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
                                            className="ml-auto"
                                        />
                                    )}
                                    {id === 'info' && (
                                        <UpdateBadge
                                            count={updates.coreCount}
                                            tooltip={updates.coreTooltip}
                                            className="ml-auto"
                                        />
                                    )}
                                </button>
                            </UpdateTooltip>

                            {id === 'plugins' && pluginTabs.length > 0 && (
                                <div className="pl-4 space-y-0.5">
                                    {pluginTabs.map((plugin) => {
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
                                                onClick={() => setRequestedTab(pluginTabId)}
                                                className={clsx(
                                                    'w-full px-3 py-1.5 rounded-lg text-xs text-left transition-colors',
                                                    deprecation
                                                        ? 'flex items-center gap-1.5'
                                                        : 'truncate',
                                                    activeTab === pluginTabId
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
                <div className="p-2 border-t border-default">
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
            <div
                className={clsx(
                    'flex-1 overflow-auto',
                    activeTab === 'shortcuts' && '[scrollbar-gutter:stable]',
                )}
            >
                <div className="max-w-5xl mx-auto p-8">
                    {activePluginId ? (
                        <PluginSettingsPage key={activePluginId} pluginId={activePluginId} />
                    ) : activeTab === 'plugins' ? (
                        <PluginsTab
                            onOpenPluginSettings={(pluginId) =>
                                setRequestedTab(`plugin:${pluginId}`)
                            }
                            onPluginsChanged={handlePluginsChanged}
                        />
                    ) : (
                        ActiveComponent && <ActiveComponent />
                    )}
                </div>
            </div>

            <ConfigJsonModal
                isOpen={isConfigJsonModalOpen}
                onClose={() => setIsConfigJsonModalOpen(false)}
            />
        </div>
    );
};
