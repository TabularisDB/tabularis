import {useCallback, useEffect, useId, useRef, useState} from 'react';
import {useTranslation} from 'react-i18next';
import {AlertTriangle, BookOpen, Check, Copy, Loader2, X} from 'lucide-react';
import {CellDiffEditor} from '@/components/ui/CellDiffEditor';
import {Modal} from '@/components/ui/Modal';
import {useCopyFeedback} from '@/hooks/useCopyFeedback';
import {useDialogFocus} from '@/hooks/useDialogFocus';
import {usePlatformCapabilities} from '@/hooks/usePlatformCapabilities';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import type {SkillScope, SkillTarget} from '@/types/agentSkill';
import {
    buildSkillCommand,
    needsReplaceChoice,
    SKILL_GUIDE_URL,
    SKILL_NAME,
    SKILL_SANDBOX_ERROR,
    SKILL_SOURCE_URL,
    skillClientNames,
    type SkillClient,
} from '@/utils/agentSkill';

interface InstallSkillModalProps {
    client: SkillClient;
    onClose: () => void;
}

const SCOPES: SkillScope[] = ['user', 'project'];

const FOCUS_RING =
    'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus';

/** Mounted only while open, so every opening starts from a clean state. */
export function InstallSkillModal({client: skillClient, onClose}: InstallSkillModalProps) {
    const {t} = useTranslation();
    const client = useTabularisClient();
    const platform = usePlatformCapabilities();
    // A browser session must never write on the server in place of the user's machine.
    const manualOnly = platform.negotiation.environment === 'browser';

    const [scope, setScope] = useState<SkillScope>('user');
    const [projectDir, setProjectDir] = useState('');
    const [target, setTarget] = useState<SkillTarget | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [replace, setReplace] = useState(false);
    const [installed, setInstalled] = useState(false);
    const [busy, setBusy] = useState(false);
    // Bumped by every folder choice, so choosing the same one reads it again.
    const [attempt, setAttempt] = useState(0);
    const {copied, copy} = useCopyFeedback();

    const titleId = useId();
    const projectId = useId();
    const dialogRef = useRef<HTMLDivElement>(null);
    const closeRef = useRef<HTMLButtonElement>(null);
    const initialFocus = useCallback(() => closeRef.current, []);
    useDialogFocus(true, dialogRef, initialFocus);

    const needsProject = scope === 'project' && !projectDir;

    useEffect(() => {
        if (manualOnly || needsProject) return;
        let stale = false;
        client
            .call('inspect_agent_skill', {
                clientId: skillClient.id,
                scope,
                ...(scope === 'project' ? {projectDir} : {}),
            })
            .then((result) => {
                if (!stale) setTarget(result);
            })
            .catch((cause) => {
                if (!stale) setError(String(cause));
            });
        return () => {
            stale = true;
        };
    }, [client, skillClient.id, scope, projectDir, attempt, manualOnly, needsProject]);

    // Everything known about the previous destination is void for a new one.
    const resetTarget = () => {
        setTarget(null);
        setError(null);
        setReplace(false);
        setInstalled(false);
    };

    const chooseProject = async () => {
        try {
            const chosen = await platform.chooseServerPath({
                kind: 'directory',
                title: t('mcp.skill.projectFolder'),
            });
            if (!chosen) return;
            resetTarget();
            setProjectDir(chosen.reference);
            setAttempt((count) => count + 1);
        } catch (cause) {
            setError(String(cause));
        }
    };

    const install = async () => {
        if (!target) return;
        setBusy(true);
        setError(null);
        try {
            const result = await client.call('install_agent_skill', {
                clientId: skillClient.id,
                scope,
                ...(scope === 'project' ? {projectDir} : {}),
                reviewedPath: target.linked_to ?? target.destination,
                // A clean update is approved by the button itself.
                ...((replace || target.state === 'update_available') && target.existing_digest
                    ? {replaceDigest: target.existing_digest}
                    : {}),
            });
            setTarget(result.target);
            setReplace(false);
            setInstalled(result.outcome === 'installed' || result.outcome === 'replaced');
        } catch (cause) {
            setError(String(cause));
        } finally {
            setBusy(false);
        }
    };

    const update = target?.state === 'update_available';
    const conflict = !!target && needsReplaceChoice(target.state);
    const canInstall =
        !busy && !needsProject && !!target && target.state !== 'current' && (!conflict || replace);
    const action = update
        ? t('mcp.skill.update')
        : conflict
          ? t('mcp.skill.replace')
          : t('mcp.skill.install');
    const command = buildSkillCommand(skillClient.agent, scope);
    // Without an inspected target, show where the manual command writes.
    const destination =
        manualOnly || error
            ? (target?.destination ?? skillClient.paths[scope])
            : (target?.destination ?? (needsProject ? t('mcp.skill.chooseProject') : '…'));
    const close = () => {
        if (!busy) onClose();
    };

    return (
        <Modal isOpen onClose={close}>
            <div
                ref={dialogRef}
                role="dialog"
                aria-modal="true"
                aria-labelledby={titleId}
                aria-busy={busy || undefined}
                className="flex max-h-[90vh] w-[600px] max-w-[95vw] flex-col overflow-hidden rounded-xl border border-strong bg-elevated shadow-2xl"
            >
                <div className="flex items-center justify-between border-b border-default bg-base p-4">
                    <div className="flex items-center gap-3">
                        <div className="rounded-lg bg-accent-secondary/15 p-2 text-accent-secondary">
                            <BookOpen size={20} />
                        </div>
                        <h2 id={titleId} className="text-lg font-semibold text-primary">
                            {t('mcp.skill.title')}
                        </h2>
                    </div>
                    <button
                        type="button"
                        onClick={close}
                        disabled={busy}
                        aria-label={t('common.close')}
                        className={`text-secondary transition-colors hover:text-primary disabled:opacity-50 ${FOCUS_RING}`}
                    >
                        <X size={20} />
                    </button>
                </div>

                <div className="space-y-4 overflow-y-auto p-6 text-sm text-secondary">
                    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2">
                        <dt className="text-muted">{t('mcp.skill.client')}</dt>
                        <dd className="text-primary">{skillClient.name}</dd>
                        <dt className="text-muted">{t('mcp.skill.source')}</dt>
                        <dd>
                            <button
                                type="button"
                                onClick={() => platform.openExternalUrl(SKILL_SOURCE_URL)}
                                className={`font-mono text-xs text-accent underline ${FOCUS_RING}`}
                            >
                                {SKILL_NAME}/SKILL.md
                            </button>
                            {!manualOnly && (
                                <span className="ml-2 text-xs text-muted">
                                    {t('mcp.skill.bundled')}
                                </span>
                            )}
                        </dd>
                        {target && target.state !== 'missing' && (
                            <>
                                <dt className="text-muted">{t('mcp.skill.installedRevision')}</dt>
                                <dd className="text-primary">
                                    {target.installed_revision ?? t('mcp.skill.noRevision')}
                                </dd>
                            </>
                        )}
                        {target && (
                            <>
                                <dt className="text-muted">{t('mcp.skill.availableRevision')}</dt>
                                <dd className="text-primary">{target.available_revision}</dd>
                            </>
                        )}
                    </dl>
                    {target && <p className="text-xs text-muted">{t('mcp.skill.compatibility')}</p>}

                    <fieldset className="space-y-1">
                        <legend className="mb-1 text-xs font-bold uppercase text-muted">
                            {t('mcp.skill.scope')}
                        </legend>
                        {SCOPES.map((option) => (
                            <label key={option} className="flex items-center gap-2 text-primary">
                                <input
                                    type="radio"
                                    className={FOCUS_RING}
                                    name="skill-scope"
                                    checked={scope === option}
                                    disabled={busy}
                                    onChange={() => {
                                        resetTarget();
                                        setScope(option);
                                    }}
                                />
                                {t(`mcp.skill.scopes.${option}`)}
                            </label>
                        ))}
                    </fieldset>

                    {scope === 'project' && !manualOnly && (
                        <div>
                            <label
                                htmlFor={projectId}
                                className="mb-1 block text-xs font-bold uppercase text-muted"
                            >
                                {t('mcp.skill.projectFolder')}
                            </label>
                            <div className="flex gap-2">
                                <input
                                    id={projectId}
                                    type="text"
                                    readOnly
                                    value={projectDir}
                                    className="min-w-0 flex-1 rounded-lg border border-strong bg-base px-3 py-2 font-mono text-xs text-primary focus:border-focus focus:outline-none"
                                />
                                <button
                                    type="button"
                                    onClick={chooseProject}
                                    disabled={busy}
                                    className={`rounded-lg border border-strong px-3 py-2 text-sm text-primary hover:bg-surface-secondary disabled:opacity-50 ${FOCUS_RING}`}
                                >
                                    {t('mcp.skill.browse')}
                                </button>
                            </div>
                        </div>
                    )}

                    <div>
                        <div className="mb-1 text-xs font-bold uppercase text-muted">
                            {t('mcp.skill.destination')}
                        </div>
                        <div className="break-all rounded-lg border border-default bg-base p-3 font-mono text-xs text-primary">
                            {destination}
                        </div>
                        {target?.linked_to && (
                            <p role="alert" className="mt-1 break-all text-xs text-accent-warning">
                                {t('mcp.skill.linked', {path: target.linked_to})}
                            </p>
                        )}
                        {target && target.shared_with.length > 0 && (
                            <p className="mt-1 text-xs text-accent-warning">
                                {t('mcp.skill.sharedNote', {
                                    clients: skillClientNames(target.shared_with),
                                })}
                            </p>
                        )}
                    </div>

                    {target?.diff && (
                        <div>
                            <div className="mb-1 text-xs font-bold uppercase text-muted">
                                {t('mcp.skill.changes')}
                            </div>
                            <div className="h-60 overflow-hidden rounded-lg border border-default">
                                <CellDiffEditor
                                    original={target.diff.installed}
                                    modified={target.diff.bundled}
                                    language="plaintext"
                                    readOnly
                                />
                            </div>
                        </div>
                    )}

                    {update && (
                        <p role="status" className="text-primary">
                            {t('mcp.skill.notice.update_available')}
                        </p>
                    )}

                    {conflict && (
                        <div className="space-y-2 rounded-lg border border-accent-warning/25 bg-accent-warning/10 p-3">
                            <p role="alert" className="flex gap-2 text-primary">
                                <AlertTriangle
                                    size={16}
                                    className="mt-0.5 shrink-0 text-accent-warning"
                                />
                                {t(`mcp.skill.notice.${target.state}`)}
                            </p>
                            <label className="flex items-center gap-2 text-primary">
                                <input
                                    type="checkbox"
                                    className={FOCUS_RING}
                                    checked={replace}
                                    disabled={busy}
                                    onChange={(event) => setReplace(event.target.checked)}
                                />
                                {t('mcp.skill.replaceConfirm')}
                            </label>
                        </div>
                    )}

                    <div aria-live="polite">
                        {target?.state === 'current' && (
                            <p className="flex items-center gap-2 text-accent-success">
                                <Check size={16} />
                                {installed
                                    ? t('mcp.skill.done', {client: skillClient.name})
                                    : t('mcp.skill.alreadyInstalled')}
                            </p>
                        )}
                        {error && (
                            <p className="break-words text-accent-error">
                                {error.includes(SKILL_SANDBOX_ERROR)
                                    ? t('mcp.skill.sandboxed', {
                                          scope: t('mcp.skill.scopes.project'),
                                      })
                                    : error}
                            </p>
                        )}
                    </div>

                    {(manualOnly || error) && (
                        <div className="space-y-2">
                            <p>
                                {t(
                                    scope === 'project'
                                        ? 'mcp.skill.manualProject'
                                        : 'mcp.skill.manualUser',
                                )}
                            </p>
                            <div className="flex items-start gap-2 rounded-lg border border-default bg-base p-3">
                                <code className="min-w-0 flex-1 select-all break-all font-mono text-xs">
                                    {command}
                                </code>
                                <button
                                    type="button"
                                    onClick={() => copy(command)}
                                    aria-label={t('mcp.skill.copy')}
                                    className={`rounded bg-surface-secondary p-1.5 hover:text-primary ${FOCUS_RING}`}
                                >
                                    {copied ? (
                                        <Check size={13} className="text-accent-success" />
                                    ) : (
                                        <Copy size={13} />
                                    )}
                                </button>
                            </div>
                            <button
                                type="button"
                                onClick={() => platform.openExternalUrl(SKILL_GUIDE_URL)}
                                className={`text-accent underline ${FOCUS_RING}`}
                            >
                                {t('mcp.skill.guide')}
                            </button>
                        </div>
                    )}

                    <p className="text-xs text-muted">{t('mcp.skill.accessNote')}</p>
                </div>

                <div className="flex justify-end gap-3 border-t border-default bg-base/50 p-4">
                    <button
                        ref={closeRef}
                        type="button"
                        onClick={close}
                        disabled={busy}
                        className={`px-4 py-2 text-sm text-secondary transition-colors hover:text-primary disabled:opacity-50 ${FOCUS_RING}`}
                    >
                        {manualOnly || target?.state === 'current'
                            ? t('common.close')
                            : t('common.cancel')}
                    </button>
                    {!manualOnly && (
                        <button
                            type="button"
                            onClick={install}
                            disabled={!canInstall}
                            className={`flex items-center gap-2 rounded-lg bg-accent-primary px-4 py-2 text-sm font-medium text-inverse transition-colors hover:bg-accent-primary/90 disabled:cursor-not-allowed disabled:opacity-50 ${FOCUS_RING}`}
                        >
                            {busy && <Loader2 size={14} className="animate-spin" />}
                            {action}
                        </button>
                    )}
                </div>
            </div>
        </Modal>
    );
}
