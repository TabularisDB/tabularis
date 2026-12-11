import {describe, it, expect, vi, beforeEach, afterEach} from 'vitest';
import {renderHook, waitFor, act, render, screen, fireEvent} from '@testing-library/react';
import {AvailableUpdateButton} from '@/components/layout/sidebar/AvailableUpdateButton';
import {UpdateProvider} from '@/contexts/UpdateProvider';
import {useUpdate} from '@/hooks/useUpdate';
import {invoke} from '@tauri-apps/api/core';
import {listen} from '@tauri-apps/api/event';
import React from 'react';
import type {UpdateCheckResult} from '@/contexts/UpdateContext';
import type {SessionNegotiation} from '@/api/session';

vi.mock('@tauri-apps/api/core');
vi.mock('@tauri-apps/api/event');

const mockClient = vi.hoisted(() => ({call: vi.fn()}));
vi.mock('@/hooks/useTabularisClient', () => ({
    useTabularisClient: () => mockClient,
}));

const mockPlatform = vi.hoisted(() => ({currentWindowLabel: vi.fn(() => 'main')}));
vi.mock('@/hooks/usePlatformCapabilities', () => ({
    usePlatformCapabilities: () => mockPlatform,
}));

const WEB_SESSION: SessionNegotiation = {
    apiVersion: 'v1',
    serverVersion: '1.4.2',
    serverBuild: {
        target: 'linux-x86_64',
        profile: 'release',
        commit: 'abc1234',
    },
    authenticated: true,
    csrfToken: 'csrf-token',
    access: {
        remote: false,
        authorizationLevel: 'local-admin',
        highRiskCapabilities: true,
    },
    capabilities: {
        rpc: true,
        events: true,
        uploads: true,
        downloads: true,
        pluginAssets: true,
        mcpHostConfiguration: true,
        serverFileBrowser: false,
        nativeUpdater: false,
    },
    queryResponsePolicy: {
        maxRowsPerPage: 10_000,
        maxResponseBytes: 16_777_216,
        streaming: false,
    },
};

const updateResult = (latestVersion: string): UpdateCheckResult => ({
    hasUpdate: true,
    currentVersion: '1.0.0',
    latestVersion,
    releaseNotes: '',
    releaseUrl: '',
    publishedAt: '',
    downloadUrls: [],
});

