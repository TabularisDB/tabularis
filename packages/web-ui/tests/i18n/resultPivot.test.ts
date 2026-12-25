import {describe, expect, it} from 'vitest';
import en from '@/i18n/locales/en.json';

const locales = import.meta.glob<{default: typeof en}>('../../src/i18n/locales/*.json', {
    eager: true,
});

describe('result pivot translations', () => {
    it.each(Object.entries(locales))(
        'covers every pivot key and placeholder in %s',
        (path, locale) => {
            const {resultPivot} = locale.default.editor;
            expect(Object.keys(resultPivot).sort()).toEqual(
                Object.keys(en.editor.resultPivot).sort(),
            );
            for (const value of Object.values(resultPivot)) {
                expect(value.trim()).not.toBe('');
            }
            expect(resultPivot.scopeLoaded).toContain('{{count}}');
            expect(resultPivot.maskedExcluded).toContain('{{count}}');
            expect(resultPivot.precisionWarningHint).toContain('{{columns}}');

            if (!path.endsWith('/en.json')) {
                expect(resultPivot.emptyAllMaskedHint).not.toBe(
                    en.editor.resultPivot.emptyAllMaskedHint,
                );
                expect(resultPivot.maskedExcluded).not.toBe(en.editor.resultPivot.maskedExcluded);
            }
        },
    );
});
