import {describe, expect, it} from 'vitest';
import {buildSkillCommand, findSkillClient, SKILL_CLIENTS} from '@/utils/agentSkill';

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
});
