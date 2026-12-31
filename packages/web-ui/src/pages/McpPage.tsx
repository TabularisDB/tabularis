import {useCallback, useEffect, useMemo, useState} from 'react';
import {useTranslation} from 'react-i18next';
import clsx from 'clsx';
import {MonacoEditor as Editor} from '@/components/ui/LazyMonaco';
import {Activity, Check, Copy, Cpu, ShieldCheck, Terminal} from 'lucide-react';
import {
    AnthropicIcon,
    AntigravityIcon,
    CursorIcon,
    DevinIcon,
    GrokIcon,
    OpenAIIcon,
} from '@/components/icons/ClientIcons';
import {AiActivityPanel} from '@/components/settings/AiActivityPanel';
import {InstallSkillModal} from '@/components/modals/mcp/InstallSkillModal';
import {McpSafetySection} from '@/components/modals/mcp/McpSafetySection';
import {SkillStatusRow} from '@/components/modals/mcp/SkillStatusRow';
import {useAlert} from '@/hooks/useAlert';
import {useCopyFeedback} from '@/hooks/useCopyFeedback';
import {useEditorTheme} from '@/hooks/useEditorTheme';
import {loadMonacoTheme} from '@/themes/themeUtils';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import type {McpClientStatus} from '@/types/mcp';
import {getMonacoThemeId} from '@/themes/themeRuntime';
import {findSkillClient, SKILL_CLIENTS, type SkillClient} from '@/utils/agentSkill';

type McpPageTab = 'setup' | 'activity' | 'safety';

const ClientIcon = ({clientId, size = 20}: {clientId: string; size?: number}) => {
    switch (clientId) {
        case 'claude':
        case 'claude_code':
            return <AnthropicIcon size={size} />;
        case 'cursor':
            return <CursorIcon size={size} className="text-primary" />;
        case 'windsurf':
            return <DevinIcon size={size} className="text-primary" />;
        case 'antigravity':
            return <AntigravityIcon size={size} />;
        case 'codex':
            return <OpenAIIcon size={size} className="text-[#10a37f]" />;
        case 'grok':
            return <GrokIcon size={size} className="text-primary" />;
        default:
            return <Cpu size={size} />;
    }
};

export function McpPage() {
    const {t} = useTranslation();
    const [tab, setTab] = useState<McpPageTab>('setup');

    const tabs: Array<{
        id: McpPageTab;
        icon: React.ComponentType<{size: number}>;
        label: string;
    }> = [
        {id: 'setup', icon: Cpu, label: t('mcp.tabs.setup')},
        {id: 'activity', icon: Activity, label: t('mcp.tabs.activity')},
        {id: 'safety', icon: ShieldCheck, label: t('mcp.tabs.safety')},
    ];

    return (
        <div className="h-full overflow-auto bg-base">
            <div className="mx-auto flex max-w-6xl flex-col gap-6 p-8">
                <header className="flex flex-col gap-3 border-b border-default pb-5">
                    <div className="flex items-center gap-3">
                        <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-accent-secondary/15 text-accent-secondary">
                            <Cpu size={20} />
                        </div>
                        <div className="min-w-0">
                            <h1 className="text-xl font-semibold text-primary">{t('mcp.title')}</h1>
                            <p className="mt-1 text-sm text-muted">{t('mcp.subtitle')}</p>
                        </div>
                    </div>
                    <p className="max-w-3xl text-sm leading-relaxed text-secondary">
                        {t('mcp.description')}
                    </p>
                </header>

                <div className="flex gap-1 border-b border-default">
                    {tabs.map(({id, icon: Icon, label}) => (
                        <button
                            key={id}
                            onClick={() => setTab(id)}
                            className={clsx(
                                '-mb-px flex items-center gap-2 border-b-2 px-4 py-2 text-sm font-medium transition-colors',
                                tab === id
                                    ? 'border-accent-primary text-primary'
                                    : 'border-transparent text-muted hover:text-primary',
                            )}
                        >
                            <Icon size={14} />
                            {label}
                        </button>
                    ))}
                </div>

                {tab === 'setup' && <McpSetupPanel />}
                {tab === 'activity' && <AiActivityPanel />}
                {tab === 'safety' && (
                    <div className="max-w-4xl">
                        <McpSafetySection />
                    </div>
                )}
            </div>
        </div>
    );
}

