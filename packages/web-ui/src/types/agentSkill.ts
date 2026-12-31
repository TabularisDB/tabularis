export type SkillScope = 'user' | 'project';

export interface SkillTarget {
    destination: string;
    /** Where the write lands when a symlink is on the way. */
    linked_to: string | null;
    state: 'missing' | 'current' | 'different';
    existing_digest: string | null;
}

export interface SkillInstallResult {
    outcome: 'installed' | 'unchanged' | 'replaced' | 'conflict';
    target: SkillTarget;
}

export interface SkillRequest {
    clientId: string;
    scope: SkillScope;
    projectDir?: string;
}
