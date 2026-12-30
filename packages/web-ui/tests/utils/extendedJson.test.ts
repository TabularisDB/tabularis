import {describe, it, expect} from 'vitest';
import {
    asExtendedScalar,
    flattenExtendedJson,
    flattenExtendedRows,
    flattenFields,
    formatExtendedScalar,
    storedFields,
    storedValue,
} from '@/utils/extendedJson';
import {buildPkMap, serializePkKey} from '@/utils/dataGrid';

describe('extendedJson', () => {
    describe('asExtendedScalar', () => {
        it.each([
            [{$oid: '65f0c0ffee0123456789abcd'}, 'objectId', '65f0c0ffee0123456789abcd'],
            [
                {$uuid: '00f5cca7-0987-4c5f-87d4-5671e95697c8'},
                'uuid',
                '00f5cca7-0987-4c5f-87d4-5671e95697c8',
            ],
            [{$date: '2026-04-24T22:03:44.845Z'}, 'date', '2026-04-24T22:03:44.845Z'],
            [{$numberDecimal: '19.99'}, 'decimal', '19.99'],
            [{$numberLong: '9007199254740993'}, 'long', '9007199254740993'],
            [{$numberDouble: 'NaN'}, 'double', 'NaN'],
            [{$minKey: 1}, 'minKey', 'MinKey'],
            [{$maxKey: 1}, 'maxKey', 'MaxKey'],
        ])('reads %j', (value, kind, text) => {
            expect(asExtendedScalar(value)).toEqual({kind, text});
        });

        it('reads binary with its subtype in decimal', () => {
            expect(asExtendedScalar({$binary: {base64: 'AQID', subType: '04'}})).toEqual({
                kind: 'binary',
                text: "BinData(4, 'AQID')",
            });
        });

        it('reads a timestamp and a regular expression', () => {
            expect(asExtendedScalar({$timestamp: {t: 10, i: 2}})?.text).toBe('Timestamp(10, 2)');
            expect(
                asExtendedScalar({$regularExpression: {pattern: '^a', options: 'i'}})?.text,
            ).toBe('/^a/i');
        });

        it('reads a date outside the ISO range given as milliseconds', () => {
            expect(asExtendedScalar({$date: {$numberLong: '0'}})).toEqual({
                kind: 'date',
                text: '1970-01-01T00:00:00.000Z',
            });
        });

        it.each([
            ['text'],
            [1],
            [null],
            [undefined],
            [[{$oid: 'x'}]],
            [{}],
            [{name: 'x'}],
            [{$oid: 'x', other: 1}],
            [{$oid: 5}],
            [{$unknown: 'x'}],
            [{$binary: 'AQID'}],
            [{$timestamp: {t: 'a', i: 1}}],
        ])('leaves %j alone', (value) => {
            expect(asExtendedScalar(value)).toBeNull();
        });
    });

    describe('formatExtendedScalar', () => {
        it('writes ids the way a Mongo shell does', () => {
            expect(formatExtendedScalar({kind: 'objectId', text: 'abc'})).toBe("ObjectId('abc')");
            expect(formatExtendedScalar({kind: 'uuid', text: 'u'})).toBe("UUID('u')");
            expect(formatExtendedScalar({kind: 'decimal', text: '1.5'})).toBe("Decimal128('1.5')");
        });

        it('leaves dates and the rest as their text', () => {
            expect(formatExtendedScalar({kind: 'date', text: '2026-01-01T00:00:00.000Z'})).toBe(
                '2026-01-01T00:00:00.000Z',
            );
            expect(formatExtendedScalar({kind: 'long', text: '42'})).toBe('42');
        });
    });

    describe('flattenExtendedJson', () => {
        it('replaces wrappers by their text, at any depth', () => {
            const value = {
                _id: {$uuid: 'u-1'},
                at: {$date: '2026-01-01T00:00:00.000Z'},
                owners: [{id: {$oid: 'o-1'}}],
                name: 'Ana',
                n: 3,
            };
            expect(flattenExtendedJson(value)).toEqual({
                _id: 'u-1',
                at: '2026-01-01T00:00:00.000Z',
                owners: [{id: 'o-1'}],
                name: 'Ana',
                n: 3,
            });
        });

        it('turns numeric wrappers into numbers', () => {
            expect(flattenExtendedJson({$numberLong: '12'})).toBe(12);
            expect(flattenExtendedJson({$numberDouble: 'NaN'})).toBeNaN();
        });

        it('keeps a long beyond 2^53 as text instead of rounding it', () => {
            expect(flattenExtendedJson({$numberLong: '9007199254740993'})).toBe('9007199254740993');
        });

        it('keeps decimals as text so no precision is lost', () => {
            expect(flattenExtendedJson({$numberDecimal: '0.1000000000000000055'})).toBe(
                '0.1000000000000000055',
            );
        });

        it('returns scalars and null as they are', () => {
            expect(flattenExtendedJson('x')).toBe('x');
            expect(flattenExtendedJson(null)).toBeNull();
            expect(flattenExtendedJson(5)).toBe(5);
        });

        it('does not change its input', () => {
            const value = {a: {$oid: 'x'}};
            flattenExtendedJson(value);
            expect(value).toEqual({a: {$oid: 'x'}});
        });
    });

    describe('storedValue', () => {
        it('gives the single values of a record of fields back', () => {
            const fields = {ref: {$oid: '65f0c0ffee0123456789abcd'}};
            const flat = flattenFields(fields);
            expect(flat).toEqual({ref: fields.ref.$oid});
            expect(storedValue(flat)).toBe(fields);
        });

        const ref = {$oid: '65f0c0ffee0123456789abcd'};
        const meta = {ref, tags: [{at: {$date: '2026-01-01T00:00:00.000Z'}}]};
        const row = [ref, meta];

        it('gives back the row and the nested values the flat ones were made from', () => {
            const [flat] = flattenExtendedRows([row]);
            expect(flat[0]).toBe(ref.$oid);
            expect(storedValue(flat)).toBe(row);
            expect(storedValue(flat[1])).toBe(meta);
            expect(storedValue((flat[1] as typeof meta).tags)).toBe(meta.tags);
        });

        it('returns anything else as it is', () => {
            const plain = {a: 1};
            expect(storedValue(plain)).toBe(plain);
            expect(storedValue(ref.$oid)).toBe(ref.$oid);
            expect(storedValue(null)).toBeNull();
            expect(storedValue(undefined)).toBeUndefined();
        });

        it('keeps the text of a scalar field and the types inside a nested one', () => {
            const [flat] = flattenExtendedRows([row]);
            expect(storedFields({_id: flat[0], meta: flat[1]})).toEqual({_id: ref.$oid, meta});
        });

        it('gives a flat row the same key as its stored row', () => {
            const key = (cells: unknown[]) => serializePkKey(buildPkMap(['_id'], cells, [0]));
            const [flat] = flattenExtendedRows([row]);
            expect(key(flat)).toBe(key(row));
            expect(buildPkMap(['_id'], flat, [0])).toEqual({_id: ref});
        });
    });
});
