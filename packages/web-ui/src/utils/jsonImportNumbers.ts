const JSON_NUMBER = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;
const MAX_I64 = '9223372036854775807';
const MIN_I64_MAGNITUDE = '9223372036854775808';

interface DecimalParts {
    negative: boolean;
    digits: string;
    exponent: number;
}

/** Significant digits and decimal scale, without a floating-point conversion of the value. */
function decimalParts(text: string): DecimalParts | null {
    const match = JSON_NUMBER.exec(text);
    if (!match) return null;

    const [, sign, whole, fraction = '', exponentText = '0'] = match;
    const allDigits = whole + fraction;
    let start = 0;
    let end = allDigits.length;
    while (allDigits[start] === '0') start++;
    if (start === end) return {negative: false, digits: '0', exponent: 0};
    while (allDigits[end - 1] === '0') end--;

    const digits = allDigits.slice(start, end);
    const rawExponent = Number(exponentText);
    const exponent = rawExponent - fraction.length + (allDigits.length - end);
    if (!Number.isSafeInteger(rawExponent) || !Number.isSafeInteger(exponent)) return null;
    return {negative: sign === '-', digits, exponent};
}

function expandedInteger(parts: DecimalParts): string | null {
    const {digits, exponent, negative} = parts;
    // Never expand arbitrary exponents. An integer destination cannot store more than 19 digits.
    if (exponent < 0 || digits.length + exponent > MAX_I64.length) return null;
    return `${negative ? '-' : ''}${digits}${'0'.repeat(exponent)}`;
}

/** Integral tokens such as `1.0` and `1e3` must also work in integer-only SQL columns. */
export function normalizeJsonImportNumber(text: string): string {
    const parts = decimalParts(text);
    return (parts && expandedInteger(parts)) ?? text;
}

/** Whether a decimal can round-trip through the inferred numeric type without changing digits. */
export function jsonNumberFitsInferredType(text: string, type: 'INTEGER' | 'REAL'): boolean {
    if (!JSON_NUMBER.test(text)) return true;
    const parts = decimalParts(text);
    if (!parts) return false;
    if (type === 'INTEGER') {
        const expanded = expandedInteger(parts);
        if (expanded === null) return false;
        const magnitude = parts.negative ? expanded.slice(1) : expanded;
        const limit = parts.negative ? MIN_I64_MAGNITUDE : MAX_I64;
        return magnitude.length < limit.length || magnitude <= limit;
    }

    // Number is used only to test the float round-trip; its output is never imported.
    const roundTrip = decimalParts(String(Number(text)));
    return (
        roundTrip !== null &&
        roundTrip.negative === parts.negative &&
        roundTrip.digits === parts.digits &&
        roundTrip.exponent === parts.exponent
    );
}
