import {act, renderHook, waitFor} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {useNodeRuntimeProgress} from '@/hooks/useNodeRuntimeProgress';
import type {PluginInstallProgress} from '@/types/plugins';

const mocks = vi.hoisted(() => ({
    subscribe: vi.fn(),
    unsubscribe: vi.fn(),
}));
vi.mock('@/hooks/useTabularisClient', () => {
    const client = {subscribe: mocks.subscribe};
    return {useTabularisClient: () => client};
});

const event = (over: Partial<PluginInstallProgress> = {}): PluginInstallProgress => ({
    pluginId: 'neon',
    phase: 'downloading',
    version: '24.1.0',
    downloadedBytes: 10,
    totalBytes: 100,
    ...over,
});
const emit = (payload: PluginInstallProgress) =>
    act(() =>
        (mocks.subscribe.mock.calls[0][1] as (event: PluginInstallProgress) => void)(payload),
    );

describe('useNodeRuntimeProgress', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.subscribe.mockResolvedValue(mocks.unsubscribe);
    });

    it('follows each plugin until its Node.js is ready', () => {
        const {result} = renderHook(() => useNodeRuntimeProgress());
        expect(mocks.subscribe).toHaveBeenCalledWith(
            'plugin-install-progress',
            expect.any(Function),
        );

        emit(event());
        emit(event({pluginId: 'supabase', phase: 'unpacking'}));
        expect(result.current.neon).toEqual({
            phase: 'downloading',
            version: '24.1.0',
            downloadedBytes: 10,
            totalBytes: 100,
        });
        emit(event({phase: 'ready'}));
        expect(Object.keys(result.current)).toEqual(['supabase']);
    });

    it('reports a failure and stops showing progress', () => {
        const onFailed = vi.fn();
        const {result} = renderHook(() => useNodeRuntimeProgress(onFailed));
        emit(event());
        emit(event({phase: 'failed'}));
        expect(result.current).toEqual({});
        expect(onFailed).toHaveBeenCalledExactlyOnceWith('neon');
    });

    it('unsubscribes when the screen closes', async () => {
        const {unmount} = renderHook(() => useNodeRuntimeProgress());
        await act(async () => {});
        unmount();
        await waitFor(() => expect(mocks.unsubscribe).toHaveBeenCalledTimes(1));
    });
});
