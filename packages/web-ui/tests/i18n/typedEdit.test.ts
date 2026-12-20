import {readFileSync, readdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {describe, expect, it} from 'vitest';
import en from '@/i18n/locales/en.json';

const locales = import.meta.glob<{default: typeof en}>('../../src/i18n/locales/*.json', {
    eager: true,
});

const localesDirectory = resolve(__dirname, '../../src/i18n/locales');
const localeFiles = readdirSync(localesDirectory)
    .filter((file) => file.endsWith('.json'))
    .sort();

/**
 * The keys of a JSON text that appear twice, as their dotted path.
 *
 * `JSON.parse` keeps the last of a duplicate pair, so the duplicates are only
 * visible in the raw text. The scanner walks the text the way a parser does —
 * it skips over string literals — so a `{` or a `"` inside a value never
 * counts as structure.
 */
function findDuplicateKeys(text: string): string[] {
    const duplicates: string[] = [];
    let index = 0;

    const skipSpace = () => {
        while (index < text.length && /\s/.test(text[index])) index += 1;
    };

    const readString = (): string => {
        index += 1; // The opening quote.
        let value = '';
        while (index < text.length) {
            const char = text[index];
            if (char === '\\') {
                value += text[index] + (text[index + 1] ?? '');
                index += 2;
                continue;
            }
            if (char === '"') {
                index += 1;
                return value;
            }
            value += char;
            index += 1;
        }
        throw new Error('Unterminated string in the locale file');
    };

    const readValue = (path: string): void => {
        skipSpace();
        const char = text[index];
        if (char === '{') {
            index += 1;
            const keys = new Set<string>();
            skipSpace();
            if (text[index] === '}') {
                index += 1;
                return;
            }
            for (;;) {
                skipSpace();
                const key = readString();
                const keyPath = path ? `${path}.${key}` : key;
                if (keys.has(key)) duplicates.push(keyPath);
                keys.add(key);
                skipSpace();
                if (text[index] !== ':') throw new Error('Expected ":" in the locale file');
                index += 1;
                readValue(keyPath);
                skipSpace();
                if (text[index] === ',') {
                    index += 1;
                    continue;
                }
                if (text[index] === '}') {
                    index += 1;
                    break;
                }
                throw new Error('Expected "," or "}" in the locale file');
            }
            return;
        }
        if (char === '[') {
            index += 1;
            skipSpace();
            let position = 0;
            if (text[index] === ']') {
                index += 1;
                return;
            }
            for (;;) {
                readValue(`${path}[${position}]`);
                position += 1;
                skipSpace();
                if (text[index] === ',') {
                    index += 1;
                    continue;
                }
                if (text[index] === ']') {
                    index += 1;
                    break;
                }
                throw new Error('Expected "," or "]" in the locale file');
            }
            return;
        }
        if (char === '"') {
            readString();
            return;
        }
        // A number, true, false or null.
        while (index < text.length && !',}] \t\r\n'.includes(text[index])) index += 1;
    };

    readValue('');
    return duplicates;
}

describe('type to edit the selection translations', () => {
    it.each(Object.entries(locales))('covers the typed edit messages in %s', (_path, locale) => {
        const {dataGrid} = locale.default;
        expect(dataGrid.typedEditTypeMismatch.trim()).not.toBe('');
        expect(dataGrid.typedEditTypeMismatch).toContain('{{value}}');
        expect(dataGrid.typedEditTypeMismatch).toContain('{{columns}}');
        expect(dataGrid.typeEditValue.trim()).not.toBe('');
        expect(dataGrid.typeEditValue).toContain('{{column}}');
        expect(dataGrid.typeEditValueSelected.trim()).not.toBe('');
        expect(dataGrid.typeEditValueSelected).toContain('{{count}}');
        expect(dataGrid.typeEditValueSelected).toContain('{{columns}}');
        expect(dataGrid.typedEditNotEditable.trim()).not.toBe('');
        expect(dataGrid.typedEditNotEditable).toContain('{{reason}}');
        expect(dataGrid.typedEditPrimaryKey.trim()).not.toBe('');
        expect(dataGrid.typedEditPrimaryKey).toContain('{{columns}}');
        expect(dataGrid.typedEditMaskedColumn.trim()).not.toBe('');
        expect(dataGrid.typedEditMaskedColumn).toContain('{{columns}}');
        expect(dataGrid.typedEditUnsupportedColumn.trim()).not.toBe('');
        expect(dataGrid.typedEditUnsupportedColumn).toContain('{{columns}}');
        expect(dataGrid.typedEditSridColumn.trim()).not.toBe('');
        expect(dataGrid.typedEditSridColumn).toContain('{{columns}}');
    });
});

describe('locale files', () => {
    it.each(localeFiles)('has no duplicate key in the dataGrid object of %s', (file) => {
        const raw = readFileSync(resolve(localesDirectory, file), 'utf8');
        // A duplicate key is erased by JSON.parse, so the raw text decides.
        const duplicates = findDuplicateKeys(raw).filter((path) => path.startsWith('dataGrid.'));
        expect(duplicates).toEqual([]);
    });

    it('detects a duplicate key in the raw text', () => {
        const duplicated = '{"dataGrid": {"typeEditValue": "a", "typeEditValue": "b"}}';
        expect(findDuplicateKeys(duplicated)).toEqual(['dataGrid.typeEditValue']);
        // A key that only repeats in a different object is not a duplicate.
        expect(findDuplicateKeys('{"a": {"k": 1}, "b": {"k": 2}}')).toEqual([]);
        // A brace or a quote inside a value is not structure.
        expect(findDuplicateKeys('{"a": "{\\"k\\": 1}", "b": {"k": 2}}')).toEqual([]);
        // The same key in two array items is not a duplicate either.
        expect(findDuplicateKeys('{"a": [{"k": 1}, {"k": 2}]}')).toEqual([]);
    });
});
