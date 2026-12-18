import {describe, expect, it} from 'vitest';
import {SUPPORTED_LANGUAGES} from '@/i18n/config';

type Strings = Record<string, string>;
type Catalog = {editor: {dmlPreview: Strings}; aiApproval: Strings; aiActivity: Strings};

const locales = import.meta.glob<{default: Catalog}>('../../src/i18n/locales/*.json', {
    eager: true,
});

/** Every string of the row preview, with the placeholders it must keep. */
const KEYS: [section: (catalog: Catalog) => Strings, key: string, placeholders: string[]][] = [
    [(c) => c.editor.dmlPreview, 'matched', ['{{rows}}']],
    [(c) => c.editor.dmlPreview, 'showing', ['{{shown}}', '{{matched}}']],
    [(c) => c.editor.dmlPreview, 'rowSecurity', ['{{target}}']],
    [(c) => c.editor.dmlPreview, 'notConverted', []],
    [(c) => c.aiApproval, 'rowPreview', []],
    [(c) => c.aiApproval, 'previewLoading', []],
    [(c) => c.aiApproval, 'previewRefresh', []],
    [(c) => c.aiApproval, 'previewComputedAt', ['{{time}}']],
    [(c) => c.aiApproval, 'previewStale', []],
    [(c) => c.aiApproval, 'previewUnavailable', ['{{reason}}']],
    [(c) => c.aiApproval, 'planForOriginal', []],
    [(c) => c.aiActivity, 'previewStale', []],
];

describe('approval row preview translations', () => {
    it('covers the registered language catalogs', () => {
        const catalogs = Object.keys(locales).map((path) => path.split('/').pop());
        expect(catalogs.sort()).toEqual(SUPPORTED_LANGUAGES.map(({id}) => id + '.json').sort());
    });

    it.each(Object.entries(locales))('covers the row preview in %s', (_path, locale) => {
        for (const [section, key, placeholders] of KEYS) {
            const value = section(locale.default)[key];
            expect(value?.trim(), key).toBeTruthy();
            const found = value.match(/\{\{\w+\}\}/g) ?? [];
            expect([...new Set(found)].sort(), key).toEqual([...placeholders].sort());
        }
        expect(locale.default.editor.dmlPreview).not.toHaveProperty('truncated');
    });
});
