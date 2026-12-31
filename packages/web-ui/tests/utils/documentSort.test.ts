import {describe, expect, it} from 'vitest';
import {getDocumentSortInfo, restoreDocumentSort, updateDocumentSort} from '@/utils/documentSort';
import {getColumnSortInfo, updateSortClause} from '@/utils/dataGrid';
import type {DriverCapabilities} from '@/types/plugins';

describe('documentSort', () => {
    describe('updateDocumentSort', () => {
        it('cycles a field through both directions and no sort', () => {
            expect(updateDocumentSort('', 'city', false)).toBe('{ city: 1 }');
            expect(updateDocumentSort('{ city: 1 }', 'city', false)).toBe('{ city: -1 }');
            expect(updateDocumentSort('{ city: -1 }', 'city', false)).toBe('');
        });

        it('starts from the default direction', () => {
            expect(updateDocumentSort('', 'city', false, 'desc')).toBe('{ city: -1 }');
            expect(updateDocumentSort('{ city: -1 }', 'city', false, 'desc')).toBe('{ city: 1 }');
            expect(updateDocumentSort('{ city: 1 }', 'city', false, 'desc')).toBe('');
        });

        it('replaces the other fields on a plain click and keeps them on an additive one', () => {
            expect(updateDocumentSort('{ _id: -1 }', 'city', false)).toBe('{ city: 1 }');
            expect(updateDocumentSort('{ _id: -1 }', 'city', true)).toBe('{ _id: -1, city: 1 }');
            expect(updateDocumentSort('{ _id: 1, city: 1 }', '_id', true)).toBe(
                '{ _id: -1, city: 1 }',
            );
            expect(updateDocumentSort('{ _id: -1, city: -1 }', 'city', true)).toBe('{ _id: -1 }');
            expect(updateDocumentSort('{ city: -1 }', 'city', true)).toBe('');
        });

        it('reads quoted names, nested paths and a trailing comma', () => {
            const sort = `{'address.city': -1, "first name": 1,}`;
            expect(updateDocumentSort(sort, 'age', true)).toBe(
                '{ "address.city": -1, "first name": 1, age: 1 }',
            );
        });

        it('leaves a document it cannot read alone on an additive click', () => {
            const byScore = "{ score: { $meta: 'textScore' } }";
            expect(updateDocumentSort(byScore, 'city', true)).toBe(byScore);
            expect(updateDocumentSort(byScore, 'city', false)).toBe('{ city: 1 }');
            expect(updateDocumentSort('{ city: 1', 'age', true)).toBe('{ city: 1');
            expect(updateDocumentSort('{ city: 1 age: 1 }', 'age', true)).toBe(
                '{ city: 1 age: 1 }',
            );
        });
    });

    describe('getDocumentSortInfo', () => {
        it('gives the direction and position of each field', () => {
            const {byColumn, termCount} = getDocumentSortInfo('{ _id: -1, city: 1 }');
            expect(termCount).toBe(2);
            expect(byColumn.get('_id')).toEqual({direction: 'desc', priority: 1});
            expect(byColumn.get('city')).toEqual({direction: 'asc', priority: 2});
        });

        it('has nothing to show without a sort it can read', () => {
            for (const sort of [undefined, '', '{}', '{ s: { $meta: 1 } }', 'city DESC']) {
                expect(getDocumentSortInfo(sort).termCount).toBe(0);
            }
        });
    });

    describe('restoreDocumentSort', () => {
        it('keeps a sort document as it was typed', () => {
            for (const sort of [
                '{name:1,since:-1}',
                '{name:1}',
                ' { name: 1, since: -1 } ',
                "{ score: { $meta: 'textScore' } }",
                '/* newest */ {since:-1}',
            ]) {
                expect(restoreDocumentSort(sort)).toBe(sort);
            }
        });

        it('drops an ORDER BY clause and an empty sort', () => {
            for (const sort of [undefined, '', '  ', 'name ASC', '`name` DESC, since ASC']) {
                expect(restoreDocumentSort(sort)).toBe('');
            }
        });
    });

    it('is what the grid uses for drivers with query documents, and only for them', () => {
        const documents = {query_documents: true} as DriverCapabilities;
        const sql = {identifier_quote: '"'} as DriverCapabilities;
        expect(updateSortClause('', 'city', false, 'asc', documents)).toBe('{ city: 1 }');
        expect(updateSortClause('', 'city', false, 'asc', sql)).toMatch(/city"? ASC/);
        expect(getColumnSortInfo(['city'], '{ city: -1 }', documents).byColumn.get('city')).toEqual(
            {direction: 'desc', priority: 1},
        );
    });
});
