import {useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode} from 'react';
import {useTranslation} from 'react-i18next';
import {loadStartupConfig} from '@/utils/startupConfig';
import {detectAiDefaults} from '@/utils/aiDefaults';
import {SettingsContext, DEFAULT_SETTINGS, type Settings} from './SettingsContext';
import {
    applyResultFontToDocument,
    stripSessionFields,
    applyFontToDocument,
    followsThemeFont,
    getFontCSS,
} from '@/utils/settings';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {detectPlatformEnvironment} from '@/platform/environment';
import {resolveAutoLanguage} from '@/i18n/language';
import {useTheme} from '@/hooks/useTheme';

const LANGUAGE_APPLICATION_TIMEOUT_MS = 3000;

type LanguageState = {
    language: Settings['language'] | null;
    ready: boolean;
    settled: boolean;
};

function systemLanguages(): readonly string[] {
    if (typeof navigator === 'undefined') return [];
    return navigator.languages ?? (navigator.language ? [navigator.language] : []);
}

function matchesAppliedLanguage(
    activeLanguage: string | null | undefined,
    requestedLanguage: Settings['language'],
): boolean {
    if (!activeLanguage) {
        return false;
    }

    const target =
        requestedLanguage === 'auto' ? resolveAutoLanguage(systemLanguages()) : requestedLanguage;

    return (
        activeLanguage === target ||
        activeLanguage.startsWith(`${target}-`) ||
        activeLanguage.startsWith(`${target}_`)
    );
}

