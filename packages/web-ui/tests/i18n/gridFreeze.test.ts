import {describe, expect, it} from 'vitest';
import en from '@/i18n/locales/en.json';

const locales = import.meta.glob<typeof en>('@/i18n/locales/*.json', {
    eager: true,
    import: 'default',
});

const keys = [
    'freezeThroughColumn',
    'unfreezeColumns',
    'freezeThroughRow',
    'unfreezeRows',
] as const;

describe('Grid freeze translations', () => {
    it('covers all 13 catalogs', () => {
        expect(Object.keys(locales)).toHaveLength(13);
    });

    it.each(Object.entries(locales))('%s translates both layouts', (path, {dataGrid}) => {
        for (const key of keys) {
            expect(dataGrid[key], key).toMatch(/\S/u);
            if (!path.endsWith('/en.json')) expect(dataGrid[key], key).not.toBe(en.dataGrid[key]);
        }
    });
});
