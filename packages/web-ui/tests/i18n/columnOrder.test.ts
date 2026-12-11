import {describe, expect, it} from 'vitest';
import {SUPPORTED_LANGUAGES} from '@/i18n/language';
import en from '@/i18n/locales/en.json';

const locales = import.meta.glob<typeof en>('@/i18n/locales/*.json', {
    eager: true,
    import: 'default',
});

const keys = ['moveLeft', 'moveRight', 'moveUp', 'moveDown', 'reset'] as const;

describe('Column order translations', () => {
    it('covers the registered language catalogs', () => {
        const catalogs = Object.keys(locales).map((path) => path.split('/').pop());
        expect(catalogs.sort()).toEqual(SUPPORTED_LANGUAGES.map(({id}) => id + '.json').sort());
    });

    it.each(Object.entries(locales))(
        '%s translates the moves for both layouts',
        (path, {dataGrid}) => {
            for (const key of keys) {
                expect(dataGrid.columnOrder[key], key).toMatch(/\S/u);
                if (!path.endsWith('/en.json')) {
                    expect(dataGrid.columnOrder[key], key).not.toBe(en.dataGrid.columnOrder[key]);
                }
            }
        },
    );
});
