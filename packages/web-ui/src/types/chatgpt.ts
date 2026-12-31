export interface ChatGptProfile {
    id: string;
    label: string;
    email: string | null;
    connected: boolean;
    sharing: boolean;
}

export interface ChatGptSession {
    activeProfileId: string | null;
    profiles: ChatGptProfile[];
}

export interface ChatGptModel {
    slug: string;
    displayName: string;
    supportedReasoningLevels?: {effort: string}[] | null;
    defaultReasoningLevel?: string | null;
}
