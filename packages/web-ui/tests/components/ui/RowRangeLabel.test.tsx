import {describe, expect, it, vi} from 'vitest';
import {render} from '@testing-library/react';
import {RowRangeLabel} from '@/components/ui/RowRangeLabel';
import type {Pagination} from '@/types/editor';

vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string, options?: Record<string, unknown>) =>
            options ? `${key}|${JSON.stringify(options)}` : key,
        i18n: {language: 'en', changeLanguage: vi.fn()},
    }),
}));

const pg = (o: Partial<Pagination> = {}): Pagination => ({
    page: 1,
    page_size: 100,
    total_rows: null,
    has_more: true,
    ...o,
});

function text(pagination: Pagination | null | undefined, rowCount: number) {
    return render(<RowRangeLabel pagination={pagination} rowCount={rowCount} />).container
        .textContent;
}

describe('RowRangeLabel', () => {
    it('falls back to the row count without pagination', () => {
        expect(text(undefined, 7)).toBe('editor.rowsRetrieved|{"count":7}');
    });

    it('falls back to the row count for an empty page', () => {
        expect(text(pg({page: 3}), 0)).toBe('editor.rowsRetrieved|{"count":0}');
    });

    it('shows the range while the total is unknown', () => {
        expect(text(pg({page: 2}), 100)).toBe('editor.rowsRange|{"from":"101","to":"200"}');
    });

    it('shows the range of the total once it is known', () => {
        expect(text(pg({page: 2, total_rows: 450}), 100)).toBe(
            'editor.rowsRangeOf|{"from":"101","to":"200","total":"450"}',
        );
    });

    it('ends a last partial page at the loaded rows, not the page size', () => {
        const n = (v: number) => v.toLocaleString();
        expect(text(pg({page: 50, page_size: 100, total_rows: 4950, has_more: false}), 50)).toBe(
            `editor.rowsRangeOf|${JSON.stringify({from: n(4901), to: n(4950), total: n(4950)})}`,
        );
    });

    it('formats a full page of 5,000 rows', () => {
        const n = (v: number) => v.toLocaleString();
        expect(text(pg({page: 1, page_size: 5000, total_rows: 5000, has_more: false}), 5000)).toBe(
            `editor.rowsRangeOf|${JSON.stringify({from: n(1), to: n(5000), total: n(5000)})}`,
        );
    });
});
