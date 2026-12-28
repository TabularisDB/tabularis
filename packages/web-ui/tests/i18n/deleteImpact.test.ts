import {describe, expect, it} from 'vitest';
import {SUPPORTED_LANGUAGES} from '@/i18n/config';
import en from '@/i18n/locales/en.json';

const locales = import.meta.glob<{default: typeof en}>('../../src/i18n/locales/*.json', {
    eager: true,
});

const PLACEHOLDERS: Record<string, string[]> = {
    title: ['{{table}}'],
    subtitle: ['{{rows}}'],
    error: ['{{error}}'],
    tooManyRows: ['{{rows}}', '{{cap}}'],
    timedOut: ['{{seconds}}'],
    limitReached: ['{{depth}}'],
};

describe('delete impact translations', () => {
    it('covers the registered language catalogs', () => {
        const catalogs = Object.keys(locales).map((path) => path.split('/').pop());
        expect(catalogs.sort()).toEqual(SUPPORTED_LANGUAGES.map(({id}) => id + '.json').sort());
    });
    it.each(Object.entries(locales))('covers the delete impact dialog in %s', (_path, locale) => {
        const strings = locale.default.editor.deleteImpact;
        expect(Object.keys(strings).sort()).toEqual(Object.keys(en.editor.deleteImpact).sort());
        expect(Object.keys(strings.action).sort()).toEqual(
            Object.keys(en.editor.deleteImpact.action).sort(),
        );
        for (const [key, value] of Object.entries(strings)) {
            if (typeof value === 'string') expect(value.trim(), key).not.toBe('');
        }
        for (const value of Object.values(strings.action)) expect(value.trim()).not.toBe('');
        for (const [key, placeholders] of Object.entries(PLACEHOLDERS)) {
            for (const placeholder of placeholders) {
                expect(strings[key as keyof typeof strings], key).toContain(placeholder);
            }
        }
    });
});
