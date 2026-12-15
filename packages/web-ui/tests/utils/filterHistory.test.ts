import {afterEach, describe, expect, it} from 'vitest';
import {
    clearFilterHistory,
    filterHistoryKey,
    readFilterHistory,
    recordFilterHistory,
} from '@/utils/filterHistory';

const scope = filterHistoryKey('connection-1', 'db', 'public', 'orders');

afterEach(() => localStorage.clear());

describe('filter history', () => {
    it('keeps the 30 most recent distinct nonempty clauses, newest first', () => {
        for (let i = 1; i <= 31; i++) {
            recordFilterHistory(scope, 'where', `id = ${i}`);
        }
        recordFilterHistory(scope, 'where', ' id = 5 ');
        recordFilterHistory(scope, 'where', '  ');

        const result = readFilterHistory(scope, 'where');
        expect(result).toHaveLength(30);
        expect(result.slice(0, 3)).toEqual(['id = 5', 'id = 31', 'id = 30']);
        expect(result.filter((value) => value === 'id = 5')).toHaveLength(1);
        expect(result).not.toContain('id = 1');
    });

    it('clears only the selected clause type for the selected table namespace', () => {
        const otherScopes = [
            filterHistoryKey('connection-2', 'db', 'public', 'orders'),
            filterHistoryKey('connection-1', 'archive', 'public', 'orders'),
            filterHistoryKey('connection-1', 'db', 'audit', 'orders'),
            filterHistoryKey('connection-1', 'db', 'public', 'customers'),
        ];
        for (const key of [scope, ...otherScopes]) {
            recordFilterHistory(key, 'where', 'id = 5');
        }
        recordFilterHistory(scope, 'sort', 'id DESC');
        clearFilterHistory(scope, 'where');

        expect(readFilterHistory(scope, 'where')).toEqual([]);
        expect(readFilterHistory(scope, 'sort')).toEqual(['id DESC']);
        for (const key of otherScopes) {
            expect(readFilterHistory(key, 'where')).toEqual(['id = 5']);
        }
    });

    it('recovers from invalid stored history', () => {
        localStorage.setItem(`${scope}:where`, 'invalid JSON');
        expect(readFilterHistory(scope, 'where')).toEqual([]);
        recordFilterHistory(scope, 'where', 'id = 5');
        expect(readFilterHistory(scope, 'where')).toEqual(['id = 5']);
    });
});
