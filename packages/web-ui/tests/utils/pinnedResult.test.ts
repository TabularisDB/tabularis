import {describe, expect, it} from 'vitest';
import type {QueryResult} from '@/types/editor';
import {MASKED_PLACEHOLDER} from '@/utils/columnMasking';
import {
    createPinnedResult,
    estimateRowsBytes,
    getPinUnavailableReason,
    PINNED_RESULT_MAX_BYTES,
} from '@/utils/pinnedResult';

const result = (overrides: Partial<QueryResult> = {}): QueryResult => ({
    columns: ['id', 'email', 'note'],
    rows: [
        [1, 'ann@example.com', 'first'],
        [2, 'bob@example.com', 'second'],
    ],
    affected_rows: 0,
    pagination: {page: 1, page_size: 100, total_rows: null, has_more: false},
    ...overrides,
});

describe('createPinnedResult', () => {
    it('keeps no value of a masked column, only the placeholder', () => {
        const pinned = createPinnedResult(result(), new Set([1]), {
            connectionId: 'c1',
            tableName: 'users',
            capturedAt: 1000,
        });
        expect(pinned.rows).toEqual([
            [1, MASKED_PLACEHOLDER, 'first'],
            [2, MASKED_PLACEHOLDER, 'second'],
        ]);
        expect(JSON.stringify(pinned)).not.toContain('@example.com');
        expect(pinned).toMatchObject({
            columns: ['id', 'email', 'note'],
            capturedAt: 1000,
            maskedColumns: [1],
            connectionId: 'c1',
            tableName: 'users',
            page: 1,
            truncated: false,
        });
    });

    it('copies the rows, so later changes to the live result do not reach the pin', () => {
        const live = result();
        const pinned = createPinnedResult(live, new Set(), {connectionId: 'c1'});
        live.rows[0][2] = 'edited in place';
        live.rows.push([3, 'cy@example.com', 'third']);
        live.columns.push('extra');
        expect(pinned.rows).toEqual([
            [1, 'ann@example.com', 'first'],
            [2, 'bob@example.com', 'second'],
        ]);
        expect(pinned.columns).toEqual(['id', 'email', 'note']);
    });

    it('marks a copy that holds only part of the rows', () => {
        const more = {page: 3, page_size: 2, total_rows: null, has_more: true};
        expect(
            createPinnedResult(result({pagination: more}), new Set(), {connectionId: 'c1'}),
        ).toMatchObject({page: 3, truncated: true});
        expect(
            createPinnedResult(result({pagination: undefined, truncated: true}), new Set(), {
                connectionId: 'c1',
            }),
        ).toMatchObject({page: null, truncated: true});
        // The last page has no more rows after it, but the earlier pages are not in the copy.
        const last = {page: 2, page_size: 2, total_rows: null, has_more: false};
        expect(
            createPinnedResult(result({pagination: last}), new Set(), {connectionId: 'c1'}),
        ).toMatchObject({page: 2, truncated: true});
    });
});

describe('getPinUnavailableReason', () => {
    it('allows a loaded result with columns, even with no rows', () => {
        expect(getPinUnavailableReason(result(), false, new Set())).toBeNull();
        expect(getPinUnavailableReason(result({rows: []}), false, new Set())).toBeNull();
    });

    it('says why pinning is not possible', () => {
        expect(getPinUnavailableReason(result(), true, new Set())).toBe('loading');
        expect(getPinUnavailableReason(null, false, new Set())).toBe('noColumns');
        expect(getPinUnavailableReason(result({columns: [], rows: []}), false, new Set())).toBe(
            'noColumns',
        );
        const big = 'x'.repeat(1024 * 1024);
        const rows = Array.from({length: 17}, (_, i) => [i, big]);
        expect(
            getPinUnavailableReason(result({columns: ['id', 'blob'], rows}), false, new Set()),
        ).toBe('tooLarge');
        // Masked values are not copied, so they do not count against the limit.
        expect(
            getPinUnavailableReason(result({columns: ['id', 'blob'], rows}), false, new Set([1])),
        ).toBeNull();
    });

    it('counts a slot for every cell, empty strings included', () => {
        expect(estimateRowsBytes([Array(100).fill('')], new Set())).toBe(16 + 100 * 8);
        // A wide result of empty strings is large in memory even with no text in it.
        const row = Array(100).fill('');
        const rows = Array<unknown[]>(50_000).fill(row);
        const columns = row.map((_, i) => `c${i}`);
        expect(getPinUnavailableReason(result({columns, rows}), false, new Set())).toBe('tooLarge');
    });

    it('stops estimating once the limit is passed', () => {
        const big = 'x'.repeat(PINNED_RESULT_MAX_BYTES);
        const size = estimateRowsBytes([[big], [big], [big]], new Set());
        expect(size).toBeGreaterThan(PINNED_RESULT_MAX_BYTES);
        expect(size).toBeLessThan(PINNED_RESULT_MAX_BYTES * 3);
    });
});
