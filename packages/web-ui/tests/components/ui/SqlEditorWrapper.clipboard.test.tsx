import {act, render} from '@testing-library/react';
import type {ReactNode} from 'react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {SqlEditorWrapper} from '@/components/ui/SqlEditorWrapper';
import {CommandPaletteDispatchContext} from '@/contexts/CommandPaletteContext';
import {PlatformCapabilitiesContext} from '@/contexts/PlatformCapabilitiesContext';
import {DEFAULT_SETTINGS, SettingsContext} from '@/contexts/SettingsContext';
import {
    TauriPlatformCapabilities,
    type TauriPlatformOperations,
} from '@/platform/tauriCapabilities';

interface MonacoEditorMockProps {
    onMount?: (editor: unknown, monaco: unknown) => void;
    defaultValue?: string;
}

interface RegisteredEditorAction {
    id: string;
    run: (editor: unknown) => Promise<void> | void;
}

const monacoRenderState = vi.hoisted(() => ({
    onMount: undefined as MonacoEditorMockProps['onMount'],
}));

vi.mock('@/components/ui/LazyMonaco', () => ({
    MonacoEditor: ({onMount, defaultValue}: MonacoEditorMockProps) => {
        monacoRenderState.onMount = onMount;
        return <textarea data-testid="monaco-editor" defaultValue={defaultValue} />;
    },
}));

vi.mock('@/hooks/useTheme', () => ({
    useTheme: vi.fn(() => ({
        currentTheme: {id: 'tabularis-dark'},
        allThemes: [{id: 'tabularis-dark'}],
    })),
}));

vi.mock('@/hooks/useKeybindings', () => ({
    useKeybindings: vi.fn(() => ({
        matchesShortcut: vi.fn(() => false),
    })),
}));

vi.mock('@/themes/themeUtils', () => ({
    loadMonacoTheme: vi.fn(),
}));

vi.mock('@/utils/sqlFolding', () => ({
    registerSqlFoldingProvider: vi.fn(),
    setSqlFoldingDialect: vi.fn(),
}));

const createTauriOperations = (
    overrides: Partial<TauriPlatformOperations> = {},
): TauriPlatformOperations => ({
    chooseInputPath: vi.fn(),
    chooseSavePath: vi.fn(),
    chooseServerPath: vi.fn(),
    confirmDialog: vi.fn(),
    showMessageDialog: vi.fn(),
    readClipboardText: vi.fn().mockResolvedValue(''),
    writeClipboardText: vi.fn().mockResolvedValue(undefined),
    writeClipboardHtml: vi.fn().mockResolvedValue(undefined),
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
    getSystemIsDark: vi.fn().mockResolvedValue(false),
    listenForSystemThemeChanges: vi.fn().mockResolvedValue(vi.fn()),
    currentWindowLabel: vi.fn(() => 'main'),
    getAppDataDir: vi.fn().mockResolvedValue('/data'),
    ...overrides,
});

