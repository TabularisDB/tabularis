import {act, renderHook} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {useQueryGuards} from '@/hooks/useQueryGuards';

const guardState = vi.hoisted(() => ({
    connections: [] as Array<{
        id: string;
        environment?: 'development' | 'staging' | 'production';
        params?: {driver?: string};
    }>,
    connectionDataMap: {} as Record<string, {capabilities?: {sql_dialect?: string} | null}>,
    guardProduction: vi.fn(
        async (_connectionId: string | null | undefined, _sql?: string): Promise<boolean> => true,
    ),
}));

vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => ({
        connections: guardState.connections,
        connectionDataMap: guardState.connectionDataMap,
    }),
}));

vi.mock('@/hooks/useProductionGuard', () => ({
    useProductionGuard: () => guardState.guardProduction,
}));

describe('useQueryGuards', () => {
    beforeEach(() => {
        guardState.connections = [];
        guardState.connectionDataMap = {};
        guardState.guardProduction.mockReset();
        guardState.guardProduction.mockResolvedValue(true);
    });

    it('runs the production guard before opening a dangerous-query prompt', async () => {
        guardState.connections = [{id: 'dev-id', environment: 'development'}];
        const {result} = renderHook(() => useQueryGuards('dev-id'));

        let confirmation!: Promise<boolean>;
        await act(async () => {
            confirmation = result.current.guardQuery('DROP TABLE users');
            await Promise.resolve();
        });

        expect(guardState.guardProduction).toHaveBeenCalledWith('dev-id', 'DROP TABLE users');
        expect(result.current.pending?.kind).toBe('drop');

        let allowed: boolean | undefined;
        await act(async () => {
            result.current.resolve(false);
            allowed = await confirmation;
        });
        expect(allowed).toBe(false);
    });

    it('stops before the dangerous-query guard when production blocks', async () => {
        guardState.connections = [{id: 'prod-id', environment: 'production'}];
        guardState.guardProduction.mockResolvedValue(false);
        const {result} = renderHook(() => useQueryGuards('prod-id'));

        let allowed: boolean | undefined;
        await act(async () => {
            allowed = await result.current.guardQuery('DROP TABLE users');
        });

        expect(allowed).toBe(false);
        expect(result.current.pending).toBeNull();
    });

    it('uses only the production guard for dangerous production queries', async () => {
        guardState.connections = [{id: 'prod-id', environment: 'production'}];
        const {result} = renderHook(() => useQueryGuards('prod-id'));

        let allowed: boolean | undefined;
        await act(async () => {
            allowed = await result.current.guardQuery('DELETE FROM users');
        });

        expect(allowed).toBe(true);
        expect(guardState.guardProduction).toHaveBeenCalledWith('prod-id', 'DELETE FROM users');
        expect(result.current.pending).toBeNull();
    });

    it('serializes batch SQL for production while preserving statements for danger checks', async () => {
        guardState.connections = [{id: 'dev-id', environment: 'development'}];
        const {result} = renderHook(() => useQueryGuards('dev-id'));
        const queries = ['SELECT 1', 'DROP TABLE users'];

        let confirmation!: Promise<boolean>;
        await act(async () => {
            confirmation = result.current.guardQuery(queries);
            await Promise.resolve();
        });

        expect(guardState.guardProduction).toHaveBeenCalledWith(
            'dev-id',
            'SELECT 1\n;\nDROP TABLE users',
        );
        expect(result.current.pending).toMatchObject({
            kind: 'drop',
            sql: 'DROP TABLE users',
            count: 1,
        });

        await act(async () => {
            result.current.resolve(true);
            await confirmation;
        });
    });

    it('resolves MySQL comment handling from driver capabilities even under a custom plugin ID', async () => {
        guardState.connections = [
            {
                id: 'mysql-plugin',
                environment: 'development',
                params: {driver: 'custom-mysql-plugin'},
            },
        ];
        guardState.connectionDataMap = {
            'mysql-plugin': {capabilities: {sql_dialect: 'mysql'}},
        };
        const {result} = renderHook(() => useQueryGuards('mysql-plugin'));

        let confirmation!: Promise<boolean>;
        await act(async () => {
            confirmation = result.current.guardQuery('UPDATE users SET a = 1 # WHERE id = 1');
            await Promise.resolve();
        });

        expect(result.current.pending).toMatchObject({kind: 'no-where', count: 1});

        await act(async () => {
            result.current.resolve(false);
            await confirmation;
        });
    });

    it('reads PostgreSQL dollar-quoted strings from driver capabilities under a custom plugin ID', async () => {
        guardState.connections = [
            {
                id: 'postgres-plugin',
                environment: 'development',
                params: {driver: 'custom-postgres-plugin'},
            },
        ];
        guardState.connectionDataMap = {
            'postgres-plugin': {capabilities: {sql_dialect: 'postgres'}},
        };
        const {result} = renderHook(() => useQueryGuards('postgres-plugin'));

        let confirmation!: Promise<boolean>;
        await act(async () => {
            confirmation = result.current.guardQuery(
                'UPDATE notes SET body = $$see where it went$$',
            );
            await Promise.resolve();
        });

        expect(result.current.pending).toMatchObject({kind: 'no-where', count: 1});

        await act(async () => {
            result.current.resolve(false);
            await confirmation;
        });

        // The unknown-dialect fallback reads dollar quotes too, so the prompt
        // above does not show which reading was used. This statement does:
        // PostgreSQL ends `'x\'` at its second quote and sees the WHERE, and
        // the fallback's backslash reading would ask.
        let allowed: boolean | undefined;
        await act(async () => {
            allowed = await result.current.guardQuery(
                "UPDATE t SET a = 'x\\' WHERE id = 1 AND b = ' '",
            );
        });

        expect(allowed).toBe(true);
        expect(result.current.pending).toBeNull();
    });

    it('keeps the conservative fallback when driver capabilities omit sql_dialect', async () => {
        guardState.connections = [
            {id: 'opaque-plugin', environment: 'development', params: {driver: 'opaque-plugin'}},
        ];
        guardState.connectionDataMap = {
            'opaque-plugin': {capabilities: {}},
        };
        const {result} = renderHook(() => useQueryGuards('opaque-plugin'));

        let allowed: boolean | undefined;
        await act(async () => {
            allowed = await result.current.guardQuery(
                'UPDATE users SET flags = flags # 1 WHERE id = 7',
            );
        });

        expect(allowed).toBe(true);
        expect(result.current.pending).toBeNull();
    });

    it('checks a target connection instead of its own when one is given', async () => {
        guardState.connections = [
            {id: 'dev-id', environment: 'development'},
            {id: 'prod-id', environment: 'production'},
        ];
        const {result} = renderHook(() => useQueryGuards('dev-id'));

        let allowed: boolean | undefined;
        await act(async () => {
            allowed = await result.current.guardQuery('DELETE FROM users', undefined, 'prod-id');
        });
        // Production replaces the dangerous-query prompt for the target connection.
        expect(allowed).toBe(true);
        expect(guardState.guardProduction).toHaveBeenCalledWith('prod-id', 'DELETE FROM users');
        expect(result.current.pending).toBeNull();
    });

    it('opens the dangerous-query prompt for a development target of a production owner', async () => {
        guardState.connections = [
            {id: 'dev-id', environment: 'development'},
            {id: 'prod-id', environment: 'production'},
        ];
        const {result} = renderHook(() => useQueryGuards('prod-id'));

        let confirmation!: Promise<boolean>;
        await act(async () => {
            confirmation = result.current.guardQuery('DROP TABLE users', undefined, 'dev-id');
            await Promise.resolve();
        });
        expect(guardState.guardProduction).toHaveBeenCalledWith('dev-id', 'DROP TABLE users');
        expect(result.current.pending?.kind).toBe('drop');
        await act(async () => {
            result.current.resolve(false);
            expect(await confirmation).toBe(false);
        });
    });
    it('classifies SQL for a target connection in the dialect of that connection', async () => {
        guardState.connections = [
            {id: 'opaque-plugin', environment: 'development', params: {driver: 'opaque-plugin'}},
            {id: 'mysql-plugin', environment: 'development', params: {driver: 'custom-mysql'}},
        ];
        guardState.connectionDataMap = {
            'opaque-plugin': {capabilities: {}},
            'mysql-plugin': {capabilities: {sql_dialect: 'mysql'}},
        };
        const {result} = renderHook(() => useQueryGuards('opaque-plugin'));

        let confirmation!: Promise<boolean>;
        await act(async () => {
            confirmation = result.current.guardQuery(
                'UPDATE users SET a = 1 # WHERE id = 1',
                undefined,
                'mysql-plugin',
            );
            await Promise.resolve();
        });

        // On MySQL, `#` starts a comment: the UPDATE has no WHERE clause.
        expect(result.current.pending).toMatchObject({kind: 'no-where', count: 1});
        await act(async () => {
            result.current.resolve(false);
            await confirmation;
        });
    });
});
