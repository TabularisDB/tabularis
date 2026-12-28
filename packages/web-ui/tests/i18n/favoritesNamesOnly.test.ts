import {describe, expect, it} from 'vitest';
import {SUPPORTED_LANGUAGES} from '@/i18n/config';
import en from '@/i18n/locales/en.json';

const locales = import.meta.glob<typeof en>('@/i18n/locales/*.json', {
    eager: true,
    import: 'default',
});

describe('Saved queries names-only translations', () => {
    it('covers the registered language catalogs', () => {
        const catalogs = Object.keys(locales).map((path) => path.split('/').pop());
        expect(catalogs.sort()).toEqual(SUPPORTED_LANGUAGES.map(({id}) => id + '.json').sort());
    });

    it.each(Object.entries(locales))('%s translates the names-only toggle', (path, locale) => {
        expect(locale.sidebar.favoritesNamesOnly).toMatch(/\S/u);
        if (!path.endsWith('/en.json')) {
            expect(locale.sidebar.favoritesNamesOnly).not.toBe(en.sidebar.favoritesNamesOnly);
        }
    });
});