export const SettingsProvider = ({children}: {children: ReactNode}) => {
    const {i18n} = useTranslation();
    const client = useTabularisClient();
    const {currentTheme, isLoading: isThemeLoading} = useTheme();
    const themeFontFamily = currentTheme.typography.fontFamily.base;
    const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
    const [isLoading, setIsLoading] = useState(true);
    const [settingsLoaded, setSettingsLoaded] = useState(false);
    const [languageState, setLanguageState] = useState<LanguageState>({
        language: null,
        ready: false,
        settled: false,
    });
    const appliedLanguageRef = useRef<Settings['language'] | null>(null);
    const requestedLanguageRef = useRef<Settings['language'] | null>(null);
    const languageRequestIdRef = useRef(0);
    const languageQueueRef = useRef(Promise.resolve(false));

    const isLanguageApplied = useCallback(
        (language: Settings['language']) => {
            const activeLanguage = i18n.resolvedLanguage ?? i18n.language;
            return matchesAppliedLanguage(activeLanguage, language);
        },
        [i18n.language, i18n.resolvedLanguage],
    );

    const queueLanguageApplication = useCallback(
        (language: Settings['language']) => {
            if (
                requestedLanguageRef.current === language &&
                appliedLanguageRef.current !== language
            ) {
                return languageQueueRef.current;
            }

            requestedLanguageRef.current = language;
            const requestId = ++languageRequestIdRef.current;

            languageQueueRef.current = languageQueueRef.current
                .catch(() => false)
                .then(async () => {
                    if (requestId !== languageRequestIdRef.current) {
                        return false;
                    }

                    const nextLanguage =
                        language === 'auto' ? resolveAutoLanguage(systemLanguages()) : language;

                    try {
                        await new Promise<void>((resolve, reject) => {
                            const timeoutId = setTimeout(() => {
                                reject(
                                    new Error(
                                        `Language application timed out after ${LANGUAGE_APPLICATION_TIMEOUT_MS}ms`,
                                    ),
                                );
                            }, LANGUAGE_APPLICATION_TIMEOUT_MS);

                            Promise.resolve(i18n.changeLanguage(nextLanguage)).then(
                                () => {
                                    clearTimeout(timeoutId);
                                    resolve();
                                },
                                (error) => {
                                    clearTimeout(timeoutId);
                                    reject(error);
                                },
                            );
                        });
                    } catch (error) {
                        console.error('Failed to apply language:', error);

                        if (requestId === languageRequestIdRef.current) {
                            requestedLanguageRef.current = appliedLanguageRef.current;
                        }

                        return false;
                    }

                    if (requestId !== languageRequestIdRef.current) {
                        return false;
                    }

                    appliedLanguageRef.current = language;
                    requestedLanguageRef.current = language;
                    return true;
                });

            return languageQueueRef.current;
        },
        [i18n],
    );

    const currentLanguageApplied = isLanguageApplied(settings.language);
    const trackedLanguageState =
        languageState.language === settings.language ? languageState : null;
    const isLanguageReady =
        !isLoading && (currentLanguageApplied || trackedLanguageState?.ready === true);
    const isLanguageSettled =
        !isLoading && (currentLanguageApplied || trackedLanguageState?.settled === true);

    // Load settings from backend on mount
    const hasLoadedSettingsRef = useRef(false);
    useEffect(() => {
        if (hasLoadedSettingsRef.current) return;
        hasLoadedSettingsRef.current = true;

        const loadSettings = async () => {
            try {
                const config = await loadStartupConfig(client);

                // Migration logic: Check localStorage if backend is empty/default
                const savedLocal = localStorage.getItem('tabularis_settings');
                let finalSettings = {...DEFAULT_SETTINGS};

                if (savedLocal && !config.resultPageSize && !config.language) {
                    // Migration needed
                    const localData = JSON.parse(savedLocal);
                    finalSettings = {
                        ...finalSettings,
                        resultPageSize: localData.queryLimit || 500,
                        language: localData.language || 'auto',
                        // A paused MCP access must not come back with the defaults.
                        mcpEnabled: config.mcpEnabled ?? DEFAULT_SETTINGS.mcpEnabled,
                    };
                    // Save migrated data to backend. Strip session-persistence fields —
                    // those belong to the DatabaseProvider's own write path.
                    await client.call('save_config', {
                        config: stripSessionFields(finalSettings),
                    });
                } else {
                    // Use backend config
                    finalSettings = {
                        ...DEFAULT_SETTINGS,
                        ...config,
                    };

                    // If aiEnabled is null or undefined in config, treat it as disabled (false)
                    if (config.aiEnabled === null || config.aiEnabled === undefined) {
                        finalSettings.aiEnabled = false;
                    }

                    if (typeof config.runStatementUnderCursor !== 'boolean') {
                        finalSettings.runStatementUnderCursor = true;
                    }

                    // Ensure resultPageSize has a valid default
                    if (!finalSettings.resultPageSize || finalSettings.resultPageSize < 0) {
                        finalSettings.resultPageSize = DEFAULT_SETTINGS.resultPageSize;
                    }

                    // Ensure erDiagramDefaultLayout has a valid default
                    if (!finalSettings.erDiagramDefaultLayout) {
                        finalSettings.erDiagramDefaultLayout =
                            DEFAULT_SETTINGS.erDiagramDefaultLayout;
                    }

                    // A missing Rust Option serializes as null; normalize it so
                    // the settings array is always iterable.
                    if (!Array.isArray(finalSettings.cliAllowedConnections)) {
                        finalSettings.cliAllowedConnections =
                            DEFAULT_SETTINGS.cliAllowedConnections;
                    }
                }

                const languageAlreadyApplied = isLanguageApplied(finalSettings.language);
                if (languageAlreadyApplied) {
                    appliedLanguageRef.current = finalSettings.language;
                    requestedLanguageRef.current = finalSettings.language;
                }

                setSettingsLoaded(true);
                setSettings(finalSettings);
                // Discovery can perform network requests. Publish persisted settings first,
                // and never overwrite a selection made while discovery was in flight.
                void detectAiDefaults(client, finalSettings)
                    .then((defaults) => {
                        if (!defaults.aiProvider) return;
                        setSettings((current) => {
                            if (
                                !current.aiEnabled ||
                                current.aiProvider !== finalSettings.aiProvider ||
                                current.aiModel !== finalSettings.aiModel
                            )
                                return current;
                            return {...current, ...defaults};
                        });
                    })
                    .catch((error: unknown) =>
                        console.warn('Failed to detect AI defaults:', error),
                    );
                setLanguageState({
                    language: finalSettings.language,
                    ready: languageAlreadyApplied,
                    settled: languageAlreadyApplied,
                });

                if (!languageAlreadyApplied) {
                    void queueLanguageApplication(finalSettings.language);
                }
            } catch (error) {
                console.error('Failed to load settings:', error);
            } finally {
                setIsLoading(false);
            }
        };

        loadSettings();
    }, [client, isLanguageApplied, queueLanguageApplication]);

    // The backend's force-install flow (`ensure_plugin_installed`) can persist
    // `activeExternalDrivers` from a spawned background task, well after this
    // provider already loaded its settings snapshot. Without this listener,
    // `updateSetting` would resend that now-stale in-memory snapshot on the
    // next unrelated call (it always forwards the whole settings object) and
    // silently overwrite the backend's write. Re-reading only this one field
    // from the backend and merging it into local state — rather than trusting
    // the event payload — keeps this correct even if the write raced with
    // something else and ended up different from what was requested.
    useEffect(() => {
        let mounted = true;
        let cleanup: (() => void) | null = null;
        client
            .subscribe('tabularis://plugin-activated', () => {
                if (!mounted) return;
                client
                    .call('get_config', undefined)
                    .then((config) => {
                        if (!mounted) return;
                        setSettings((prev) => ({
                            ...prev,
                            activeExternalDrivers: config.activeExternalDrivers,
                        }));
                    })
                    .catch((err) => {
                        console.error('Failed to refresh settings after plugin activation:', err);
                    });
            })
            .then((unlisten) => {
                if (mounted) {
                    cleanup = unlisten;
                } else {
                    unlisten();
                }
            })
            .catch((err) => {
                console.warn('Failed to subscribe to tabularis://plugin-activated:', err);
            });
        return () => {
            mounted = false;
            cleanup?.();
        };
    }, [client]);

    useEffect(() => {
        let mounted = true;
        let cleanup: (() => void) | undefined;
        void client
            .subscribe('tabularis://ai-providers-changed', () => {
                void client
                    .call('get_config', undefined)
                    .then((config) => {
                        if (mounted)
                            setSettings((previous) => ({...previous, plugins: config.plugins}));
                    })
                    .catch((error: unknown) =>
                        console.error('Failed to refresh AI provider settings:', error),
                    );
            })
            .then((unsubscribe) => {
                if (mounted) cleanup = unsubscribe;
                else unsubscribe();
            })
            .catch((error: unknown) =>
                console.error('Failed to subscribe to AI provider settings:', error),
            );
        return () => {
            mounted = false;
            cleanup?.();
        };
    }, [client]);

    // The backend restyles the title bar of every window, so each page has to follow.
    useEffect(() => {
        if (isLoading || detectPlatformEnvironment() !== 'tauri') return;
        let latestRefresh = 0;
        const refresh = () => {
            const current = ++latestRefresh;
            return client
                .call('get_config', undefined)
                .then(({windowDecorations, overlayTitleBar, titleBarItems}) => {
                    if (current !== latestRefresh) return; // a newer read is on its way
                    setSettings((prev) => ({
                        ...prev,
                        windowDecorations,
                        overlayTitleBar,
                        titleBarItems,
                    }));
                })
                .catch((error: unknown) =>
                    console.error('Failed to refresh title bar settings:', error),
                );
        };
        const subscription = client.subscribe('tabularis://title-bar-changed', refresh);
        // Read once more: a change since the startup read had no listener here yet.
        subscription
            .then(refresh)
            .catch((error: unknown) =>
                console.warn('Failed to subscribe to tabularis://title-bar-changed:', error),
            );
        return () => {
            subscription.then((unsubscribe) => unsubscribe()).catch(() => {});
        };
    }, [client, isLoading]);

    // Update i18n when language changes
    useEffect(() => {
        if (isLoading || currentLanguageApplied || trackedLanguageState?.settled) {
            if (currentLanguageApplied) {
                appliedLanguageRef.current = settings.language;
                requestedLanguageRef.current = settings.language;
            }
            return;
        }

        let cancelled = false;

        const applyLanguage = async () => {
            const didApply = await queueLanguageApplication(settings.language);

            if (cancelled) return;

            setLanguageState((previous) => {
                if (previous.language !== settings.language) {
                    return previous;
                }

                return {
                    language: settings.language,
                    ready: didApply && appliedLanguageRef.current === settings.language,
                    settled: true,
                };
            });
        };

        void applyLanguage();

        return () => {
            cancelled = true;
        };
    }, [
        currentLanguageApplied,
        isLoading,
        queueLanguageApplication,
        settings.language,
        trackedLanguageState?.settled,
    ]);

    // Apply font family
    useLayoutEffect(() => {
        const usesThemeFont = followsThemeFont(settings.fontFamily);
        if (isLoading || (usesThemeFont && isThemeLoading)) return;
        const resolvedFontFamily = usesThemeFont
            ? themeFontFamily
            : getFontCSS(settings.fontFamily);
        applyFontToDocument(resolvedFontFamily, settings.fontSize);
        if (usesThemeFont) document.body.style.removeProperty('font-family');
    }, [isLoading, isThemeLoading, settings.fontFamily, settings.fontSize, themeFontFamily]);

    // Cache for next startup
    useEffect(() => {
        if (isLoading) return;
        try {
            localStorage.setItem(
                'tabularis_font_cache',
                JSON.stringify({
                    fontFamily: settings.fontFamily,
                    fontSize: settings.fontSize,
                }),
            );
        } catch (e) {
            console.warn('Failed to cache font settings:', e);
        }
    }, [isLoading, settings.fontFamily, settings.fontSize]);

    // Apply query result font
    useEffect(() => {
        if (isLoading) return;
        applyResultFontToDocument(settings.resultFontFamily);
    }, [isLoading, settings.resultFontFamily]);

    const updateSetting = <K extends keyof Settings>(
        key: K,
        valueOrUpdater: Settings[K] | ((prev: Settings[K]) => Settings[K]),
        options?: {alreadySaved: boolean},
    ): Promise<void> => {
        let persistPromise = Promise.resolve();

        setSettings((prev) => {
            // No `Settings` field is itself function-typed (checked at the
            // `updateSetting` type definition), so this is an unambiguous way to
            // tell the two overloads apart at runtime. Resolving against `prev`
            // here — inside the functional setState updater — rather than against
            // the `settings` from this closure's render is what makes the updater
            // form actually see the latest value: a caller invoking
            // `updateSetting` several times in a row (e.g. a bulk-migration loop
            // appending one history record per iteration) gets each call's own
            // fresh `prev`, not the same pre-loop snapshot every time.
            const nextValue =
                typeof valueOrUpdater === 'function'
                    ? (valueOrUpdater as (prev: Settings[K]) => Settings[K])(prev[key])
                    : valueOrUpdater;

            if (key === 'language') {
                const nextLanguage = nextValue as Settings['language'];
                const languageAlreadyApplied = isLanguageApplied(nextLanguage);

                if (languageAlreadyApplied) {
                    appliedLanguageRef.current = nextLanguage;
                    requestedLanguageRef.current = nextLanguage;
                }

                setLanguageState({
                    language: nextLanguage,
                    ready: languageAlreadyApplied,
                    settled: languageAlreadyApplied,
                });
            }

            const newSettings = {...prev, [key]: nextValue};

            // Persist only the changed user preference. Sending the full snapshot
            // would let concurrent browser sessions overwrite one another's changes;
            // session restore state is owned by DatabaseProvider's dedicated commands.
            if (!options?.alreadySaved) {
                persistPromise = client
                    .call('save_config', {
                        config: stripSessionFields({[key]: nextValue}),
                    })
                    .catch((err) => {
                        console.error('Failed to save settings:', err);
                    });
            }

            // If font setting changed, update cache immediately
            if (key === 'fontFamily' || key === 'fontSize') {
                try {
                    localStorage.setItem(
                        'tabularis_font_cache',
                        JSON.stringify({
                            fontFamily: newSettings.fontFamily,
                            fontSize: newSettings.fontSize,
                        }),
                    );
                } catch (e) {
                    console.warn('Failed to update font cache:', e);
                }
            }

            return newSettings;
        });

        return persistPromise;
    };

    const updateSettings = useCallback(
        async (patch: Partial<Settings>): Promise<void> => {
            const persistedPatch = stripSessionFields(patch);
            await client.call('save_config', {config: persistedPatch});
            setSettings((prev) => ({...prev, ...patch}));
        },
        [client],
    );

    return (
        <SettingsContext.Provider
            value={{
                settings,
                updateSetting,
                updateSettings,
                isLoading,
                settingsLoaded,
                isLanguageReady,
                isLanguageSettled,
            }}
        >
            {children}
        </SettingsContext.Provider>
    );
};
