import {describe, expect, it} from 'vitest';
import {applyTextEdits, isWithinRange} from '@/utils/sqlActions/textEdits';

describe('textEdits', () => {
    describe('applyTextEdits', () => {
        it('applies edits given in any order against the original offsets', () => {
            expect(
                applyTextEdits('SELECT * FROM a; SELECT 1', [
                    {start: 25, end: 25, text: ';'},
                    {start: 7, end: 8, text: 'id'},
                ]),
            ).toBe('SELECT id FROM a; SELECT 1;');
        });

        it('returns the text unchanged without edits', () => {
            expect(applyTextEdits('SELECT 1', [])).toBe('SELECT 1');
        });
    });

    describe('isWithinRange', () => {
        it('includes both range ends', () => {
            expect(isWithinRange({start: 2, end: 5}, {start: 2, end: 5})).toBe(true);
            expect(isWithinRange({start: 1, end: 5}, {start: 2, end: 5})).toBe(false);
            expect(isWithinRange({start: 2, end: 6}, {start: 2, end: 5})).toBe(false);
        });
    });
});
