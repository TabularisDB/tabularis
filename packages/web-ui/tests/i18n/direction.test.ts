import {afterAll, describe, expect, it} from 'vitest';
import i18n from 'i18next';
import '@/i18n/config';

describe('document direction', () => {
    afterAll(() => i18n.changeLanguage('en'));

    it('follows the active language', async () => {
        await i18n.changeLanguage('ar');
        expect(document.documentElement.dir).toBe('rtl');
        expect(document.documentElement.lang).toBe('ar');
        await i18n.changeLanguage('en');
        expect(document.documentElement.dir).toBe('ltr');
    });
});
