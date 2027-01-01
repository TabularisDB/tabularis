import type {TFunction} from 'i18next';
import type {Settings} from '@/contexts/SettingsContext';
import type {PluginManifest, PluginSettingDefinition} from '@/types/plugins';
import {DEFAULT_PROXY_MODES, PROXY_SCOPES} from '@/types/proxy';
import type {ResolvedShortcut} from '@/utils/keybindings';
import {SQL_SMELL_RULES} from '@/utils/sqlSmells/analyze';

export interface SettingMatch {
    label: string;
    description?: string;
    target: string;
    editor?: boolean;
}

export interface SearchGroup<T extends string> {
    id: T;
    title: string;
    entries: SettingMatch[];
}

interface SearchOptions {
    settings: Settings;
    drivers: readonly PluginManifest[];
    shortcuts: readonly ResolvedShortcut[];
    canUpdate: boolean;
    hasUpdate: boolean;
    hasSnippets?: boolean;
}

// Only index UI copy. Settings values, account names and connection details
// must never be exposed in search results.
const general = [
    'startup',
    'showWelcome',
    'autoConnectLastConnection',
    'startMaximized',
    'windowDecorations',
    'sidebarSection',
    'groupSidebarConnectionsByFolder',
    'christmasMode',
    'dataEditor',
    'pageSize',
    'copyFormat',
    'nullDisplay',
    'csvDelimiter',
    'csvIncludeHeaders',
    'copyNullLabel',
    'rowEditorFollowSelection',
    'cellDoubleClickAction',
    'queryExecution',
    'runStatementUnderCursor',
    'editorStatementRunButtons',
    'safetyConfirmationDelay',
    'manualCommitCloseAction',
    'notifyLongQueries',
    'notifyLongQueriesThreshold',
    'connectionHealthCheck',
    'pingInterval',
    'autoReconnect',
    'queryHistory',
    'queryHistoryMaxEntries',
    'erDiagram',
    'erDiagramDefaultLayout',
];

export const AI_PROMPT_TYPES = [
    'system',
    'explain',
    'cellname',
    'tabrename',
    'explainplan',
] as const;

const appearance = [
    'appearance_general',
    'themeSelection',
    'themeMode',
    'interfaceScale',
    'fontFamily',
    'tabLayout.title',
    'connectionColor.title',
    'connectionColor.bottomBar',
    'dataGrid.title',
    'dataGrid.stickyHeaders',
    'dataGrid.scrollToClickedCell',
    'dataGrid.zebraStripes',
    'dataGrid.rowDensity',
    'dataGrid.toolbarPosition',
    'dataGrid.defaultSortDirection',
    'dataGrid.rememberTableLayout',
    'dataGrid.fontFamily',
    'resultColors.title',
    'resultColors.enable',
];

const editor = [
    'appearance_sqlEditor',
    'appearance_editorTheme',
    'appearance_editorFontFamily',
    'appearance_editorFontSize',
    'appearance_editorLineHeight',
    'appearance_editorTabSize',
    'appearance_editorWordWrap',
    'appearance_editorRenderWhitespace',
    'appearance_editorHighlightInvisibleCharacters',
    'appearance_editorMinimap',
    'appearance_editorShowLineNumbers',
    'appearance_editorAcceptSuggestionOnEnter',
    'appearance_editorVimMode',
    'autocomplete_title',
    'autocomplete_keywordCase',
    'diagnostics_title',
    'diagnostics_enabled',
    'smells_enabled',
    'formatter_title',
    'formatter_preset',
    'formatter_keywordCase',
    'formatter_functionCase',
    'formatter_indentStyle',
    'formatter_tabWidth',
    'formatter_useTabs',
    'formatter_linesBetweenQueries',
    'formatter_denseOperators',
    'formatter_insertSemicolons',
    'formatter_qualifyIdentifiers',
    'formatter_expandStar',
    'formatter_styleShare',
];

const databaseBackup = [
    'dbBackupEnable',
    'dbBackupConnection',
    'dbBackupDatabase',
    'dbBackupSchema',
    'dbBackupDirectory',
    'dbBackupTime',
    'dbBackupTimezone',
    'dbBackupRetention',
    'dbBackupContent',
    'dbBackupStatus',
];

export function pluginSettingText(t: TFunction, pluginId: string, field: PluginSettingDefinition) {
    const key = `settings.plugins.pluginSettings.builtin.${pluginId}.${field.key}`;
    return {
        label: t(`${key}.label`, {defaultValue: field.label}),
        description: field.description
            ? t(`${key}.description`, {defaultValue: field.description})
            : undefined,
    };
}

