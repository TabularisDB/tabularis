import {invoke} from '@tauri-apps/api/core';
import {getCurrentWindow} from '@tauri-apps/api/window';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {createPlatformCapabilityNegotiation} from '@/platform/capabilities';
import {
    TauriPlatformCapabilities,
    type TauriPlatformOperations,
} from '@/platform/tauriCapabilities';

vi.mock('@tauri-apps/api/window', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@tauri-apps/api/window')>()),
    getCurrentWindow: vi.fn(),
}));

const createOperations = (): TauriPlatformOperations => ({
    chooseInputPath: vi.fn(),
    chooseSavePath: vi.fn(),
    chooseServerPath: vi.fn(),
    confirmDialog: vi.fn(),
    showMessageDialog: vi.fn(),
    readClipboardText: vi.fn(),
    writeClipboardText: vi.fn(),
    writeClipboardHtml: vi.fn(),
    writeFileContents: vi.fn(),
    readFileContents: vi.fn(),
    openUrl: vi.fn(),
    isNotificationPermissionGranted: vi.fn(),
    requestNotificationPermission: vi.fn(),
    sendNotification: vi.fn(),
    openRoute: vi.fn(),
    openConnectionRoute: vi.fn(),
    publishRouteEvent: vi.fn(),
    subscribeRouteEvent: vi.fn().mockResolvedValue(vi.fn()),
    closeRoute: vi.fn(),
    requestAttention: vi.fn(),
    restartApplication: vi.fn(),
    openStorageLocation: vi.fn(),
    setNativeWindowTheme: vi.fn(),
    setInterfaceScale: vi.fn().mockResolvedValue(undefined),
    setAppMenu: vi.fn().mockResolvedValue(undefined),
    focusCurrentWindow: vi.fn().mockResolvedValue(undefined),
    focusWindowOnActiveSpace: vi.fn().mockResolvedValue(undefined),
    getSystemIsDark: vi.fn().mockResolvedValue(false),
    listenForSystemThemeChanges: vi.fn().mockResolvedValue(vi.fn()),
    currentWindowLabel: vi.fn(() => 'main'),
    getAppDataDir: vi.fn().mockResolvedValue('/data'),
});