describe('SqlEditorWrapper clipboard copy (#1824)', () => {
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

    beforeEach(() => {
        monacoRenderState.onMount = undefined;
    });

    afterEach(() => {
        if (originalClipboard) {
            Object.defineProperty(navigator, 'clipboard', originalClipboard);
        } else {
            Reflect.deleteProperty(navigator, 'clipboard');
        }
        vi.restoreAllMocks();
    });

    const mountEditorWithCapabilities = (
        sql: string,
        operationsOverrides: Partial<TauriPlatformOperations>,
    ) => {
        const capabilities = new TauriPlatformCapabilities(
            createTauriOperations(operationsOverrides),
        );
        const wrapper = ({children}: {children: ReactNode}) => (
            <PlatformCapabilitiesContext.Provider value={capabilities}>
                <SettingsContext.Provider
                    value={{
                        settings: DEFAULT_SETTINGS,
                        updateSetting: vi.fn(),
                        updateSettings: vi.fn(),
                        isLoading: false,
                        isLanguageReady: true,
                        isLanguageSettled: true,
                    }}
                >
                    <CommandPaletteDispatchContext.Provider
                        value={{
                            openPalette: vi.fn(),
                            closePalette: vi.fn(),
                            togglePalette: vi.fn(),
                        }}
                    >
                        {children}
                    </CommandPaletteDispatchContext.Provider>
                </SettingsContext.Provider>
            </PlatformCapabilitiesContext.Provider>
        );

        render(<SqlEditorWrapper initialValue={sql} onChange={vi.fn()} onRun={vi.fn()} />, {
            wrapper,
        });

        const addAction = vi.fn().mockImplementation(() => ({dispose: vi.fn()}));
        const executeEdits = vi.fn();
        const pushUndoStop = vi.fn();
        const model = {
            getValue: () => sql,
            getValueInRange: () => sql,
            getLineContent: () => sql,
        };
        const editor = {
            addAction,
            addCommand: vi.fn(),
            onDidDispose: vi.fn(),
            dispose: vi.fn(),
            getContribution: vi.fn(() => null),
            getModel: vi.fn(() => model),
            getSelections: vi.fn(() => [{isEmpty: () => false}]),
            getSelection: vi.fn(() => null),
            getPosition: vi.fn(() => ({lineNumber: 1, column: 1})),
            createDecorationsCollection: vi.fn(() => ({clear: vi.fn(), set: vi.fn()})),
            onDidChangeCursorSelection: vi.fn(),
            onDidChangeModelContent: vi.fn(),
            onKeyDown: vi.fn(() => ({dispose: vi.fn()})),
            executeEdits,
            pushUndoStop,
            trigger: vi.fn(),
        };
        const monaco = {
            KeyMod: {CtrlCmd: 1, Shift: 2, Alt: 4},
            KeyCode: {KeyX: 8, KeyC: 16, KeyV: 32, Enter: 64, KeyF: 128, KeyA: 256, F2: 512},
            editor: {remeasureFonts: vi.fn()},
            languages: {registerRenameProvider: vi.fn(() => ({dispose: vi.fn()}))},
        };

        act(() => {
            monacoRenderState.onMount?.(editor, monaco);
        });

        const findAction = (id: string) =>
            addAction.mock.calls
                .map(([descriptor]) => descriptor as RegisteredEditorAction)
                .find((descriptor) => descriptor.id === id);

        return {editor, executeEdits, pushUndoStop, findAction};
    };

    it('falls back to navigator.clipboard.writeText when Tauri clipboard write fails', async () => {
        const sql = 'SELECT * FROM users;';
        const writeClipboardText = vi
            .fn<(text: string) => Promise<void>>()
            .mockRejectedValue(new Error('Clipboard unavailable on Wayland'));
        const navigatorWriteText = vi
            .fn<(text: string) => Promise<void>>()
            .mockResolvedValue(undefined);
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: {writeText: navigatorWriteText},
        });
        vi.spyOn(console, 'error').mockImplementation(() => {});

        const {editor, findAction} = mountEditorWithCapabilities(sql, {writeClipboardText});
        const copyAction = findAction('tauri.clipboardCopy');
        expect(copyAction).toBeDefined();

        await act(async () => {
            await copyAction?.run(editor);
        });

        expect(writeClipboardText).toHaveBeenCalledWith(sql);
        expect(navigatorWriteText).toHaveBeenCalledWith(sql);
    });

    it('does not delete selected SQL on cut when both Tauri and navigator.clipboard writes fail', async () => {
        const sql = 'SELECT * FROM users;';
        const writeClipboardText = vi
            .fn<(text: string) => Promise<void>>()
            .mockRejectedValue(new Error('Clipboard unavailable on Wayland'));
        const navigatorWriteText = vi
            .fn<(text: string) => Promise<void>>()
            .mockRejectedValue(new Error('Navigator clipboard denied'));
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: {writeText: navigatorWriteText},
        });
        vi.spyOn(console, 'error').mockImplementation(() => {});

        const {editor, executeEdits, findAction} = mountEditorWithCapabilities(sql, {
            writeClipboardText,
        });
        const cutAction = findAction('tauri.clipboardCut');
        expect(cutAction).toBeDefined();

        await act(async () => {
            await cutAction?.run(editor);
        });

        expect(writeClipboardText).toHaveBeenCalledWith(sql);
        expect(navigatorWriteText).toHaveBeenCalledWith(sql);
        expect(executeEdits).not.toHaveBeenCalled();
    });

    it('falls back to navigator.clipboard.readText on paste on Linux when Tauri clipboard read fails', async () => {
        vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (X11; Linux x86_64)');
        const sql = 'SELECT 1;';
        const pasted = 'SELECT * FROM orders;';
        const readClipboardText = vi
            .fn<() => Promise<string>>()
            .mockRejectedValue(new Error('Clipboard unavailable on Wayland'));
        const navigatorReadText = vi.fn<() => Promise<string>>().mockResolvedValue(pasted);
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: {readText: navigatorReadText},
        });
        vi.spyOn(console, 'error').mockImplementation(() => {});

        const {editor, executeEdits, findAction} = mountEditorWithCapabilities(sql, {
            readClipboardText,
        });
        const pasteAction = findAction('tauri.clipboardPaste');
        expect(pasteAction).toBeDefined();

        await act(async () => {
            await pasteAction?.run(editor);
        });

        expect(readClipboardText).toHaveBeenCalledOnce();
        expect(navigatorReadText).toHaveBeenCalledOnce();
        expect(executeEdits).toHaveBeenCalledWith('paste', [
            {
                range: expect.anything(),
                text: pasted,
                forceMoveMarkers: true,
            },
        ]);
    });

    it('does not fall back to navigator.clipboard.readText on macOS when Tauri clipboard read rejects for non-text clipboard', async () => {
        vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
        );
        const sql = 'SELECT 1;';
        const readClipboardText = vi
            .fn<() => Promise<string>>()
            .mockRejectedValue(
                new Error('The clipboard contents were not available in the requested format'),
            );
        const navigatorReadText = vi
            .fn<() => Promise<string>>()
            .mockResolvedValue('should not prompt webview');
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: {readText: navigatorReadText},
        });
        vi.spyOn(console, 'error').mockImplementation(() => {});

        const {editor, executeEdits, findAction} = mountEditorWithCapabilities(sql, {
            readClipboardText,
        });
        const pasteAction = findAction('tauri.clipboardPaste');
        expect(pasteAction).toBeDefined();

        await act(async () => {
            await pasteAction?.run(editor);
        });

        expect(readClipboardText).toHaveBeenCalledOnce();
        expect(navigatorReadText).not.toHaveBeenCalled();
        expect(executeEdits).not.toHaveBeenCalled();
    });
});
