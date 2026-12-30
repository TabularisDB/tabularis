import {describe, expect, it} from 'vitest';
import {
    buildDocumentFilter,
    combineDocumentFilters,
    resolveTypedValue,
} from '@/utils/documentFilter';
import {reconstructTableQuery} from '@/utils/editor';
import type {Tab} from '@/types/editor';
import type {DriverCapabilities} from '@/types/plugins';

const OID = '65f0c0ffee0123456789abcd';

describe('documentFilter', () => {
    describe('buildDocumentFilter', () => {
        it('writes equality as a plain field', () => {
            expect(buildDocumentFilter('city', '=', 'Porto')).toBe('{ city: "Porto" }');
            expect(buildDocumentFilter('age', '=', 7)).toBe('{ age: 7 }');
            expect(buildDocumentFilter('active', '=', false)).toBe('{ active: false }');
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
            expect(buildDocumentFilter('age', operator, 7)).toBe(expected);
        });

        it('matches text literally', () => {
            expect(buildDocumentFilter('plan', 'contains', 'a.b (50%)')).toBe(
                String.raw`{ plan: { $regex: "a\\.b \\(50%\\)" } }`,
            );
            expect(buildDocumentFilter('plan', 'not contains', 'x')).toBe(
                '{ plan: { $not: { $regex: "x" } } }',
            );
            expect(buildDocumentFilter('plan', 'starts with', 'x')).toBe(
                '{ plan: { $regex: "^x" } }',
            );
            expect(buildDocumentFilter('plan', 'ends with', 'x')).toBe(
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

        it('writes text as text, whatever it looks like', () => {
            expect(buildDocumentFilter('v', '=', '007')).toBe('{ v: "007" }');
            expect(buildDocumentFilter('v', '=', OID)).toBe(`{ v: "${OID}" }`);
        });

        it('writes a list of values, each with its type', () => {
            expect(buildDocumentFilter('_id', 'IN', [{$oid: OID}, 'x', 1])).toBe(
                `{ _id: { $in: [ObjectId("${OID}"), "x", 1] } }`,
            );
        });

        it('searches the text the grid shows for a typed value', () => {
            expect(buildDocumentFilter('v', 'contains', {$numberDecimal: '9.90'})).toBe(
                String.raw`{ v: { $regex: "9\\.90" } }`,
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

        it('leaves out comments, which would swallow the added filter', () => {
            const both = `{ $and: [{ plan: 'pro' }, ${added}] }`;
            expect(combineDocumentFilters("{ plan: 'pro' } // note", added)).toBe(both);
            expect(combineDocumentFilters("{ plan: 'pro' } /* note", added)).toBe(both);
            expect(combineDocumentFilters('// { plan: 1 }', added)).toBe(added);
            expect(combineDocumentFilters('{} // all', added)).toBe(added);
        });

        it('keeps the text of the existing filter as it was typed', () => {
            for (const existing of [
                '{ url: "http://a.b/c" }',
                '{ name: “O’Brien  // x” }',
                String.raw`{ path: /a\/\/b/i }`,
            ]) {
                expect(combineDocumentFilters(existing, added)).toBe(
                    `{ $and: [${existing}, ${added}] }`,
                );
            }
        });
    });

    describe('resolveTypedValue', () => {
        const rows = [
            [{$oid: OID}, 'a'],
            ['007', null],
        ];

        it('finds the typed value behind the text the grid shows', () => {
            expect(resolveTypedValue(rows, 0, OID)).toEqual({$oid: OID});
        });

        it('does not guess another type for text that is in the result', () => {
            expect(resolveTypedValue(rows, 0, '007', 'Int32')).toBe('007');
        });

        it('gives other text the type of its field', () => {
            const filter = (text: string, type: string) =>
                buildDocumentFilter('v', '=', resolveTypedValue([], 0, text, type));
            expect(filter(OID, 'ObjectId')).toBe(`{ v: ObjectId("${OID}") }`);
            expect(filter(OID, 'String')).toBe(`{ v: "${OID}" }`);
            expect(filter('00f5cca7-0987-4c5f-87d4-5671e95697c8', 'Binary')).toBe(
                '{ v: UUID("00f5cca7-0987-4c5f-87d4-5671e95697c8") }',
            );
            expect(filter('not an id', 'ObjectId')).toBe('{ v: "not an id" }');
            expect(filter('2026-01-01', 'Date')).toBe('{ v: ISODate("2026-01-01") }');
            expect(filter('2026-99-99', 'Date')).toBe('{ v: "2026-99-99" }');
            expect(filter('7', 'Int32')).toBe('{ v: 7 }');
            expect(filter('7.5', 'Double')).toBe('{ v: 7.5 }');
            expect(filter('9007199254740993', 'Int64')).toBe(
                '{ v: NumberLong("9007199254740993") }',
            );
            expect(filter('7', 'String')).toBe('{ v: "7" }');
            expect(filter('1.10', 'Decimal128')).toBe('{ v: NumberDecimal("1.10") }');
            expect(filter('true', 'Boolean')).toBe('{ v: true }');
        });

        it('leaves text alone without a column or a type', () => {
            expect(resolveTypedValue(rows, 0, 'pasted')).toBe('pasted');
            expect(resolveTypedValue(rows, -1, OID)).toBe(OID);
            expect(resolveTypedValue(rows, 0, null, 'Int32')).toBeNull();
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
            const filterClause = buildDocumentFilter('name', '=', value);
            const query = reconstructTableQuery(
                {activeTable: 'people', filterClause} as Tab,
                capabilities,
            );
            const sent = /WHERE \{ name: (.*) \}$/s.exec(query)?.[1];
            expect(JSON.parse(sent ?? 'null')).toBe(value);
        });

        const sentFor = (clauses: Partial<Tab>) =>
            reconstructTableQuery({activeTable: 'people', ...clauses} as Tab, capabilities);

        it.each([
            ['{ name: "O’Brien" }', 'O’Brien'],
            ["{ name: '“Bob”  Smith' }", '“Bob”  Smith'],
            [String.raw`{ name: 'it\'s \"x\"  y' }`, `it's "x"  y`],
            ['{ name: “O’Brien” }', 'O’Brien'],
        ])('keeps the text of a typed filter: %s', (filterClause, value) => {
            const sent = /WHERE \{ name: (.*) \}$/s.exec(sentFor({filterClause}))?.[1] ?? '';
            // The filter keeps its own quotes; as JSON, only double ones parse.
            expect(JSON.parse(`"${sent.slice(1, -1)}"`)).toBe(value);
        });

        it('keeps the text of a typed sort', () => {
            expect(sentFor({sortClause: '{ "l’âge": 1 }'})).toContain(
                String.raw`ORDER BY { "l\u2019âge": 1 }`,
            );
        });
    });
});