function McpSetupPanel() {
    const {t} = useTranslation();
    const editorTheme = useEditorTheme();
    const {showAlert} = useAlert();
    const client = useTabularisClient();
    const [clients, setClients] = useState<McpClientStatus[]>([]);
    const [loading, setLoading] = useState(true);
    const {copied: copiedJson, copy: copyJson} = useCopyFeedback();
    const {copied: copiedCmd, copy: copyCmd} = useCopyFeedback();
    const [selectedClientId, setSelectedClientId] = useState<string | null>(null);

    const [skillClient, setSkillClient] = useState<SkillClient | null>(null);
    const [skillRevision, setSkillRevision] = useState(0);

    const selectedClient = useMemo(
        () => clients.find((client) => client.client_id === selectedClientId) ?? clients[0] ?? null,
        [clients, selectedClientId],
    );

    const jsonValue = useMemo(
        () =>
            JSON.stringify(
                {
                    mcpServers: {
                        tabularis: {
                            command: selectedClient?.executable_path || 'tabularis',
                            args: ['--mcp'],
                        },
                    },
                },
                null,
                2,
            ),
        [selectedClient?.executable_path],
    );

    const cliCommand = useMemo(
        () =>
            selectedClient?.manual_command ||
            `claude mcp add --scope user tabularis ${
                selectedClient?.executable_path || 'tabularis'
            } -- --mcp`,
        [selectedClient?.executable_path, selectedClient?.manual_command],
    );

    const loadStatus = useCallback(async () => {
        try {
            setLoading(true);
            const res = await client.call('get_mcp_status', undefined);
            setClients(res);
            setSelectedClientId((current) => current ?? res[0]?.client_id ?? null);
        } catch (e) {
            console.error(e);
        } finally {
            setLoading(false);
        }
    }, [client]);

    useEffect(() => {
        loadStatus();
    }, [loadStatus]);

    const handleInstall = async (clientId: string) => {
        try {
            const clientName = await client.call('install_mcp_config', {
                clientId,
            });
            showAlert(t('mcp.successMsg', {client: clientName}), {
                kind: 'info',
                title: t('mcp.successTitle'),
            });
            await loadStatus();
        } catch (e) {
            showAlert(String(e), {kind: 'error', title: t('mcp.errorTitle')});
        }
    };

    const isCommandClient = selectedClient?.client_type === 'command';

    // Only the first load: a later refresh must not unmount the skill dialog.
    if (loading && clients.length === 0) {
        return (
            <div className="rounded-lg border border-default bg-surface-secondary/25 py-12 text-center text-sm text-muted">
                {t('mcp.checking')}
            </div>
        );
    }

    return (
        <div className="grid gap-4 lg:grid-cols-[minmax(280px,420px)_minmax(0,1fr)]">
            <section className="space-y-2">
                <h2 className="text-xs font-bold uppercase text-muted">{t('mcp.clients')}</h2>
                <div className="space-y-2">
                    {clients.map((client) => {
                        const skill = findSkillClient(client.client_id);
                        return (
                            <div
                                key={client.client_id}
                                className={clsx(
                                    'rounded-lg border transition-colors',
                                    selectedClient?.client_id === client.client_id
                                        ? 'border-accent-secondary/50 bg-accent-secondary/5'
                                        : 'border-default bg-base hover:border-strong',
                                )}
                            >
                                <div className="flex items-center justify-between">
                                    <button
                                        type="button"
                                        aria-pressed={
                                            selectedClient?.client_id === client.client_id
                                        }
                                        onClick={() => setSelectedClientId(client.client_id)}
                                        className="flex min-w-0 flex-1 items-center gap-3 rounded-lg p-3 text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                                    >
                                        <div className="flex h-8 w-8 shrink-0 items-center justify-center">
                                            <ClientIcon clientId={client.client_id} size={22} />
                                        </div>
                                        <div className="min-w-0">
                                            <div className="flex items-center gap-2 text-sm font-medium text-primary">
                                                <span className="truncate">
                                                    {client.client_name}
                                                </span>
                                                {client.client_type === 'command' && (
                                                    <Terminal
                                                        size={11}
                                                        className="shrink-0 text-muted"
                                                    />
                                                )}
                                            </div>
                                            <div className="mt-0.5 truncate font-mono text-xs text-muted">
                                                {client.config_path ?? t('mcp.notFound')}
                                            </div>
                                        </div>
                                    </button>
                                    {client.installed ? (
                                        <div className="mr-3 flex shrink-0 items-center gap-2 rounded-full border border-accent-success/25 bg-accent-success/10 px-3 py-1 text-xs font-medium text-accent-success">
                                            <Check size={12} />
                                            <span>{t('mcp.installed')}</span>
                                        </div>
                                    ) : (
                                        <button
                                            type="button"
                                            onClick={() => handleInstall(client.client_id)}
                                            className="mr-3 shrink-0 rounded-lg bg-accent-primary px-3 py-1.5 text-xs font-medium text-inverse shadow-lg shadow-accent-primary/20 transition-colors hover:bg-accent-primary/90"
                                        >
                                            {t('mcp.install')}
                                        </button>
                                    )}
                                </div>
                                {skill && (
                                    <SkillStatusRow
                                        clientId={skill.id}
                                        revision={skillRevision}
                                        onInstall={() => setSkillClient(skill)}
                                    />
                                )}
                            </div>
                        );
                    })}
                    {/* Remote Web mode refuses the status call, the manual command still applies. */}
                    {clients.length === 0 &&
                        SKILL_CLIENTS.map((skill) => (
                            <div
                                key={skill.id}
                                className="rounded-lg border border-default bg-base"
                            >
                                <div className="flex items-center gap-3 p-3 text-sm font-medium text-primary">
                                    <div className="flex h-8 w-8 shrink-0 items-center justify-center">
                                        <ClientIcon clientId={skill.id} size={22} />
                                    </div>
                                    {skill.name}
                                </div>
                                <SkillStatusRow
                                    clientId={skill.id}
                                    revision={skillRevision}
                                    onInstall={() => setSkillClient(skill)}
                                />
                            </div>
                        ))}
                </div>
            </section>

            <section className="min-w-0 space-y-2">
                {!selectedClient ? null : !selectedClient.installed ? (
                    <>
                        <h2 className="text-xs font-bold uppercase text-muted">
                            {isCommandClient ? t('mcp.manualCommand') : t('mcp.manualConfig')}
                            {' - '}
                            {selectedClient.client_name}
                        </h2>
                        {isCommandClient ? (
                            <div className="group relative">
                                <div className="rounded-lg border border-default bg-base p-3 pr-10 font-mono text-xs text-secondary break-all">
                                    {cliCommand}
                                </div>
                                <button
                                    onClick={() => copyCmd(cliCommand)}
                                    className="absolute right-2 top-2 rounded bg-surface-secondary p-1.5 text-secondary opacity-0 transition-all hover:text-primary group-hover:opacity-100"
                                >
                                    {copiedCmd ? (
                                        <Check size={13} className="text-accent-success" />
                                    ) : (
                                        <Copy size={13} />
                                    )}
                                </button>
                            </div>
                        ) : (
                            <div className="group relative overflow-hidden rounded-lg border border-default">
                                <Editor
                                    height="220px"
                                    defaultLanguage="json"
                                    theme={getMonacoThemeId(editorTheme.id)}
                                    value={jsonValue}
                                    beforeMount={(monaco) => loadMonacoTheme(editorTheme, monaco)}
                                    options={{
                                        readOnly: true,
                                        minimap: {enabled: false},
                                        lineNumbers: 'off',
                                        scrollBeyondLastLine: false,
                                        folding: false,
                                        domReadOnly: true,
                                        contextmenu: false,
                                        fontSize: 12,
                                        padding: {top: 12, bottom: 12},
                                        wordWrap: 'on',
                                    }}
                                />
                                <button
                                    onClick={() => copyJson(jsonValue)}
                                    className="absolute right-2 top-2 z-10 rounded bg-surface-secondary p-2 text-secondary opacity-0 transition-all hover:text-primary group-hover:opacity-100"
                                >
                                    {copiedJson ? (
                                        <Check size={14} className="text-accent-success" />
                                    ) : (
                                        <Copy size={14} />
                                    )}
                                </button>
                            </div>
                        )}
                        <p className="text-xs text-muted">
                            {isCommandClient
                                ? t('mcp.manualCommandText', {client: selectedClient.client_name})
                                : t('mcp.manualText')}
                        </p>
                    </>
                ) : (
                    <div className="flex min-h-[240px] items-center justify-center rounded-lg border border-default bg-surface-secondary/20 p-6 text-center text-sm text-muted">
                        {t('mcp.installed')}
                    </div>
                )}
            </section>
            {skillClient && (
                <InstallSkillModal
                    client={skillClient}
                    onClose={() => {
                        setSkillClient(null);
                        setSkillRevision((revision) => revision + 1);
                    }}
                />
            )}
        </div>
    );
}
