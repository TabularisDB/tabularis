import {generateMessageId} from '@lingui/message-utils/generateMessageId';
import i18next from 'i18next';

import migrationManifest from '@/i18n/tolgeeMigrationManifest.json';
import {resolveAutoLanguage} from './language';
import {legacyMessages} from './legacyMessages';
import {dynamicActivate} from './lingui';
import english from './locales/en.json';
import {getOtaIntervalMinutes, isOtaEnabled, refreshFromCdn} from './ota';

const legacyKeys = legacyMessages(english, migrationManifest).map(({key, message, context}) => ({
    key,
    id: generateMessageId(message, context ?? ''),
    variables: new Set(Array.from(message.matchAll(/\{(\w+)\}/g), ([, name]) => name)),
}));

function refreshLocale(locale: string) {
    if (!isOtaEnabled()) return;
    return refreshFromCdn(locale, (messages) => {
        const resources: Record<string, string> = {};
        for (const {key, id, variables} of legacyKeys) {
            const text = messages[id];
            if (!text || /\$t\(|[{}]/.test(text.replace(/\{\w+\}/g, ''))) continue;
            if (Array.from(text.matchAll(/\{(\w+)\}/g)).some(([, name]) => !variables.has(name)))
                continue;
            resources[key] = text.replace(/\{(\w+)\}/g, '{{$1}}');
        }
        if (Object.keys(resources).length) {
            i18next.addResources(locale, 'translation', resources);
            i18next.emit('tolgeeUpdated');
        }
    });
}

export async function startTranslationUpdates(): Promise<() => void> {
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    const currentLocale = () => resolveAutoLanguage(i18next.resolvedLanguage ?? i18next.language);
    const changeLocale = async () => {
        const locale = currentLocale();
        await dynamicActivate(locale);
        if (!stopped && currentLocale() === locale) void refreshLocale(locale);
    };
    const schedule = () => {
        timer = setTimeout(async () => {
            await refreshLocale(currentLocale());
            if (!stopped) schedule();
        }, getOtaIntervalMinutes() * 60_000);
    };
    await changeLocale();
    i18next.on('languageChanged', changeLocale);
    schedule();
    return () => {
        stopped = true;
        i18next.off('languageChanged', changeLocale);
        clearTimeout(timer);
    };
}
