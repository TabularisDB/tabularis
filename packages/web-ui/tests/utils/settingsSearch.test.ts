import {describe, expect, it} from 'vitest';
import {createInstance} from 'i18next';
import {DEFAULT_SETTINGS} from '@/contexts/SettingsContext';
import {SUPPORTED_LANGUAGES} from '@/i18n/config';
import type en from '@/i18n/locales/en.json';
import {DEFAULT_PROXY_MODES} from '@/types/proxy';
import {searchSettings} from '@/utils/settingsSearch';

const locales = import.meta.glob<typeof en>('../../src/i18n/locales/*.json', {
    eager: true,
    import: 'default',
});
const options = {
    settings: DEFAULT_SETTINGS,
    drivers: [],
    shortcuts: [],
    canUpdate: true,
    hasUpdate: false,
};

describe('searchSettings', () => {
    it.each(SUPPORTED_LANGUAGES)('finds a translated setting in $id', async ({id}) => {
        const locale = locales[`../../src/i18n/locales/${id}.json`];
        const i18n = createInstance();
        await i18n.init({lng: id, resources: {[id]: {translation: locale}}, fallbackLng: false});
        expect(locale.settings.searchSettings).toMatch(/\S/u);
        const categories = [{id: 'general', title: locale.settings.general}];
        const query = locale.settings.pageSize.slice(0, 4);
        const matches = searchSettings(query, categories, i18n.t, options);
        expect(matches[0].entries.map((item) => item.label)).toContain(locale.settings.pageSize);
    });

    it('keeps distinct destinations for identically translated controls', async () => {
        const i18n = createInstance();
        await i18n.init({
            lng: 'it',
            resources: {it: {translation: locales['../../src/i18n/locales/it.json']}},
        });
        const categories = [{id: 'appearance', title: 'Aspetto'}];
        const [group] = searchSettings('maiuscole parole chiave', categories, i18n.t, options);
        expect(group.entries.map((entry) => entry.target)).toEqual([
            'settings.autocomplete_keywordCase',
            'settings.formatter_keywordCase',
        ]);
        const [fonts] = searchSettings('dimensione font', categories, i18n.t, options);
        expect(fonts.entries.filter((entry) => entry.label === 'Dimensione Font')).toHaveLength(1);
    });

    it('matches partial words in descriptions and ignores accents and case', async () => {
        const i18n = createInstance();
        await i18n.init({
            lng: 'it',
            resources: {it: {translation: locales['../../src/i18n/locales/it.json']}},
        });
        const categories = [
            {id: 'general', title: 'Generali'},
            {id: 'appearance', title: 'Aspetto'},
        ];
        const rows = searchSettings('righe caricate', categories, i18n.t, options);
        expect(rows[0].entries[0].label).toBe(i18n.t('settings.pageSize'));
        const vim = searchSettings('MODALITA VIM', categories, i18n.t, options);
        expect(vim[0].entries[0]).toMatchObject({label: 'Modalità Vim', editor: true});
    });

    it('indexes visible descriptions, team sharing and AI controls', async () => {
        const i18n = createInstance();
        await i18n.init({
            lng: 'en',
            resources: {en: {translation: locales['../../src/i18n/locales/en.json']}},
        });
        const categories = ['appearance', 'network', 'storage', 'ai', 'backup'].map((id) => ({
            id,
            title: id,
        }));
        const settings = {
            ...DEFAULT_SETTINGS,
            aiProvider: 'openai',
            proxy: {modes: {...DEFAULT_PROXY_MODES, ai: 'custom' as const}},
        };
        for (const [query, target] of [
            ['base font size', 'settings.fontSizeLabel'],
            ['Traffic categories', 'settings.network.customTitle'],
            ['Team share', 'settings.teamShare.title'],
            ['holding the shared connections', 'settings.teamShare.vault'],
            ['Default Model', 'settings.ai.defaultModel'],
            ['generation and explanation', 'settings.ai.defaultModel'],
            ['Notebook Cell Name Prompt', 'settings.ai.cellnamePrompt'],
            ['older backup files', 'settings.backup.retention'],
            ['successful backups retained', 'settings.backup.dbBackupRetention'],
        ]) {
            const matches = searchSettings(query, categories, i18n.t, {...options, settings});
            expect(
                matches.flatMap((group) => group.entries.map((entry) => entry.target)),
            ).toContain(target);
        }
        expect(searchSettings('Traffic categories', categories, i18n.t, options)).toEqual([]);
        expect(
            searchSettings('Default Model', categories, i18n.t, {
                ...options,
                settings: {...settings, aiProvider: 'chatgpt'},
            }).flatMap((group) => group.entries.map((entry) => entry.target)),
        ).not.toContain('settings.ai.defaultModel');
    });

    it('indexes only the supplied categories and never searches saved values', async () => {
        const i18n = createInstance();
        await i18n.init({
            lng: 'en',
            resources: {en: {translation: locales['../../src/i18n/locales/en.json']}},
        });
        const categories = [{id: 'general', title: 'General'}];
        const settings = {...DEFAULT_SETTINGS, backupDirectory: 'private-test-value'};
        expect(searchSettings('backup', categories, i18n.t, options)).toEqual([]);
        expect(
            searchSettings('private-test-value', [{id: 'backup', title: 'Backup'}], i18n.t, {
                ...options,
                settings,
            }),
        ).toEqual([]);
        expect(searchSettings('   ', categories, i18n.t, options)).toEqual([]);
    });
});
