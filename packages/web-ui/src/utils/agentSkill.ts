import type {SkillScope, SkillState} from '@/types/agentSkill';

export const SKILL_NAME = 'tabularis-database';
export const SKILL_SOURCE_URL =
    'https://github.com/TabularisDB/tabularis/blob/main/skills/tabularis-database/SKILL.md';
export const SKILL_GUIDE_URL = 'https://github.com/TabularisDB/tabularis/issues/2177';
/** Matches `SANDBOXED_HOME_ERROR` in `agent_skill.rs`. */
export const SKILL_SANDBOX_ERROR = 'SKILL_SANDBOXED_HOME';

export interface SkillClient {
    id: string;
    name: string;
    /** Agent name understood by `npx skills`. */
    agent: string;
    /** Where the manual command writes, for sessions that cannot inspect the host. */
    paths: Record<SkillScope, string>;
}

const path = (folder: string) => `${folder}/skills/${SKILL_NAME}/SKILL.md`;

const client = (id: string, name: string, agent: string, user: string, project: string) => ({
    id,
    name,
    agent,
    paths: {user: path(`~/${user}`), project: path(project)},
});

export const SKILL_CLIENTS: readonly SkillClient[] = [
    client('claude_code', 'Claude Code', 'claude-code', '.claude', '.claude'),
    client('codex', 'Codex', 'codex', '.agents', '.agents'),
    client('cursor', 'Grok Build (Cursor)', 'cursor', '.agents', '.agents'),
];

export function findSkillClient(clientId: string): SkillClient | undefined {
    return SKILL_CLIENTS.find((candidate) => candidate.id === clientId);
}

export function skillClientNames(clientIds: string[]): string {
    return clientIds.map((id) => findSkillClient(id)?.name ?? id).join(', ');
}

/** Replacing these loses content Tabularis cannot vouch for, so the user has to say so. */
export function needsReplaceChoice(state: SkillState): boolean {
    return state === 'modified' || state === 'unknown' || state === 'newer';
}

/** The i18n key of what the status row offers for a state. */
export function skillActionKey(state: SkillState | 'unavailable' | undefined): string {
    if (state === 'update_available') return 'mcp.skill.update';
    if (state && state !== 'unavailable' && needsReplaceChoice(state)) return 'mcp.skill.review';
    return 'mcp.skill.install';
}

/** `--copy` keeps the skill in this agent's folder instead of linking a shared one. */
export function buildSkillCommand(agent: string, scope: SkillScope): string {
    const command = `npx skills add TabularisDB/tabularis --skill ${SKILL_NAME} --agent ${agent} --copy`;
    return scope === 'user' ? `${command} --global` : command;
}
