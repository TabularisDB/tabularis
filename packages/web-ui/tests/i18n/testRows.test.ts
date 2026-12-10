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
        expect(testRows.foreignKeySampleError).toContain('{{column}}');
        expect(testRows.foreignKeySampleError).toContain('{{table}}');
        expect(testRows.foreignKeySampleError).toContain('{{error}}');
        expect(testRows.cancelledRollbackFailed).toContain('{{error}}');
        expect(testRows.minLabel).toContain('{{column}}');
        expect(testRows.maxLabel).toContain('{{column}}');
        expect(testRows.minDateLabel).toContain('{{column}}');
        expect(testRows.maxDateLabel).toContain('{{column}}');
        expect(testRows.enumValuesLabel).toContain('{{column}}');
        expect(testRows.invalidIntegerRange).toContain('{{column}}');
    });
});
