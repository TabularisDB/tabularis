import {describe, it, expect, vi, beforeEach, afterEach} from 'vitest';
import {renderHook, waitFor, act} from '@testing-library/react';
import {SettingsProvider} from '@/contexts/SettingsProvider';
import {useSettings} from '@/hooks/useSettings';
import {invoke, isTauri} from '@tauri-apps/api/core';
import {listen, type EventCallback} from '@tauri-apps/api/event';
import React from 'react';
import type {Settings} from '@/contexts/SettingsContext';
import {themeRegistry} from '@/themes/themeRegistry';

vi.mock('@/hooks/useTheme', () => ({
    useTheme: () => ({currentTheme: themeRegistry.getDefault(), isLoading: false}),
}));

vi.mock('@tauri-apps/api/core');
vi.mock('@tauri-apps/api/event', () => ({
    listen: vi.fn(),
}));

const mockClient = vi.hoisted(() => ({call: vi.fn(), subscribe: vi.fn()}));
vi.mock('@/hooks/useTabularisClient', () => ({
    useTabularisClient: () => mockClient,
}));

// Mock react-i18next
const mockChangeLanguage = vi.fn();
const mockI18n = {
    changeLanguage: mockChangeLanguage,
    language: 'en',
};

vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string) => key,
        i18n: mockI18n,
    }),
    // SettingsProvider imports i18n/language, which loads i18n/config.
    initReactI18next: {
        type: '3rdParty',
        init: vi.fn(),
    },
}));

