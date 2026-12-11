import {describe, expect, it} from 'vitest';
import ar from '@/i18n/locales/ar.json';
import de from '@/i18n/locales/de.json';
import en from '@/i18n/locales/en.json';
import es from '@/i18n/locales/es.json';
import fr from '@/i18n/locales/fr.json';
import id from '@/i18n/locales/id.json';
import itLocale from '@/i18n/locales/it.json';
import ja from '@/i18n/locales/ja.json';
import ko from '@/i18n/locales/ko.json';
import ru from '@/i18n/locales/ru.json';
import tl from '@/i18n/locales/tl.json';
import vi from '@/i18n/locales/vi.json';
import zh from '@/i18n/locales/zh.json';
import zhTW from '@/i18n/locales/zh-TW.json';

const locales = {ar, de, en, es, fr, id, it: itLocale, ja, ko, ru, tl, vi, zh, 'zh-TW': zhTW};

describe('create database / schema translations', () => {
    it('defines every required string in each supported locale', () => {
        for (const [locale, translation] of Object.entries(locales)) {
            expect(translation.sidebar.newDatabase, locale).toBeTruthy();
            expect(translation.sidebar.newSchema, locale).toBeTruthy();
            expect(Object.keys(translation.createDatabase).sort(), locale).toEqual(
                Object.keys(en.createDatabase).sort(),
            );
            expect(Object.keys(translation.createSchema).sort(), locale).toEqual(
                Object.keys(en.createSchema).sort(),
            );
        }
    });
});
