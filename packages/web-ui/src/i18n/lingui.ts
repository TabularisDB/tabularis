import {i18n, type Messages} from '@lingui/core';

import {messages as english} from '@/locales/en/messages';

export {i18n};

const catalogs = import.meta.glob<{messages: Messages}>('../locales/*/messages.ts');
let request = 0;

export async function dynamicActivate(locale: string): Promise<void> {
    const current = ++request;
    const selected = await catalogs[`../locales/${locale}/messages.ts`]?.();
    if (current !== request) return;
    i18n.loadAndActivate({locale, messages: {...english, ...selected?.messages}});
}
