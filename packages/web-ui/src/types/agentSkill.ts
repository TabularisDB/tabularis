export type SkillScope = 'user' | 'project';

export type SkillState =
    'missing' | 'current' | 'update_available' | 'newer' | 'modified' | 'unknown';

export interface SkillTarget {
    destination: string;
    /** Where the write lands when a symlink is on the way. */
    linked_to: string | null;
    state: SkillState;
    /** Absent when there is no record to tell it from. */
    installed_revision: number | null;
    available_revision: number;
    /** Set when the existing file differs from the bundled one. */
    diff: {installed: string; bundled: string} | null;
    /** Other clients whose destination in this scope is the same file. */
    shared_with: string[];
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