describe('UpdateProvider', () => {
    let unlistenProgressMock: () => void;
    let unlistenInstallingMock: () => void;

    beforeEach(() => {
        vi.resetAllMocks();

        // Mock unlisten functions
        unlistenProgressMock = vi.fn();
        unlistenInstallingMock = vi.fn();

        // Mock listen to return unlisten functions
        vi.mocked(listen).mockImplementation((event) => {
            if (event === 'update-progress') {
                return Promise.resolve(unlistenProgressMock);
            }
            if (event === 'update-installing') {
                return Promise.resolve(unlistenInstallingMock);
            }
            return Promise.resolve(vi.fn());
        });

        mockClient.call.mockImplementation((command, request) => invoke(command, request));

        // Default mock for invoke
        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'get_installation_source') {
                return Promise.resolve(null); // Not a managed package by default
            }
            if (cmd === 'get_config') {
                return Promise.resolve({autoCheckUpdatesOnStartup: false});
            }
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    it('should provide initial state', () => {
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(UpdateProvider, null, children);

        const {result} = renderHook(() => useUpdate(), {wrapper});

        expect(result.current.updateInfo).toBeNull();
        expect(result.current.availableUpdate).toBeNull();
        expect(result.current.isChecking).toBe(false);
        expect(result.current.isDownloading).toBe(false);
        expect(result.current.downloadProgress).toBe(0);
        expect(result.current.error).toBeNull();
        expect(result.current.isUpToDate).toBe(false);
    });

    it('exposes server information without starting native updater work in web mode', async () => {
        vi.useFakeTimers();
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(UpdateProvider, {session: WEB_SESSION}, children);

        const {result} = renderHook(() => useUpdate(), {wrapper});

        await act(async () => {
            await vi.runAllTimersAsync();
        });

        expect(result.current.updaterMode).toBe('server-managed');
        expect(result.current.serverInfo).toEqual({
            version: '1.4.2',
            build: WEB_SESSION.serverBuild,
        });
        expect(listen).not.toHaveBeenCalled();
        expect(invoke).not.toHaveBeenCalled();
        expect(mockClient.call).not.toHaveBeenCalled();

        await act(async () => {
            await result.current.checkForUpdates(true);
            await result.current.downloadAndInstall();
        });
        expect(invoke).not.toHaveBeenCalled();
    });

    it('should check for updates when available', async () => {
        const mockUpdateResult: UpdateCheckResult = {
            hasUpdate: true,
            currentVersion: '1.0.0',
            latestVersion: '1.1.0',
            releaseNotes: 'New features',
            releaseUrl: 'https://github.com/user/repo/releases/tag/v1.1.0',
            publishedAt: '2024-01-01T00:00:00Z',
            downloadUrls: [],
        };

        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'get_installation_source') return Promise.resolve(null);
            if (cmd === 'check_for_updates') {
                return Promise.resolve(mockUpdateResult);
            }
            if (cmd === 'get_config') {
                return Promise.resolve({
                    lastDismissedVersion: '',
                    autoCheckUpdatesOnStartup: false,
                });
            }
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });

        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(UpdateProvider, null, children);

        const {result} = renderHook(() => useUpdate(), {wrapper});

        await act(async () => {
            await result.current.checkForUpdates();
        });

        await waitFor(() => {
            expect(result.current.updateInfo).not.toBeNull();
            expect(result.current.updateInfo?.hasUpdate).toBe(true);
            expect(result.current.updateInfo?.latestVersion).toBe('1.1.0');
            expect(result.current.isChecking).toBe(false);
            expect(result.current.isUpToDate).toBe(false);
        });
    });

    it('should not show update if version was dismissed', async () => {
        const mockUpdateResult: UpdateCheckResult = {
            hasUpdate: true,
            currentVersion: '1.0.0',
            latestVersion: '1.1.0',
            releaseNotes: 'New features',
            releaseUrl: 'https://github.com/user/repo/releases/tag/v1.1.0',
            publishedAt: '2024-01-01T00:00:00Z',
            downloadUrls: [],
        };

        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'get_installation_source') return Promise.resolve(null);
            if (cmd === 'check_for_updates') {
                return Promise.resolve(mockUpdateResult);
            }
            if (cmd === 'get_config') {
                return Promise.resolve({
                    lastDismissedVersion: '1.1.0',
                    autoCheckUpdatesOnStartup: false,
                });
            }
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });

        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(UpdateProvider, null, children);

        const {result} = renderHook(() => useUpdate(), {wrapper});

        await act(async () => {
            await result.current.checkForUpdates();
        });

        await waitFor(() => {
            expect(result.current.updateInfo).toBeNull();
            expect(result.current.availableUpdate?.latestVersion).toBe('1.1.0');
            expect(result.current.isUpToDate).toBe(false);
        });
    });

    it('should surface a dismissed version on a manual (forced) check', async () => {
        const mockUpdateResult: UpdateCheckResult = {
            hasUpdate: true,
            currentVersion: '1.0.0',
            latestVersion: '1.1.0',
            releaseNotes: 'New features',
            releaseUrl: 'https://github.com/user/repo/releases/tag/v1.1.0',
            publishedAt: '2024-01-01T00:00:00Z',
            downloadUrls: [],
        };

        const getConfig = vi.fn(() =>
            Promise.resolve({
                lastDismissedVersion: '1.1.0',
                autoCheckUpdatesOnStartup: false,
            }),
        );

        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'get_installation_source') return Promise.resolve(null);
            if (cmd === 'check_for_updates') return Promise.resolve(mockUpdateResult);
            if (cmd === 'get_config') return getConfig();
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });

        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(UpdateProvider, null, children);

        const {result} = renderHook(() => useUpdate(), {wrapper});

        await act(async () => {
            await result.current.checkForUpdates(true);
        });

        await waitFor(() => {
            expect(result.current.updateInfo).not.toBeNull();
            expect(result.current.updateInfo?.latestVersion).toBe('1.1.0');
            expect(result.current.isUpToDate).toBe(false);
        });

        // A forced check must not consult the dismissed-version config at all.
        expect(getConfig).not.toHaveBeenCalled();
    });

    it('should show up to date when no update available', async () => {
        const mockUpdateResult: UpdateCheckResult = {
            hasUpdate: false,
            currentVersion: '1.0.0',
            latestVersion: '1.0.0',
            releaseNotes: '',
            releaseUrl: '',
            publishedAt: '',
            downloadUrls: [],
        };

        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'get_installation_source') return Promise.resolve(null);
            if (cmd === 'check_for_updates') {
                return Promise.resolve(mockUpdateResult);
            }
            if (cmd === 'get_config') {
                return Promise.resolve({autoCheckUpdatesOnStartup: false});
            }
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });

        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(UpdateProvider, null, children);

        const {result} = renderHook(() => useUpdate(), {wrapper});

        await act(async () => {
            await result.current.checkForUpdates();
        });

        await waitFor(() => {
            expect(result.current.updateInfo).toBeNull();
            expect(result.current.availableUpdate).toBeNull();
            expect(result.current.isUpToDate).toBe(true);
            expect(result.current.isChecking).toBe(false);
        });
    });

    it('should handle check for updates error', async () => {
        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'get_installation_source') return Promise.resolve(null);
            if (cmd === 'check_for_updates') {
                return Promise.reject('Network error');
            }
            if (cmd === 'get_config') {
                return Promise.resolve({autoCheckUpdatesOnStartup: false});
            }
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });

        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(UpdateProvider, null, children);

        const {result} = renderHook(() => useUpdate(), {wrapper});

        await act(async () => {
            await result.current.checkForUpdates();
        });

        await waitFor(() => {
            expect(result.current.error).toBe('Network error');
            expect(result.current.isChecking).toBe(false);
            expect(result.current.isUpToDate).toBe(false);
        });
    });

    it('keeps the result of the latest check when two checks overlap', async () => {
        const result = (latestVersion: string): UpdateCheckResult => ({
            hasUpdate: true,
            currentVersion: '1.0.0',
            latestVersion,
            releaseNotes: '',
            releaseUrl: '',
            publishedAt: '',
            downloadUrls: [],
        });
        const pending: ((value: UpdateCheckResult) => void)[] = [];

        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'get_installation_source') return Promise.resolve(null);
            if (cmd === 'check_for_updates') {
                return new Promise((resolve) => pending.push(resolve));
            }
            if (cmd === 'get_config') {
                return Promise.resolve({
                    lastDismissedVersion: '',
                    autoCheckUpdatesOnStartup: false,
                });
            }
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });

        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(UpdateProvider, null, children);
        const {result: hook} = renderHook(() => useUpdate(), {wrapper});

        let first!: Promise<void>;
        let second!: Promise<void>;
        act(() => {
            first = hook.current.checkForUpdates(false);
            second = hook.current.checkForUpdates(true);
        });
        await waitFor(() => expect(pending).toHaveLength(2));

        await act(async () => {
            pending[1](result('1.2.0'));
            await second;
        });
        expect(hook.current.isChecking).toBe(false);

        await act(async () => {
            pending[0](result('1.1.0'));
            await first;
        });
        expect(hook.current.updateInfo?.latestVersion).toBe('1.2.0');
        expect(hook.current.isChecking).toBe(false);
    });

    it('ignores the failure of a background check that a manual check replaced', async () => {
        const pending: {
            resolve: (value: UpdateCheckResult) => void;
            reject: (reason: unknown) => void;
        }[] = [];

        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'get_installation_source') return Promise.resolve(null);
            if (cmd === 'check_for_updates') {
                return new Promise((resolve, reject) => pending.push({resolve, reject}));
            }
            if (cmd === 'get_config') return Promise.resolve({autoCheckUpdatesOnStartup: false});
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });
        vi.spyOn(console, 'error').mockImplementation(() => undefined);

        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(UpdateProvider, null, children);
        const {result: hook} = renderHook(() => useUpdate(), {wrapper});

        let background!: Promise<void>;
        let manual!: Promise<void>;
        act(() => {
            background = hook.current.checkForUpdates(false);
            manual = hook.current.checkForUpdates(true);
        });
        await waitFor(() => expect(pending).toHaveLength(2));

        await act(async () => {
            pending[0].reject('Background failure');
            await background;
        });
        expect(hook.current.error).toBeNull();
        expect(hook.current.isChecking).toBe(true);

        await act(async () => {
            pending[1].resolve(updateResult('1.3.0'));
            await manual;
        });
        expect(hook.current.error).toBeNull();
        expect(hook.current.updateInfo?.latestVersion).toBe('1.3.0');
        expect(hook.current.isChecking).toBe(false);
    });

    it('reports the failure of a manual check that replaced a background check', async () => {
        const pending: {
            resolve: (value: UpdateCheckResult) => void;
            reject: (reason: unknown) => void;
        }[] = [];

        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'get_installation_source') return Promise.resolve(null);
            if (cmd === 'check_for_updates') {
                return new Promise((resolve, reject) => pending.push({resolve, reject}));
            }
            if (cmd === 'get_config') return Promise.resolve({autoCheckUpdatesOnStartup: false});
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });
        vi.spyOn(console, 'error').mockImplementation(() => undefined);

        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(UpdateProvider, null, children);
        const {result: hook} = renderHook(() => useUpdate(), {wrapper});

        let background!: Promise<void>;
        let manual!: Promise<void>;
        act(() => {
            background = hook.current.checkForUpdates(false);
            manual = hook.current.checkForUpdates(true);
        });
        await waitFor(() => expect(pending).toHaveLength(2));

        await act(async () => {
            pending[1].reject('Manual failure');
            await manual;
        });
        expect(hook.current.error).toBe('Manual failure');
        expect(hook.current.isChecking).toBe(false);

        await act(async () => {
            pending[0].resolve(updateResult('1.1.0'));
            await background;
        });
        expect(hook.current.error).toBe('Manual failure');
        expect(hook.current.updateInfo).toBeNull();
        expect(hook.current.isChecking).toBe(false);
    });

    it('does not let a background check replace a running manual check', async () => {
        const pending: ((value: UpdateCheckResult) => void)[] = [];

        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'get_installation_source') return Promise.resolve(null);
            if (cmd === 'check_for_updates') {
                return new Promise((resolve) => pending.push(resolve));
            }
            if (cmd === 'get_config') return Promise.resolve({autoCheckUpdatesOnStartup: false});
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });

        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(UpdateProvider, null, children);
        const {result: hook} = renderHook(() => useUpdate(), {wrapper});

        let manual!: Promise<void>;
        await act(async () => {
            manual = hook.current.checkForUpdates(true);
            await hook.current.checkForUpdates(false);
        });
        expect(pending).toHaveLength(1);

        await act(async () => {
            pending[0]({
                hasUpdate: true,
                currentVersion: '1.0.0',
                latestVersion: '1.1.0',
                releaseNotes: '',
                releaseUrl: '',
                publishedAt: '',
                downloadUrls: [],
            });
            await manual;
        });
        expect(hook.current.updateInfo?.latestVersion).toBe('1.1.0');
        expect(hook.current.isChecking).toBe(false);
    });

    it('does not send a second request while a manual check is running', async () => {
        const pending: ((value: UpdateCheckResult) => void)[] = [];

        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'get_installation_source') return Promise.resolve(null);
            if (cmd === 'check_for_updates') {
                return new Promise((resolve) => pending.push(resolve));
            }
            if (cmd === 'get_config') return Promise.resolve({autoCheckUpdatesOnStartup: false});
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });

        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(UpdateProvider, null, children);
        const {result: hook} = renderHook(() => useUpdate(), {wrapper});

        let manual!: Promise<void>;
        await act(async () => {
            manual = hook.current.checkForUpdates(true);
            await hook.current.checkForUpdates(true);
        });
        expect(pending).toHaveLength(1);

        await act(async () => {
            pending[0]({
                hasUpdate: false,
                currentVersion: '1.0.0',
                latestVersion: '1.0.0',
                releaseNotes: '',
                releaseUrl: '',
                publishedAt: '',
                downloadUrls: [],
            });
            await manual;
        });
        expect(hook.current.isChecking).toBe(false);
        expect(hook.current.isUpToDate).toBe(true);
    });

    it('stays checking until the latest of two overlapping checks finishes', async () => {
        const upToDate: UpdateCheckResult = {
            hasUpdate: false,
            currentVersion: '1.0.0',
            latestVersion: '1.0.0',
            releaseNotes: '',
            releaseUrl: '',
            publishedAt: '',
            downloadUrls: [],
        };
        const pending: ((value: UpdateCheckResult) => void)[] = [];

        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'get_installation_source') return Promise.resolve(null);
            if (cmd === 'check_for_updates') {
                return new Promise((resolve) => pending.push(resolve));
            }
            if (cmd === 'get_config') return Promise.resolve({autoCheckUpdatesOnStartup: false});
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });

        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(UpdateProvider, null, children);
        const {result: hook} = renderHook(() => useUpdate(), {wrapper});

        let first!: Promise<void>;
        let second!: Promise<void>;
        act(() => {
            first = hook.current.checkForUpdates(false);
            second = hook.current.checkForUpdates(true);
        });
        await waitFor(() => expect(pending).toHaveLength(2));

        await act(async () => {
            pending[0](upToDate);
            await first;
        });
        expect(hook.current.isChecking).toBe(true);
        expect(hook.current.isUpToDate).toBe(false);

        await act(async () => {
            pending[1](upToDate);
            await second;
        });
        expect(hook.current.isChecking).toBe(false);
        expect(hook.current.isUpToDate).toBe(true);
    });

    it('should download and install update', async () => {
        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'get_installation_source') return Promise.resolve(null);
            if (cmd === 'download_and_install_update') {
                return Promise.resolve(undefined);
            }
            if (cmd === 'get_config') {
                return Promise.resolve({autoCheckUpdatesOnStartup: false});
            }
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });

        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(UpdateProvider, null, children);

        const {result} = renderHook(() => useUpdate(), {wrapper});

        await act(async () => {
            await result.current.downloadAndInstall();
        });

        expect(invoke).toHaveBeenCalledWith('download_and_install_update');
    });

    it('should handle download error', async () => {
        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'get_installation_source') return Promise.resolve(null);
            if (cmd === 'download_and_install_update') {
                return Promise.reject('Download failed');
            }
            if (cmd === 'get_config') {
                return Promise.resolve({autoCheckUpdatesOnStartup: false});
            }
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });

        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(UpdateProvider, null, children);

        const {result} = renderHook(() => useUpdate(), {wrapper});

        await act(async () => {
            await result.current.downloadAndInstall();
        });

        await waitFor(() => {
            expect(result.current.error).toBe('Download failed');
            expect(result.current.isDownloading).toBe(false);
        });
    });

    it('should dismiss update', async () => {
        const mockUpdateResult: UpdateCheckResult = {
            hasUpdate: true,
            currentVersion: '1.0.0',
            latestVersion: '1.1.0',
            releaseNotes: 'New features',
            releaseUrl: 'https://github.com/user/repo/releases/tag/v1.1.0',
            publishedAt: '2024-01-01T00:00:00Z',
            downloadUrls: [],
        };

        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'get_installation_source') return Promise.resolve(null);
            if (cmd === 'check_for_updates') {
                return Promise.resolve(mockUpdateResult);
            }
            if (cmd === 'get_config') {
                return Promise.resolve({
                    lastDismissedVersion: '',
                    autoCheckUpdatesOnStartup: false,
                });
            }
            if (cmd === 'save_config') {
                return Promise.resolve(undefined);
            }
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });

        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(UpdateProvider, null, children);

        const {result} = renderHook(() => useUpdate(), {wrapper});

        // First check for updates
        await act(async () => {
            await result.current.checkForUpdates();
        });

        await waitFor(() => {
            expect(result.current.updateInfo).not.toBeNull();
        });

        // Then dismiss the update
        await act(async () => {
            await result.current.dismissUpdate();
        });

        expect(invoke).toHaveBeenCalledWith('save_config', {
            config: {lastDismissedVersion: '1.1.0'},
        });
        expect(result.current.updateInfo).toBeNull();
        expect(result.current.availableUpdate?.latestVersion).toBe('1.1.0');
    });

    it.each([
        ['main', true],
        ['json-viewer-123', false],
    ] as const)('checks for updates on startup in %s: %s', async (label, shouldCheck) => {
        vi.useFakeTimers();
        mockPlatform.currentWindowLabel.mockReturnValue(label);
        mockClient.call.mockImplementation(async (command) =>
            command === 'get_config' ? {autoCheckUpdatesOnStartup: true} : null,
        );
        vi.mocked(invoke).mockResolvedValue({
            hasUpdate: true,
            latestVersion: '1.1.0',
        });

        const wrapper = ({children}: {children: React.ReactNode}) => (
            <UpdateProvider>{children}</UpdateProvider>
        );
        const {result} = renderHook(() => useUpdate(), {wrapper});
        await act(() => vi.runAllTimersAsync());

        expect(vi.mocked(invoke).mock.calls).toEqual(
            shouldCheck ? [['check_for_updates', {force: false}]] : [],
        );
        expect(result.current.updateInfo?.latestVersion).toBe(shouldCheck ? '1.1.0' : undefined);
    });

    it('reopens the dismissed release from the sidebar without checking again', async () => {
        vi.useFakeTimers();
        mockClient.call.mockImplementation(async (command) =>
            command === 'get_config' ? {autoCheckUpdatesOnStartup: true} : null,
        );
        vi.mocked(invoke).mockResolvedValue({hasUpdate: true, latestVersion: '1.1.0'});

        function Dialog() {
            const {updateInfo, dismissUpdate} = useUpdate();
            return (
                updateInfo && <button onClick={dismissUpdate}>{updateInfo.latestVersion}</button>
            );
        }
        render(
            <UpdateProvider>
                <AvailableUpdateButton />
                <Dialog />
            </UpdateProvider>,
        );
        expect(screen.queryByRole('button')).toBeNull();
        await act(() => vi.runAllTimersAsync());
        await act(async () => {
            fireEvent.click(screen.getByRole('button', {name: '1.1.0'}));
        });
        expect(screen.queryByText('1.1.0')).toBeNull();
        fireEvent.click(screen.getByRole('button'));
        expect(screen.getByRole('button', {name: '1.1.0'})).toBeInTheDocument();
        expect(invoke).toHaveBeenCalledTimes(1);
    });

    it('should not check for updates on startup if disabled in config', async () => {
        vi.useFakeTimers();

        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'get_installation_source') return Promise.resolve(null);
            if (cmd === 'get_config') {
                return Promise.resolve({autoCheckUpdatesOnStartup: false});
            }
            if (cmd === 'check_for_updates') {
                return Promise.reject('Should not be called');
            }
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });

        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(UpdateProvider, null, children);

        renderHook(() => useUpdate(), {wrapper});

        await act(async () => {
            await vi.runAllTimersAsync();
        });

        expect(invoke).toHaveBeenCalledWith('get_config', undefined);
        expect(invoke).not.toHaveBeenCalledWith('check_for_updates', expect.anything());
    });

    it('should skip update check on startup for managed packages (AUR/Snap)', async () => {
        vi.useFakeTimers();

        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'get_installation_source') return Promise.resolve('aur');
            if (cmd === 'check_for_updates') return Promise.reject('Should not be called');
            if (cmd === 'get_config') return Promise.reject('Should not be called');
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });

        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(UpdateProvider, null, children);

        const {result} = renderHook(() => useUpdate(), {wrapper});

        await act(async () => {
            await vi.runAllTimersAsync();
        });

        expect(result.current.installationSource).toBe('aur');
        expect(invoke).not.toHaveBeenCalledWith('check_for_updates', expect.anything());
        expect(invoke).not.toHaveBeenCalledWith('get_config');
    });

    it('should expose installationSource as null for direct installs', async () => {
        vi.useFakeTimers();

        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'get_installation_source') return Promise.resolve(null);
            if (cmd === 'get_config') return Promise.resolve({autoCheckUpdatesOnStartup: false});
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });

        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(UpdateProvider, null, children);

        const {result} = renderHook(() => useUpdate(), {wrapper});

        await act(async () => {
            await vi.runAllTimersAsync();
        });

        expect(result.current.installationSource).toBeNull();
    });

    it('should setup and cleanup event listeners', async () => {
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(UpdateProvider, null, children);

        const {unmount} = renderHook(() => useUpdate(), {wrapper});

        // Wait for the listeners to be set up
        await waitFor(() => {
            expect(listen).toHaveBeenCalledWith('update-progress', expect.any(Function));
            expect(listen).toHaveBeenCalledWith('update-installing', expect.any(Function));
        });

        // Unmount to trigger cleanup
        await act(async () => {
            unmount();
        });

        // Wait a tick for cleanup to complete
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(unlistenProgressMock).toHaveBeenCalled();
        expect(unlistenInstallingMock).toHaveBeenCalled();
    });
});
