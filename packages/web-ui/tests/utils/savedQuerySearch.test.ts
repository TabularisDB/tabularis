import {describe, it, expect} from 'vitest';
import {
    getSavedQueryExcerpt,
    matchesSavedQuery,
    EXCERPT_MAX_LENGTH,
} from '@/utils/savedQuerySearch';
import {groupQueriesByFolder} from '@/utils/savedQueryFolders';
import type {SavedQuery, SavedQueryFolder} from '@/contexts/SavedQueriesContext';

describe('matchesSavedQuery', () => {
    const query = {name: 'Monthly Report', sql: 'SELECT *\nFROM Orders'};

    it('matches everything when the search is empty or blank', () => {
        expect(matchesSavedQuery(query, '')).toBe(true);
        expect(matchesSavedQuery(query, '   ')).toBe(true);
    });

    it('matches the name and the SQL body case-insensitively', () => {
        expect(matchesSavedQuery(query, 'monthly')).toBe(true);
        expect(matchesSavedQuery(query, 'ORDERS')).toBe(true);
        expect(matchesSavedQuery(query, 'missing')).toBe(false);
    });

    it('treats regex characters literally', () => {
        expect(matchesSavedQuery({name: 'a', sql: 'SELECT 1'}, '.*')).toBe(false);
        expect(matchesSavedQuery({name: 'a', sql: 'WHERE x (y)'}, '(y)')).toBe(true);
    });
});

describe('matchesSavedQuery with names only', () => {
    const query = {name: 'Daily totals', sql: 'SELECT * FROM billing'};

    it('matches everything when the search is empty or blank', () => {
        expect(matchesSavedQuery(query, '', true)).toBe(true);
        expect(matchesSavedQuery(query, '   ', true)).toBe(true);
    });

    it('ignores a match that is only in the SQL body', () => {
        expect(matchesSavedQuery(query, 'billing')).toBe(true);
        expect(matchesSavedQuery(query, 'billing', true)).toBe(false);
    });

    it('matches the name case-insensitively with the trimmed search', () => {
        expect(matchesSavedQuery(query, '  DAILY ', true)).toBe(true);
        expect(matchesSavedQuery(query, 'totals', true)).toBe(true);
    });

    it('treats regex characters literally', () => {
        expect(matchesSavedQuery({name: 'a.b', sql: ''}, 'a.b', true)).toBe(true);
        expect(matchesSavedQuery({name: 'axb', sql: ''}, 'a.b', true)).toBe(false);
    });

    it('keeps queries inside their folders when filtering by name', () => {
        const folders = [
            {id: 'f1', name: 'Reports', created_at: '', updated_at: ''},
            {id: 'f2', name: 'Admin', created_at: '', updated_at: ''},
        ];
        const queries = [
            {id: 'q1', name: 'Billing reconciliation', sql: 'SELECT 1', folder_id: 'f1'},
            {id: 'q2', name: 'Daily totals', sql: 'SELECT * FROM billing', folder_id: 'f1'},
            {id: 'q3', name: 'Billing cleanup', sql: 'DELETE FROM t', folder_id: 'f2'},
            {id: 'q4', name: 'Misc', sql: 'SELECT billing', folder_id: null},
        ] as unknown as SavedQuery[];

        const byName = queries.filter((q) => matchesSavedQuery(q, 'billing', true));
        const groups = groupQueriesByFolder(byName, folders as unknown as SavedQueryFolder[]);

        expect(groups.folders.map((g) => [g.folder.id, g.queries.map((q) => q.id)])).toEqual([
            ['f2', ['q3']],
            ['f1', ['q1']],
        ]);
        expect(groups.unfiled).toEqual([]);
    });
});

describe('getSavedQueryExcerpt', () => {
    it('returns null without a search or without a SQL match', () => {
        expect(getSavedQueryExcerpt('SELECT 1', '')).toBeNull();
        expect(getSavedQueryExcerpt('SELECT 1', '  ')).toBeNull();
        expect(getSavedQueryExcerpt('SELECT 1', 'orders')).toBeNull();
    });

    it('returns the line of a match beyond the first line, keeping original casing', () => {
        const sql = 'SELECT id\n  FROM Orders\nWHERE x = 1';
        expect(getSavedQueryExcerpt(sql, 'orders')).toEqual({
            before: 'FROM ',
            match: 'Orders',
            after: '',
            truncatedStart: false,
            truncatedEnd: false,
        });
    });

    it('only uses the first match', () => {
        const result = getSavedQueryExcerpt('a foo b\nfoo c', 'foo');
        expect(result?.before).toBe('a ');
        expect(result?.after).toBe(' b');
    });

    it('handles matches on the first line and CRLF endings', () => {
        const result = getSavedQueryExcerpt('SELECT 1\r\nFROM t', 'select');
        expect(result).toMatchObject({before: '', match: 'SELECT', after: ' 1'});
    });

    it('trims a long line to a window around the match with ellipses', () => {
        const sql = `${'a'.repeat(200)} NEEDLE ${'b'.repeat(200)}`;
        const result = getSavedQueryExcerpt(sql, 'needle')!;
        expect(result.match).toBe('NEEDLE');
        expect(result.truncatedStart).toBe(true);
        expect(result.truncatedEnd).toBe(true);
        expect(result.before.length + result.match.length + result.after.length).toBe(
            EXCERPT_MAX_LENGTH,
        );
    });

    it('does not truncate the start when the match is near the beginning', () => {
        const result = getSavedQueryExcerpt(`id, ${'x'.repeat(200)}`, 'id')!;
        expect(result.truncatedStart).toBe(false);
        expect(result.truncatedEnd).toBe(true);
    });

    it('keeps the whole match even when it exceeds the window', () => {
        const term = 'z'.repeat(120);
        const result = getSavedQueryExcerpt(`select ${term} from t`, term)!;
        expect(result.match).toBe(term);
    });

    it('keeps markup and special characters verbatim', () => {
        const result = getSavedQueryExcerpt("WHERE a = '<b>x</b>' AND c", '<b>')!;
        expect(result.match).toBe('<b>');
        expect(result.after).toBe("x</b>' AND c");
    });

    it('is not thrown off by characters whose case mapping changes length', () => {
        const result = getSavedQueryExcerpt('İİİ select x', 'select')!;
        expect(result.before).toBe('İİİ ');
        expect(result.match).toBe('select');
    });
});
