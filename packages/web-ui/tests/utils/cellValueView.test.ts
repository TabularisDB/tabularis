import {describe, expect, it} from 'vitest';
import {
    detectCellValueFormat,
    formatCellValueForView,
    isViewableCellValue,
} from '@/utils/cellValueView';

describe('cellValueView', () => {
    describe('isViewableCellValue', () => {
        it('accepts text, scalars and decoded JSON', () => {
            expect(isViewableCellValue('hello')).toBe(true);
            expect(isViewableCellValue({a: 1})).toBe(true);
            expect(isViewableCellValue([1])).toBe(true);
            expect(isViewableCellValue(0)).toBe(true);
            expect(isViewableCellValue(false)).toBe(true);
        });

        it('accepts decoded JSON that does not convert to text, or looks like a BLOB', () => {
            expect(isViewableCellValue({toString: 1})).toBe(true);
            expect(isViewableCellValue(['BLOB:3:image/png:AAAA'])).toBe(true);
        });

        it('rejects NULL, empty text and BLOB payloads', () => {
            expect(isViewableCellValue(null)).toBe(false);
            expect(isViewableCellValue(undefined)).toBe(false);
            expect(isViewableCellValue('')).toBe(false);
            expect(isViewableCellValue('BLOB:3:image/png:AAAA')).toBe(false);
        });
    });

    describe('detectCellValueFormat', () => {
        it('picks the format from the content', () => {
            expect(detectCellValueFormat('{"a":1}')).toBe('json');
            expect(detectCellValueFormat({a: 1})).toBe('json');
            expect(detectCellValueFormat('<a><b/></a>')).toBe('xml');
            expect(detectCellValueFormat('hello')).toBe('text');
        });

        it('opens broken JSON and XML as text', () => {
            expect(detectCellValueFormat('{"a":')).toBe('text');
            expect(detectCellValueFormat('<a><b></a>')).toBe('text');
        });
    });

    describe('formatCellValueForView', () => {
        it('indents JSON text and keeps digits JavaScript cannot hold', () => {
            expect(formatCellValueForView('{"id":12345678901234567890}', 'json')).toEqual({
                text: '{\n  "id": 12345678901234567890\n}',
                isValid: true,
            });
        });

        it('indents XML, including XML that already has line breaks', () => {
            const expected = {text: '<a>\n  <b>1</b>\n</a>', isValid: true};
            expect(formatCellValueForView('<a><b>1</b></a>', 'xml')).toEqual(expected);
            expect(formatCellValueForView('\n<a>\n<b>1</b></a>\n', 'xml')).toEqual(expected);
        });

        it('returns text that does not parse unchanged', () => {
            expect(formatCellValueForView(' {oops ', 'json')).toEqual({
                text: ' {oops ',
                isValid: false,
            });
            expect(formatCellValueForView(' <a> ', 'xml')).toEqual({text: ' <a> ', isValid: false});
        });

        it('shows the original in text mode', () => {
            expect(formatCellValueForView(' {"a":1} ', 'text')).toEqual({
                text: ' {"a":1} ',
                isValid: true,
            });
        });

        it('formats JSON that starts with a byte order mark', () => {
            expect(formatCellValueForView('\uFEFF{"a":1}', 'json')).toEqual({
                text: '{\n  "a": 1\n}',
                isValid: true,
            });
        });

        it('serializes decoded JSON', () => {
            expect(formatCellValueForView({a: 1}, 'json').text).toBe('{\n  "a": 1\n}');
            expect(formatCellValueForView({a: 1}, 'text')).toEqual({
                text: '{"a":1}',
                isValid: true,
            });
            expect(formatCellValueForView({a: 1}, 'xml')).toEqual({
                text: '{"a":1}',
                isValid: false,
            });
        });
    });
});
