import {describe, expect, it} from 'vitest';
import {jsonNumberFitsInferredType, normalizeJsonImportNumber} from '@/utils/jsonImportNumbers';

describe('JSON import numbers', () => {
    it.each([
        ['1.0', '1'],
        ['1e3', '1000'],
        ['9007199254740993e0', '9007199254740993'],
        ['-9.223372036854775808e18', '-9223372036854775808'],
        ['1250e-1', '125'],
        ['1.25e1', '1.25e1'],
        ['1e99999999999999999999', '1e99999999999999999999'],
    ])('normalizes %s to %s without rounding or expanding huge exponents', (input, expected) => {
        expect(normalizeJsonImportNumber(input)).toBe(expected);
    });

    it('checks both boundaries of signed 64-bit integer storage', () => {
        expect(jsonNumberFitsInferredType('9223372036854775807', 'INTEGER')).toBe(true);
        expect(jsonNumberFitsInferredType('-9223372036854775808', 'INTEGER')).toBe(true);
        expect(jsonNumberFitsInferredType('9223372036854775808', 'INTEGER')).toBe(false);
        expect(jsonNumberFitsInferredType('-9223372036854775809', 'INTEGER')).toBe(false);
    });

    it('allows ordinary decimals but refuses a lossy float round-trip', () => {
        expect(jsonNumberFitsInferredType('1.25e1', 'REAL')).toBe(true);
        expect(jsonNumberFitsInferredType('1.2e-5', 'REAL')).toBe(true);
        expect(jsonNumberFitsInferredType('9007199254740993', 'REAL')).toBe(false);
        expect(jsonNumberFitsInferredType('1.0000000000000001', 'REAL')).toBe(false);
        expect(jsonNumberFitsInferredType('1e999', 'REAL')).toBe(false);
        expect(jsonNumberFitsInferredType('1e-999', 'REAL')).toBe(false);
    });
});
