import {act, renderHook, waitFor} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {useCompareDatabases} from '@/hooks/useCompareDatabases';

const mocks = vi.hoisted(() => ({
    client: {call: vi.fn()},
    connections: [
        {id: 'one', params: {driver: 'mysql', database: 'shop'}},
        {id: 'some', params: {driver: 'mysql', database: ['shop', 'crm']}},
        {id: 'all', params: {driver: 'mysql', database: ''}},
    ],
    drivers: [
        {id: 'mysql', capabilities: {file_based: false, folder_based: false, schemas: false}},
    ],
}));
vi.mock('@/hooks/useTabularisClient', () => ({useTabularisClient: () => mocks.client}));
vi.mock('@/hooks/useDatabase', () => ({useDatabase: () => ({connections: mocks.connections})}));
vi.mock('@/hooks/useDriverManifests', () => ({useDriverManifests: () => mocks.drivers}));

describe('useCompareDatabases', () => {
    beforeEach(() => {
        mocks.client.call.mockReset().mockResolvedValue(['crm', 'shop']);
    });

    it('takes the databases saved with the connection', () => {
        const {result, rerender} = renderHook(({id}) => useCompareDatabases(id, true), {
            initialProps: {id: 'some'},
        });
        expect(result.current).toMatchObject({databases: ['shop', 'crm'], required: true});
        rerender({id: 'one'});
        expect(result.current).toMatchObject({databases: [], required: false});
        rerender({id: ''});
        expect(result.current).toMatchObject({databases: [], required: false});
        expect(mocks.client.call).not.toHaveBeenCalled();
    });

    it('asks the server when the connection was saved with all of them', async () => {
        const {result, rerender} = renderHook(({active}) => useCompareDatabases('all', active), {
            initialProps: {active: false},
        });
        // A database is missing before the list is known, too.
        expect(result.current).toMatchObject({required: true, loading: false});
        expect(mocks.client.call).not.toHaveBeenCalled();
        rerender({active: true});
        expect(result.current.loading).toBe(true);
        await waitFor(() => expect(result.current.databases).toEqual(['crm', 'shop']));
        expect(result.current).toMatchObject({required: true, loading: false});
        expect(mocks.client.call).toHaveBeenCalledTimes(1);
        expect(mocks.client.call).toHaveBeenCalledWith('get_available_databases', {
            connectionId: 'all',
        });
    });

    it('needs no database on a server that lists none', async () => {
        mocks.client.call.mockResolvedValue([]);
        const {result} = renderHook(() => useCompareDatabases('all', true));
        await waitFor(() => expect(result.current.loading).toBe(false));
        expect(result.current).toMatchObject({databases: [], required: false});
    });

    it('reports a failure and can ask again', async () => {
        mocks.client.call.mockRejectedValueOnce(new Error('refused'));
        const {result} = renderHook(() => useCompareDatabases('all', true));
        await waitFor(() => expect(result.current.error).toBe('refused'));
        expect(result.current.required).toBe(true);
        act(() => result.current.reload());
        await waitFor(() => expect(result.current.databases).toEqual(['crm', 'shop']));
        expect(result.current.error).toBeNull();
    });
});
