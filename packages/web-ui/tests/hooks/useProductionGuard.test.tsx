import {renderHook} from '@testing-library/react';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
    ProductionGuardContext,
    snoozedConnectionIds,
    useProductionGuard,
} from '@/hooks/useProductionGuard';
import {applyWriteUnlockStatus, clearWriteUnlockForTest} from '@/utils/writeUnlock';
import type {ReactNode} from 'react';

const mocks = vi.hoisted(() => ({
    connection: {
        id: 'connection',
        name: 'Production',
        environment: 'production',
        params: {driver: 'postgres', read_only: true},
    },
    connectionDataMap: {} as Record<string, {capabilities?: {sql_dialect?: string} | null}>,
    showAlert: vi.fn(),
    request: vi.fn(async () => true),
}));
vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => ({
        connections: [mocks.connection],
        connectionDataMap: mocks.connectionDataMap,
    }),
}));
vi.mock('@/hooks/useAlert', () => ({useAlert: () => ({showAlert: mocks.showAlert})}));
vi.mock('react-i18next', () => ({useTranslation: () => ({t: (key: string) => key})}));

function wrapper({children}: {children: ReactNode}) {
    return (
        <ProductionGuardContext.Provider value={mocks.request}>
            {children}
        </ProductionGuardContext.Provider>
    );
}

describe('read-only policy and the production guard', () => {
    afterEach(() => {
        mocks.connection.params.driver = 'postgres';
        mocks.connection.params.read_only = true;
        mocks.connection.environment = 'production';
        mocks.connectionDataMap = {};
        snoozedConnectionIds.clear();
        clearWriteUnlockForTest();
        vi.clearAllMocks();
    });

    it('blocks writes even when production confirmation is snoozed', async () => {
        snoozedConnectionIds.add('connection');
        const {result} = renderHook(useProductionGuard, {wrapper});
        expect(await result.current('connection', 'DELETE FROM items')).toBe(false);
        expect(mocks.showAlert).toHaveBeenCalledWith('readOnly.writeBlocked', {kind: 'warning'});
        expect(mocks.request).not.toHaveBeenCalled();
    });

    it('blocks non-SQL mutations on development connections without a provider', async () => {
        mocks.connection.environment = 'development';
        const {result} = renderHook(useProductionGuard);
        expect(await result.current('connection')).toBe(false);
    });

    it('allows reads without prompting', async () => {
        const {result} = renderHook(useProductionGuard, {wrapper});
        expect(await result.current('connection', 'SELECT * FROM items')).toBe(true);
        expect(mocks.request).not.toHaveBeenCalled();
    });

    it('lets a temporary grant through and still confirms production', async () => {
        applyWriteUnlockStatus('connection', {
            active: true,
            held_for_transaction: false,
            remaining_seconds: 30,
        });
        const {result} = renderHook(useProductionGuard, {wrapper});
        expect(await result.current('connection', 'DELETE FROM items')).toBe(true);
        expect(mocks.showAlert).not.toHaveBeenCalled();
        expect(mocks.request).toHaveBeenCalledWith(
            'connection',
            'Production',
            'DELETE FROM items',
            undefined,
            {allowSnooze: false},
        );
    });

    it('does not let a production snooze skip a granted read-only write', async () => {
        snoozedConnectionIds.add('connection');
        applyWriteUnlockStatus('connection', {
            active: true,
            held_for_transaction: false,
            remaining_seconds: 30,
        });
        const {result} = renderHook(useProductionGuard, {wrapper});
        expect(await result.current('connection', 'DELETE FROM items')).toBe(true);
        expect(mocks.request).toHaveBeenCalledWith(
            'connection',
            'Production',
            'DELETE FROM items',
            undefined,
            {allowSnooze: false},
        );
    });

    it('lets a temporary grant write on a development connection without a provider', async () => {
        mocks.connection.environment = 'development';
        applyWriteUnlockStatus('connection', {
            active: true,
            held_for_transaction: true,
            remaining_seconds: 0,
        });
        const {result} = renderHook(useProductionGuard);
        expect(await result.current('connection', 'DELETE FROM items')).toBe(true);
        expect(mocks.showAlert).not.toHaveBeenCalled();
    });

    it('retains the PR473 production confirmation when read-only mode is off', async () => {
        mocks.connection.params.read_only = false;
        const {result} = renderHook(useProductionGuard, {wrapper});
        expect(await result.current('connection', 'DELETE FROM items')).toBe(true);
        expect(mocks.request).toHaveBeenCalledWith('connection', 'Production', 'DELETE FROM items');
        expect(mocks.showAlert).not.toHaveBeenCalled();
    });

    it('uses declared driver capabilities for custom plugin IDs and falls back conservatively otherwise', async () => {
        mocks.connection.params.driver = 'custom-mysql-plugin';
        mocks.connectionDataMap = {
            connection: {capabilities: {sql_dialect: 'mysql'}},
        };
        const {result, rerender} = renderHook(useProductionGuard, {wrapper});
        expect(await result.current('connection', 'SELECT 1 # into')).toBe(true);
        expect(mocks.showAlert).not.toHaveBeenCalled();

        mocks.connection.params.driver = 'opaque-plugin';
        mocks.connectionDataMap = {
            connection: {capabilities: {}},
        };
        rerender();
        expect(await result.current('connection', 'SELECT 1 # into')).toBe(false);
        expect(mocks.showAlert).toHaveBeenCalledWith('readOnly.writeBlocked', {kind: 'warning'});
    });

    it('confirms a SELECT ... INTO behind a dollar-quoted string on a PostgreSQL plugin with its own ID', async () => {
        mocks.connection.params.driver = 'custom-postgres-plugin';
        mocks.connection.params.read_only = false;
        mocks.connectionDataMap = {
            connection: {capabilities: {sql_dialect: 'postgres'}},
        };
        const sql = "SELECT $$'$$ AS q INTO backup FROM notes -- '";
        const {result} = renderHook(useProductionGuard, {wrapper});
        // The unknown-dialect fallback would confirm the hidden INTO too. Only
        // the PostgreSQL reading takes this E string for text, so no
        // confirmation here shows the capabilities were used.
        expect(await result.current('connection', "SELECT E'it\\'s INTO t'")).toBe(true);
        expect(mocks.request).not.toHaveBeenCalled();

        expect(await result.current('connection', sql)).toBe(true);
        expect(mocks.request).toHaveBeenCalledWith('connection', 'Production', sql);
        expect(mocks.showAlert).not.toHaveBeenCalled();
    });

    it('preserves statement boundaries in batches when an earlier statement ends with a # comment', async () => {
        mocks.connection.params.driver = 'mysql';
        mocks.connection.params.read_only = false;
        const {result} = renderHook(useProductionGuard, {wrapper});
        expect(
            await result.current('connection', [
                'SELECT 1 # trailing comment',
                'DELETE FROM items',
            ]),
        ).toBe(true);
        expect(mocks.request).toHaveBeenCalledWith(
            'connection',
            'Production',
            'SELECT 1 # trailing comment\n;\nDELETE FROM items',
        );
    });
});
