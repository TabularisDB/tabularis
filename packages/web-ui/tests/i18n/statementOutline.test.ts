import {readFileSync, readdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {describe, expect, it} from 'vitest';

interface OutlineLocale {
    editor: {statementOutline: Record<string, string>};
    settings: {shortcuts: Record<string, string>};
}

const localesDirectory = resolve(__dirname, '../../src/i18n/locales');
const localeFiles = readdirSync(localesDirectory)
    .filter((file) => file.endsWith('.json'))
    .sort();
const outlineKeys = [
    'title',
    'toggle',
    'filter',
    'clearFilter',
    'empty',
    'noMatches',
    'line',
    'current',
] as const;

describe('statement outline translations', () => {
    describe.each(localeFiles)('%s', (file) => {
        const translation = JSON.parse(
            readFileSync(resolve(localesDirectory, file), 'utf8'),
        ) as OutlineLocale;

        it.each(outlineKeys)('defines editor.statementOutline.%s', (key) => {
            const value = translation.editor.statementOutline[key];
            expect(value).toBeTypeOf('string');
            expect(value.trim()).not.toBe('');
        });

        it('keeps the {{line}} placeholder in the line label', () => {
            expect(translation.editor.statementOutline.line).toContain('{{line}}');
        });

        it('names the shortcut', () => {
            expect(translation.settings.shortcuts.toggleStatementOutline?.trim()).toBeTruthy();
        });
    });
});
