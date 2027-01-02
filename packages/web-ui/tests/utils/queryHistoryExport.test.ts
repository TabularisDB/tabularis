import {describe, expect, it} from 'vitest';
import {formatQueryHistoryAsSql} from '@/utils/queryHistoryExport';
import {splitQueries} from '@/utils/sqlSplitter';
import {resolveSqlSyntax} from '@/utils/sqlSyntax';
import type {QueryHistoryEntry} from '@/types/queryHistory';

const entry: QueryHistoryEntry = {
    id: '1',
    sql: 'SELECT 1',
    executedAt: '2026-10-27T09:14:02.000Z',
    executionTimeMs: 12,
    status: 'success',
    rowsAffected: 1,
    error: null,
    database: 'main',
};

describe('formatQueryHistoryAsSql', () => {
    it('writes timestamps, outcomes and durations in the supplied order', () => {
        expect(
            formatQueryHistoryAsSql(
                [
                    entry,
                    {
                        ...entry,
                        sql: 'SELECT nme FROM users;',
                        status: 'error',
                        error: 'column nme does not exist',
                    },
                ],
                'UTC',
            ),
        ).toBe(
            '-- 2026-10-27 09:14:02 · success · 12 ms\nSELECT 1;\n\n' +
                '-- 2026-10-27 09:14:02 · failed · 12 ms\n-- ERROR: column nme does not exist\nSELECT nme FROM users;\n',
        );
    });

    it('uses the display timezone and omits an unrecorded duration', () => {
        expect(formatQueryHistoryAsSql([{...entry, executionTimeMs: null}], 'Asia/Tokyo')).toBe(
            '-- 2026-10-27 18:14:02 · success\nSELECT 1;\n',
        );
    });

    it.each([
        [0, '0 ms'],
        [12.300000011920929, '12 ms'],
        [1234.5, '1.23 s'],
    ])('formats recorded duration %s without floating-point noise', (executionTimeMs, duration) => {
        expect(formatQueryHistoryAsSql([{...entry, executionTimeMs}], 'UTC')).toBe(
            `-- 2026-10-27 09:14:02 · success · ${duration}\nSELECT 1;\n`,
        );
    });

    it('keeps every line of an error inside a comment, including Unicode separators', () => {
        const error = 'bad SQL\r\nDROP TABLE users;\rnext\n*/\u0085--\u2028/*\u2029last';
        expect(formatQueryHistoryAsSql([{...entry, status: 'error', error}], 'UTC')).toBe(
            '-- 2026-10-27 09:14:02 · failed · 12 ms\n' +
                '-- ERROR: bad SQL\n-- DROP TABLE users;\n-- next\n-- */\n-- --\n-- /*\n-- last\nSELECT 1;\n',
        );
    });

    it('keeps invalid timestamps on one comment line', () => {
        expect(
            formatQueryHistoryAsSql([{...entry, executedAt: 'invalid\nDROP TABLE users;'}], 'UTC'),
        ).toBe('-- invalid DROP TABLE users; · success · 12 ms\nSELECT 1;\n');
    });

    it.each([
        ['SELECT 1;  \n', 'SELECT 1;'],
        ['SELECT 1 -- note', 'SELECT 1 -- note\n;'],
        ['SELECT 1 -- note;', 'SELECT 1 -- note;\n;'],
        ['SELECT 1; -- note', 'SELECT 1; -- note'],
        ['SELECT 1; /* note */', 'SELECT 1; /* note */'],
        ['SELECT 1 /* note */', 'SELECT 1 /* note */;'],
        ["SELECT 'first;\nsecond'", "SELECT 'first;\nsecond';"],
        ['SELECT 1 AS foo$$$ -- note', 'SELECT 1 AS foo$$$ -- note\n;'],
        ['SELECT 1 AS foo$$a$ -- note', 'SELECT 1 AS foo$$a$ -- note\n;'],
    ])('terminates SQL without rewriting its contents: %s', (sql, expected) => {
        const out = formatQueryHistoryAsSql(
            [
                {...entry, sql},
                {...entry, id: '2', sql: 'SELECT 2'},
            ],
            'UTC',
        );
        expect(out).toBe(
            `-- 2026-10-27 09:14:02 · success · 12 ms\n${expected}\n\n` +
                '-- 2026-10-27 09:14:02 · success · 12 ms\nSELECT 2;\n',
        );
        expect(splitQueries(out, 'postgres')).toHaveLength(2);
    });

    it.each([
        ["SELECT '#hashtag' FROM posts;", "SELECT '#hashtag' FROM posts;"],
        ["SELECT '#hashtag'", "SELECT '#hashtag';"],
        ["SELECT 'a--b';", "SELECT 'a--b';"],
        ["SELECT 'a--b'", "SELECT 'a--b';"],
    ])('ignores comment markers inside strings across dialects: %s', (sql, expected) => {
        for (const dialect of ['postgres', 'mysql'] as const) {
            const out = formatQueryHistoryAsSql(
                [
                    {...entry, sql},
                    {...entry, id: '2', sql: 'SELECT 2'},
                ],
                'UTC',
                dialect,
            );
            expect(out).toBe(
                `-- 2026-10-27 09:14:02 · success · 12 ms\n${expected}\n\n` +
                    '-- 2026-10-27 09:14:02 · success · 12 ms\nSELECT 2;\n',
            );
            expect(splitQueries(out, dialect)).toHaveLength(2);
        }
    });

    it.each([
        ['SELECT 5 # 3', 'SELECT 5 # 3;'],
        ['SELECT 5 # 3;', 'SELECT 5 # 3;'],
        ["SELECT data #> '{a}' FROM t;", "SELECT data #> '{a}' FROM t;"],
    ])('does not treat PostgreSQL # operators as comments: %s', (sql, expected) => {
        const out = formatQueryHistoryAsSql(
            [
                {...entry, sql},
                {...entry, id: '2', sql: 'SELECT 2'},
            ],
            'UTC',
            'postgres',
        );
        expect(out).toBe(
            `-- 2026-10-27 09:14:02 · success · 12 ms\n${expected}\n\n` +
                '-- 2026-10-27 09:14:02 · success · 12 ms\nSELECT 2;\n',
        );
        expect(splitQueries(out, 'postgres')).toHaveLength(2);
    });

    it.each([
        ['SELECT 1 # note', 'SELECT 1 # note\n;'],
        ['SELECT 1 # note;', 'SELECT 1 # note;\n;'],
        ['SELECT 1; # note', 'SELECT 1; # note'],
        ['SELECT 1 -- \r\n', 'SELECT 1 --\n;'],
        ['SELECT 1; -- ', 'SELECT 1; --'],
        ['SELECT 1 --\f note', 'SELECT 1 --\f note\n;'],
        ['SELECT 1 -- note\n;', 'SELECT 1 -- note\n;'],
        ['SELECT 1--1', 'SELECT 1--1;'],
        ['SELECT 1--1;', 'SELECT 1--1;'],
    ])('preserves MySQL comment and statement boundaries for %s', (sql, expected) => {
        const out = formatQueryHistoryAsSql(
            [
                {...entry, sql},
                {...entry, id: '2', sql: 'SELECT 2'},
            ],
            'UTC',
            'mysql',
        );
        expect(out).toBe(
            `-- 2026-10-27 09:14:02 · success · 12 ms\n${expected}\n\n` +
                '-- 2026-10-27 09:14:02 · success · 12 ms\nSELECT 2;\n',
        );
        expect(splitQueries(out, 'mysql')).toHaveLength(2);
    });

    it('uses the hash comment capability of a plugin driver', () => {
        const syntax = resolveSqlSyntax({
            sql_dialect: 'generic',
            sql_syntax: {hash_comments: true},
        });
        const out = formatQueryHistoryAsSql(
            [
                {...entry, sql: 'SELECT 1 # note'},
                {...entry, id: '2', sql: "SELECT '#'"},
            ],
            'UTC',
            syntax,
        );
        expect(out).toBe(
            '-- 2026-10-27 09:14:02 · success · 12 ms\nSELECT 1 # note\n;\n\n' +
                "-- 2026-10-27 09:14:02 · success · 12 ms\nSELECT '#';\n",
        );
        expect(splitQueries(out, syntax)).toHaveLength(2);
    });

    it('returns no content for an empty history', () => {
        expect(formatQueryHistoryAsSql([], 'UTC')).toBe('');
    });
});
