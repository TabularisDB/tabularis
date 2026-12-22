import type {TabularisClient} from '@/api/client';
import type {Settings} from '@/contexts/SettingsContext';
import type {AiAssistantManifest, AiProviderModels} from '@/types/ai';
import type {ChatGptModel} from '@/types/chatgpt';
import {getProviderLabel} from '@/utils/settingsUI';

interface ChatCatalog {
    configured: AiAssistantManifest[];
    models: AiProviderModels;
    chatgpt: ChatGptModel[];
}

async function chatGptModels(client: TabularisClient) {
    const session = await client.call('get_chatgpt_session', undefined);
    const active = session.profiles.find((profile) => profile.id === session.activeProfileId);
    if (!active?.connected || !active.sharing) return [];
    return client.call('get_chatgpt_models', undefined);
}

export async function loadChatCatalog(
    client: TabularisClient,
    providers: AiAssistantManifest[],
    desktop: boolean,
): Promise<ChatCatalog> {
    const [available, models, chatgpt] = await Promise.all([
        Promise.all(
            providers.map(async ({id, ai_assistant}) => {
                if (ai_assistant.authentication === 'none' || ai_assistant.optional_api_key)
                    return true;
                const status = await client
                    .call('check_ai_key_status', {provider: id})
                    .catch(() => null);
                return status?.configured ?? false;
            }),
        ),
        providers.length
            ? client.call('get_ai_models', {forceRefresh: false}).catch(() => ({}))
            : {},
        desktop ? chatGptModels(client).catch(() => []) : [],
    ]);
    return {configured: providers.filter((_, index) => available[index]), models, chatgpt};
}

export function chatModelId(provider: string, model: string) {
    // A provider can publish the same model id as another provider.
    return JSON.stringify([provider, model]);
}

export function chatModelChoices(
    settings: Pick<Settings, 'aiProvider' | 'aiModel' | 'aiCustomModels' | 'plugins'>,
    catalog: ChatCatalog | null,
    defaultLabel: string,
) {
    const choices = new Map<
        string,
        {
            provider: string;
            model: string;
            label: string;
            name: string;
            displayName: string;
            levels?: string[];
            defaultLevel?: string | null;
        }
    >();
    const add = (
        provider: string,
        name: string,
        model: string,
        displayName = model,
        info?: ChatGptModel,
    ) => {
        choices.set(chatModelId(provider, model), {
            provider,
            model,
            displayName: displayName || defaultLabel,
            ...(info && {
                levels: [
                    ...new Set(
                        info.supportedReasoningLevels?.map(({effort}) => effort).filter(Boolean),
                    ),
                ],
                defaultLevel: info.defaultReasoningLevel,
            }),
            label: `${name} · ${displayName || defaultLabel}`,
            name,
        });
    };
    const {aiProvider, aiModel} = settings;
    // Keep an explicit default usable while discovery is pending or unavailable.
    if (!catalog && aiProvider && aiProvider !== 'chatgpt') {
        add(aiProvider, getProviderLabel(aiProvider), aiModel ?? '');
    }
    for (const {id, name, settings: fields, ai_assistant} of catalog?.configured ?? []) {
        const values = settings.plugins?.[id]?.settings;
        if (
            fields.some(
                (field) =>
                    field.required && !String(values?.[field.key] ?? field.default ?? '').trim(),
            )
        )
            continue;
        if (id === aiProvider) add(id, name, aiModel ?? '');
        const explicit = values?.model;
        const models = [
            ...(typeof explicit === 'string' ? [explicit] : []),
            ...(settings.aiCustomModels?.[id] ?? []),
            ...(catalog?.models[id] ?? ai_assistant.default_models),
        ];
        for (const model of models) {
            if (model.trim()) add(id, name, model);
        }
    }
    for (const info of catalog?.chatgpt ?? []) {
        add('chatgpt', 'ChatGPT', info.slug, info.displayName, info);
    }
    return choices;
}
