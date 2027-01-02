import {describe, expect, it} from 'vitest';
import {
    buildSkillCommand,
    findSkillClient,
    needsReplaceChoice,
    skillActionKey,
    SKILL_CLIENTS,
    skillClientNames,
} from '@/utils/agentSkill';

const base = 'npx skills add TabularisDB/tabularis --skill tabularis-database';

describe('agentSkill', () => {
    describe('buildSkillCommand', () => {
        it.each(['claude-code', 'codex', 'cursor'])('targets only %s', (agent) => {
            expect(buildSkillCommand(agent, 'project')).toBe(`${base} --agent ${agent} --copy`);
            expect(buildSkillCommand(agent, 'user')).toBe(
                `${base} --agent ${agent} --copy --global`,
            );
        });
    });

    describe('findSkillClient', () => {
        it('knows where the manual command writes for each client', () => {
            expect(SKILL_CLIENTS.map(({id, paths}) => [id, paths.user, paths.project])).toEqual(
                [
                    ['claude_code', '.claude'],
                    ['codex', '.agents'],
                    ['cursor', '.agents'],
                ].map(([id, folder]) => [
                    id,
                    `~/${folder}/skills/tabularis-database/SKILL.md`,
                    `${folder}/skills/tabularis-database/SKILL.md`,
                ]),
            );
            expect(findSkillClient('codex')?.agent).toBe('codex');
        });

        it('has no skill for other clients', () => {
            expect(findSkillClient('windsurf')).toBeUndefined();
            expect(findSkillClient('')).toBeUndefined();
        });
    });

    describe('states', () => {
        it('asks for a choice only when content may be lost', () => {
            expect(
                (['missing', 'current', 'update_available'] as const).map(needsReplaceChoice),
            ).toEqual([false, false, false]);
            expect((['modified', 'unknown', 'newer'] as const).map(needsReplaceChoice)).toEqual([
                true,
                true,
                true,
            ]);
        });

        it('offers install, update or review', () => {
            expect(skillActionKey(undefined)).toBe('mcp.skill.install');
            expect(skillActionKey('unavailable')).toBe('mcp.skill.install');
            expect(skillActionKey('current')).toBe('mcp.skill.install');
            expect(skillActionKey('update_available')).toBe('mcp.skill.update');
            expect(skillActionKey('modified')).toBe('mcp.skill.review');
        });

        it('names clients, keeping an id it does not know', () => {
            expect(skillClientNames(['claude_code', 'codex', 'other'])).toBe(
                'Claude Code, Codex, other',
            );
        });
    });
});
