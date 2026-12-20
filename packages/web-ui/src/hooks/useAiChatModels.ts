import {useEffect, useMemo, useState} from 'react';
import {useTranslation} from 'react-i18next';
import {useAiProviders} from '@/hooks/useAiProviders';
import {usePlatformCapabilities} from '@/hooks/usePlatformCapabilities';
import {useSettings} from '@/hooks/useSettings';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {chatModelChoices, chatModelId, loadChatCatalog} from '@/utils/aiChatModels';

export function useAiChatModels() {
    const {t} = useTranslation();
    const client = useTabularisClient();
    const {settings} = useSettings();
    const desktop = usePlatformCapabilities().negotiation.environment === 'tauri';
    const {providers, loading, error} = useAiProviders();
    const [catalog, setCatalog] = useState<Awaited<ReturnType<typeof loadChatCatalog>> | null>(
        null,
    );
    const [override, setOverride] = useState<string | null>(null);

    useEffect(() => {
        if (loading || (error && !providers.length && !desktop)) return;
        let active = true;
        void loadChatCatalog(client, providers, desktop).then((next) => {
            if (active) setCatalog(next);
        });
        return () => {
            active = false;
        };
    }, [client, desktop, providers, loading, error]);

    const choices = useMemo(
        () => chatModelChoices(settings, catalog, t('settings.ai.defaultModel')),
        [settings, catalog, t],
    );
    // Never route a request to a different provider if a selected model disappears.
    const value = override ?? chatModelId(settings.aiProvider ?? '', settings.aiModel ?? '');
    const selected = choices.get(value);
    const menu = useMemo(
        () => ({
            options: Array.from(choices.keys()),
            labels: Object.fromEntries(Array.from(choices, ([key, choice]) => [key, choice.label])),
            icons: new Map(providers.map(({id, icon}) => [id, icon])),
        }),
        [choices, providers],
    );
    return {
        selected,
        choices,
        value: selected ? value : null,
        ...menu,
        setOverride,
        loading: !catalog && !error,
    };
}
