import {useState, useCallback, useEffect, useMemo} from 'react';
import {useTranslation} from 'react-i18next';
import {choosePlatformServerPath} from '@/platform/dialogs';
import {FolderOpen, Check, RotateCcw, ExternalLink, Loader2} from 'lucide-react';
import {useSettings} from '@/hooks/useSettings';
import {useDatabase} from '@/hooks/useDatabase';
import {useDrivers} from '@/hooks/useDrivers';
import {useConnectionCatalogue} from '@/hooks/useConnectionCatalogue';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {usePlatformCapabilities} from '@/hooks/usePlatformCapabilities';
import {NodeRuntimeSection} from './NodeRuntimeSection';
import {SettingSection, SettingRow} from './SettingControls';
import {Select} from '@/components/ui/Select';
import {SlotAnchor} from '@/components/ui/SlotAnchor';
import {
    resolvePluginConfig,
    getDisplayInterpreter,
    withCallTimeoutOverride,
    resolveEffectiveCallTimeout,
    withShutdownGraceOverride,
    resolveEffectiveShutdownGrace,
    MAX_PLUGIN_CALL_TIMEOUT_SECONDS,
    MAX_PLUGIN_SHUTDOWN_GRACE_SECONDS,
    MIN_PLUGIN_SHUTDOWN_GRACE_SECONDS,
    resolveSettingsWithDefaults,
    validateSettings,
} from '@/utils/pluginConfig';
import {nodeChoiceOf, withNodeChoice, withoutNodeRuntimeCode} from '@/utils/nodeRuntime';
import {PLUGIN_INSTALL_DEADLINE_MS} from '@/api/pluginLifecycle';
import {toErrorMessage} from '@/utils/errors';
import {findConnectionsForDrivers} from '@/utils/connectionManager';
import {buildPluginIssueUrl, resolvePluginRepoUrl} from '@/utils/pluginIssueReport';
import {APP_VERSION} from '@/version';
import type {PluginManifest, PluginNodeRuntime, PluginSettingDefinition} from '@/types/plugins';

interface PluginSettingsPageProps {
    pluginId: string;
}

export function PluginSettingsPage({pluginId}: PluginSettingsPageProps) {
    const client = useTabularisClient();
    const {allDrivers} = useDrivers();
    const [manifest, setManifest] = useState<PluginManifest | undefined>(() =>
        allDrivers.find((d) => d.id === pluginId),
    );
    const [loading, setLoading] = useState(!manifest);

    useEffect(() => {
        if (manifest) return;
        client
            .call('get_plugin_manifest', {pluginId})
            .then((m) => setManifest(m))
            .catch(() => setManifest(undefined))
            .finally(() => setLoading(false));
    }, [client, pluginId, manifest]);

    if (loading) {
        return <div className="text-sm text-muted py-4">Loading...</div>;
    }

    return <PluginSettingsForm pluginId={pluginId} manifest={manifest} />;
}

/* ── Inner form (mounted fresh via key={pluginId} from parent) ── */

interface PluginSettingsFormProps {
    pluginId: string;
    manifest: PluginManifest | undefined;
}

