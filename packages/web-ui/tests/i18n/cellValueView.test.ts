import {describe, expect, it} from 'vitest';
import en from '@/i18n/locales/en.json';

const locales = import.meta.glob<{default: typeof en}>('../../src/i18n/locales/*.json', {
    eager: true,
});

describe('cell value view translations', () => {
    it.each(Object.entries(locales))('defines every string in %s', (_path, locale) => {
        const strings = [
            locale.default.contextMenu.viewValue,
            ...Object.keys(en.cellValueView).map(
                (key) => locale.default.cellValueView?.[key as keyof typeof en.cellValueView],
            ),
        ];

        for (const text of strings) expect(text?.trim()).toBeTruthy();
    });
});
