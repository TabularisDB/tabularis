import {describe, expect, it} from 'vitest';
import type {ServerSession} from '@/api/contract';
import type {DriverCapabilities} from '@/types/plugins';
import {
    filterServerSessions,
    formatSessionDuration,
    isSessionActive,
    sortServerSessions,
    supportsServerSessionCancel,
    supportsServerSessions,
    truncateSessionQuery,
    parseSessionMinDuration,
    validateSessionMinDuration,
} from '@/utils/serverSessions';

const sampleSessions: ServerSession[] = [
    {
        id: '10',
        user: 'app',
        host: '10.0.0.1:5010',
        database: 'orders',
        command: 'Query',
        state: 'Sending data',
        duration_ms: 45_000,
        query: 'SELECT * FROM orders WHERE status = "open"',
        is_current: false,
    },
    {
        id: '2',
        user: 'root',
        host: '127.0.0.1:4000',
        database: null,
        command: 'Sleep',
        state: null,
        duration_ms: 500,
        query: null,
        is_current: true,
    },
    {
        id: '100',
        user: 'analytics',
        host: '10.0.0.9:8899',
        database: 'warehouse',
        command: 'Query',
        state: 'Creating sort index',
        duration_ms: 3_720_000,
        query: 'SELECT id FROM events ORDER BY created_at DESC',
        is_current: false,
    },
];

