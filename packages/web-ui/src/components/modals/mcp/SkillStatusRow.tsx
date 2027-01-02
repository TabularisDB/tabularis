import {useEffect, useState} from 'react';
import {useTranslation} from 'react-i18next';
import {usePlatformCapabilities} from '@/hooks/usePlatformCapabilities';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import type {SkillTarget} from '@/types/agentSkill';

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
    const [state, setState] = useState<SkillTarget['state'] | 'unknown' | null>(null);

    useEffect(() => {
        if (!inspectable) return;
        let stale = false;
        client
            .call('inspect_agent_skill', {clientId, scope: 'user'})
            .then((target) => {
                if (!stale) setState(target.state);
            })
            .catch(() => {
                if (!stale) setState('unknown');
            });
        return () => {
            stale = true;
        };
    }, [client, clientId, inspectable, revision]);

    return (
        <div className="flex items-center justify-between gap-3 border-t border-default px-3 py-2">
            <span className="min-w-0 text-xs text-muted">
                {t('mcp.skill.label')}
                {state && (
                    <span
                        className={state === 'current' ? 'text-accent-success' : 'text-secondary'}
                    >
                        {' · '}
                        {t(`mcp.skill.status.${state}`)}
                    </span>
                )}
            </span>
            <button
                type="button"
                onClick={onInstall}
                className="shrink-0 rounded-lg border border-strong px-3 py-1.5 text-xs font-medium text-primary transition-colors hover:bg-surface-secondary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
            >
                {t('mcp.skill.install')}
            </button>
        </div>
    );
}