describe('TauriPlatformCapabilities', () => {
    it('uses the native system-default application command for external links', async () => {
        vi.mocked(invoke).mockClear();
        await new TauriPlatformCapabilities().openExternalUrl('https://console.neon.tech');
        expect(invoke).toHaveBeenCalledExactlyOnceWith('open_external_url', {
            url: 'https://console.neon.tech',
        });
        vi.mocked(invoke).mockClear();
    });
    it('advertises every semantic capability as native', () => {
        const capabilities = new TauriPlatformCapabilities(createOperations());

        expect(capabilities.negotiation.environment).toBe('tauri');
        expect(
            Object.values(capabilities.negotiation.capabilities).every(
                (availability) => availability.supported && availability.adaptation === 'native',
            ),
        ).toBe(true);
        expect(capabilities.supports('chooseInputFile')).toBe(true);
    });

    it('applies whole-interface zoom through the native engine', async () => {
        const operations = createOperations();
        await new TauriPlatformCapabilities(operations).setInterfaceScale(1.25);
        expect(operations.setInterfaceScale).toHaveBeenCalledWith(1.25);
    });

    it('delegates focusing the current window', async () => {
        const operations = createOperations();
        await new TauriPlatformCapabilities(operations).focusCurrentWindow();
        expect(operations.focusCurrentWindow).toHaveBeenCalledOnce();
    });

    it('focuses the window on the active Space through the native command', async () => {
        vi.mocked(invoke).mockClear();
        await new TauriPlatformCapabilities().focusWindowOnActiveSpace();
        expect(invoke).toHaveBeenCalledExactlyOnceWith('focus_window_on_active_space');
        vi.mocked(invoke).mockClear();
    });

    it('shows, unminimizes and focuses the current window in order', async () => {
        const calls: string[] = [];
        vi.mocked(getCurrentWindow).mockReturnValue({
            show: async () => void calls.push('show'),
            unminimize: async () => void calls.push('unminimize'),
            setFocus: async () => void calls.push('setFocus'),
        } as unknown as ReturnType<typeof getCurrentWindow>);

        await new TauriPlatformCapabilities().focusCurrentWindow();

        expect(calls).toEqual(['show', 'unminimize', 'setFocus']);
    });

    it('rejects instead of throwing when the current window is unavailable', async () => {
        vi.mocked(getCurrentWindow).mockImplementation(() => {
            throw new Error('no current window');
        });

        await expect(new TauriPlatformCapabilities().focusCurrentWindow()).rejects.toThrow(
            'no current window',
        );
    });

    it('normalizes Tauri input and save dialog paths as opaque references', async () => {
        const operations = createOperations();
        vi.mocked(operations.chooseInputPath).mockResolvedValue('/tmp/example.sql');
        vi.mocked(operations.chooseSavePath).mockResolvedValue('/tmp/export.csv');
        vi.mocked(operations.readFileContents).mockResolvedValue(new Uint8Array([1, 2, 3]));
        const capabilities = new TauriPlatformCapabilities(operations);

        await expect(
            capabilities.chooseInputFile({
                title: 'Import',
                filters: [{name: 'SQL', extensions: ['sql']}],
            }),
        ).resolves.toEqual({name: 'example.sql', reference: '/tmp/example.sql'});
        await expect(capabilities.chooseSaveTarget({suggestedName: 'export.csv'})).resolves.toEqual(
            {reference: '/tmp/export.csv'},
        );
        await expect(capabilities.readInputFile('/tmp/example.sql')).resolves.toEqual(
            new Uint8Array([1, 2, 3]),
        );
    });

    it('adapts desktop BLOB paths and inline database values', async () => {
        const operations = createOperations();
        vi.mocked(operations.chooseInputPath).mockResolvedValue('/tmp/image.png');
        vi.mocked(invoke)
            .mockResolvedValueOnce('BLOB_FILE_REF:4:image/png:/tmp/image.png')
            .mockResolvedValueOnce({
                kind: 'inline',
                wireValue: 'BLOB:4:application/octet-stream:AAECAw==',
            });
        const capabilities = new TauriPlatformCapabilities(operations);

        await expect(capabilities.chooseBlob()).resolves.toBe(
            'BLOB_FILE_REF:4:image/png:/tmp/image.png',
        );
        await expect(
            capabilities.fetchDatabaseBlob({
                connectionId: 'connection-1',
                table: 'files',
                colName: 'payload',
                pkMap: {id: 1},
            }),
        ).resolves.toEqual({
            contents: new Uint8Array([0, 1, 2, 3]),
            mimeType: 'application/octet-stream',
        });
        expect(invoke).toHaveBeenNthCalledWith(1, 'load_blob_from_file', {
            filePath: '/tmp/image.png',
        });
        expect(invoke).toHaveBeenNthCalledWith(2, 'fetch_blob', {
            connectionId: 'connection-1',
            table: 'files',
            colName: 'payload',
            pkMap: {id: 1},
        });
    });

    it('delegates dialogs, clipboard, URL, route, attention, and restart operations', async () => {
        const operations = createOperations();
        vi.mocked(operations.readClipboardText).mockResolvedValue('SELECT 1');
        const capabilities = new TauriPlatformCapabilities(operations);

        vi.mocked(operations.confirmDialog).mockResolvedValue(true);
        vi.mocked(operations.chooseServerPath).mockResolvedValue('/tmp/plugins');
        await expect(
            capabilities.chooseServerPath({kind: 'directory', title: 'Plugins'}),
        ).resolves.toEqual({reference: '/tmp/plugins'});
        await expect(capabilities.confirm({message: 'Continue?', kind: 'warning'})).resolves.toBe(
            true,
        );
        await capabilities.showMessage({message: 'Complete', kind: 'info'});
        await expect(capabilities.readClipboard()).resolves.toBe('SELECT 1');
        await capabilities.writeClipboard('SELECT 2');
        await capabilities.openExternalUrl('https://tabularis.dev');
        await capabilities.openRoute({
            route: '/results-window?session=1',
            target: 'new',
            label: 'results-window-1',
            window: {width: 900, height: 600},
        });
        await capabilities.openConnectionRoute({
            connectionId: 'connection-1',
            title: 'Primary',
        });
        await capabilities.publishRouteEvent('results-window:ready', {
            sessionId: '1',
        });
        const unsubscribe = await capabilities.subscribeRouteEvent('results-window:sync', vi.fn());
        unsubscribe();
        await capabilities.closeRoute();
        await capabilities.requestAttention('critical');
        await capabilities.restartApplication();

        expect(operations.chooseServerPath).toHaveBeenCalledWith({
            kind: 'directory',
            title: 'Plugins',
        });
        expect(operations.confirmDialog).toHaveBeenCalledWith({
            message: 'Continue?',
            kind: 'warning',
        });
        expect(operations.showMessageDialog).toHaveBeenCalledWith({
            message: 'Complete',
            kind: 'info',
        });
        expect(operations.writeClipboardText).toHaveBeenCalledWith('SELECT 2');
        expect(operations.openUrl).toHaveBeenCalledWith('https://tabularis.dev');
        expect(operations.openRoute).toHaveBeenCalledWith({
            route: '/results-window?session=1',
            target: 'new',
            label: 'results-window-1',
            window: {width: 900, height: 600},
        });
        expect(operations.openConnectionRoute).toHaveBeenCalledWith({
            connectionId: 'connection-1',
            title: 'Primary',
        });
        expect(operations.publishRouteEvent).toHaveBeenCalledWith('results-window:ready', {
            sessionId: '1',
        });
        expect(operations.subscribeRouteEvent).toHaveBeenCalledWith(
            'results-window:sync',
            expect.any(Function),
        );
        expect(operations.closeRoute).toHaveBeenCalledOnce();
        expect(operations.requestAttention).toHaveBeenCalledWith('critical');
        expect(operations.restartApplication).toHaveBeenCalledOnce();
    });

    it('writes downloads only after the user chooses a target', async () => {
        const operations = createOperations();
        vi.mocked(operations.chooseSavePath)
            .mockResolvedValueOnce('/tmp/data.csv')
            .mockResolvedValueOnce(null);
        const capabilities = new TauriPlatformCapabilities(operations);
        const contents = new Uint8Array([1, 2, 3]);

        await expect(capabilities.downloadFile({fileName: 'data.csv', contents})).resolves.toBe(
            true,
        );
        await expect(
            capabilities.downloadFile({fileName: 'cancelled.csv', contents}),
        ).resolves.toBe(false);

        expect(operations.writeFileContents).toHaveBeenCalledOnce();
        expect(operations.writeFileContents).toHaveBeenCalledWith('/tmp/data.csv', contents);
    });

    it('negotiates notification permission without hiding denial', async () => {
        const operations = createOperations();
        vi.mocked(operations.isNotificationPermissionGranted)
            .mockResolvedValueOnce(false)
            .mockResolvedValueOnce(false);
        vi.mocked(operations.requestNotificationPermission)
            .mockResolvedValueOnce('granted')
            .mockResolvedValueOnce('denied');
        const capabilities = new TauriPlatformCapabilities(operations);

        await expect(capabilities.notify({title: 'Ready', body: 'Export complete'})).resolves.toBe(
            'shown',
        );
        await expect(capabilities.notify({title: 'Blocked'})).resolves.toBe('permission-denied');

        expect(operations.sendNotification).toHaveBeenCalledOnce();
        expect(operations.sendNotification).toHaveBeenCalledWith({
            title: 'Ready',
            body: 'Export complete',
        });
    });

    it('rejects calls disabled by negotiated capability flags', async () => {
        const operations = createOperations();
        const negotiation = createPlatformCapabilityNegotiation('tauri', {
            openExternalUrl: {
                supported: false,
                adaptation: 'unsupported',
                reason: 'Disabled for this session',
            },
        });
        const capabilities = new TauriPlatformCapabilities(operations, negotiation);

        await expect(capabilities.openExternalUrl('https://tabularis.dev')).rejects.toMatchObject({
            code: 'PLATFORM_CAPABILITY_UNSUPPORTED',
            capability: 'openExternalUrl',
        });
        expect(operations.openUrl).not.toHaveBeenCalled();
    });
});

