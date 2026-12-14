import {describe, it, expect} from 'vitest';
import {
    applyColumnOrder,
    getDisplayColumnIndices,
    identityColumnOrder,
    isIdentityColumnOrder,
    moveVisibleColumn,
    moveVisibleColumnBy,
    resolveColumnOrder,
    toColumnOrderState,
    toDisplayIndices,
    toSourceIndices,
} from '@/utils/columnOrder';

const columns = ['id', 'name', 'email', 'age'];
const none: ReadonlySet<number> = new Set<number>();

describe('columnOrder', () => {
    describe('identityColumnOrder / isIdentityColumnOrder', () => {
        it('lists every column in result order', () => {
            expect(identityColumnOrder(4)).toEqual([0, 1, 2, 3]);
            expect(identityColumnOrder(0)).toEqual([]);
        });

        it('tells the result order from any other order', () => {
            expect(isIdentityColumnOrder([0, 1, 2])).toBe(true);
            expect(isIdentityColumnOrder([])).toBe(true);
            expect(isIdentityColumnOrder([0, 2, 1])).toBe(false);
        });
    });

    describe('toColumnOrderState / resolveColumnOrder', () => {
        it('stores nothing for the result order', () => {
            expect(toColumnOrderState(columns, [0, 1, 2, 3])).toBeNull();
        });

        it('gives the stored order back for the same columns', () => {
            const state = toColumnOrderState(columns, [0, 3, 1, 2]);
            expect(resolveColumnOrder(state, columns)).toEqual([0, 3, 1, 2]);
        });

        it('is the result order without a state', () => {
            expect(resolveColumnOrder(null, columns)).toEqual([0, 1, 2, 3]);
            expect(resolveColumnOrder(undefined, columns)).toEqual([0, 1, 2, 3]);
        });

        it('is the result order for a result with other columns', () => {
            const state = toColumnOrderState(columns, [0, 3, 1, 2]);
            expect(resolveColumnOrder(state, ['id', 'name', 'email', 'age', 'extra'])).toEqual([
                0, 1, 2, 3, 4,
            ]);
            expect(resolveColumnOrder(state, ['age', 'id', 'name', 'email'])).toEqual([0, 1, 2, 3]);
        });

        it('ignores a state that is not an order of the columns', () => {
            const key = toColumnOrderState(columns, [0, 3, 1, 2])!.columnSetKey;
            for (const order of [
                [0, 0, 1, 2],
                [0, 1, 2],
                [0, 1, 2, 9],
                [0, 1, 2, 3, 4],
                [0, 1.5, 2, 3],
            ]) {
                expect(resolveColumnOrder({columnSetKey: key, order}, columns)).toEqual([
                    0, 1, 2, 3,
                ]);
            }
        });
    });

    describe('getDisplayColumnIndices', () => {
        it('lists the visible columns in screen order', () => {
            expect(getDisplayColumnIndices([0, 3, 1, 2], none)).toEqual([0, 3, 1, 2]);
        });

        it('leaves out hidden columns without moving the others', () => {
            expect(getDisplayColumnIndices([0, 3, 1, 2], new Set([1]))).toEqual([0, 3, 2]);
        });

        it('equals the ascending visible list for the result order', () => {
            expect(getDisplayColumnIndices([0, 1, 2, 3], new Set([2]))).toEqual([0, 1, 3]);
        });
    });

    describe('moveVisibleColumn', () => {
        it('moves a column so it lands at the given screen position', () => {
            expect(moveVisibleColumn([0, 1, 2, 3], none, 3, 1)).toEqual([0, 3, 1, 2]);
            expect(moveVisibleColumn([0, 1, 2, 3], none, 0, 3)).toEqual([1, 2, 3, 0]);
            expect(moveVisibleColumn([0, 1, 2, 3], none, 2, 0)).toEqual([2, 0, 1, 3]);
        });

        it('returns the same order when the column is already there', () => {
            const order = [0, 3, 1, 2];
            expect(moveVisibleColumn(order, none, 3, 1)).toBe(order);
        });

        it('clamps a position past the ends', () => {
            expect(moveVisibleColumn([0, 1, 2, 3], none, 1, 99)).toEqual([0, 2, 3, 1]);
            expect(moveVisibleColumn([0, 1, 2, 3], none, 2, -5)).toEqual([2, 0, 1, 3]);
        });

        it('counts only visible columns and keeps hidden ones in place', () => {
            // visible: 0, 2, 3 (column 1 is hidden); move column 3 to screen position 1
            const moved = moveVisibleColumn([0, 1, 2, 3], new Set([1]), 3, 1);
            expect(moved).toEqual([0, 1, 3, 2]);
            expect(getDisplayColumnIndices(moved, new Set([1]))).toEqual([0, 3, 2]);
        });

        it('moves to the end of the visible columns when it is the last position', () => {
            const moved = moveVisibleColumn([0, 1, 2, 3], new Set([3]), 0, 2);
            expect(getDisplayColumnIndices(moved, new Set([3]))).toEqual([1, 2, 0]);
        });

        it('does not move a hidden or unknown column', () => {
            const order = [0, 1, 2, 3];
            expect(moveVisibleColumn(order, new Set([1]), 1, 0)).toBe(order);
            expect(moveVisibleColumn(order, none, 9, 0)).toBe(order);
        });

        it('does nothing when there is only one visible column', () => {
            const order = [0, 1, 2];
            expect(moveVisibleColumn(order, new Set([1, 2]), 0, 0)).toBe(order);
        });

        it('always returns an order of the same columns', () => {
            for (let col = 0; col < 4; col++) {
                for (let position = -1; position <= 4; position++) {
                    const moved = moveVisibleColumn([0, 1, 2, 3], none, col, position);
                    expect([...moved].sort()).toEqual([0, 1, 2, 3]);
                }
            }
        });
    });

    describe('moveVisibleColumnBy', () => {
        it('moves a column one place left or right', () => {
            expect(moveVisibleColumnBy([0, 1, 2, 3], none, 2, -1)).toEqual([0, 2, 1, 3]);
            expect(moveVisibleColumnBy([0, 1, 2, 3], none, 1, 1)).toEqual([0, 2, 1, 3]);
        });

        it('stops at the edges', () => {
            const order = [0, 1, 2, 3];
            expect(moveVisibleColumnBy(order, none, 0, -1)).toBe(order);
            expect(moveVisibleColumnBy(order, none, 3, 1)).toBe(order);
        });

        it('steps over a hidden column', () => {
            // visible: 0, 2, 3; column 2 moves left past 0 only, not onto the hidden 1
            const moved = moveVisibleColumnBy([0, 1, 2, 3], new Set([1]), 2, -1);
            expect(getDisplayColumnIndices(moved, new Set([1]))).toEqual([2, 0, 3]);
        });
    });

    describe('applyColumnOrder', () => {
        const data = [
            [1, 'ann', 30],
            [2, 'bob', 41],
        ];

        it('puts the columns and every row in the order', () => {
            expect(applyColumnOrder(['id', 'name', 'age'], data, [0, 2, 1])).toEqual({
                columns: ['id', 'age', 'name'],
                data: [
                    [1, 30, 'ann'],
                    [2, 41, 'bob'],
                ],
            });
        });

        it('hands back the very same arrays for the result order', () => {
            const columns = ['id', 'name', 'age'];
            const result = applyColumnOrder(columns, data, [0, 1, 2]);
            expect(result.columns).toBe(columns);
            expect(result.data).toBe(data);
        });

        it('ignores an order that does not fit the columns', () => {
            const columns = ['id', 'name', 'age'];
            expect(applyColumnOrder(columns, data, [1, 0]).columns).toBe(columns);
        });

        it('does not change the data it is given', () => {
            const rows = [[1, 'ann', 30]];
            applyColumnOrder(['id', 'name', 'age'], rows, [2, 1, 0]);
            expect(rows).toEqual([[1, 'ann', 30]]);
        });
    });

    describe('hidden columns under an order', () => {
        const order = [0, 3, 1, 2];

        it('turns result indices into screen positions', () => {
            expect([...toDisplayIndices(new Set([1, 3]), order)].sort()).toEqual([1, 2]);
        });

        it('turns screen positions back into result indices', () => {
            expect([...toSourceIndices(new Set([1, 2]), order)].sort()).toEqual([1, 3]);
        });

        it('round-trips', () => {
            const hidden = new Set([0, 2]);
            expect([...toSourceIndices(toDisplayIndices(hidden, order), order)].sort()).toEqual([
                0, 2,
            ]);
        });

        it('keeps the same empty set', () => {
            const none = new Set<number>();
            expect(toDisplayIndices(none, order)).toBe(none);
            expect(toSourceIndices(none, order)).toBe(none);
        });

        it('drops positions that do not exist', () => {
            expect([...toSourceIndices(new Set([9, -1, 1]), order)]).toEqual([3]);
        });
    });
});
