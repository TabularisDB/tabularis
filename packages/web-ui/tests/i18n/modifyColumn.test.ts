import {describe, expect, it} from 'vitest';
import en from '@/i18n/locales/en.json';

const locales = import.meta.glob<{default: typeof en}>('../../src/i18n/locales/*.json', {
    eager: true,
});

describe('column editor translations', () => {
    it.each(Object.entries(locales))(
        'covers the unknown reference system message in %s',
        (_path, locale) => {
            const {modifyColumn} = locale.default;
            expect(modifyColumn.unknownSrid.trim()).not.toBe('');
        },
    );

    it('translates the unknown reference system message rather than copying English', () => {
        for (const [path, locale] of Object.entries(locales)) {
            if (path.endsWith('/en.json')) continue;
            expect(locale.default.modifyColumn.unknownSrid, path).not.toBe(
                en.modifyColumn.unknownSrid,
            );
        }
    });
});