describe('TauriPlatformCapabilities host window integration', () => {
    it('forwards native window theme, system theme, label and storage folder', async () => {
        const operations = createOperations();
        vi.mocked(operations.getSystemIsDark).mockResolvedValue(true);
        vi.mocked(operations.currentWindowLabel).mockReturnValue('conn-1');
        const capabilities = new TauriPlatformCapabilities(operations);
        const onChange = vi.fn();

        await capabilities.setNativeWindowTheme('dark');
        await capabilities.setNativeWindowTheme(null);
        await expect(capabilities.getSystemIsDark()).resolves.toBe(true);
        await capabilities.listenForSystemThemeChanges(onChange);
        await capabilities.openStorageLocation();

        expect(operations.setNativeWindowTheme).toHaveBeenNthCalledWith(1, 'dark');
        expect(operations.setNativeWindowTheme).toHaveBeenNthCalledWith(2, null);
        expect(operations.listenForSystemThemeChanges).toHaveBeenCalledWith(onChange);
        expect(operations.openStorageLocation).toHaveBeenCalledOnce();
        expect(capabilities.currentWindowLabel()).toBe('conn-1');
        expect(capabilities.supports('openStorageLocation')).toBe(true);
        expect(capabilities.supports('linkLocalFolders')).toBe(true);
    });
});

