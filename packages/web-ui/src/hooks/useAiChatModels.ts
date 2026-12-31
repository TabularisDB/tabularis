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
    // Match the backend's first-listed ChatGPT default so the effort belongs
    // to the exact model used for the request, even with no saved slug.
    const defaultModel =
        settings.aiModel || (settings.aiProvider === 'chatgpt' ? catalog?.chatgpt[0]?.slug : '');
    const value = override ?? chatModelId(settings.aiProvider ?? '', defaultModel ?? '');
    const selected = choices.get(value);
    const [efforts, setEfforts] = useState<Record<string, string>>({});
    const levels = (selected?.levels ?? []).map((id) => ({
        id,
        label: t(`ai.modelPicker.${id}`, {defaultValue: id}),
        isDefault: id === selected?.defaultLevel,
    }));
    // A provider can change the supported levels after a catalog refresh.
    const overrideLevel = levels.find((level) => level.id === efforts[value]);
    const current = overrideLevel ?? levels.find((level) => level.isDefault);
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
        levels,
        effort: current?.id,
        reasoningEffort: overrideLevel?.id,
        source: current ? `${selected?.label} · ${current.label}` : selected?.label,
        setEffort: (id: string) => setEfforts((previous) => ({...previous, [value]: id})),
        choices,
        value: selected ? value : null,
        ...menu,
        setOverride,
        loading: !catalog && !error,
    };
}
