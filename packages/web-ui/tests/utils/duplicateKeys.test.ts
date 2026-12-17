import {describe, expect, it} from 'vitest';
import type {MergedRow} from '@/utils/dataGrid';
import {
    findDuplicateKeys,
    getDuplicateKey,
    getDuplicateKeyOccurrences,
} from '@/utils/duplicateKeys';

const loaded = (rows: unknown[][]): MergedRow[] =>
    rows.map((rowData, displayIndex) => ({type: 'existing', rowData, displayIndex}));
const groupsOf = (rows: unknown[][], keyColumns: number[]) =>
    findDuplicateKeys(loaded(rows), keyColumns).groups.map((group) => group.rows);

describe('duplicate keys (#1864)', () => {
    it('finds the rows of a repeated multi-column key', () => {
        // The issue's example: (42, 7) appears on three rows.
        const rows = [
            [42, 7, 'a'],
            [42, 8, 'b'],
            [42, 7, 'c'],
            [43, 7, 'd'],
            [42, 7, 'e'],
        ];
        expect(findDuplicateKeys(loaded(rows), [0, 1])).toEqual({
            groups: [{rows: [0, 2, 4]}],
            rowCount: 3,
        });
        // One column alone repeats more.
        expect(groupsOf(rows, [0])).toEqual([[0, 1, 2, 4]]);
    });

    it('leaves out the rows it is told to skip', () => {
        const rows = [[1], [1], [1]];
        const skipThird = (row: MergedRow) => row.displayIndex === 2;
        expect(findDuplicateKeys(loaded(rows), [0], skipThird)).toEqual({
            groups: [{rows: [0, 1]}],
            rowCount: 2,
        });
        expect(
            findDuplicateKeys(loaded(rows.slice(0, 2)), [0], (row) => row.displayIndex === 1),
        ).toEqual({
            groups: [],
            rowCount: 0,
        });
    });

    it('keeps NULL, empty text, the text "1" and the number 1 apart', () => {
        const rows = [[null], [''], ['1'], [1], [null], [''], ['1'], [1], [undefined]];
        expect(groupsOf(rows, [0])).toEqual([
            [0, 4, 8],
            [1, 5],
            [2, 6],
            [3, 7],
        ]);
    });

    it('treats NULLs in the same position as equal', () => {
        const rows = [
            [null, 1],
            [null, 1],
            [1, null],
            [null, null],
            [null, null],
        ];
        expect(groupsOf(rows, [0, 1])).toEqual([
            [0, 1],
            [3, 4],
        ]);
    });

    it('cannot mistake one split of the values for another', () => {
        const rows = [
            ['a,b', 'c'],
            ['a', 'b,c'],
            ['a","b', 'c'],
            ['a', '","b,c'],
            ['[1', '2]'],
            ['[1,', '2]'],
        ];
        expect(groupsOf(rows, [0, 1])).toEqual([]);
        expect(new Set(rows.map((row) => getDuplicateKey(row, [0, 1]))).size).toBe(rows.length);
    });

    it('compares each type by its own value', () => {
        expect(getDuplicateKey([0], [0])).toBe(getDuplicateKey([-0], [0]));
        expect(getDuplicateKey([Number.NaN], [0])).toBe(getDuplicateKey([Number.NaN], [0]));
        expect(getDuplicateKey([Number.NaN], [0])).not.toBe(getDuplicateKey([null], [0]));
        expect(getDuplicateKey([Infinity], [0])).not.toBe(getDuplicateKey([null], [0]));
        expect(getDuplicateKey([BigInt(1)], [0])).not.toBe(getDuplicateKey([1], [0]));
        expect(getDuplicateKey([true], [0])).not.toBe(getDuplicateKey([1], [0]));
        expect(getDuplicateKey([{a: 1}], [0])).toBe(getDuplicateKey([{a: 1}], [0]));
        expect(getDuplicateKey([{a: 1}], [0])).not.toBe(getDuplicateKey(['{"a":1}'], [0]));
    });

    it('reads columns by position, so a repeated name is its own column', () => {
        // SELECT a.id, b.id: the two "id" columns are told apart by index.
        const rows = [
            [1, 5],
            [1, 6],
            [2, 5],
        ];
        expect(groupsOf(rows, [0])).toEqual([[0, 1]]);
        expect(groupsOf(rows, [1])).toEqual([[0, 2]]);
        expect(groupsOf(rows, [0, 1])).toEqual([]);
    });

    it('orders keys by their first row and leaves rows added in the grid out', () => {
        const rows: MergedRow[] = [
            ...loaded([['b'], ['a'], ['a'], ['b'], ['c']]),
            {type: 'insertion', rowData: ['c'], displayIndex: 5, tempId: 't1'},
        ];
        const report = findDuplicateKeys(rows, [0]);
        expect(report.groups.map((group) => group.rows)).toEqual([
            [0, 3],
            [1, 2],
        ]);
        expect(getDuplicateKeyOccurrences(report, 0)).toEqual([
            {rowIndex: 0, colIndex: 0},
            {rowIndex: 3, colIndex: 0},
            {rowIndex: 1, colIndex: 0},
            {rowIndex: 2, colIndex: 0},
        ]);
    });

    it('reports nothing when every key is unique', () => {
        expect(findDuplicateKeys(loaded([[1], [2], [3]]), [0])).toEqual({groups: [], rowCount: 0});
        expect(findDuplicateKeys([], [0])).toEqual({groups: [], rowCount: 0});
    });
});
