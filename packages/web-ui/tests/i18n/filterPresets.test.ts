import {describe, expect, it} from 'vitest';
import {SUPPORTED_LANGUAGES} from '@/i18n/config';
import en from '@/i18n/locales/en.json';

const locales = import.meta.glob<typeof en>('@/i18n/locales/*.json', {
    eager: true,
    import: 'default',
});

type PresetKey = keyof typeof en.toolbar.filterPresets;
const keys = Object.keys(en.toolbar.filterPresets) as PresetKey[];

const placeholders = (text: string): string[] =>
    [...text.matchAll(/\{\{(\w+)\}\}/gu)].map(([, name]) => name).sort();

describe('Filter preset translations', () => {
    it('covers the registered language catalogs', () => {
        const catalogs = Object.keys(locales).map((path) => path.split('/').pop());
        expect(catalogs.sort()).toEqual(SUPPORTED_LANGUAGES.map(({id}) => id + '.json').sort());
    });

    it.each(Object.entries(locales))('%s translates every preset string', (path, {toolbar}) => {
        for (const key of keys) {
            const text = toolbar.filterPresets[key];
            expect(text, key).toMatch(/\S/u);
            expect(placeholders(text), key).toEqual(placeholders(en.toolbar.filterPresets[key]));
            if (!path.endsWith('/en.json')) {
                expect(text, key).not.toBe(en.toolbar.filterPresets[key]);
            }
        }
    });
});
