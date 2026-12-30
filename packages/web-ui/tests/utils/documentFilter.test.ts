import {describe, expect, it} from 'vitest';
import {buildDocumentFilter, combineDocumentFilters, findStoredValue} from '@/utils/documentFilter';
import {reconstructTableQuery} from '@/utils/editor';
import type {Tab} from '@/types/editor';
import type {DriverCapabilities} from '@/types/plugins';

const OID = '65f0c0ffee0123456789abcd';

describe('documentFilter', () => {
    describe('buildDocumentFilter', () => {
        it('writes equality as a plain field', () => {
            expect(buildDocumentFilter('city', '=', 'Porto', 'String')).toBe('{ city: "Porto" }');
            expect(buildDocumentFilter('age', '=', 7, 'Int32')).toBe('{ age: 7 }');
            expect(buildDocumentFilter('active', '=', false, 'Boolean')).toBe('{ active: false }');
        });

        it.each([
            ['<>', '{ age: { $ne: 7 } }'],
            ['>', '{ age: { $gt: 7 } }'],
            ['>=', '{ age: { $gte: 7 } }'],
            ['<', '{ age: { $lt: 7 } }'],
            ['<=', '{ age: { $lte: 7 } }'],
            ['IS NULL', '{ age: null }'],
            ['IS NOT NULL', '{ age: { $ne: null } }'],
        ] as const)('maps %s to a query operator', (operator, expected) => {
            expect(buildDocumentFilter('age', operator, 7, 'Int32')).toBe(expected);
        });

        it('matches text literally', () => {
            expect(buildDocumentFilter('plan', 'contains', 'a.b (50%)', 'String')).toBe(
                String.raw`{ plan: { $regex: "a\\.b \\(50%\\)" } }`,
            );
            expect(buildDocumentFilter('plan', 'not contains', 'x', 'String')).toBe(
                '{ plan: { $not: { $regex: "x" } } }',
            );
            expect(buildDocumentFilter('plan', 'starts with', 'x', 'String')).toBe(
                '{ plan: { $regex: "^x" } }',
            );
            expect(buildDocumentFilter('plan', 'ends with', 'x', 'String')).toBe(
                '{ plan: { $regex: "x$" } }',
            );
        });

        it('keeps the type of Extended JSON values', () => {
            const filter = (value: unknown) => buildDocumentFilter('v', '=', value);
            expect(filter({$oid: OID})).toBe(`{ v: ObjectId("${OID}") }`);
            expect(filter({$uuid: '00f5cca7-0987-4c5f-87d4-5671e95697c8'})).toBe(
                '{ v: UUID("00f5cca7-0987-4c5f-87d4-5671e95697c8") }',
            );
            expect(filter({$date: '2026-04-24T22:03:44.845Z'})).toBe(
                '{ v: ISODate("2026-04-24T22:03:44.845Z") }',
            );
            expect(filter({$numberDecimal: '1.10'})).toBe('{ v: NumberDecimal("1.10") }');
            expect(filter({$numberLong: '42'})).toBe('{ v: 42 }');
            expect(filter({$numberLong: '9007199254740993'})).toBe(
                '{ v: NumberLong("9007199254740993") }',
            );
            expect(filter({$numberDouble: 'NaN'})).toBe('{ v: {"$numberDouble":"NaN"} }');
            expect(filter({$timestamp: {t: 1, i: 2}})).toBe('{ v: {"$timestamp":{"t":1,"i":2}} }');
        });

        it('gives text the type of its field', () => {
            const filter = (text: string, type: string) =>
                buildDocumentFilter('v', '=', text, type);
            expect(filter(OID, 'ObjectId')).toBe(`{ v: ObjectId("${OID}") }`);
            expect(filter(OID, 'String')).toBe(`{ v: "${OID}" }`);
            expect(filter('00f5cca7-0987-4c5f-87d4-5671e95697c8', 'Binary')).toBe(
                '{ v: UUID("00f5cca7-0987-4c5f-87d4-5671e95697c8") }',
            );
            expect(filter('not an id', 'ObjectId')).toBe('{ v: "not an id" }');
            expect(filter('2026-01-01', 'Date')).toBe('{ v: ISODate("2026-01-01") }');
            expect(filter('2026-99-99', 'Date')).toBe('{ v: "2026-99-99" }');
            expect(filter('7', 'Int32')).toBe('{ v: 7 }');
            expect(filter('7', 'String')).toBe('{ v: "7" }');
            expect(filter('1.10', 'Decimal128')).toBe('{ v: NumberDecimal("1.10") }');
            expect(filter('true', 'Boolean')).toBe('{ v: true }');
        });

        it('reads milliseconds in a date field as a date', () => {
            expect(buildDocumentFilter('at', '>', 1777068224845, 'Date')).toBe(
                '{ at: { $gt: ISODate(1777068224845) } }',
            );
        });

        it('writes a list of values, each with its type', () => {
            expect(buildDocumentFilter('v', 'IN', ['1', '2'], 'Int32')).toBe(
                '{ v: { $in: [1, 2] } }',
            );
            expect(buildDocumentFilter('_id', 'IN', [{$oid: OID}, 'x'])).toBe(
                `{ _id: { $in: [ObjectId("${OID}"), "x"] } }`,
            );
        });

        it('quotes a field name that is not a plain key', () => {
            expect(buildDocumentFilter('first name', '=', 'Ana')).toBe('{ "first name": "Ana" }');
        });
    });

    describe('combineDocumentFilters', () => {
        const added = '{ city: "Porto" }';

        it('returns the new filter when there is nothing to keep', () => {
            for (const existing of [undefined, null, '', '  ', '{}', '{ }']) {
                expect(combineDocumentFilters(existing, added)).toBe(added);
            }
        });

        it('keeps the existing filter whole, even on the same field', () => {
            expect(combineDocumentFilters("{ city: { $ne: 'Lisboa' } }", added)).toBe(
                `{ $and: [{ city: { $ne: 'Lisboa' } }, ${added}] }`,
            );
        });
    });

    describe('findStoredValue', () => {
        const rows = [
            [{$oid: OID}, 'a'],
            ['plain', null],
        ];

        it('finds the typed value behind the text the grid shows', () => {
            expect(findStoredValue(rows, 0, OID)).toEqual({$oid: OID});
            expect(findStoredValue(rows, 0, 'plain')).toBe('plain');
        });

        it('finds the typed values inside a nested object', () => {
            const plan = {total: {$numberDecimal: '9.90'}};
            const stored = findStoredValue([[{total: {$numberDecimal: '1'}}], [plan]], 0, {
                total: '9.90',
            });
            expect(stored).toBe(plan);
            expect(buildDocumentFilter('plan', '=', stored)).toBe(
                '{ plan: {"total":{"$numberDecimal":"9.90"}} }',
            );
        });

        it('returns the text itself when it is not in the result', () => {
            expect(findStoredValue(rows, 0, 'pasted')).toBe('pasted');
            expect(findStoredValue(rows, -1, OID)).toBe(OID);
        });
    });

    // The host builds the table query as SQL text around the filter.
    describe('through the table query', () => {
        const capabilities = {
            schemas: false,
            views: false,
            routines: false,
            file_based: false,
            folder_based: false,
            identifier_quote: '`',
            alter_primary_key: false,
            query_documents: true,
        } satisfies DriverCapabilities;

        it.each([
            'O’Brien “Bob”',
            'say "hi  there" -- twice',
            "it's  /* not */ a comment",
            'ends with a backslash \\',
            'two\nlines',
            '   three spaces   ',
            'no-break\u00a0space',
            'C:\\new\\"x"  y',
        ])('keeps the value %j unchanged', (value) => {
            const filterClause = buildDocumentFilter('name', '=', value, 'String');
            const query = reconstructTableQuery(
                {activeTable: 'people', filterClause} as Tab,
                capabilities,
            );
            const sent = /WHERE \{ name: (.*) \}$/s.exec(query)?.[1];
            expect(JSON.parse(sent ?? 'null')).toBe(value);
        });
    });
});
