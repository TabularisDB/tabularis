import {describe, expect, it} from 'vitest';
import {SUPPORTED_LANGUAGES} from '@/i18n/config';
import en from '@/i18n/locales/en.json';

type Strings = Record<string, string>;
type Catalog = {
    mcp: {safety: Strings};
    aiActivity: {undo: Strings & {reasons: Strings}};
};

const locales = import.meta.glob<{default: Catalog}>('../../src/i18n/locales/*.json', {
    eager: true,
});

const strings = ({mcp, aiActivity}: Catalog): Strings => {
    const {reasons, ...texts} = aiActivity.undo;
    return {
        ...texts,
        ...Object.fromEntries(Object.entries(reasons).map(([key, text]) => [`r.${key}`, text])),
        undoCapture: mcp.safety.undoCapture,
        undoCaptureDesc: mcp.safety.undoCaptureDesc,
    };
};
const placeholders = (text: string) => [...new Set(text.match(/\{\{\w+\}\}/g) ?? [])].sort();

describe('undo translations', () => {
    it('covers the registered language catalogs', () => {
        const catalogs = Object.keys(locales).map((path) => path.split('/').pop());
        expect(catalogs.sort()).toEqual(SUPPORTED_LANGUAGES.map(({id}) => id + '.json').sort());
    });

    it.each(Object.entries(locales))('has every undo text in %s', (_path, locale) => {
        const source = strings(en as unknown as Catalog);
        const translated = strings(locale.default);
        expect(Object.keys(translated).sort()).toEqual(Object.keys(source).sort());
        for (const [key, text] of Object.entries(source)) {
            expect(translated[key]?.trim(), key).toBeTruthy();
            expect(placeholders(translated[key]), key).toEqual(placeholders(text));
        }
    });
});
