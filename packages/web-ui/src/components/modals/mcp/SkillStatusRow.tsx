import {useEffect, useState} from 'react';
import {useTranslation} from 'react-i18next';
import {usePlatformCapabilities} from '@/hooks/usePlatformCapabilities';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import type {SkillTarget} from '@/types/agentSkill';
import {skillActionKey, skillClientNames} from '@/utils/agentSkill';

interface SkillStatusRowProps {
    clientId: string;
    /** Changes whenever the file may have changed, to read it again. */
    revision: number;
    onInstall: () => void;
}

/** The skill's own status and action, kept apart from the MCP configuration. */
export function SkillStatusRow({clientId, revision, onInstall}: SkillStatusRowProps) {
    const {t} = useTranslation();
    const client = useTabularisClient();
    const platform = usePlatformCapabilities();
    const inspectable = platform.negotiation.environment !== 'browser';
    const [target, setTarget] = useState<SkillTarget | 'unavailable' | null>(null);

    useEffect(() => {
        if (!inspectable) return;
        let stale = false;
        client
            .call('inspect_agent_skill', {clientId, scope: 'user'})
            .then((result) => {
                if (!stale) setTarget(result);
            })
            .catch(() => {
                if (!stale) setTarget('unavailable');
            });
        return () => {
            stale = true;
        };
    }, [client, clientId, inspectable, revision]);

    const found = target === 'unavailable' ? null : target;
    const state = target === 'unavailable' ? target : target?.state;
    const installedRevision = found?.installed_revision;

    return (
        <div className="flex items-center justify-between gap-3 border-t border-default px-3 py-2">
            <span className="min-w-0 text-xs text-muted">
                {t('mcp.skill.label')}
                {state && (
                    <span
                        className={
                            state === 'current'
                                ? 'text-accent-success'
                                : state === 'update_available'
                                  ? 'text-accent-warning'
                                  : 'text-secondary'
                        }
                    >
                        {' · '}
                        {t(`mcp.skill.status.${state}`)}
                    </span>
                )}
                {installedRevision != null && (
                    <span> · {t('mcp.skill.revision', {revision: installedRevision})}</span>
                )}
                {found && found.shared_with.length > 0 && (
                    <span className="block">
                        {t('mcp.skill.sharedWith', {
                            clients: skillClientNames(found.shared_with),
                        })}
                    </span>
                )}
            </span>
            <button
                type="button"
                onClick={onInstall}
                className="shrink-0 rounded-lg border border-strong px-3 py-1.5 text-xs font-medium text-primary transition-colors hover:bg-surface-secondary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
            >
                {t(skillActionKey(state))}
            </button>
        </div>
    );
}
