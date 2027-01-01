import {useCallback, useEffect, useRef, useState} from 'react';
import {useTranslation} from 'react-i18next';
import {Braces, Database, Loader2, Lock, Plug, ShieldCheck, Terminal} from 'lucide-react';
import {useSettings} from '@/hooks/useSettings';
import {
    SettingRow,
    SettingSection,
    SettingToggle,
    SettingButtonGroup,
    SettingNumberInput,
} from '@/components/settings/SettingControls';
import type {McpApprovalMode} from '@/types/ai';
import {useAlert} from '@/hooks/useAlert';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {toggleConnectionOverride} from '@/utils/mcpConnections';

interface ConnectionItem {
    id: string;
    name: string;
}

/// Settings block embedded in McpPage: MCP switch, read-only and approval gate controls.
export function McpSafetySection() {
    const client = useTabularisClient();
    const {showAlert} = useAlert();
    const showAlertRef = useRef(showAlert);
    const {t} = useTranslation();
    const {settings, updateSetting, settingsLoaded = true} = useSettings();
    const [connections, setConnections] = useState<ConnectionItem[]>([]);
    const [connectionsError, setConnectionsError] = useState<string | null>(null);
    const [savingAccess, setSavingAccess] = useState(false);
    const [savingCliAccess, setSavingCliAccess] = useState(false);

    useEffect(() => {
        showAlertRef.current = showAlert;
    }, [showAlert]);

    const loadConnections = useCallback(() => {
        client
            .call('get_connections', undefined)
            .then((list) => {
                setConnections(list.map((c) => ({id: c.id, name: c.name})));
                setConnectionsError(null);
            })
            .catch((error) => {
                const message = String(error);
                setConnectionsError(message);
                showAlertRef.current(message, {kind: 'error'});
            });
    }, [client]);

    useEffect(() => {
        loadConnections();
    }, [loadConnections]);

    const outputFormat = settings.mcpOutputFormat ?? 'json';
    const mcpEnabled = settings.mcpEnabled ?? true;
    const disabledDefault = settings.mcpDisabledDefault ?? false;
    const disabledList = settings.mcpDisabledConnections ?? [];
    const allowedList = settings.mcpAllowedConnections ?? [];
    const connectionAccessList = disabledDefault ? allowedList : disabledList;
    const cliAllowedList = settings.cliAllowedConnections ?? [];
    const readonlyDefault = settings.mcpReadonlyDefault ?? false;
    const overrideList = settings.mcpReadonlyConnections ?? [];
    const approvalMode = (settings.mcpApprovalMode ?? 'writes_only') as McpApprovalMode;
    const approvalTimeout = settings.mcpApprovalTimeoutSeconds ?? 120;
    const preflightExplain = settings.mcpPreflightExplain ?? true;
    const approvalAlwaysOnTop = settings.mcpApprovalAlwaysOnTop ?? true;
    const approvalNotifySound = settings.mcpApprovalNotifySound ?? true;

    // `updateSetting` only logs a failed save. Save first, so the switch never
    // shows MCP as off while clients still have access. One save at
    // a time, so a slow earlier one cannot undo a later click.
    const toggleMcpEnabled = async (enabled: boolean) => {
        if (savingAccess) return;
        setSavingAccess(true);
        try {
            await client.call('save_config', {config: {mcpEnabled: enabled}});
            await updateSetting('mcpEnabled', enabled, {alreadySaved: true});
        } catch (error) {
            showAlert(String(error), {kind: 'error'});
        } finally {
            setSavingAccess(false);
        }
    };

    const toggleConnection = (id: string) => {
        updateSetting('mcpReadonlyConnections', toggleConnectionOverride(overrideList, id));
    };

    const toggleConnectionAccess = (id: string) => {
        if (disabledDefault) {
            updateSetting('mcpAllowedConnections', toggleConnectionOverride(allowedList, id));
        } else {
            updateSetting('mcpDisabledConnections', toggleConnectionOverride(disabledList, id));
        }
    };

    const toggleCliConnectionAccess = async (id: string) => {
        if (savingCliAccess || !settingsLoaded) return;
        const allowed = !cliAllowedList.includes(id);
        setSavingCliAccess(true);
        try {
            // Persist first: updateSetting catches save failures, which would
            // leave the checkbox showing access the CLI does not actually have.
            // The backend reads the current list under its write lock, so a
            // stale window cannot restore a grant revoked in another window.
            const next = await client.call('set_cli_connection_access', {
                connectionId: id,
                allowed,
            });
            await updateSetting('cliAllowedConnections', next, {alreadySaved: true});
        } catch (error) {
            showAlert(String(error), {kind: 'error'});
        } finally {
            setSavingCliAccess(false);
        }
    };

    return (
        <>
            <SettingSection
                title={t('mcp.safety.accessTitle')}
                icon={<Plug size={14} className="text-accent" />}
            >
                <SettingRow
                    label={t('mcp.safety.accessEnabled')}
                    description={t('mcp.safety.accessEnabledDesc')}
                >
                    <div className="flex items-center gap-2">
                        {savingAccess && (
                            <span role="status" aria-label={t('common.loading')}>
                                <Loader2
                                    size={14}
                                    className="animate-spin text-accent"
                                    aria-hidden="true"
                                />
                            </span>
                        )}
                        <SettingToggle checked={mcpEnabled} onChange={toggleMcpEnabled} />
                    </div>
                </SettingRow>
            </SettingSection>

            <SettingSection
                title={t('mcp.output.title')}
                icon={<Braces size={14} className="text-accent" />}
            >
                <SettingRow
                    label={t('mcp.output.formatLabel')}
                    description={t('mcp.output.formatDescription')}
                >
                    <SettingButtonGroup
                        value={outputFormat}
                        onChange={(value) => updateSetting('mcpOutputFormat', value)}
                        options={[
                            {value: 'json', label: 'JSON'},
                            {value: 'toon', label: 'TOON'},
                        ]}
                        mono
                    />
                </SettingRow>
            </SettingSection>

            <SettingSection
                title={t('mcp.safety.connectionAccessTitle')}
                icon={<Database size={14} className="text-accent" />}
            >
                <SettingRow
                    label={t('mcp.safety.connectionAccessDefault')}
                    description={t('mcp.safety.connectionAccessDefaultDesc')}
                >
                    <SettingToggle
                        checked={disabledDefault}
                        onChange={(v) => updateSetting('mcpDisabledDefault', v)}
                    />
                </SettingRow>

                {connections.length > 0 && (
                    <SettingRow
                        label={
                            disabledDefault
                                ? t('mcp.safety.allowedConnectionsList')
                                : t('mcp.safety.disabledConnectionsList')
                        }
                        description={
                            disabledDefault
                                ? t('mcp.safety.allowedConnectionsListDesc')
                                : t('mcp.safety.disabledConnectionsListDesc')
                        }
                        vertical
                    >
                        <div className="space-y-1.5 max-h-48 overflow-auto pr-2">
                            {connections.map((c) => {
                                const checked = connectionAccessList.includes(c.id);
                                return (
                                    <label
                                        key={c.id}
                                        className="flex items-center gap-2 text-sm text-secondary cursor-pointer hover:text-primary"
                                    >
                                        <input
                                            type="checkbox"
                                            checked={checked}
                                            onChange={() => toggleConnectionAccess(c.id)}
                                            className="accent-accent-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                                        />
                                        <span className="font-mono text-xs">{c.name}</span>
                                    </label>
                                );
                            })}
                        </div>
                    </SettingRow>
                )}

                {connectionsError && (
                    <div
                        role="alert"
                        className="mt-2 flex items-center justify-between gap-3 rounded-md border border-accent-error/20 bg-accent-error/10 px-3 py-2 text-xs text-accent-error"
                    >
                        <span className="break-words">{connectionsError}</span>
                        <button
                            type="button"
                            onClick={() => {
                                setConnectionsError(null);
                                loadConnections();
                            }}
                            className="shrink-0 rounded border border-accent-error/20 bg-accent-error/15 px-2.5 py-1 font-medium text-accent-error hover:bg-accent-error/25 transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                        >
                            {t('sidebar.retry')}
                        </button>
                    </div>
                )}
            </SettingSection>

            <SettingSection
                title={t('mcp.safety.cliAccessTitle')}
                icon={<Terminal size={14} className="text-accent" />}
            >
                <SettingRow
                    label={t('mcp.safety.cliAccessList')}
                    description={t('mcp.safety.cliAccessDesc')}
                    vertical
                >
                    {savingCliAccess && (
                        <span role="status" aria-label={t('common.loading')}>
                            <Loader2
                                size={14}
                                className="animate-spin text-accent"
                                aria-hidden="true"
                            />
                        </span>
                    )}
                    {connections.length > 0 && (
                        <div className="space-y-1.5 max-h-48 overflow-auto pr-2">
                            {connections.map((c) => (
                                <label
                                    key={c.id}
                                    className="flex items-center gap-2 text-sm text-secondary cursor-pointer hover:text-primary"
                                >
                                    <input
                                        type="checkbox"
                                        checked={cliAllowedList.includes(c.id)}
                                        onChange={() => toggleCliConnectionAccess(c.id)}
                                        aria-label={`${t('mcp.safety.cliAccessTitle')}: ${c.name}`}
                                        disabled={savingCliAccess || !settingsLoaded}
                                        className="accent-accent-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                                    />
                                    <span className="font-mono text-xs">{c.name}</span>
                                </label>
                            ))}
                        </div>
                    )}
                </SettingRow>
            </SettingSection>

            <SettingSection
                title={t('mcp.safety.readOnlyTitle')}
                icon={<Lock size={14} className="text-accent-warning" />}
            >
                <SettingRow
                    label={t('mcp.safety.readOnlyDefault')}
                    description={t('mcp.safety.readOnlyDefaultDesc')}
                >
                    <SettingToggle
                        checked={readonlyDefault}
                        onChange={(v) => updateSetting('mcpReadonlyDefault', v)}
                    />
                </SettingRow>

                {connections.length > 0 && (
                    <SettingRow
                        label={
                            readonlyDefault
                                ? t('mcp.safety.allowList')
                                : t('mcp.safety.readOnlyList')
                        }
                        description={
                            readonlyDefault
                                ? t('mcp.safety.allowListDesc')
                                : t('mcp.safety.readOnlyListDesc')
                        }
                        vertical
                    >
                        <div className="space-y-1.5 max-h-48 overflow-auto pr-2">
                            {connections.map((c) => {
                                const checked = overrideList.includes(c.id);
                                return (
                                    <label
                                        key={c.id}
                                        className="flex items-center gap-2 text-sm text-secondary cursor-pointer hover:text-primary"
                                    >
                                        <input
                                            type="checkbox"
                                            checked={checked}
                                            onChange={() => toggleConnection(c.id)}
                                            className="accent-accent-primary"
                                        />
                                        <span className="font-mono text-xs">{c.name}</span>
                                    </label>
                                );
                            })}
                        </div>
                    </SettingRow>
                )}
            </SettingSection>

            <SettingSection
                title={t('mcp.safety.approvalTitle')}
                icon={<ShieldCheck size={14} className="text-accent-secondary" />}
            >
                <SettingRow
                    label={t('mcp.safety.approvalMode')}
                    description={t('mcp.safety.approvalModeDesc')}
                >
                    <SettingButtonGroup<McpApprovalMode>
                        value={approvalMode}
                        onChange={(v) => updateSetting('mcpApprovalMode', v)}
                        options={[
                            {value: 'off', label: t('mcp.safety.modeOff')},
                            {value: 'writes_only', label: t('mcp.safety.modeWritesOnly')},
                            {value: 'all', label: t('mcp.safety.modeAll')},
                        ]}
                    />
                </SettingRow>

                <SettingRow
                    label={t('mcp.safety.approvalTimeout')}
                    description={t('mcp.safety.approvalTimeoutDesc')}
                >
                    <SettingNumberInput
                        value={approvalTimeout}
                        onChange={(v) => updateSetting('mcpApprovalTimeoutSeconds', v ?? 120)}
                        min={10}
                        max={600}
                        suffix={t('settings.seconds')}
                        fallback={120}
                    />
                </SettingRow>

                <SettingRow
                    label={t('mcp.safety.preflightExplain')}
                    description={t('mcp.safety.preflightExplainDesc')}
                >
                    <SettingToggle
                        checked={preflightExplain}
                        onChange={(v) => updateSetting('mcpPreflightExplain', v)}
                    />
                </SettingRow>

                <SettingRow
                    label={t('mcp.safety.undoCapture')}
                    description={t('mcp.safety.undoCaptureDesc')}
                >
                    <SettingToggle
                        checked={settings.mcpUndoCapture ?? true}
                        onChange={(v) => updateSetting('mcpUndoCapture', v)}
                    />
                </SettingRow>

                <SettingRow
                    label={t('mcp.safety.approvalAlwaysOnTop')}
                    description={t('mcp.safety.approvalAlwaysOnTopDesc')}
                >
                    <SettingToggle
                        checked={approvalAlwaysOnTop}
                        onChange={(v) => updateSetting('mcpApprovalAlwaysOnTop', v)}
                    />
                </SettingRow>

                <SettingRow
                    label={t('mcp.safety.approvalNotifySound')}
                    description={t('mcp.safety.approvalNotifySoundDesc')}
                >
                    <SettingToggle
                        checked={approvalNotifySound}
                        onChange={(v) => updateSetting('mcpApprovalNotifySound', v)}
                    />
                </SettingRow>
            </SettingSection>
        </>
    );
}
