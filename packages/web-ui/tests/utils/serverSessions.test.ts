import {describe, expect, it} from 'vitest';
import type {ServerSession} from '@/api/contract';
import type {DriverCapabilities} from '@/types/plugins';
import {
    filterServerSessions,
    formatSessionDuration,
    isSessionActive,
    sortServerSessions,
    supportsServerSessions,
    truncateSessionQuery,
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