describe('TauriPlatformCapabilities clipboard fallback', () => {
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const originalClipboardItem = Object.getOwnPropertyDescriptor(globalThis, 'ClipboardItem');
    const LINUX_USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64)';

    afterEach(() => {
        vi.restoreAllMocks();
        if (originalClipboard) {
            Object.defineProperty(navigator, 'clipboard', originalClipboard);
        } else {
            Reflect.deleteProperty(navigator, 'clipboard');
        }
        if (originalClipboardItem) {
            Object.defineProperty(globalThis, 'ClipboardItem', originalClipboardItem);
        } else {
            Reflect.deleteProperty(globalThis, 'ClipboardItem');
        }
    });

    it('uses native Tauri clipboard operations without calling navigator.clipboard when they succeed', async () => {
        const operations = createOperations();
        vi.mocked(operations.readClipboardText).mockResolvedValue('SELECT 1');
        vi.mocked(operations.writeClipboardText).mockResolvedValue(undefined);
        vi.mocked(operations.writeClipboardHtml).mockResolvedValue(undefined);

        const navigatorClipboard = {
            readText: vi.fn(),
            writeText: vi.fn(),
            write: vi.fn(),
        };
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: navigatorClipboard,
        });

        const capabilities = new TauriPlatformCapabilities(operations);

        await expect(capabilities.readClipboard()).resolves.toBe('SELECT 1');
        await capabilities.writeClipboard('SELECT 2');
        await capabilities.writeClipboardHtml('<b>SELECT 3</b>', 'SELECT 3');

        expect(navigatorClipboard.readText).not.toHaveBeenCalled();
        expect(navigatorClipboard.writeText).not.toHaveBeenCalled();
        expect(navigatorClipboard.write).not.toHaveBeenCalled();
    });

    it('falls back to navigator.clipboard on Linux when Tauri clipboard operations reject', async () => {
        vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(LINUX_USER_AGENT);
        const operations = createOperations();
        vi.mocked(operations.readClipboardText).mockRejectedValue(new Error('native read failed'));
        vi.mocked(operations.writeClipboardText).mockRejectedValue(
            new Error('native write failed'),
        );
        vi.mocked(operations.writeClipboardHtml).mockRejectedValue(
            new Error('native html write failed'),
        );

        const navigatorClipboard = {
            readText: vi.fn().mockResolvedValue('SELECT * FROM fallback'),
            writeText: vi.fn().mockResolvedValue(undefined),
            write: vi.fn().mockResolvedValue(undefined),
        };
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: navigatorClipboard,
        });
        class MockClipboardItem {
            readonly items: Record<string, Blob>;
            constructor(items: Record<string, Blob>) {
                this.items = items;
            }
        }
        Object.defineProperty(globalThis, 'ClipboardItem', {
            configurable: true,
            value: MockClipboardItem,
        });

        const capabilities = new TauriPlatformCapabilities(operations);

        await expect(capabilities.readClipboard()).resolves.toBe('SELECT * FROM fallback');
        await capabilities.writeClipboard('SELECT 42');
        await capabilities.writeClipboardHtml('<p>SELECT 42</p>', 'SELECT 42');

        expect(navigatorClipboard.readText).toHaveBeenCalledOnce();
        expect(navigatorClipboard.writeText).toHaveBeenCalledExactlyOnceWith('SELECT 42');
        expect(navigatorClipboard.write).toHaveBeenCalledOnce();
        const [writtenItems] = navigatorClipboard.write.mock.calls[0] as [MockClipboardItem[]];
        expect(writtenItems).toHaveLength(1);
        expect(Object.keys(writtenItems[0].items)).toEqual(['text/html', 'text/plain']);
    });

    it.each([
        ['macOS', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'],
        ['Windows', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'],
        ['Android', 'Mozilla/5.0 (Linux; Android 15)'],
    ])(
        'does not fall back to navigator.clipboard.readText on %s when Tauri read rejects',
        async (_platform, userAgent) => {
            vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent);
            const operations = createOperations();
            vi.mocked(operations.readClipboardText).mockRejectedValue(
                new Error('The clipboard contents were not available in the requested format'),
            );
            vi.mocked(operations.writeClipboardText).mockRejectedValue(
                new Error('native write failed'),
            );

            const navigatorClipboard = {
                readText: vi.fn().mockResolvedValue('should not be read'),
                writeText: vi.fn().mockResolvedValue(undefined),
            };
            Object.defineProperty(navigator, 'clipboard', {
                configurable: true,
                value: navigatorClipboard,
            });

            const capabilities = new TauriPlatformCapabilities(operations);

            await expect(capabilities.readClipboard()).rejects.toThrow(
                'The clipboard contents were not available in the requested format',
            );
            expect(navigatorClipboard.readText).not.toHaveBeenCalled();

            // Write fallback stays enabled across platforms.
            await capabilities.writeClipboard('SELECT 1');
            expect(navigatorClipboard.writeText).toHaveBeenCalledExactlyOnceWith('SELECT 1');
        },
    );

    it('falls back to navigator.clipboard.writeText for writeClipboardHtml when ClipboardItem is unavailable', async () => {
        const operations = createOperations();
        vi.mocked(operations.writeClipboardHtml).mockRejectedValue(
            new Error('native html write failed'),
        );

        const navigatorClipboard = {
            writeText: vi.fn().mockResolvedValue(undefined),
        };
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: navigatorClipboard,
        });
        Reflect.deleteProperty(globalThis, 'ClipboardItem');

        const capabilities = new TauriPlatformCapabilities(operations);
        await capabilities.writeClipboardHtml('<table><tr><td>1</td></tr></table>', '1');

        expect(navigatorClipboard.writeText).toHaveBeenCalledExactlyOnceWith('1');
    });

    it('rethrows when Tauri clipboard fails and navigator.clipboard is unavailable', async () => {
        vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(LINUX_USER_AGENT);
        const operations = createOperations();
        vi.mocked(operations.readClipboardText).mockRejectedValue(new Error('native read error'));
        vi.mocked(operations.writeClipboardText).mockRejectedValue(new Error('native write error'));
        vi.mocked(operations.writeClipboardHtml).mockRejectedValue(new Error('native html error'));
        Reflect.deleteProperty(navigator, 'clipboard');

        const capabilities = new TauriPlatformCapabilities(operations);

        await expect(capabilities.readClipboard()).rejects.toThrow('native read error');
        await expect(capabilities.writeClipboard('SELECT 1')).rejects.toThrow('native write error');
        await expect(capabilities.writeClipboardHtml('<b>1</b>', '1')).rejects.toThrow(
            'native html error',
        );
    });

    it('rethrows when both Tauri clipboard and navigator.clipboard fallback reject', async () => {
        vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(LINUX_USER_AGENT);
        const operations = createOperations();
        vi.mocked(operations.readClipboardText).mockRejectedValue(new Error('native read error'));
        vi.mocked(operations.writeClipboardText).mockRejectedValue(new Error('native write error'));
        vi.mocked(operations.writeClipboardHtml).mockRejectedValue(new Error('native html error'));

        const navigatorClipboard = {
            readText: vi.fn().mockRejectedValue(new Error('browser read denied')),
            writeText: vi.fn().mockRejectedValue(new Error('browser write denied')),
            write: vi.fn().mockRejectedValue(new Error('browser html denied')),
        };
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: navigatorClipboard,
        });
        class MockClipboardItem {
            readonly items: Record<string, Blob>;
            constructor(items: Record<string, Blob>) {
                this.items = items;
            }
        }
        Object.defineProperty(globalThis, 'ClipboardItem', {
            configurable: true,
            value: MockClipboardItem,
        });

        const capabilities = new TauriPlatformCapabilities(operations);

        await expect(capabilities.readClipboard()).rejects.toThrow('browser read denied');
        await expect(capabilities.writeClipboard('SELECT 1')).rejects.toThrow(
            'browser write denied',
        );
        await expect(capabilities.writeClipboardHtml('<b>1</b>', '1')).rejects.toThrow(
            'browser html denied',
        );
    });

    it('rejects disabled clipboard capabilities without invoking operations or navigator.clipboard', async () => {
        const operations = createOperations();
        const navigatorClipboard = {
            readText: vi.fn(),
            writeText: vi.fn(),
            write: vi.fn(),
        };
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: navigatorClipboard,
        });
        const negotiation = createPlatformCapabilityNegotiation('tauri', {
            readClipboard: {
                supported: false,
                adaptation: 'unsupported',
                reason: 'Disabled',
            },
            writeClipboard: {
                supported: false,
                adaptation: 'unsupported',
                reason: 'Disabled',
            },
        });
        const capabilities = new TauriPlatformCapabilities(operations, negotiation);

        await expect(capabilities.readClipboard()).rejects.toMatchObject({
            code: 'PLATFORM_CAPABILITY_UNSUPPORTED',
            capability: 'readClipboard',
        });
        await expect(capabilities.writeClipboard('SELECT 1')).rejects.toMatchObject({
            code: 'PLATFORM_CAPABILITY_UNSUPPORTED',
            capability: 'writeClipboard',
        });
        await expect(capabilities.writeClipboardHtml('<b>1</b>', '1')).rejects.toMatchObject({
            code: 'PLATFORM_CAPABILITY_UNSUPPORTED',
            capability: 'writeClipboard',
        });
        expect(operations.readClipboardText).not.toHaveBeenCalled();
        expect(operations.writeClipboardText).not.toHaveBeenCalled();
        expect(operations.writeClipboardHtml).not.toHaveBeenCalled();
        expect(navigatorClipboard.readText).not.toHaveBeenCalled();
        expect(navigatorClipboard.writeText).not.toHaveBeenCalled();
        expect(navigatorClipboard.write).not.toHaveBeenCalled();
    });
});
