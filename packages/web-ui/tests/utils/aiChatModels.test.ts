import {describe, expect, it, vi} from 'vitest';
import type {TabularisClient} from '@/api/client';
import type {AiAssistantManifest} from '@/types/ai';
import {chatModelChoices, chatModelId, loadChatCatalog} from '@/utils/aiChatModels';

const local: AiAssistantManifest = {
    id: 'local',
    name: 'Local',
    description: '',
    kind: 'ai-assistant',
    version: '1',
    settings: [],
    ai_assistant: {api_version: 1, authentication: 'none', default_models: ['fallback']},
};
const keyed: AiAssistantManifest = {
    ...local,
    id: 'cloud',
    name: 'Cloud',
    ai_assistant: {...local.ai_assistant, authentication: 'api-key'},
};
const settings = {aiProvider: local.id, aiModel: 'saved'};

describe('AI chat models', () => {
    it('keeps the saved model while discovering models and distinguishes identical model ids', () => {
        const saved = chatModelId('local', 'saved');
        expect(chatModelChoices(settings, null, 'Default').get(saved)?.model).toBe('saved');
        const choices = chatModelChoices(
            {...settings, aiCustomModels: {local: ['custom', 'shared']}},
            {
                configured: [local, keyed],
                models: {local: ['shared'], cloud: ['shared']},
                chatgpt: [],
            },
            'Default',
        );
        expect(choices.size).toBe(4);
        expect(choices.get(saved)?.label).toBe('Local · saved');
        expect(choices.get(chatModelId('local', 'shared'))?.provider).toBe('local');
        expect(choices.get(chatModelId('cloud', 'shared'))?.provider).toBe('cloud');
    });

    it('skips missing credentials and required settings and retains custom endpoints offline', async () => {
        const optional: AiAssistantManifest = {
            ...keyed,
            id: 'custom',
            settings: [{key: 'base_url', label: 'URL', type: 'string', required: true}],
            ai_assistant: {...keyed.ai_assistant, optional_api_key: true, default_models: []},
        };
        const call = vi.fn(async (command: string) => {
            if (command === 'check_ai_key_status') return {configured: false};
            throw new Error('Offline');
        });
        const catalog = await loadChatCatalog(
            {call} as unknown as TabularisClient,
            [local, keyed, optional],
            false,
        );
        expect(call).toHaveBeenCalledTimes(2);
        expect(call).toHaveBeenCalledWith('get_ai_models', {forceRefresh: false});
        expect(call).toHaveBeenCalledWith('check_ai_key_status', {provider: keyed.id});
        const plugins = {custom: {settings: {model: 'private'}}};
        expect(chatModelChoices({...settings, plugins}, catalog, 'Default').size).toBe(2);
        const configured = chatModelChoices(
            {
                ...settings,
                plugins: {custom: {settings: {model: 'private', base_url: 'http://localhost'}}},
            },
            catalog,
            'Default',
        );
        expect(configured.get(chatModelId('custom', 'private'))?.provider).toBe('custom');
        expect(configured.has(chatModelId('cloud', 'fallback'))).toBe(false);
    });

    it('only lists ChatGPT models for the active desktop profile with sharing enabled', async () => {
        const profile = {id: 'p', connected: true, sharing: false};
        const call = vi.fn(async (command: string) => {
            if (command === 'get_chatgpt_session')
                return {activeProfileId: 'p', profiles: [profile]};
            return [{slug: 'slug', displayName: 'Friendly'}];
        });
        const client = {call} as unknown as TabularisClient;
        expect((await loadChatCatalog(client, [], false)).chatgpt).toEqual([]);
        expect(call).not.toHaveBeenCalled();
        expect((await loadChatCatalog(client, [], true)).chatgpt).toEqual([]);
        expect(call).toHaveBeenCalledTimes(1);
        profile.sharing = true;
        const catalog = await loadChatCatalog(client, [], true);
        const choices = chatModelChoices(settings, catalog, 'Default');
        expect(choices.get(chatModelId('chatgpt', 'slug'))?.label).toBe('ChatGPT · Friendly');
    });
});
