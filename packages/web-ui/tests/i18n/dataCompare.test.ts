import {describe, expect, it} from 'vitest';
import {SUPPORTED_LANGUAGES} from '@/i18n/config';
import en from '@/i18n/locales/en.json';

type Strings = {[key: string]: string | Strings};

const locales = import.meta.glob<{default: typeof en}>('../../src/i18n/locales/*.json', {
    eager: true,
});

/** `path: placeholders` of every string, so two catalogs can be compared at once. */
function shape(strings: Strings, prefix = ''): string[] {
    return Object.entries(strings).flatMap(([key, value]) => {
        if (typeof value !== 'string') return shape(value, `${prefix}${key}.`);
        const placeholders = [...value.matchAll(/{{\w+}}/g)].map(([name]) => name).sort();
        return [`${prefix}${key}: ${value.trim() ? placeholders.join(' ') : 'EMPTY'}`];
    });
}

describe('data compare translations', () => {
    it('covers the registered language catalogs', () => {
        const catalogs = Object.keys(locales).map((path) => path.split('/').pop());
        expect(catalogs.sort()).toEqual(SUPPORTED_LANGUAGES.map(({id}) => id + '.json').sort());
    });

    it.each(Object.entries(locales))('has every string and placeholder in %s', (_, locale) => {
        expect(shape(locale.default.dataCompare)).toEqual(shape(en.dataCompare));
        const {nextDifference, previousDifference} = locale.default.settings.shortcuts;
        expect(nextDifference.trim()).not.toBe('');
        expect(previousDifference.trim()).not.toBe('');
    });
});