describe('serverSessions', () => {
    describe('minimum duration filter', () => {
        const durations: ServerSession[] = [
            {...sampleSessions[2], id: 'at', duration_ms: 30_000},
            {...sampleSessions[0], id: 'below', duration_ms: 29_999},
            {...sampleSessions[0], id: 'unknown', duration_ms: null},
        ];

        it('includes the boundary, drops shorter and unknown sessions', () => {
            expect(filterServerSessions(durations, '', false, 30).map((s) => s.id)).toEqual(['at']);
            expect(filterServerSessions(durations, '', false, 31)).toEqual([]);
        });

        it('keeps unknown durations only while the threshold is unset', () => {
            expect(filterServerSessions(durations, '', false, null).map((s) => s.id)).toEqual([
                'at',
                'below',
                'unknown',
            ]);
            expect(filterServerSessions(durations, '', false, 0).map((s) => s.id)).toEqual([
                'at',
                'below',
            ]);
        });

        it('combines with search, active only and sorting', () => {
            expect(filterServerSessions(durations, 'analytics', true, 30).map((s) => s.id)).toEqual(
                ['at'],
            );
            expect(
                sortServerSessions(
                    filterServerSessions(durations, '', false, 0),
                    'duration',
                    'desc',
                ).map((s) => s.id),
            ).toEqual(['at', 'below']);
        });

        it('accepts whole nonnegative seconds only', () => {
            expect(validateSessionMinDuration('')).toBeNull();
            expect(validateSessionMinDuration('   ')).toBeNull();
            expect(validateSessionMinDuration('0')).toBeNull();
            expect(validateSessionMinDuration(' 30 ')).toBeNull();
            expect(validateSessionMinDuration('-1')).toBe('negative');
            expect(validateSessionMinDuration('2.5')).toBe('invalid');
            expect(validateSessionMinDuration('1e3')).toBe('invalid');
            expect(validateSessionMinDuration('abc')).toBe('invalid');
            expect(validateSessionMinDuration('9'.repeat(400))).toBe('invalid');
            expect(parseSessionMinDuration('30')).toBe(30);
            expect(parseSessionMinDuration('abc')).toBeNull();
        });
    });

    describe('supportsServerSessions', () => {
        it('returns true only when server_sessions capability is explicitly enabled', () => {
            expect(supportsServerSessions(null)).toBe(false);
            expect(supportsServerSessions(undefined)).toBe(false);
            expect(
                supportsServerSessions({
                    schemas: false,
                    views: true,
                    routines: false,
                    file_based: false,
                    identifier_quote: '`',
                    sql_dialect: 'generic',
                    server_sessions: false,
                } as DriverCapabilities),
            ).toBe(false);
            expect(
                supportsServerSessions({
                    schemas: true,
                    views: true,
                    routines: true,
                    file_based: false,
                    identifier_quote: '"',
                    sql_dialect: 'generic',
                    server_sessions: true,
                } as DriverCapabilities),
            ).toBe(true);
        });
    });

    describe('formatSessionDuration', () => {
        it('formats null, milliseconds, seconds, minutes, and hours', () => {
            expect(formatSessionDuration(null)).toBe('—');
            expect(formatSessionDuration(undefined)).toBe('—');
            expect(formatSessionDuration(0)).toBe('0 ms');
            expect(formatSessionDuration(420)).toBe('420 ms');
            expect(formatSessionDuration(12_000)).toBe('12s');
            expect(formatSessionDuration(125_000)).toBe('2m 5s');
            expect(formatSessionDuration(120_000)).toBe('2m');
            expect(formatSessionDuration(3_720_000)).toBe('1h 2m');
            expect(formatSessionDuration(7_200_000)).toBe('2h');
        });
    });

    describe('truncateSessionQuery', () => {
        it('handles empty, short, multiline, and long statements', () => {
            expect(truncateSessionQuery(null)).toEqual({preview: '', truncated: false});
            expect(truncateSessionQuery('   ')).toEqual({preview: '', truncated: false});
            expect(truncateSessionQuery('SELECT 1')).toEqual({
                preview: 'SELECT 1',
                truncated: false,
            });
            expect(truncateSessionQuery('SELECT *\nFROM orders')).toEqual({
                preview: 'SELECT * FROM orders',
                truncated: true,
            });
            expect(truncateSessionQuery("SELECT 'a  b'")).toEqual({
                preview: "SELECT 'a b'",
                truncated: true,
            });
            const longSql = `SELECT ${'a'.repeat(150)}`;
            const res = truncateSessionQuery(longSql, 40);
            expect(res.truncated).toBe(true);
            expect(res.preview.endsWith('…')).toBe(true);
            expect(res.preview.length).toBeLessThanOrEqual(40);
        });
    });

    describe('isSessionActive & filterServerSessions', () => {
        it('filters idle sessions when onlyActive is enabled and matches across fields', () => {
            expect(isSessionActive(sampleSessions[0])).toBe(true);
            expect(isSessionActive(sampleSessions[1])).toBe(false);

            expect(filterServerSessions(sampleSessions, '', true).map((s) => s.id)).toEqual([
                '10',
                '100',
            ]);
            expect(
                filterServerSessions(sampleSessions, 'warehouse', false).map((s) => s.id),
            ).toEqual(['100']);
            expect(
                filterServerSessions(sampleSessions, '127.0.0.1', false).map((s) => s.id),
            ).toEqual(['2']);
        });
    });

    describe('supportsServerSessionCancel', () => {
        it('defaults to true when server_sessions is enabled and respects explicit false', () => {
            expect(supportsServerSessionCancel(null)).toBe(false);
            expect(supportsServerSessionCancel({server_sessions: false})).toBe(false);
            expect(supportsServerSessionCancel({server_sessions: true})).toBe(true);
            expect(
                supportsServerSessionCancel({server_sessions: true, server_session_cancel: true}),
            ).toBe(true);
            expect(
                supportsServerSessionCancel({server_sessions: true, server_session_cancel: false}),
            ).toBe(false);
        });
    });

    describe('sortServerSessions', () => {
        it('sorts numerically by id and by duration', () => {
            expect(sortServerSessions(sampleSessions, 'id', 'asc').map((s) => s.id)).toEqual([
                '2',
                '10',
                '100',
            ]);
            expect(sortServerSessions(sampleSessions, 'duration', 'desc').map((s) => s.id)).toEqual(
                ['100', '10', '2'],
            );
        });
    });
});
