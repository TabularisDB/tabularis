import {act, renderHook} from '@testing-library/react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {useOpenConsole} from '@/hooks/useOpenConsole';
import {getTabRequest, requestTab} from '@/utils/tabRequests';

const mocks = vi.hoisted(() => ({
    navigate: vi.fn(),
    connect: vi.fn(),
    connected: ['a'] as string[],
    layout: {
        hideSplitView: vi.fn(),
        isSplitVisible: false,
        setExplorerConnectionId: vi.fn(),
        splitView: null as {connectionIds: string[]} | null,
    },
}));
vi.mock('react-router-dom', () => ({useNavigate: () => mocks.navigate}));
vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => ({
        activeConnectionId: 'a',
        connect: mocks.connect,
        getConnectionData: (id: string) =>
            mocks.connected.includes(id) ? {isConnected: true} : undefined,
    }),
}));
vi.mock('@/hooks/useConnectionLayoutContext', () => ({
    useConnectionLayoutContext: () => mocks.layout,
}));

const request = (connectionId: string) => ({
    connectionId,
    tab: {title: 'Changes', query: 'SELECT 1'},
});
const open = async (connectionId: string) => {
    const {result} = renderHook(() => useOpenConsole());
    await act(() => result.current(request(connectionId)));
};

describe('useOpenConsole', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.connect.mockResolvedValue(undefined);
        mocks.layout.isSplitVisible = false;
        mocks.layout.splitView = null;
    });
    afterEach(() => requestTab(null));

    it('stays on the active connection', async () => {
        await open('a');
        expect(getTabRequest()?.connectionId).toBe('a');
        expect(mocks.navigate).not.toHaveBeenCalled();
        expect(mocks.connect).not.toHaveBeenCalled();
    });

    it('connects another connection before it goes there', async () => {
        await open('b');
        expect(mocks.connect).toHaveBeenCalledWith('b', {activate: false});
        expect(mocks.navigate).toHaveBeenCalledWith(expect.stringContaining('/b/'));
        expect(getTabRequest()?.connectionId).toBe('b');
    });

    it('asks for no console when the connection fails', async () => {
        mocks.connect.mockRejectedValue(new Error('refused'));
        const {result} = renderHook(() => useOpenConsole());
        await expect(result.current(request('b'))).rejects.toThrow('refused');
        expect(getTabRequest()).toBeNull();
        expect(mocks.navigate).not.toHaveBeenCalled();
    });

    it('uses the pane that shows the connection already', async () => {
        mocks.layout.isSplitVisible = true;
        mocks.layout.splitView = {connectionIds: ['a', 'b']};
        await open('b');
        expect(mocks.layout.setExplorerConnectionId).toHaveBeenCalledWith('b');
        expect(mocks.navigate).not.toHaveBeenCalled();
        mocks.layout.splitView = {connectionIds: ['a', 'c']};
        await open('b');
        expect(mocks.layout.hideSplitView).toHaveBeenCalled();
        expect(mocks.navigate).toHaveBeenCalled();
    });
});
