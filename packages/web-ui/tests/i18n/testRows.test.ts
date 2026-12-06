import {describe, expect, it} from 'vitest';
import en from '@/i18n/locales/en.json';

const locales = import.meta.glob<{default: typeof en}>('../../src/i18n/locales/*.json', {
    eager: true,
});

describe('test row generator translations', () => {
    it.each(Object.entries(locales))('covers all testRows keys in %s', (_path, locale) => {
        const {testRows} = locale.default;
        expect(Object.keys(testRows).sort()).toEqual(Object.keys(en.testRows).sort());
        for (const value of Object.values(testRows)) {
            expect(value.trim()).not.toBe('');
        }
        expect(testRows.previewTitle).toContain('{{count}}');
        expect(testRows.insertButton).toContain('{{count}}');
        expect(testRows.insertingProgress).toContain('{{inserted}}');
        expect(testRows.insertingProgress).toContain('{{total}}');
        expect(testRows.insertSuccess).toContain('{{count}}');
        expect(testRows.insertSuccess).toContain('{{table}}');
        expect(testRows.emptyForeignKeyParent).toContain('{{column}}');
        expect(testRows.emptyForeignKeyParent).toContain('{{table}}');
    });
});
