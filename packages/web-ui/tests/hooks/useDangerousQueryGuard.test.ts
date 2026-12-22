import {describe, it, expect} from 'vitest';
import {act, renderHook} from '@testing-library/react';
import {useDangerousQueryGuard} from '@/hooks/useDangerousQueryGuard';
import {splitQueries} from '@/utils/sqlSplitter';

describe('useDangerousQueryGuard', () => {
    it('resolves immediately without opening a dialog for a safe query', async () => {
        const {result} = renderHook(() => useDangerousQueryGuard());

        let resolved: boolean | undefined;
        await act(async () => {
            resolved = await result.current.guardQuery('SELECT * FROM users');
        });

        expect(resolved).toBe(true);
        expect(result.current.isPending).toBe(false);
    });

    it('skips confirmation when the guard is disabled', async () => {
        const {result} = renderHook(() => useDangerousQueryGuard(false));

        let resolved: boolean | undefined;
        await act(async () => {
            resolved = await result.current.guardQuery('DROP TABLE users');
        });

        expect(resolved).toBe(true);
        expect(result.current.pending).toBeNull();
    });

    it('opens a pending confirmation for a destructive query with no WHERE', async () => {
        const {result} = renderHook(() => useDangerousQueryGuard());

        let guardPromise!: Promise<boolean>;
        act(() => {
            guardPromise = result.current.guardQuery('DELETE FROM users');
        });

        expect(result.current.isPending).toBe(true);
        expect(result.current.pending).toMatchObject({
            kind: 'no-where',
            sql: 'DELETE FROM users',
            count: 1,
        });

        act(() => {
            result.current.resolve(true);
        });

        expect(await guardPromise).toBe(true);
        expect(result.current.isPending).toBe(false);
        expect(result.current.pending).toBe(null);
    });

    it('flags DROP and TRUNCATE statements with the matching kind', async () => {
        const {result} = renderHook(() => useDangerousQueryGuard());

        act(() => {
            result.current.guardQuery('DROP TABLE users');
        });
        expect(result.current.pending?.kind).toBe('drop');

        act(() => {
            result.current.resolve(false);
        });

        act(() => {
            result.current.guardQuery('TRUNCATE TABLE logs');
        });
        expect(result.current.pending?.kind).toBe('truncate');

        act(() => {
            result.current.resolve(false);
        });
    });

    it('resolves to false and closes the dialog when the user declines', async () => {
        const {result} = renderHook(() => useDangerousQueryGuard());

        let guardPromise!: Promise<boolean>;
        act(() => {
            guardPromise = result.current.guardQuery('UPDATE users SET active = 0');
        });

        act(() => {
            result.current.resolve(false);
        });

        expect(await guardPromise).toBe(false);
        expect(result.current.isPending).toBe(false);
    });

    it('flags a batch if any query in it is destructive without WHERE', async () => {
        const {result} = renderHook(() => useDangerousQueryGuard());

        let guardPromise!: Promise<boolean>;
        act(() => {
            guardPromise = result.current.guardQuery([
                'SELECT * FROM users',
                'DELETE FROM sessions',
                'DROP TABLE audit',
            ]);
        });

        expect(result.current.isPending).toBe(true);
        // The first flagged statement drives the preview; count reflects all of them.
        expect(result.current.pending).toMatchObject({
            kind: 'no-where',
            sql: 'DELETE FROM sessions',
            count: 2,
        });

        act(() => {
            result.current.resolve(true);
        });
        expect(await guardPromise).toBe(true);
    });

    it('asks for a second confirmation after the first one is answered', async () => {
        const {result} = renderHook(() => useDangerousQueryGuard());

        let firstPromise!: Promise<boolean>;
        let secondPromise!: Promise<boolean>;
        let secondAnswer: boolean | undefined;
        act(() => {
            firstPromise = result.current.guardQuery('DELETE FROM users');
        });
        act(() => {
            secondPromise = result.current.guardQuery('DELETE FROM sessions');
            void secondPromise.then((answer) => {
                secondAnswer = answer;
            });
        });

        // The second write waits. It must not replace the first resolver, and
        // it must not be declined before the user sees it.
        expect(secondAnswer).toBeUndefined();
        expect(result.current.pending).toMatchObject({
            kind: 'no-where',
            sql: 'DELETE FROM users',
            count: 1,
        });

        act(() => {
            result.current.resolve(true);
        });
        expect(await firstPromise).toBe(true);
        expect(secondAnswer).toBeUndefined();
        expect(result.current.pending).toMatchObject({
            kind: 'no-where',
            sql: 'DELETE FROM sessions',
            count: 1,
        });

        act(() => {
            result.current.resolve(false);
        });
        expect(await secondPromise).toBe(false);
        expect(result.current.pending).toBeNull();
    });

    it('aborting active and queued requests preserves the next confirmation', async () => {
        const {result} = renderHook(() => useDangerousQueryGuard());
        const activeOwner = new AbortController();
        const queuedOwner = new AbortController();
        let active!: Promise<boolean>;
        let queued!: Promise<boolean>;
        let surviving!: Promise<boolean>;
        act(() => {
            active = result.current.guardQuery('DELETE FROM active', activeOwner.signal);
            queued = result.current.guardQuery('DELETE FROM queued', queuedOwner.signal);
            surviving = result.current.guardQuery('DELETE FROM surviving');
        });
        const resolveActive = result.current.resolve;
        act(() => queuedOwner.abort());
        expect(await queued).toBe(false);
        expect(result.current.pending?.sql).toBe('DELETE FROM active');

        act(() => activeOwner.abort());
        expect(await active).toBe(false);
        expect(result.current.pending?.sql).toBe('DELETE FROM surviving');
        act(() => resolveActive(true));
        expect(result.current.pending?.sql).toBe('DELETE FROM surviving');
        act(() => result.current.resolve(true));
        expect(await surviving).toBe(true);
        expect(result.current.pending).toBeNull();
    });

    // Editor guards each statement of a T-SQL batch, not the batch as one string.
    it.each([
        'SELECT * FROM a; DELETE FROM users;',
        'DELETE FROM users; SELECT * FROM a WHERE id = 1;',
    ])('flags a DELETE without WHERE inside a T-SQL batch: %s', (sql) => {
        const {result} = renderHook(() => useDangerousQueryGuard());
        act(() => {
            result.current.guardQuery(splitQueries(sql, 'mssql'));
        });
        expect(result.current.pending).toMatchObject({kind: 'no-where', count: 1});
    });

    it('applies driver-specific comment rules when driver is provided', async () => {
        const {result: mysqlGuard} = renderHook(() => useDangerousQueryGuard(true, 'mysql'));
        let mysqlPromise!: Promise<boolean>;
        act(() => {
            mysqlPromise = mysqlGuard.current.guardQuery('UPDATE users SET a = 1 # WHERE id = 1');
        });
        expect(mysqlGuard.current.pending).toMatchObject({kind: 'no-where', count: 1});
        act(() => {
            mysqlGuard.current.resolve(false);
        });
        expect(await mysqlPromise).toBe(false);

        const {result: pgGuard} = renderHook(() => useDangerousQueryGuard(true, 'postgres'));
        let pgAllowed: boolean | undefined;
        await act(async () => {
            pgAllowed = await pgGuard.current.guardQuery(
                'UPDATE users SET flags = flags # 1 WHERE id = 7',
            );
        });
        expect(pgAllowed).toBe(true);
        expect(pgGuard.current.pending).toBeNull();
    });

    it('checks a target of unknown dialect as unknown, not in the dialect of the owner', async () => {
        const {result} = renderHook(() => useDangerousQueryGuard(true, 'postgres'));
        // With backslash escapes, as in MySQL, the WHERE is inside the string.
        const sql = "DELETE FROM t ORDER BY 'a\\' WHERE b = '";
        await act(async () => {
            expect(await result.current.guardQuery(sql)).toBe(true);
        });
        act(() => {
            void result.current.guardQuery(sql, undefined, null);
        });
        expect(result.current.pending).toMatchObject({kind: 'no-where', count: 1});
    });
});
