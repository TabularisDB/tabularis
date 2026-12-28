import {describe, expect, it} from 'vitest';
import {mergeLocalAiProviders, usesSavedConnection} from '@/utils/aiProviders';
import type {AiAssistantManifest} from '@/types/ai';

const provider: AiAssistantManifest = {
    id: 'fixture-ai',
    name: 'Fixture AI',
    version: '1.0.0',
    description: 'Local provider',
    kind: 'ai-assistant',
    settings: [],
    ai_assistant: {api_version: 1, authentication: 'none', default_models: []},
};

describe('mergeLocalAiProviders', () => {
    it('shows installed providers offline without treating them as drivers', () => {
        const merged = mergeLocalAiProviders([], [provider]);
        expect(merged).toMatchObject([
            {id: 'fixture-ai', kind: 'ai-assistant', installed_version: '1.0.0'},
        ]);
    });

    it('retains registry update metadata and keeps kind identities separate', () => {
        const local = mergeLocalAiProviders([], [provider])[0];
        const remote = {...local, latest_version: '2.0.0', update_available: true};
        expect(mergeLocalAiProviders([remote], [provider])).toEqual([remote]);
        expect(mergeLocalAiProviders([{...remote, kind: 'driver'}], [provider])).toHaveLength(2);
    });
});

it('never exposes built-in providers as removable or updatable packages', () => {
    const local = mergeLocalAiProviders([], [provider])[0];
    const builtin = {...provider, builtin: true};
    expect(mergeLocalAiProviders([{...local, latest_version: '99.0.0'}], [builtin])).toEqual([]);
    expect(mergeLocalAiProviders([], [builtin])).toEqual([]);
});

describe('assistants declared by a driver plugin', () => {
    const owned: AiAssistantManifest = {
        ...provider,
        id: 'cloud-db',
        ai_assistant: {
            ...provider.ai_assistant,
            authentication: 'api-key',
            connection: {api_key: 'TOKEN', settings: {}},
        },
    };

    it('recognises them by their connection credentials', () => {
        expect(usesSavedConnection(owned)).toBe(true);
        expect(usesSavedConnection(provider)).toBe(false);
        expect(usesSavedConnection(undefined)).toBe(false);
    });

    it('never offers them as packages, so removing one cannot delete the driver', () => {
        expect(mergeLocalAiProviders([], [owned])).toEqual([]);
        const [local] = mergeLocalAiProviders([], [{...provider, id: 'cloud-db'}]);
        const driver = {...local, kind: 'cloud'};
        expect(mergeLocalAiProviders([driver], [owned])).toEqual([driver]);
    });
});
