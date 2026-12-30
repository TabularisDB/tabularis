import {describe, it, expect} from 'vitest';
import {
    documentKeys,
    DOCUMENT_STRING_PREVIEW,
    documentValueKind,
    isDocumentParadigm,
    isNestedValue,
    nestedEntries,
    previewString,
    rowToDocument,
} from '@/utils/documentView';

describe('documentView', () => {
    describe('documentKeys', () => {
        const rows = [
            [{$oid: 'a1'}, 1],
            ['a1', 2],
        ];

        it('follows the key of the document, type included', () => {
            const keys = documentKeys(['_id', 'n'], rows, ['_id']);
            expect(new Set(keys).size).toBe(2);
            expect(documentKeys(['_id', 'n'], [...rows].reverse(), ['_id'])).toEqual(
                [...keys].reverse(),
            );
        });

        it('stays unique when a key repeats', () => {
            const keys = documentKeys(['_id'], [['x'], ['x'], ['x']], ['_id']);
            expect(new Set(keys).size).toBe(3);
        });

        it.each([[null], [undefined], [[]], [['missing']]])(
            'uses the position with key columns %j',
            (keyColumns) => {
                expect(documentKeys(['_id', 'n'], rows, keyColumns)).toEqual(['0', '1']);
            },
        );
    });

    describe('isDocumentParadigm', () => {
        it('is true when document is the primary paradigm', () => {
            expect(isDocumentParadigm(['document', 'search'])).toBe(true);
        });

        it('is false for other primary paradigms, even if document is listed later', () => {
            expect(isDocumentParadigm(['sql', 'document'])).toBe(false);
        });

        it('is false when paradigms are missing or empty', () => {
            expect(isDocumentParadigm(undefined)).toBe(false);
            expect(isDocumentParadigm([])).toBe(false);
        });
    });

    describe('documentValueKind', () => {
        it.each([
            ['text', 'string'],
            [1.5, 'number'],
            [10n, 'number'],
            [true, 'boolean'],
            [null, 'null'],
            [undefined, 'null'],
            [[], 'array'],
            [[1], 'array'],
            [{}, 'object'],
            [{a: 1}, 'object'],
        ])('classifies %s as %s', (value, kind) => {
            expect(documentValueKind(value)).toBe(kind);
        });
    });

    describe('isNestedValue', () => {
        it('is true for objects and arrays, empty ones included', () => {
            expect(isNestedValue({})).toBe(true);
            expect(isNestedValue([])).toBe(true);
            expect(isNestedValue({a: 1})).toBe(true);
        });

        it('is false for scalars and null', () => {
            expect(isNestedValue('x')).toBe(false);
            expect(isNestedValue(0)).toBe(false);
            expect(isNestedValue(null)).toBe(false);
        });
    });

    describe('nestedEntries', () => {
        it('lists object fields in their own order', () => {
            expect(nestedEntries({b: 1, a: 2})).toEqual([
                ['b', 1],
                ['a', 2],
            ]);
        });

        it('names array items by index', () => {
            expect(nestedEntries(['x', {y: 1}])).toEqual([
                ['0', 'x'],
                ['1', {y: 1}],
            ]);
        });

        it('returns nothing for empty containers', () => {
            expect(nestedEntries({})).toEqual([]);
            expect(nestedEntries([])).toEqual([]);
        });
    });

    describe('rowToDocument', () => {
        it('pairs columns with cells in column order', () => {
            expect(rowToDocument(['_id', 'name'], ['1', 'Ana'])).toEqual([
                ['_id', '1'],
                ['name', 'Ana'],
            ]);
        });

        it('yields undefined for a row shorter than the columns', () => {
            expect(rowToDocument(['a', 'b'], [1])).toEqual([
                ['a', 1],
                ['b', undefined],
            ]);
        });
    });

    describe('previewString', () => {
        it('keeps a short string as it is', () => {
            expect(previewString('short')).toEqual({text: 'short', truncated: false});
        });

        it('keeps a string of exactly the limit', () => {
            const value = 'a'.repeat(DOCUMENT_STRING_PREVIEW);
            expect(previewString(value)).toEqual({text: value, truncated: false});
        });

        it('cuts a longer string and marks it', () => {
            const result = previewString('a'.repeat(DOCUMENT_STRING_PREVIEW + 1));
            expect(result.truncated).toBe(true);
            expect(result.text).toBe(`${'a'.repeat(DOCUMENT_STRING_PREVIEW)}…`);
        });

        it('honours a custom limit', () => {
            expect(previewString('abcdef', 3)).toEqual({text: 'abc…', truncated: true});
        });
    });
});
