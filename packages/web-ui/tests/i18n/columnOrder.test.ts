import {describe, expect, it} from 'vitest';
import en from '@/i18n/locales/en.json';

const locales = import.meta.glob<typeof en>('@/i18n/locales/*.json', {
    eager: true,
    import: 'default',
});

const keys = ['moveLeft', 'moveRight', 'moveUp', 'moveDown', 'reset'] as const;

describe('Column order translations', () => {
    it('covers all 13 catalogs', () => {
        expect(Object.keys(locales)).toHaveLength(13);
    });

    it.each(Object.entries(locales))(
        '%s translates the moves for both layouts',
        (path, {dataGrid}) => {
            for (const key of keys) {
                expect(dataGrid.columnOrder[key], key).toMatch(/\S/u);
                if (!path.endsWith('/en.json')) {
                    expect(dataGrid.columnOrder[key], key).not.toBe(en.dataGrid.columnOrder[key]);
                }
            }
        },
    );
});