function entriesForTab(id: string, t: TFunction, options: SearchOptions): SettingMatch[] {
    const {settings, drivers, shortcuts, canUpdate, hasUpdate} = options;
    const entry = (key: string, description = `${key}Desc`) => ({
        target: key,
        label: t(key),
        description: t(description, {defaultValue: ''}),
    });
    const rows = (keys: string[], prefix = 'settings.') => keys.map((key) => entry(prefix + key));

    switch (id) {
        case 'general':
            return rows(general);
        case 'appearance':
            return [
                ...rows(appearance),
                entry('settings.fontSizeLabel', 'settings.fontSizeDesc'),
                entry('settings.tabLayout.label', 'settings.tabLayout.description'),
                entry('themePackages.import'),
                entry('themePackages.refresh'),
                ...rows([
                    ...editor,
                    ...(settings.sqlSmellsEnabled
                        ? SQL_SMELL_RULES.map((rule) => `smells_rule_${rule}`)
                        : []),
                ]).map((row) => ({...row, editor: true})),
            ];
        case 'network': {
            const modes = settings.proxy?.modes ?? DEFAULT_PROXY_MODES;
            const custom = Object.values(modes).includes('custom');
            return [
                entry('settings.network.applyTo'),
                ...PROXY_SCOPES.map((scope) => entry(scope.labelKey, scope.descriptionKey)),
                ...(custom
                    ? [
                          entry('settings.network.customTitle', 'settings.network.customDesc'),
                          ...rows(
                              ['protocol', 'host', 'port', 'username', 'password'],
                              'settings.network.',
                          ),
                      ]
                    : []),
            ];
        }
        case 'backup':
            return [
                entry(
                    'settings.backup.connectionProfilesSection',
                    'settings.backup.connectionProfilesDesc',
                ),
                ...rows(
                    [
                        'target',
                        ...(settings.backupTarget === 'webdav'
                            ? ['webdavUrl', 'webdavUsername', 'webdavPassword']
                            : ['directory']),
                        'mode',
                        ...(settings.backupMode === 'interval' ? ['interval'] : []),
                        'password',
                        'retention',
                        'backupNow',
                    ],
                    'settings.backup.',
                ),
                entry(
                    'settings.backup.databaseContentSection',
                    'settings.backup.databaseContentDesc',
                ),
                ...rows(databaseBackup, 'settings.backup.'),
            ];
        case 'ssh':
            return [entry('sshConnections.title', 'sshConnections.manageDesc')];
        case 'credential-profiles':
            return [entry('credentialProfiles.title', 'credentialProfiles.manageDesc')];
        case 'storage':
            return [
                ...rows(['storage.locations', 'storage.dataFolder', 'storage.envVar']),
                entry('settings.teamShare.title', 'settings.teamShare.description'),
                entry('settings.teamShare.vault'),
            ];
        case 'privacy':
            return rows([
                'columnMasking',
                'columnMaskingEnabled',
                'maskingPatterns',
                'maskingOverrides',
                'maskingConnection',
            ]);
        case 'localization':
            return rows(['language', 'timezone']);
        case 'logs':
            return rows(['logSettings', 'enableLogging', 'maxLogEntries']);
        case 'ai':
            return [
                entry('settings.ai.enable'),
                entry('settings.ai.manageProviders'),
                entry('aiInline.title', 'aiInline.privacy'),
                entry('aiInline.enable', 'aiInline.keys'),
                entry('settings.ai.defaultProvider', 'settings.ai.providerHelp'),
                ...(settings.aiProvider && settings.aiProvider !== 'chatgpt'
                    ? [entry('settings.ai.defaultModel', 'settings.ai.modelDesc')]
                    : []),
                entry('settings.ai.promptCustomization', 'settings.ai.promptHelp'),
                ...AI_PROMPT_TYPES.map((type) => entry(`settings.ai.${type}Prompt`)),
            ];
        case 'ai-activity':
            return [
                entry('aiActivity.title', 'aiActivity.description'),
                entry('aiActivity.tabs.events'),
                entry('aiActivity.tabs.sessions'),
            ];
        case 'snippets':
            return [
                entry('settings.snippets.title', 'settings.snippets.subtitle'),
                ...rows(['snippets.add', 'snippets.exportJson']),
                ...(options.hasSnippets ? rows(['snippets.search', 'snippets.filterScope']) : []),
            ];
        case 'shortcuts':
            return shortcuts.map((shortcut) => ({label: t(shortcut.i18nKey), target: shortcut.id}));
        case 'info':
            return [
                ...rows(['updates', 'followUs', 'support']),
                entry('settings.projectStatus', 'settings.roadmapDesc'),
                entry('taskManager.header.title', 'taskManager.header.description'),
                ...rows(canUpdate ? ['checkNow', 'releaseChannel', 'autoCheckUpdates'] : []),
                ...(canUpdate && hasUpdate ? [entry('update.downloadAndInstall')] : []),
            ];
        case 'plugins':
            return rows([
                'plugins.runtimeTitle',
                'plugins.callTimeout',
                'plugins.shutdownGrace',
                'plugins.searchPlaceholder',
                'plugins.kindFilter',
            ]);
        default: {
            const pluginId = id.slice('plugin:'.length);
            const driver = drivers.find((item) => item.id === pluginId);
            return [
                ...rows(
                    driver?.is_builtin ? [] : ['interpreter', 'callTimeout', 'shutdownGrace'],
                    'settings.plugins.pluginSettings.',
                ),
                ...(driver?.settings ?? []).map((field) => {
                    const text = pluginSettingText(t, pluginId, field);
                    return {...text, target: field.key};
                }),
            ];
        }
    }
}

function normalize(text: string): string {
    return text
        .normalize('NFKD')
        .toLowerCase()
        .replace(/([\p{Script=Latin}\p{Script=Arabic}])\p{M}+/gu, '$1')
        .replaceAll('đ', 'd')
        .normalize('NFC');
}

export function searchSettings<T extends string>(
    query: string,
    categories: readonly {id: T; title: string}[],
    t: TFunction,
    options: SearchOptions,
): SearchGroup<T>[] {
    const terms = normalize(query).trim().split(/\s+/);
    if (!terms[0]) return [];
    const matches = (text: string) => terms.every((term) => text.includes(term));
    const results: SearchGroup<T>[] = [];
    for (const {id, title} of categories) {
        const category = normalize(title);
        const labels: SettingMatch[] = [];
        const descriptions: SettingMatch[] = [];
        for (const item of entriesForTab(id, t, options)) {
            const label = normalize(item.label);
            if (matches(label)) labels.push(item);
            else if (matches(`${category} ${label} ${normalize(item.description ?? '')}`)) {
                descriptions.push(item);
            }
        }
        if (labels.length || descriptions.length || matches(category)) {
            results.push({id, title, entries: [...labels, ...descriptions]});
        }
    }
    return results;
}
