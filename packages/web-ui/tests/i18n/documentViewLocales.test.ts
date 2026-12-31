import {describe, expect, it} from 'vitest';
import en from '@/i18n/locales/en.json';

type Locale = Pick<typeof en, 'documentView' | 'editor'>;

const locales = import.meta.glob<Locale>('@/i18n/locales/*.json', {eager: true, import: 'default'});

/** The `{{name}}` placeholders of a text, in any order. */
const placeholders = (text: string) => (text.match(/\{\{\w+\}\}/g) ?? []).sort();

describe('Documents view locales', () => {
    it.each(Object.entries(locales))('%s has every text of the view', (_, locale) => {
        expect(locale.editor.resultChart.viewDocuments).toBeTruthy();
        expect(Object.keys(locale.documentView ?? {}).sort()).toEqual(
            Object.keys(en.documentView).sort(),
        );
        for (const [key, text] of Object.entries(en.documentView)) {
            const translated = locale.documentView[key as keyof typeof en.documentView];
            expect(placeholders(translated)).toEqual(placeholders(text));
        }
    });
});