describe('SettingsProvider', () => {
    let eventHandlers: Record<string, EventCallback<unknown>>;

    beforeEach(() => {
        vi.resetAllMocks();
        mockI18n.language = 'en';
        localStorage.clear();

        mockClient.call.mockImplementation((command, request) => invoke(command, request));
        mockClient.subscribe.mockImplementation(
            (event: string, handler: (payload: unknown) => void) =>
                listen(event, ({payload}) => handler(payload)),
        );
        eventHandlers = {};
        vi.mocked(listen).mockImplementation((event, handler) => {
            eventHandlers[event as string] = handler as EventCallback<unknown>;
            return Promise.resolve(() => {});
        });

        // Default mock for invoke
        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'get_config') {
                return Promise.resolve({});
            }
            if (cmd === 'save_config') {
                return Promise.resolve(undefined);
            }
            if (cmd === 'get_ai_providers')
                return Promise.resolve({
                    providers: [
                        {
                            id: 'openai',
                            ai_assistant: {authentication: 'api-key', auto_select_priority: 10},
                        },
                    ],
                    pendingMigration: [],
                });
            if (cmd === 'check_ai_key') {
                return Promise.resolve(false);
            }
            if (cmd === 'get_ai_models') {
                return Promise.resolve({});
            }
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('hydrates settings while optional AI model discovery is still pending', async () => {
        let finishModels!: (models: Record<string, string[]>) => void;
        vi.mocked(invoke).mockImplementation(async (command) => {
            if (command === 'get_config')
                return {
                    language: 'en',
                    aiEnabled: true,
                    aiProvider: 'openai',
                    autoConnectLastConnection: false,
                };
            if (command === 'get_ai_models')
                return new Promise<Record<string, string[]>>((resolve) => {
                    finishModels = resolve;
                });
            return undefined;
        });
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(SettingsProvider, null, children);
        const {result} = renderHook(() => useSettings(), {wrapper});
        await waitFor(() => expect(result.current.isLoading).toBe(false));
        expect(result.current.settings.autoConnectLastConnection).toBe(false);
        expect(result.current.settings.aiModel).toBeNull();
        // A user selection made while discovery is running must win.
        await act(async () => {
            await result.current.updateSetting('aiModel', 'user-choice');
        });
        await act(async () => {
            finishModels({openai: ['suggested']});
        });
        expect(result.current.settings.aiModel).toBe('user-choice');
    });

    it('persists per-plugin notification versions through other setting changes and reloads', async () => {
        let persisted: Partial<Settings> = {
            language: 'en',
            notifiedPluginVersions: {redis: '3.0.0'},
        };
        vi.mocked(invoke).mockImplementation(async (cmd, args) => {
            if (cmd === 'get_config') return persisted;
            if (cmd === 'save_config') {
                // save_config receives only the changed preference; the backend merges it.
                persisted = {...persisted, ...(args as {config: Partial<Settings>}).config};
                return;
            }
            throw new Error(`Unexpected command: ${cmd}`);
        });
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(SettingsProvider, null, children);
        const first = renderHook(() => useSettings(), {wrapper});
        await waitFor(() => expect(first.result.current.isLoading).toBe(false));
        await act(async () => {
            await first.result.current.updateSetting('notifiedPluginVersions', (previous) => ({
                ...previous,
                postgresql: '2.0.0',
            }));
        });
        await act(async () => {
            await first.result.current.updateSetting('fontSize', 16);
        });
        expect(persisted.notifiedPluginVersions).toEqual({redis: '3.0.0', postgresql: '2.0.0'});
        first.unmount();
        const second = renderHook(() => useSettings(), {wrapper});
        await waitFor(() => expect(second.result.current.isLoading).toBe(false));
        expect(second.result.current.settings.notifiedPluginVersions).toEqual(
            persisted.notifiedPluginVersions,
        );
    });

    it.each([true, false])(
        'persists the minimap value %s without changing other settings',
        async (enabled) => {
            let persisted: Partial<Settings> = {language: 'en', editorFontSize: 18};
            vi.mocked(invoke).mockImplementation(async (command, args) => {
                if (command === 'get_config') return persisted;
                if (command === 'save_config') {
                    persisted = {...persisted, ...(args as {config: Partial<Settings>}).config};
                }
                return undefined;
            });
            const wrapper = ({children}: {children: React.ReactNode}) =>
                React.createElement(SettingsProvider, null, children);
            const first = renderHook(() => useSettings(), {wrapper});
            await waitFor(() => expect(first.result.current.isLoading).toBe(false));
            expect(first.result.current.settings.editorMinimap).toBe(false);
            await act(async () => {
                await first.result.current.updateSetting('editorMinimap', enabled);
            });
            expect(invoke).toHaveBeenCalledWith('save_config', {config: {editorMinimap: enabled}});
            await act(async () => {
                await first.result.current.updateSetting('fontSize', 16);
            });
            first.unmount();
            const second = renderHook(() => useSettings(), {wrapper});
            await waitFor(() => expect(second.result.current.isLoading).toBe(false));
            expect(second.result.current.settings.editorMinimap).toBe(enabled);
            expect(second.result.current.settings.editorFontSize).toBe(18);
            expect(second.result.current.settings.fontSize).toBe(16);
        },
    );

    it.each(['none', 'selection', 'all'] as const)(
        'persists whitespace mode %s across settings reloads',
        async (mode) => {
            let persisted: Partial<Settings> = {
                language: 'en',
                editorHighlightInvisibleCharacters: false,
            };
            vi.mocked(invoke).mockImplementation(async (command, args) => {
                if (command === 'get_config') return persisted;
                if (command === 'save_config')
                    persisted = {...persisted, ...(args as {config: Partial<Settings>}).config};
                return undefined;
            });
            const wrapper = ({children}: {children: React.ReactNode}) =>
                React.createElement(SettingsProvider, null, children);
            const first = renderHook(() => useSettings(), {wrapper});
            await waitFor(() => expect(first.result.current.isLoading).toBe(false));
            expect(first.result.current.settings.editorRenderWhitespace).toBe('selection');
            await act(async () => {
                await first.result.current.updateSetting('editorRenderWhitespace', mode);
            });
            expect(invoke).toHaveBeenCalledWith('save_config', {
                config: {editorRenderWhitespace: mode},
            });
            first.unmount();
            const second = renderHook(() => useSettings(), {wrapper});
            await waitFor(() => expect(second.result.current.isLoading).toBe(false));
            expect(second.result.current.settings.editorRenderWhitespace).toBe(mode);
            expect(second.result.current.settings.editorHighlightInvisibleCharacters).toBe(false);
        },
    );

    it('should provide default settings when backend is empty', async () => {
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(SettingsProvider, null, children);

        const {result} = renderHook(() => useSettings(), {wrapper});

        await waitFor(() => {
            expect(result.current.isLoading).toBe(false);
        });

        expect(result.current.settings.resultPageSize).toBe(500);
        expect(result.current.settings.language).toBe('auto');
        expect(result.current.settings.fontFamily).toBe('System');
        expect(result.current.settings.fontSize).toBe(14);
        expect(result.current.settings.aiEnabled).toBe(false);
        expect(result.current.settings.aiProvider).toBeNull();
        expect(result.current.settings.aiModel).toBeNull();
        expect(result.current.settings.safetyConfirmationDelayEnabled).toBe(false);
        expect(result.current.settings.editorVimMode).toBe(false);
    });

    it('should load settings from backend config', async () => {
        const mockConfig: Partial<Settings> = {
            resultPageSize: 1000,
            language: 'it',
            fontFamily: 'Roboto',
            fontSize: 16,
            aiEnabled: true,
            aiProvider: 'openai',
            aiModel: 'gpt-4',
            safetyConfirmationDelayEnabled: true,
        };

        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'get_config') {
                return Promise.resolve(mockConfig);
            }
            if (cmd === 'save_config') {
                return Promise.resolve(undefined);
            }
            if (cmd === 'get_ai_providers')
                return Promise.resolve({
                    providers: [
                        {
                            id: 'openai',
                            ai_assistant: {authentication: 'api-key', auto_select_priority: 10},
                        },
                    ],
                    pendingMigration: [],
                });
            if (cmd === 'check_ai_key') {
                return Promise.resolve(false);
            }
            if (cmd === 'get_ai_models') {
                return Promise.resolve({});
            }
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });

        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(SettingsProvider, null, children);

        const {result} = renderHook(() => useSettings(), {wrapper});

        await waitFor(() => {
            expect(result.current.isLoading).toBe(false);
        });

        expect(result.current.settings.resultPageSize).toBe(1000);
        expect(result.current.settings.language).toBe('it');
        expect(result.current.settings.fontFamily).toBe('Roboto');
        expect(result.current.settings.fontSize).toBe(16);
        expect(result.current.settings.aiEnabled).toBe(true);
        expect(result.current.settings.aiProvider).toBe('openai');
        expect(result.current.settings.aiModel).toBe('gpt-4');
        expect(result.current.settings.safetyConfirmationDelayEnabled).toBe(true);
    });

    it('hydrates persisted settings even while language application is still pending', async () => {
        let resolveChangeLanguage: (() => void) | null = null;

        mockChangeLanguage.mockImplementation(
            () =>
                new Promise<void>((resolve) => {
                    resolveChangeLanguage = resolve;
                }),
        );

        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'get_config') {
                return Promise.resolve({language: 'it'});
            }
            if (cmd === 'get_ai_providers')
                return Promise.resolve({
                    providers: [
                        {
                            id: 'openai',
                            ai_assistant: {authentication: 'api-key', auto_select_priority: 10},
                        },
                    ],
                    pendingMigration: [],
                });
            if (cmd === 'check_ai_key') {
                return Promise.resolve(false);
            }
            if (cmd === 'get_ai_models') {
                return Promise.resolve({});
            }
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });

        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(SettingsProvider, null, children);

        const {result} = renderHook(() => useSettings(), {wrapper});

        await waitFor(() => {
            expect(mockChangeLanguage).toHaveBeenCalledWith('it');
            expect(result.current.isLoading).toBe(false);
        });
        expect(result.current.isLanguageReady).toBe(false);
        expect(result.current.isLanguageSettled).toBe(false);
        expect(result.current.settings.language).toBe('it');

        resolveChangeLanguage?.();

        await waitFor(() => {
            expect(result.current.isLanguageReady).toBe(true);
            expect(result.current.isLanguageSettled).toBe(true);
        });
    });

    it('treats an already-active persisted language as settled immediately', async () => {
        mockI18n.language = 'it';

        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'get_config') {
                return Promise.resolve({language: 'it'});
            }
            if (cmd === 'get_ai_providers')
                return Promise.resolve({
                    providers: [
                        {
                            id: 'openai',
                            ai_assistant: {authentication: 'api-key', auto_select_priority: 10},
                        },
                    ],
                    pendingMigration: [],
                });
            if (cmd === 'check_ai_key') {
                return Promise.resolve(false);
            }
            if (cmd === 'get_ai_models') {
                return Promise.resolve({});
            }
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });

        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(SettingsProvider, null, children);

        const {result} = renderHook(() => useSettings(), {wrapper});

        await waitFor(() => {
            expect(result.current.isLoading).toBe(false);
        });

        expect(mockChangeLanguage).not.toHaveBeenCalled();
        expect(result.current.settings.language).toBe('it');
        expect(result.current.isLanguageReady).toBe(true);
        expect(result.current.isLanguageSettled).toBe(true);
    });

    it('fails open when language application never resolves', async () => {
        vi.useFakeTimers();
        mockChangeLanguage.mockImplementation(() => new Promise<void>(() => {}));

        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'get_config') {
                return Promise.resolve({language: 'it'});
            }
            if (cmd === 'get_ai_providers')
                return Promise.resolve({
                    providers: [
                        {
                            id: 'openai',
                            ai_assistant: {authentication: 'api-key', auto_select_priority: 10},
                        },
                    ],
                    pendingMigration: [],
                });
            if (cmd === 'check_ai_key') {
                return Promise.resolve(false);
            }
            if (cmd === 'get_ai_models') {
                return Promise.resolve({});
            }
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });

        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(SettingsProvider, null, children);

        const {result} = renderHook(() => useSettings(), {wrapper});

        await act(async () => {
            await Promise.resolve();
        });

        expect(result.current.isLoading).toBe(false);
        expect(mockChangeLanguage).toHaveBeenCalledWith('it');

        expect(result.current.isLanguageReady).toBe(false);
        expect(result.current.isLanguageSettled).toBe(false);

        await act(async () => {
            await vi.advanceTimersByTimeAsync(3000);
            await Promise.resolve();
        });

        expect(result.current.isLanguageReady).toBe(false);
        expect(result.current.isLanguageSettled).toBe(true);

        expect(consoleErrorSpy).toHaveBeenCalledWith(
            'Failed to apply language:',
            expect.any(Error),
        );

        consoleErrorSpy.mockRestore();
    });

    it('should migrate settings from localStorage to backend', async () => {
        const oldLocalSettings = {
            queryLimit: 100,
            language: 'en',
        };

        localStorage.setItem('tabularis_settings', JSON.stringify(oldLocalSettings));

        vi.mocked(invoke).mockImplementation((cmd: string, args?: any) => {
            if (cmd === 'get_config') {
                return Promise.resolve({});
            }
            if (cmd === 'save_config') {
                // Verify migration data
                expect(args?.config).toHaveProperty('resultPageSize', 100);
                expect(args?.config).toHaveProperty('language', 'en');
                return Promise.resolve(undefined);
            }
            if (cmd === 'get_ai_providers')
                return Promise.resolve({
                    providers: [
                        {
                            id: 'openai',
                            ai_assistant: {authentication: 'api-key', auto_select_priority: 10},
                        },
                    ],
                    pendingMigration: [],
                });
            if (cmd === 'check_ai_key') {
                return Promise.resolve(false);
            }
            if (cmd === 'get_ai_models') {
                return Promise.resolve({});
            }
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });

        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(SettingsProvider, null, children);

        const {result} = renderHook(() => useSettings(), {wrapper});

        await waitFor(() => {
            expect(result.current.isLoading).toBe(false);
        });

        expect(result.current.settings.resultPageSize).toBe(100);
        expect(result.current.settings.language).toBe('en');
        expect(invoke).toHaveBeenCalledWith(
            'save_config',
            expect.objectContaining({
                config: expect.objectContaining({
                    resultPageSize: 100,
                    language: 'en',
                }),
            }),
        );
    });

    it.each([
        [false, false],
        [undefined, true],
    ])('migrates old settings with MCP access saved as %s', async (saved, expected) => {
        localStorage.setItem('tabularis_settings', JSON.stringify({queryLimit: 100}));
        vi.mocked(invoke).mockImplementation((cmd: string) =>
            Promise.resolve(cmd === 'get_config' ? {mcpEnabled: saved} : {}),
        );
        const {result} = renderHook(() => useSettings(), {
            wrapper: ({children}: {children: React.ReactNode}) =>
                React.createElement(SettingsProvider, null, children),
        });

        await waitFor(() => expect(result.current.isLoading).toBe(false));
        expect(result.current.settings.mcpEnabled).toBe(expected);
        expect(invoke).toHaveBeenCalledWith('save_config', {
            config: expect.objectContaining({resultPageSize: 100, mcpEnabled: expected}),
        });

        vi.mocked(invoke).mockClear();
        await act(() =>
            result.current.updateSetting('mcpEnabled', !expected, {alreadySaved: true}),
        );
        expect(result.current.settings.mcpEnabled).toBe(!expected);
        expect(invoke).not.toHaveBeenCalledWith('save_config', expect.anything());
    });

    it('should treat null/undefined aiEnabled as false', async () => {
        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'get_config') {
                return Promise.resolve({aiEnabled: null});
            }
            if (cmd === 'get_ai_providers')
                return Promise.resolve({
                    providers: [
                        {
                            id: 'openai',
                            ai_assistant: {authentication: 'api-key', auto_select_priority: 10},
                        },
                    ],
                    pendingMigration: [],
                });
            if (cmd === 'check_ai_key') {
                return Promise.resolve(false);
            }
            if (cmd === 'get_ai_models') {
                return Promise.resolve({});
            }
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });

        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(SettingsProvider, null, children);

        const {result} = renderHook(() => useSettings(), {wrapper});

        await waitFor(() => {
            expect(result.current.isLoading).toBe(false);
        });

        expect(result.current.settings.aiEnabled).toBe(false);
    });

    it.each([null, undefined])(
        'normalizes a missing CLI allow-list (%s) to an empty array',
        async (saved) => {
            vi.mocked(invoke).mockImplementation((cmd: string) =>
                Promise.resolve(cmd === 'get_config' ? {cliAllowedConnections: saved} : undefined),
            );
            const {result} = renderHook(() => useSettings(), {
                wrapper: ({children}: {children: React.ReactNode}) =>
                    React.createElement(SettingsProvider, null, children),
            });

            await waitFor(() => expect(result.current.isLoading).toBe(false));
            expect(Array.isArray(result.current.settings.cliAllowedConnections)).toBe(true);
            expect(result.current.settings.cliAllowedConnections).toEqual([]);
        },
    );

    it('should auto-detect AI provider when aiEnabled but provider not set', async () => {
        vi.mocked(invoke).mockImplementation((cmd: string, args?: any) => {
            if (cmd === 'get_config') {
                return Promise.resolve({aiEnabled: true});
            }
            if (cmd === 'get_ai_providers')
                return Promise.resolve({
                    providers: [
                        {
                            id: 'openai',
                            ai_assistant: {authentication: 'api-key', auto_select_priority: 10},
                        },
                    ],
                    pendingMigration: [],
                });
            if (cmd === 'check_ai_key') {
                if (args?.provider === 'openai') return Promise.resolve(true);
                return Promise.resolve(false);
            }
            if (cmd === 'get_ai_models') {
                return Promise.resolve({
                    openai: ['gpt-4', 'gpt-3.5-turbo'],
                });
            }
            if (cmd === 'save_config') {
                return Promise.resolve(undefined);
            }
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });

        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(SettingsProvider, null, children);

        const {result} = renderHook(() => useSettings(), {wrapper});

        await waitFor(() => {
            expect(result.current.isLoading).toBe(false);
        });

        expect(result.current.settings.aiProvider).toBe('openai');
        expect(result.current.settings.aiModel).toBe('gpt-4');
    });

    it('should update settings and persist to backend', async () => {
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(SettingsProvider, null, children);

        const {result} = renderHook(() => useSettings(), {wrapper});

        await waitFor(() => {
            expect(result.current.isLoading).toBe(false);
        });

        act(() => {
            result.current.updateSetting('resultPageSize', 200);
        });

        await waitFor(() => {
            expect(result.current.settings.resultPageSize).toBe(200);
        });

        expect(invoke).toHaveBeenCalledWith('save_config', {
            config: {resultPageSize: 200},
        });
    });

    it('atomically persists a batch patch via updateSettings in one save_config call', async () => {
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(SettingsProvider, null, children);

        const {result} = renderHook(() => useSettings(), {wrapper});

        await waitFor(() => {
            expect(result.current.isLoading).toBe(false);
        });

        await act(async () => {
            await result.current.updateSettings({
                formatterPreset: 'compact',
                formatterKeywordCase: 'lower',
                formatterDenseOperators: true,
                formatterInsertSemicolons: true,
            });
        });

        expect(invoke).toHaveBeenCalledWith('save_config', {
            config: {
                formatterPreset: 'compact',
                formatterKeywordCase: 'lower',
                formatterDenseOperators: true,
                formatterInsertSemicolons: true,
            },
        });
        expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'save_config')).toHaveLength(
            1,
        );
        expect(result.current.settings.formatterPreset).toBe('compact');
        expect(result.current.settings.formatterKeywordCase).toBe('lower');
        expect(result.current.settings.formatterDenseOperators).toBe(true);
        expect(result.current.settings.formatterInsertSemicolons).toBe(true);
    });

    it('leaves local state unchanged and rejects when updateSettings fails to persist', async () => {
        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'get_config') return Promise.resolve({});
            if (cmd === 'save_config') return Promise.reject(new Error('disk full'));
            if (cmd === 'check_ai_key') return Promise.resolve(false);
            if (cmd === 'get_ai_models') return Promise.resolve({});
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });

        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(SettingsProvider, null, children);

        const {result} = renderHook(() => useSettings(), {wrapper});

        await waitFor(() => {
            expect(result.current.isLoading).toBe(false);
        });

        await expect(
            act(async () => {
                await result.current.updateSettings({
                    formatterPreset: 'compact',
                    formatterDenseOperators: true,
                });
            }),
        ).rejects.toThrow('disk full');

        expect(result.current.settings.formatterPreset).toBe('tabularis-default');
        expect(result.current.settings.formatterDenseOperators).toBe(false);
    });

    it("resolves an updater-function value against the current setting, not a stale render's snapshot", async () => {
        // The bug this guards: a caller that reads `settings.foo` once and
        // reuses that snapshot across several `updateSetting` calls made in a
        // tight sequence (e.g. useBuiltinDriverMigration's bulk-migration loop
        // appending one history record per connection) would have every write
        // but the last silently discard the ones before it. The updater form
        // must resolve against `prev` inside setSettings's own functional
        // update, so each call sees the result of the one immediately before it.
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(SettingsProvider, null, children);

        const {result} = renderHook(() => useSettings(), {wrapper});

        await waitFor(() => {
            expect(result.current.isLoading).toBe(false);
        });

        await act(async () => {
            await result.current.updateSetting('driverMigrationHistory', (prev) => [
                ...(prev ?? []),
                {connectionId: 'a'},
            ]);
            await result.current.updateSetting('driverMigrationHistory', (prev) => [
                ...(prev ?? []),
                {connectionId: 'b'},
            ]);
            await result.current.updateSetting('driverMigrationHistory', (prev) => [
                ...(prev ?? []),
                {connectionId: 'c'},
            ]);
        });

        expect(result.current.settings.driverMigrationHistory).toEqual([
            {connectionId: 'a'},
            {connectionId: 'b'},
            {connectionId: 'c'},
        ]);
    });

    it('should change language when language setting is updated', async () => {
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(SettingsProvider, null, children);

        const {result} = renderHook(() => useSettings(), {wrapper});

        await waitFor(() => {
            expect(result.current.isLoading).toBe(false);
        });

        act(() => {
            result.current.updateSetting('language', 'it');
        });

        await waitFor(() => {
            expect(result.current.settings.language).toBe('it');
        });

        expect(mockChangeLanguage).toHaveBeenCalledWith('it');
    });

    it('should apply font settings to document', async () => {
        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'get_config') {
                return Promise.resolve({
                    fontFamily: 'JetBrains Mono',
                    fontSize: 18,
                });
            }
            if (cmd === 'save_config') {
                return Promise.resolve(undefined);
            }
            if (cmd === 'get_ai_providers')
                return Promise.resolve({
                    providers: [
                        {
                            id: 'openai',
                            ai_assistant: {authentication: 'api-key', auto_select_priority: 10},
                        },
                    ],
                    pendingMigration: [],
                });
            if (cmd === 'check_ai_key') {
                return Promise.resolve(false);
            }
            if (cmd === 'get_ai_models') {
                return Promise.resolve({});
            }
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });

        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(SettingsProvider, null, children);

        const {result} = renderHook(() => useSettings(), {wrapper});

        await waitFor(() => {
            const fontFamily = document.documentElement.style.getPropertyValue('--font-base');
            const fontSize = document.documentElement.style.getPropertyValue('--font-size-base');

            expect(fontFamily).toContain('JetBrains Mono');
            expect(fontSize).toBe('18px');
        });

        await act(async () => {
            await result.current.updateSetting('fontFamily', 'System');
        });
        expect(document.documentElement.style.getPropertyValue('--font-base')).toBe(
            themeRegistry.getDefault().typography.fontFamily.base,
        );
        expect(document.body.style.fontFamily).toBe('');
    });

    it('should cache font settings to localStorage', async () => {
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(SettingsProvider, null, children);

        const {result} = renderHook(() => useSettings(), {wrapper});

        await waitFor(() => {
            expect(result.current.isLoading).toBe(false);
        });

        act(() => {
            result.current.updateSetting('fontFamily', 'Hack');
        });

        await waitFor(() => {
            const cached = localStorage.getItem('tabularis_font_cache');
            expect(cached).toBeTruthy();
            const parsedCache = JSON.parse(cached!);
            expect(parsedCache.fontFamily).toBe('Hack');
        });
    });

    it('should handle errors when loading settings', async () => {
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'get_config') {
                return Promise.reject(new Error('Backend error'));
            }
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });

        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(SettingsProvider, null, children);

        const {result} = renderHook(() => useSettings(), {wrapper});

        await waitFor(() => {
            expect(result.current.isLoading).toBe(false);
        });

        // Should still have default settings despite error
        expect(result.current.settings.resultPageSize).toBe(500);
        expect(consoleErrorSpy).toHaveBeenCalled();

        consoleErrorSpy.mockRestore();
    });

    it('follows title bar settings changed in another window', async () => {
        vi.mocked(isTauri).mockReturnValue(true);
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(SettingsProvider, null, children);
        const {result} = renderHook(() => useSettings(), {wrapper});
        await waitFor(() => expect(result.current.isLoading).toBe(false));

        const saved = {
            windowDecorations: 'automatic',
            overlayTitleBar: true,
            titleBarItems: ['table'],
        };
        vi.mocked(invoke).mockImplementation((cmd: string) =>
            cmd === 'get_config'
                ? Promise.resolve({...saved, fontFamily: 'Hack'})
                : Promise.reject(new Error(`Unexpected command: ${cmd}`)),
        );
        const {fontFamily} = result.current.settings;
        act(() => {
            eventHandlers['tabularis://title-bar-changed']({
                event: 'tabularis://title-bar-changed',
                id: 1,
                payload: null,
            });
        });

        await waitFor(() => expect(result.current.settings).toMatchObject(saved));
        expect(result.current.settings.fontFamily).toBe(fontFamily);
        expect(invoke).not.toHaveBeenCalledWith('save_config', expect.anything());
    });

    it('catches a title bar change made before it was listening', async () => {
        vi.mocked(isTauri).mockReturnValue(true);
        let saved = {overlayTitleBar: false};
        vi.mocked(invoke).mockImplementation((cmd: string) =>
            cmd === 'get_config'
                ? Promise.resolve(saved)
                : Promise.reject(new Error(`Unexpected command: ${cmd}`)),
        );
        vi.mocked(listen).mockImplementation((event) => {
            // Another window saves while this listener is still being registered.
            if (event === 'tabularis://title-bar-changed') saved = {overlayTitleBar: true};
            return Promise.resolve(() => {});
        });
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(SettingsProvider, null, children);
        const {result} = renderHook(() => useSettings(), {wrapper});

        await waitFor(() => expect(result.current.settings.overlayTitleBar).toBe(true));
    });

    it('does not follow the title bar outside the desktop app', async () => {
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(SettingsProvider, null, children);
        const {result} = renderHook(() => useSettings(), {wrapper});
        await waitFor(() => expect(result.current.isLoading).toBe(false));

        expect(eventHandlers).not.toHaveProperty(['tabularis://title-bar-changed']);
        expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === 'get_config')).toHaveLength(
            1,
        );
    });

    it('ignores an older title bar read that finishes last', async () => {
        vi.mocked(isTauri).mockReturnValue(true);
        const reads: ((config: Partial<Settings>) => void)[] = [];
        vi.mocked(invoke).mockResolvedValueOnce({overlayTitleBar: false});
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(SettingsProvider, null, children);
        vi.mocked(listen).mockImplementation((event, handler) => {
            eventHandlers[event as string] = handler as EventCallback<unknown>;
            if (event === 'tabularis://title-bar-changed')
                vi.mocked(invoke).mockImplementation((cmd: string) =>
                    cmd === 'get_config'
                        ? new Promise((resolve) => reads.push(resolve))
                        : Promise.reject(new Error(`Unexpected command: ${cmd}`)),
                );
            return Promise.resolve(() => {});
        });
        const {result} = renderHook(() => useSettings(), {wrapper});
        await waitFor(() => expect(reads).toHaveLength(1));
        eventHandlers['tabularis://title-bar-changed']({
            event: 'tabularis://title-bar-changed',
            id: 1,
            payload: null,
        });
        expect(reads).toHaveLength(2);

        await act(async () => reads[1]({overlayTitleBar: true}));
        await act(async () => reads[0]({overlayTitleBar: false}));
        expect(result.current.settings.overlayTitleBar).toBe(true);
    });

    describe('tabularis://plugin-activated', () => {
        it('re-reads activeExternalDrivers from the backend without resending the stale settings snapshot', async () => {
            // The initial load captures a snapshot with no active external
            // drivers — matching a user who hasn't installed anything yet.
            vi.mocked(invoke).mockImplementation((cmd: string) => {
                if (cmd === 'get_config') return Promise.resolve({});
                if (cmd === 'check_ai_key') return Promise.resolve(false);
                if (cmd === 'get_ai_models') return Promise.resolve({});
                return Promise.reject(new Error(`Unexpected command: ${cmd}`));
            });

            const wrapper = ({children}: {children: React.ReactNode}) =>
                React.createElement(SettingsProvider, null, children);
            const {result} = renderHook(() => useSettings(), {wrapper});

            await waitFor(() => {
                expect(result.current.isLoading).toBe(false);
            });
            expect(result.current.settings.activeExternalDrivers).toBeUndefined();
            expect(eventHandlers['tabularis://plugin-activated']).toBeDefined();

            // The backend's force-install background task persisted activation
            // for postgresql (and seeded any previously-installed plugins), then
            // emitted the event. Simulate `get_config` now reflecting that write.
            vi.mocked(invoke).mockImplementation((cmd: string) => {
                if (cmd === 'get_config') {
                    return Promise.resolve({activeExternalDrivers: ['postgresql']});
                }
                return Promise.reject(new Error(`Unexpected command: ${cmd}`));
            });

            act(() => {
                eventHandlers['tabularis://plugin-activated']({
                    event: 'tabularis://plugin-activated',
                    id: 1,
                    payload: {pluginId: 'postgresql'},
                });
            });

            await waitFor(() => {
                expect(result.current.settings.activeExternalDrivers).toEqual(['postgresql']);
            });

            // Critically, no save_config call should have fired as a result of
            // this refresh — it must only re-read, never write back the merged
            // local state, or a second background write could get clobbered the
            // same way updateSetting's stale-snapshot resend does.
            expect(invoke).not.toHaveBeenCalledWith('save_config', expect.anything());
        });

        it('preserves every other setting when merging the refreshed field', async () => {
            vi.mocked(invoke).mockImplementation((cmd: string) => {
                if (cmd === 'get_config') return Promise.resolve({fontFamily: 'Hack'});
                if (cmd === 'check_ai_key') return Promise.resolve(false);
                if (cmd === 'get_ai_models') return Promise.resolve({});
                return Promise.reject(new Error(`Unexpected command: ${cmd}`));
            });

            const wrapper = ({children}: {children: React.ReactNode}) =>
                React.createElement(SettingsProvider, null, children);
            const {result} = renderHook(() => useSettings(), {wrapper});

            await waitFor(() => {
                expect(result.current.isLoading).toBe(false);
            });
            expect(result.current.settings.fontFamily).toBe('Hack');

            vi.mocked(invoke).mockImplementation((cmd: string) => {
                if (cmd === 'get_config') {
                    return Promise.resolve({
                        fontFamily: 'Hack',
                        activeExternalDrivers: ['postgresql'],
                    });
                }
                return Promise.reject(new Error(`Unexpected command: ${cmd}`));
            });

            act(() => {
                eventHandlers['tabularis://plugin-activated']({
                    event: 'tabularis://plugin-activated',
                    id: 1,
                    payload: {pluginId: 'postgresql'},
                });
            });

            await waitFor(() => {
                expect(result.current.settings.activeExternalDrivers).toEqual(['postgresql']);
            });
            expect(result.current.settings.fontFamily).toBe('Hack');
        });
    });
    it('exposes settingsLoaded only after the initial config loads', async () => {
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(SettingsProvider, null, children);
        const {result} = renderHook(() => useSettings(), {wrapper});

        await waitFor(() => expect(result.current.isLoading).toBe(false));
        expect(result.current.settingsLoaded).toBe(true);
    });

    it('leaves settingsLoaded false when the initial config load fails', async () => {
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.mocked(invoke).mockImplementation((cmd: string) =>
            cmd === 'get_config' ? Promise.reject(new Error('offline')) : Promise.resolve({}),
        );
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(SettingsProvider, null, children);
        const {result} = renderHook(() => useSettings(), {wrapper});

        await waitFor(() => expect(result.current.isLoading).toBe(false));
        expect(result.current.settingsLoaded).toBe(false);
        consoleError.mockRestore();
    });
});