function PluginSettingsForm({pluginId, manifest}: PluginSettingsFormProps) {
    const {t} = useTranslation();
    const {settings, updateSetting} = useSettings();
    const {openConnectionIds, connectionDataMap, disconnect} = useDatabase();
    const {allDrivers, installedPlugins, refresh: refreshDrivers} = useDrivers();
    const {registry: catalogueRegistry} = useConnectionCatalogue();
    const client = useTabularisClient();
    const platform = usePlatformCapabilities();

    const isBuiltin = manifest?.is_builtin === true;
    const currentConfig = settings.plugins?.[pluginId];
    const [interpreter, setInterpreter] = useState(getDisplayInterpreter(currentConfig));
    const [nodeChoice, setNodeChoice] = useState(() => nodeChoiceOf(currentConfig));
    /** `null` when the plugin does not run on Node.js, `undefined` until that is known. */
    const [nodeRuntime, setNodeRuntime] = useState<PluginNodeRuntime | null | undefined>(
        isBuiltin ? null : undefined,
    );
    const [startError, setStartError] = useState<string | null>(null);
    const [callTimeout, setCallTimeout] = useState(
        currentConfig?.callTimeoutSeconds?.toString() ?? '',
    );
    const [shutdownGrace, setShutdownGrace] = useState(
        currentConfig?.shutdownGraceSeconds?.toString() ?? '',
    );
    const globalCallTimeout = resolveEffectiveCallTimeout(
        settings.pluginCallTimeoutSeconds,
        undefined,
    );
    const globalShutdownGrace = resolveEffectiveShutdownGrace(
        settings.pluginShutdownGraceSeconds,
        undefined,
    );
    const definitions = useMemo(() => manifest?.settings ?? [], [manifest]);
    const [dynamicValues, setDynamicValues] = useState<Record<string, unknown>>(() =>
        resolveSettingsWithDefaults(definitions, currentConfig?.settings),
    );
    const [errors, setErrors] = useState<Record<string, string>>({});
    const [saved, setSaved] = useState(false);
    const [saving, setSaving] = useState(false);

    const loadNodeRuntime = useCallback(async () => {
        if (isBuiltin) return;
        try {
            const runtime = await client.call('get_plugin_node_runtime', {pluginId});
            setNodeRuntime(runtime ?? null);
        } catch {
            setNodeRuntime(null);
        }
    }, [client, isBuiltin, pluginId]);
    useEffect(() => void loadNodeRuntime(), [loadNodeRuntime]);

    const getSettingLabel = useCallback(
        (def: PluginSettingDefinition) =>
            t(`settings.plugins.pluginSettings.builtin.${pluginId}.${def.key}.label`, {
                defaultValue: def.label,
            }),
        [pluginId, t],
    );

    const getSettingDescription = useCallback(
        (def: PluginSettingDefinition) =>
            def.description
                ? t(`settings.plugins.pluginSettings.builtin.${pluginId}.${def.key}.description`, {
                      defaultValue: def.description,
                  })
                : undefined,
        [pluginId, t],
    );

    const handleBrowse = async () => {
        const selected = await choosePlatformServerPath(platform);
        if (selected) setInterpreter(selected);
    };

    const handleDynamicChange = useCallback((key: string, value: unknown) => {
        setDynamicValues((prev) => ({...prev, [key]: value}));
        setErrors((prev) => {
            if (!prev[key]) return prev;
            const next = {...prev};
            delete next[key];
            return next;
        });
        setSaved(false);
    }, []);

    const handleResetField = useCallback(
        (def: PluginSettingDefinition) => {
            if (def.default === undefined) return;
            handleDynamicChange(def.key, def.default);
        },
        [handleDynamicChange],
    );

    const handleSave = useCallback(async () => {
        if (saving) return;
        const validationErrors = validateSettings(definitions, dynamicValues);
        if (Object.keys(validationErrors).length > 0) {
            const errorMessages: Record<string, string> = {};
            for (const [key, label] of Object.entries(validationErrors)) {
                errorMessages[key] = t('settings.plugins.pluginSettings.fieldRequired', {label});
            }
            setErrors(errorMessages);
            return;
        }

        setSaving(true);
        setSaved(false);
        setStartError(null);
        try {
            const interpreterConfig = nodeRuntime
                ? withNodeChoice(currentConfig, nodeChoice, interpreter)
                : resolvePluginConfig(currentConfig, interpreter);
            if (nodeRuntime) setNodeChoice(nodeChoiceOf(interpreterConfig));
            const baseConfig = withShutdownGraceOverride(
                withCallTimeoutOverride(interpreterConfig, callTimeout),
                shutdownGrace,
            );
            const mergedSettings =
                definitions.length > 0
                    ? {...(baseConfig.settings ?? {}), ...dynamicValues}
                    : baseConfig.settings;

            const config = {...baseConfig, settings: mergedSettings};
            const current = settings.plugins ?? {};
            const nextPlugins = {...current, [pluginId]: config};
            await updateSetting('plugins', nextPlugins);

            const isRunning = allDrivers.some((d) => d.id === pluginId);
            // Enabled, but without a Node.js it could not start.
            const waitsForNode =
                !!nodeRuntime &&
                (settings.activeExternalDrivers?.includes(pluginId) ??
                    installedPlugins.some((plugin) => plugin.id === pluginId));
            if (isBuiltin) {
                const toDisconnect = findConnectionsForDrivers(
                    openConnectionIds,
                    connectionDataMap,
                    [pluginId],
                );
                await Promise.all(toDisconnect.map((connectionId) => disconnect(connectionId)));
            } else if (isRunning || waitsForNode) {
                try {
                    await client.call('disable_plugin', {pluginId});
                    await client.call(
                        'enable_plugin',
                        {pluginId},
                        {deadlineMs: PLUGIN_INSTALL_DEADLINE_MS},
                    );
                } catch (error) {
                    // The settings are saved; saving again retries the start.
                    if (nodeRuntime) setStartError(toErrorMessage(error));
                }
                refreshDrivers();
                await loadNodeRuntime();
            }

            setSaved(true);
        } finally {
            setSaving(false);
        }
    }, [
        saving,
        definitions,
        dynamicValues,
        interpreter,
        nodeChoice,
        nodeRuntime,
        loadNodeRuntime,
        callTimeout,
        shutdownGrace,
        currentConfig,
        settings.plugins,
        settings.activeExternalDrivers,
        installedPlugins,
        updateSetting,
        pluginId,
        allDrivers,
        refreshDrivers,
        client,
        t,
        isBuiltin,
        openConnectionIds,
        connectionDataMap,
        disconnect,
    ]);

    // "Report a plugin issue" — a standing link for problems found later,
    // unrelated to a migration moment (that path uses migration-failure.yml
    // instead; this one targets bug_report.yml). repoUrl comes from the
    // registry catalogue, not the driver manifest, which has no repo_url field.
    const registryEntry = catalogueRegistry.find((p) => p.id === pluginId);
    const repoUrl = resolvePluginRepoUrl(pluginId, registryEntry?.repo_url);
    const handleReportIssue = useCallback(() => {
        if (!repoUrl) return;
        const installed = installedPlugins.find((p) => p.id === pluginId);
        const url = buildPluginIssueUrl({
            pluginId,
            pluginVersion: installed?.version ?? manifest?.version ?? 'unknown',
            repoUrl,
            appVersion: APP_VERSION,
            os: navigator.platform,
            template: 'bug-report',
        });
        void platform.openExternalUrl(url);
    }, [pluginId, repoUrl, installedPlugins, manifest?.version, platform]);

    const renderField = (def: PluginSettingDefinition) => {
        const value = dynamicValues[def.key];
        const inputClass =
            'bg-base border-default text-primary placeholder:text-muted focus:border-focus/50 focus:outline-none';
        const canReset = def.default !== undefined;
        const isDefaultValue = canReset && Object.is(value, def.default);

        const resetButton = canReset ? (
            <button
                type="button"
                onClick={() => handleResetField(def)}
                disabled={isDefaultValue}
                className="inline-flex items-center justify-center w-8 h-8 border border-default rounded-md text-muted hover:text-primary hover:border-strong disabled:opacity-50 disabled:cursor-not-allowed transition-colors shrink-0"
                title={t('settings.plugins.pluginSettings.resetToDefault')}
                aria-label={t('settings.plugins.pluginSettings.resetToDefault')}
            >
                <RotateCcw size={12} />
            </button>
        ) : null;

        if (def.type === 'boolean') {
            return (
                <div className="flex items-center gap-3">
                    <input
                        type="checkbox"
                        checked={typeof value === 'boolean' ? value : false}
                        onChange={(e) => handleDynamicChange(def.key, e.target.checked)}
                        className="w-4 h-4 accent-accent-primary"
                    />
                    {resetButton}
                </div>
            );
        }

        if (def.type === 'select' && def.options && def.options.length > 0) {
            return (
                <div className="flex items-start gap-2">
                    <div className="flex-1 min-w-0">
                        <Select
                            value={typeof value === 'string' ? value : null}
                            options={def.options}
                            onChange={(v) => handleDynamicChange(def.key, v)}
                            hasError={!!errors[def.key]}
                        />
                    </div>
                    {resetButton}
                </div>
            );
        }

        if (def.type === 'number') {
            return (
                <div className="flex items-start gap-2">
                    <input
                        autoCorrect="off"
                        autoCapitalize="off"
                        autoComplete="off"
                        spellCheck={false}
                        type="number"
                        value={typeof value === 'number' ? value : ''}
                        onChange={(e) =>
                            handleDynamicChange(
                                def.key,
                                e.target.value === '' ? undefined : Number(e.target.value),
                            )
                        }
                        className={`w-full border rounded-lg px-3 py-2 text-sm ${inputClass}`}
                    />
                    {resetButton}
                </div>
            );
        }

        return (
            <div className="flex items-start gap-2">
                <input
                    autoCorrect="off"
                    autoCapitalize="off"
                    autoComplete="off"
                    spellCheck={false}
                    type="text"
                    value={typeof value === 'string' ? value : ''}
                    onChange={(e) => handleDynamicChange(def.key, e.target.value)}
                    className={`w-full border rounded-lg px-3 py-2 text-sm ${inputClass}`}
                />
                {resetButton}
            </div>
        );
    };

    const interpreterField = (
        <div className="flex gap-2">
            <input
                autoCorrect="off"
                autoCapitalize="off"
                autoComplete="off"
                spellCheck={false}
                type="text"
                value={interpreter}
                aria-label={t(
                    nodeRuntime
                        ? 'settings.plugins.nodeRuntime.choices.custom'
                        : 'settings.plugins.pluginSettings.interpreter',
                )}
                placeholder={
                    nodeRuntime
                        ? '/usr/local/bin/node'
                        : t('settings.plugins.pluginSettings.interpreterPlaceholder')
                }
                onChange={(e) => {
                    setInterpreter(e.target.value);
                    setSaved(false);
                }}
                className="flex-1 bg-base border border-default rounded-lg px-3 py-2 text-sm text-primary placeholder:text-muted focus:outline-none focus:border-focus/50"
            />
            {platform.negotiation.environment === 'tauri' && (
                <button
                    onClick={handleBrowse}
                    className="flex items-center gap-1.5 px-3 py-2 bg-surface-secondary hover:bg-surface-tertiary border border-default rounded-lg text-sm text-secondary hover:text-primary transition-colors"
                >
                    <FolderOpen size={15} />
                    {t('settings.plugins.pluginSettings.browse')}
                </button>
            )}
        </div>
    );

    return (
        <div>
            {/* Header */}
            <div className="mb-6 flex items-start justify-between gap-3">
                <div>
                    <h2 className="text-lg font-semibold text-primary">
                        {manifest?.name ?? pluginId}
                    </h2>
                    <p className="text-xs text-muted font-mono mt-0.5">{pluginId}</p>
                </div>
                {!isBuiltin && repoUrl && (
                    <button
                        onClick={handleReportIssue}
                        className="flex items-center gap-1.5 px-3 py-1.5 text-xs text-secondary hover:text-accent border border-default hover:border-accent-primary/50 rounded-lg transition-colors shrink-0"
                    >
                        <ExternalLink size={12} />
                        {t('settings.plugins.pluginSettings.reportIssue')}
                    </button>
                )}
            </div>

            {nodeRuntime && (
                <NodeRuntimeSection
                    pluginId={pluginId}
                    runtime={nodeRuntime}
                    choice={nodeChoice}
                    onChoose={(choice) => {
                        setNodeChoice(choice);
                        setSaved(false);
                    }}
                    starting={saving}
                    error={startError && withoutNodeRuntimeCode(startError)}
                >
                    {interpreterField}
                </NodeRuntimeSection>
            )}

            {nodeRuntime === null && !isBuiltin && (
                <SettingSection
                    title={t('settings.plugins.pluginSettings.interpreter')}
                    description={t('settings.plugins.pluginSettings.interpreterDesc')}
                >
                    <div className="py-3">{interpreterField}</div>
                </SettingSection>
            )}

            {!isBuiltin && (
                <SettingSection
                    title={t('settings.plugins.pluginSettings.callTimeout')}
                    description={t('settings.plugins.pluginSettings.callTimeoutDesc')}
                >
                    <div className="py-3 flex items-center gap-2">
                        <input
                            autoCorrect="off"
                            autoCapitalize="off"
                            autoComplete="off"
                            spellCheck={false}
                            type="number"
                            min={0}
                            max={MAX_PLUGIN_CALL_TIMEOUT_SECONDS}
                            step={1}
                            value={callTimeout}
                            aria-label={t('settings.plugins.pluginSettings.callTimeout')}
                            placeholder={t(
                                'settings.plugins.pluginSettings.callTimeoutPlaceholder',
                                {seconds: globalCallTimeout},
                            )}
                            onChange={(e) => {
                                setCallTimeout(e.target.value);
                                setSaved(false);
                            }}
                            className="w-56 bg-base border border-default rounded-lg px-3 py-2 text-sm text-primary placeholder:text-muted focus:outline-none focus:border-focus/50"
                        />
                        <span className="text-sm text-muted">{t('settings.seconds')}</span>
                        {callTimeout !== '' && (
                            <button
                                type="button"
                                onClick={() => {
                                    setCallTimeout('');
                                    setSaved(false);
                                }}
                                className="inline-flex items-center justify-center w-8 h-8 border border-default rounded-md text-muted hover:text-primary hover:border-strong transition-colors shrink-0"
                                title={t('settings.plugins.pluginSettings.callTimeoutInherit')}
                                aria-label={t('settings.plugins.pluginSettings.callTimeoutInherit')}
                            >
                                <RotateCcw size={12} />
                            </button>
                        )}
                    </div>
                </SettingSection>
            )}

            {!isBuiltin && (
                <SettingSection
                    title={t('settings.plugins.pluginSettings.shutdownGrace')}
                    description={t('settings.plugins.pluginSettings.shutdownGraceDesc')}
                >
                    <div className="py-3 flex items-center gap-2">
                        <input
                            autoCorrect="off"
                            autoCapitalize="off"
                            autoComplete="off"
                            spellCheck={false}
                            type="number"
                            min={MIN_PLUGIN_SHUTDOWN_GRACE_SECONDS}
                            max={MAX_PLUGIN_SHUTDOWN_GRACE_SECONDS}
                            step={1}
                            value={shutdownGrace}
                            aria-label={t('settings.plugins.pluginSettings.shutdownGrace')}
                            placeholder={t(
                                'settings.plugins.pluginSettings.shutdownGracePlaceholder',
                                {seconds: globalShutdownGrace},
                            )}
                            onChange={(e) => {
                                setShutdownGrace(e.target.value);
                                setSaved(false);
                            }}
                            className="w-56 bg-base border border-default rounded-lg px-3 py-2 text-sm text-primary placeholder:text-muted focus:outline-none focus:border-focus/50"
                        />
                        <span className="text-sm text-muted">{t('settings.seconds')}</span>
                        {shutdownGrace !== '' && (
                            <button
                                type="button"
                                onClick={() => {
                                    setShutdownGrace('');
                                    setSaved(false);
                                }}
                                className="inline-flex items-center justify-center w-8 h-8 border border-default rounded-md text-muted hover:text-primary hover:border-strong transition-colors shrink-0"
                                title={t('settings.plugins.pluginSettings.shutdownGraceInherit')}
                                aria-label={t(
                                    'settings.plugins.pluginSettings.shutdownGraceInherit',
                                )}
                            >
                                <RotateCcw size={12} />
                            </button>
                        )}
                    </div>
                </SettingSection>
            )}

            {/* Plugin UI extension slot */}
            <SlotAnchor
                name="settings.plugin.before_settings"
                context={{targetPluginId: pluginId}}
                className="flex flex-col gap-2 mb-6"
            />

            {/* Dynamic settings */}
            {definitions.length > 0 && (
                <SettingSection title={t('settings.plugins.pluginSettings.title')}>
                    {definitions.map((def) => (
                        <div key={def.key}>
                            <SettingRow
                                label={`${getSettingLabel(def)}${def.required ? ' *' : ''}`}
                                description={getSettingDescription(def)}
                                vertical={def.type !== 'boolean'}
                            >
                                {renderField(def)}
                            </SettingRow>
                            {errors[def.key] && (
                                <p className="text-xs text-accent-error -mt-2 mb-2 pl-0.5">
                                    {errors[def.key]}
                                </p>
                            )}
                        </div>
                    ))}
                </SettingSection>
            )}

            {/* Save */}
            <div className="flex items-center gap-3 pt-2">
                <button
                    onClick={handleSave}
                    disabled={saving}
                    aria-busy={saving}
                    className="inline-flex items-center gap-2 px-4 py-2 bg-accent-primary hover:bg-accent-primary/90 text-inverse rounded-lg text-sm font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                >
                    {saving && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
                    {t('common.save')}
                </button>
                {saved && (
                    <span className="text-xs text-accent-success flex items-center gap-1">
                        <Check size={12} />
                        {t('settings.plugins.pluginSettings.saved')}
                    </span>
                )}
            </div>
        </div>
    );
}
