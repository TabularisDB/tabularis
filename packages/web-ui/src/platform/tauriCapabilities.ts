import {convertFileSrc, invoke} from '@tauri-apps/api/core';
import {emit, listen} from '@tauri-apps/api/event';
import {join} from '@tauri-apps/api/path';
import {
    ask as askDialog,
    message as messageDialog,
    open as openDialog,
    save as saveDialog,
    type OpenDialogOptions,
    type SaveDialogOptions,
} from '@tauri-apps/plugin-dialog';
import {readFile, writeFile} from '@tauri-apps/plugin-fs';
import {readText, writeHtml, writeText} from '@tauri-apps/plugin-clipboard-manager';
import {
    isPermissionGranted,
    requestPermission,
    sendNotification,
} from '@tauri-apps/plugin-notification';
import {Menu, MenuItem, PredefinedMenuItem, Submenu} from '@tauri-apps/api/menu';
import {UserAttentionType, getCurrentWindow} from '@tauri-apps/api/window';
import {getCurrentWebview} from '@tauri-apps/api/webview';
import {WebviewWindow} from '@tauri-apps/api/webviewWindow';
import {
    PLATFORM_CAPABILITY_NAMES,
    createPlatformCapabilityNegotiation,
    requirePlatformCapability,
    type AppMenuSectionSpec,
    type AttentionLevel,
    type BlobRecordRequest,
    type ChooseInputFileOptions,
    type ChooseSaveTargetOptions,
    type ChooseServerPathOptions,
    type ChosenInputFile,
    type ChosenSaveTarget,
    type DownloadFileRequest,
    type NativeWindowTheme,
    type FetchedBlob,
    type NotificationOutcome,
    type OpenConnectionRouteRequest,
    type OpenRouteRequest,
    type PlatformCapabilities,
    type PlatformCapabilityNegotiation,
    type PlatformDialogRequest,
    type PlatformNotification,
    type RouteEventHandler,
    type SystemThemeListener,
    type UnsubscribeRouteEvent,
} from './capabilities';
import type {BlobFetchResponse} from '@/api/contract';
import {
    blobPayloadToBytes,
    extractBase64Payload,
    extractBlobMetadata,
    parseBlobFileRef,
} from '@/utils/blob';
import {isLinuxDesktop} from '@/utils/systemTheme';
import {listenForColorSchemeChanges, prefersDarkColorScheme} from './systemColorScheme';

export interface TauriPlatformOperations {
    chooseInputPath(options?: ChooseInputFileOptions): Promise<string | string[] | null>;
    chooseSavePath(options?: ChooseSaveTargetOptions): Promise<string | null>;
    chooseServerPath(options: ChooseServerPathOptions): Promise<string | null>;
    confirmDialog(request: PlatformDialogRequest): Promise<boolean>;
    showMessageDialog(request: PlatformDialogRequest): Promise<void>;
    readClipboardText(): Promise<string>;
    writeClipboardText(text: string): Promise<void>;
    writeClipboardHtml(html: string, altText: string): Promise<void>;
    writeFileContents(reference: string, contents: Uint8Array): Promise<void>;
    readFileContents(reference: string): Promise<Uint8Array>;
    openUrl(url: string): Promise<void>;
    isNotificationPermissionGranted(): Promise<boolean>;
    requestNotificationPermission(): Promise<string>;
    sendNotification(notification: PlatformNotification): void;
    openRoute(request: OpenRouteRequest): Promise<void>;
    openConnectionRoute(request: OpenConnectionRouteRequest): Promise<void>;
    publishRouteEvent<T>(event: string, payload: T): Promise<void>;
    subscribeRouteEvent<T>(
        event: string,
        handler: RouteEventHandler<T>,
    ): Promise<UnsubscribeRouteEvent>;
    closeRoute(): Promise<void>;
    requestAttention(level: AttentionLevel): Promise<void>;
    restartApplication(): Promise<void>;
    openStorageLocation(): Promise<void>;
    setNativeWindowTheme(theme: NativeWindowTheme | null): Promise<void>;
    setInterfaceScale(factor: number): Promise<void>;
    setAppMenu(sections: readonly AppMenuSectionSpec[]): Promise<void>;
    focusCurrentWindow(): Promise<void>;
    focusWindowOnActiveSpace(): Promise<void>;
    getSystemIsDark(): Promise<boolean>;
    listenForSystemThemeChanges(onChange: SystemThemeListener): Promise<() => void>;
    currentWindowLabel(): string;
    getAppDataDir(): Promise<string>;
}

let appDataDirPromise: Promise<string> | null = null;

interface ClosableMenuHandle {
    close(): Promise<void>;
}

let latestAppMenuInstall = 0;

async function findAppMenuSubmenu(
    topLevel: readonly unknown[],
    section: AppMenuSectionSpec,
): Promise<Submenu | null> {
    if (section.submenu === null) {
        const first = topLevel[0];
        return first instanceof Submenu ? first : null;
    }
    for (const item of topLevel) {
        if (item instanceof Submenu && (await item.text()) === section.submenu) return item;
    }
    return null;
}

/**
 * Starts from Tauri's default menu so the standard Edit, Window and app items
 * keep working, then adds the given entries. A section whose submenu is
 * missing is skipped.
 *
 * A later call supersedes one still in progress, so the installed menu always
 * comes from the latest sections. Every handle created here is closed at the
 * end: closing a handle only releases this webview's reference, and the
 * installed menu stays alive because the app holds it.
 */
export async function installTauriAppMenu(sections: readonly AppMenuSectionSpec[]): Promise<void> {
    const install = ++latestAppMenuInstall;
    const isSuperseded = () => install !== latestAppMenuInstall;
    const handles: ClosableMenuHandle[] = [];
    try {
        const menu = await Menu.default();
        handles.push(menu);
        const topLevel = await menu.items();
        handles.push(...topLevel);
        for (const section of sections) {
            if (isSuperseded()) return;
            const submenu = await findAppMenuSubmenu(topLevel, section);
            if (!submenu) continue;
            const items = await Promise.all(
                section.entries.map((entry) =>
                    entry === 'separator'
                        ? PredefinedMenuItem.new({item: 'Separator'})
                        : MenuItem.new({id: entry.id, text: entry.label, action: entry.run}),
                ),
            );
            handles.push(...items);
            if (section.position === null) {
                await submenu.append(items);
            } else {
                await submenu.insert(items, section.position);
            }
        }
        if (isSuperseded()) return;
        const previous = await menu.setAsAppMenu();
        if (previous) handles.push(previous);
    } finally {
        await Promise.allSettled(handles.map((handle) => handle.close()));
    }
}

/**
 * Absolute data directory as resolved by the backend, honouring a custom
 * storage location. Cached for the page lifetime: the folder cannot change
 * without a restart. Prefer this over `appDataDir()` from the Tauri path API,
 * which only knows the platform default.
 */
export function getTauriAppDataDir(): Promise<string> {
    if (!appDataDirPromise) {
        appDataDirPromise = invoke<string>('get_app_data_dir').catch((e: unknown) => {
            appDataDirPromise = null;
            throw e;
        });
    }
    return appDataDirPromise;
}

/** Test hook: forget the cached directory. */
export function resetAppDataDirCache(): void {
    appDataDirPromise = null;
}

export const getTauriSystemIsDark = async (): Promise<boolean> => {
    if (isLinuxDesktop()) {
        try {
            const portalTheme = await invoke<'dark' | 'light' | null>('get_linux_system_theme');
            if (portalTheme) return portalTheme === 'dark';
        } catch {
            /* Desktops without a portal use fallbacks. */
        }
    }
    try {
        const nativeTheme = await getCurrentWindow().theme();
        if (nativeTheme) return nativeTheme === 'dark';
    } catch {
        /* Previews do not expose the native window API. */
    }
    return prefersDarkColorScheme().matches;
};

export const listenForTauriSystemThemeChanges = async (
    onChange: SystemThemeListener,
): Promise<() => void> => {
    if (isLinuxDesktop()) {
        let disposed = false;
        let revision = 0;
        const refresh = async () => {
            const request = ++revision;
            const isDark = await getTauriSystemIsDark();
            if (!disposed && request === revision) onChange(isDark);
        };
        const mediaQuery = prefersDarkColorScheme();
        const handleChange = () => {
            void refresh();
        };
        mediaQuery.addEventListener('change', handleChange);
        let stopPortal: (() => void) | undefined;
        try {
            stopPortal = await listen('linux-system-theme-changed', handleChange);
        } catch {
            /* Keep the media-query fallback. */
        }
        await refresh();
        return () => {
            disposed = true;
            stopPortal?.();
            mediaQuery.removeEventListener('change', handleChange);
        };
    }
    try {
        let disposed = false;
        let revision = 0;
        const stopNative = await getCurrentWindow().onThemeChanged(({payload}) => {
            const request = ++revision;
            if (payload === null) {
                void getTauriSystemIsDark().then((isDark) => {
                    if (!disposed && request === revision) onChange(isDark);
                });
            } else {
                onChange(payload === 'dark');
            }
        });
        // A user may enable follow-system after the OS changed in static mode.
        // Subscribe before reading and never let a stale read override an event.
        const request = ++revision;
        const isDark = await getTauriSystemIsDark();
        if (!disposed && request === revision) onChange(isDark);
        return () => {
            disposed = true;
            stopNative();
        };
    } catch {
        return listenForColorSchemeChanges(onChange);
    }
};

const toDialogFilters = (filters: ChooseInputFileOptions['filters']) =>
    filters?.map(({name, extensions}) => ({
        name,
        extensions: [...extensions],
    }));

interface FocusableWindow {
    show(): Promise<void>;
    unminimize(): Promise<void>;
    setFocus(): Promise<void>;
}

const bringWindowToFront = async (appWindow: FocusableWindow): Promise<void> => {
    await appWindow.show();
    await appWindow.unminimize();
    await appWindow.setFocus();
};

const openTauriRoute = async (request: OpenRouteRequest): Promise<void> => {
    if (request.target === 'current') {
        globalThis.location.assign(request.route);
        return;
    }

    const existingWindow = await WebviewWindow.getByLabel(request.label);
    if (existingWindow) {
        await bringWindowToFront(existingWindow);
        return;
    }

    const routeWindow = new WebviewWindow(request.label, {
        url: request.route,
        ...(request.title ? {title: request.title} : {}),
        ...(request.window?.width ? {width: request.window.width} : {}),
        ...(request.window?.height ? {height: request.window.height} : {}),
        ...(request.window?.minWidth ? {minWidth: request.window.minWidth} : {}),
        ...(request.window?.minHeight ? {minHeight: request.window.minHeight} : {}),
    });

    await new Promise<void>((resolve, reject) => {
        const fail = (error: unknown) => {
            reject(
                error instanceof Error
                    ? error
                    : new Error(`Failed to open route: ${String(error)}`),
            );
        };

        void routeWindow.once('tauri://created', () => resolve()).catch(fail);
        void routeWindow.once<unknown>('tauri://error', ({payload}) => fail(payload)).catch(fail);
    });
};

const defaultTauriOperations: TauriPlatformOperations = {
    chooseInputPath: (options) => {
        const dialogOptions: OpenDialogOptions = {
            multiple: false,
            directory: false,
            ...(options?.title ? {title: options.title} : {}),
            ...(options?.filters ? {filters: toDialogFilters(options.filters)} : {}),
        };
        return openDialog(dialogOptions);
    },
    chooseSavePath: (options) => {
        const dialogOptions: SaveDialogOptions = {
            ...(options?.title ? {title: options.title} : {}),
            ...(options?.suggestedName ? {defaultPath: options.suggestedName} : {}),
            ...(options?.filters ? {filters: toDialogFilters(options.filters)} : {}),
        };
        return saveDialog(dialogOptions);
    },
    chooseServerPath: (options) =>
        openDialog({
            multiple: false,
            directory: options.kind === 'directory',
            ...(options.title ? {title: options.title} : {}),
            ...(options.filters ? {filters: toDialogFilters(options.filters)} : {}),
        }),
    confirmDialog: ({message, title, kind}) =>
        askDialog(message, {
            ...(title ? {title} : {}),
            ...(kind ? {kind} : {}),
        }),
    showMessageDialog: async ({message, title, kind}) => {
        await messageDialog(message, {
            ...(title ? {title} : {}),
            ...(kind ? {kind} : {}),
        });
    },
    readClipboardText: readText,
    writeClipboardText: writeText,
    writeClipboardHtml: writeHtml,
    writeFileContents: writeFile,
    readFileContents: readFile,
    openUrl: (url) => invoke<void>('open_external_url', {url}),
    isNotificationPermissionGranted: isPermissionGranted,
    requestNotificationPermission: requestPermission,
    sendNotification,
    openRoute: openTauriRoute,
    openConnectionRoute: ({connectionId, title}) =>
        invoke<void>('open_connection_window', {
            connectionId,
            title: title ?? null,
        }),
    publishRouteEvent: (event, payload) => emit(event, payload),
    subscribeRouteEvent: async <T>(event: string, handler: RouteEventHandler<T>) =>
        listen<T>(event, ({payload}) => handler(payload)),
    closeRoute: () => getCurrentWindow().close(),
    requestAttention: (level) =>
        getCurrentWindow().requestUserAttention(
            level === 'critical' ? UserAttentionType.Critical : UserAttentionType.Informational,
        ),
    restartApplication: () => invoke<void>('relaunch_app'),
    openStorageLocation: () => invoke<void>('open_storage_location'),
    setNativeWindowTheme: (theme) => getCurrentWindow().setTheme(theme),
    setInterfaceScale: (factor) => getCurrentWebview().setZoom(factor),
    setAppMenu: installTauriAppMenu,
    // Stays async so a failing getCurrentWindow() rejects instead of throwing to the caller.
    focusCurrentWindow: async () => bringWindowToFront(getCurrentWindow()),
    focusWindowOnActiveSpace: () => invoke<void>('focus_window_on_active_space'),
    getSystemIsDark: getTauriSystemIsDark,
    listenForSystemThemeChanges: listenForTauriSystemThemeChanges,
    currentWindowLabel: () => getCurrentWindow().label,
    getAppDataDir: getTauriAppDataDir,
};

const nativeCapabilityAvailability = Object.fromEntries(
    PLATFORM_CAPABILITY_NAMES.map((capability) => [
        capability,
        {supported: true, adaptation: 'native'} as const,
    ]),
);

export const TAURI_PLATFORM_CAPABILITY_NEGOTIATION = createPlatformCapabilityNegotiation(
    'tauri',
    nativeCapabilityAvailability,
);

const copyToArrayBuffer = (contents: Uint8Array): ArrayBuffer => {
    const copy = new ArrayBuffer(contents.byteLength);
    new Uint8Array(copy).set(contents);
    return copy;
};

const selectedFileName = (reference: string): string => {
    const segments = reference.split(/[\\/]/);
    return segments.at(-1) || reference;
};

/**
 * Runs a native Tauri clipboard operation and falls back to the Web Clipboard
 * API when the native plugin fails (for example, on Wayland sessions where
 * the plugin cannot access the display server clipboard). Rethrows when no
 * fallback is available or the fallback itself rejects.
 */
async function withClipboardFallback<T>(
    primary: () => Promise<T>,
    getFallback: () => (() => Promise<T>) | undefined,
): Promise<T> {
    try {
        return await primary();
    } catch (error) {
        const fallback = getFallback();
        if (!fallback) throw error;
        return await fallback();
    }
}

const getNavigatorClipboard = (): Clipboard | undefined =>
    typeof navigator !== 'undefined' ? navigator.clipboard : undefined;

export class TauriPlatformCapabilities implements PlatformCapabilities {
    readonly negotiation: PlatformCapabilityNegotiation;
    private readonly operations: TauriPlatformOperations;

    constructor(
        operations: TauriPlatformOperations = defaultTauriOperations,
        negotiation: PlatformCapabilityNegotiation = TAURI_PLATFORM_CAPABILITY_NEGOTIATION,
    ) {
        this.operations = operations;
        this.negotiation = negotiation;
    }

    supports(capability: keyof PlatformCapabilityNegotiation['capabilities']): boolean {
        return this.negotiation.capabilities[capability].supported;
    }

    async chooseInputFile(options?: ChooseInputFileOptions): Promise<ChosenInputFile | null> {
        this.require('chooseInputFile');
        const selected = await this.operations.chooseInputPath(options);
        // The dialog is single-select: anything but a non-blank path (a cancelled
        // dialog, a blank value or an unexpected multi-selection) selects nothing.
        return typeof selected === 'string' && selected.trim().length > 0
            ? {name: selectedFileName(selected), reference: selected}
            : null;
    }

    async chooseSaveTarget(options?: ChooseSaveTargetOptions): Promise<ChosenSaveTarget | null> {
        this.require('chooseSaveTarget');
        const reference = await this.operations.chooseSavePath(options);
        return reference ? {reference} : null;
    }

    async chooseServerPath(options: ChooseServerPathOptions): Promise<ChosenSaveTarget | null> {
        this.require('chooseServerPath');
        const reference = await this.operations.chooseServerPath(options);
        return reference ? {reference} : null;
    }

    async confirm(request: PlatformDialogRequest): Promise<boolean> {
        this.require('confirm');
        return this.operations.confirmDialog(request);
    }

    async showMessage(request: PlatformDialogRequest): Promise<void> {
        this.require('showMessage');
        await this.operations.showMessageDialog(request);
    }

    readInputFile(reference: string): Promise<Uint8Array> {
        this.require('chooseInputFile');
        return this.operations.readFileContents(reference);
    }

    async readInputBlob(reference: string): Promise<Blob> {
        return new Blob([copyToArrayBuffer(await this.readInputFile(reference))]);
    }

    async chooseConnectionIcon(connectionId: string): Promise<string | null> {
        const selected = await this.chooseInputFile({
            filters: [
                {
                    name: 'Image',
                    extensions: ['png', 'jpg', 'jpeg', 'webp', 'svg'],
                },
            ],
        });
        if (!selected) return null;
        return invoke<string>('save_connection_icon', {
            connectionId,
            sourcePath: selected.reference,
        });
    }

    async chooseBlob(): Promise<string | null> {
        const selected = await this.chooseInputFile();
        if (!selected) return null;
        return invoke<string>('load_blob_from_file', {
            filePath: selected.reference,
        });
    }

    async previewBlobReference(value: unknown): Promise<string | null> {
        const reference = parseBlobFileRef(value);
        if (!reference?.mimeType.startsWith('image/')) return null;
        return invoke<string>('read_file_as_data_url', {
            filePath: reference.filePath,
        });
    }

    async fetchBlobReference(value: unknown): Promise<FetchedBlob> {
        const reference = parseBlobFileRef(value);
        if (!reference) throw new Error('Invalid desktop BLOB file reference');
        return {
            contents: await this.operations.readFileContents(reference.filePath),
            mimeType: reference.mimeType,
        };
    }

    async fetchDatabaseBlob(request: BlobRecordRequest): Promise<FetchedBlob> {
        const response = await invoke<BlobFetchResponse>('fetch_blob', {...request});
        if (response.kind !== 'inline') {
            throw new Error('The desktop BLOB command returned a browser download token');
        }
        const metadata = extractBlobMetadata(response.wireValue);
        if (!metadata) throw new Error('The backend returned invalid BLOB metadata');
        return {
            contents: blobPayloadToBytes(
                extractBase64Payload(response.wireValue),
                metadata.isBase64,
            ),
            mimeType: metadata.mimeType,
        };
    }

    async resolveAppAsset(relativePath: string): Promise<string> {
        return convertFileSrc(await join(await this.operations.getAppDataDir(), relativePath));
    }

    pluginFrameBaseUrl(): string {
        return convertFileSrc('x', 'tabularis-plugin').slice(0, -1);
    }

    async readClipboard(): Promise<string> {
        this.require('readClipboard');
        return withClipboardFallback(
            () => this.operations.readClipboardText(),
            () => {
                // Only fall back to the Web Clipboard API on Linux (where the
                // native plugin can fail under Wayland). On macOS and Windows,
                // arboard rejects on empty or non-text clipboards, and calling
                // navigator.clipboard.readText() on macOS triggers WKWebView's
                // "Paste" permission prompt on every non-text paste.
                if (typeof navigator === 'undefined' || !isLinuxDesktop()) return undefined;
                const clipboard = getNavigatorClipboard();
                return typeof clipboard?.readText === 'function'
                    ? () => clipboard.readText()
                    : undefined;
            },
        );
    }

    async writeClipboard(text: string): Promise<void> {
        this.require('writeClipboard');
        await withClipboardFallback(
            () => this.operations.writeClipboardText(text),
            () => {
                const clipboard = getNavigatorClipboard();
                return typeof clipboard?.writeText === 'function'
                    ? () => clipboard.writeText(text)
                    : undefined;
            },
        );
    }

    async writeClipboardHtml(html: string, altText: string): Promise<void> {
        this.require('writeClipboard');
        await withClipboardFallback(
            () => this.operations.writeClipboardHtml(html, altText),
            () => {
                const clipboard = getNavigatorClipboard();
                if (!clipboard) return undefined;
                if (typeof ClipboardItem !== 'undefined' && typeof clipboard.write === 'function') {
                    return () =>
                        clipboard.write([
                            new ClipboardItem({
                                'text/html': new Blob([html], {type: 'text/html'}),
                                'text/plain': new Blob([altText], {type: 'text/plain'}),
                            }),
                        ]);
                }
                if (typeof clipboard.writeText === 'function') {
                    return () => clipboard.writeText(altText);
                }
                return undefined;
            },
        );
    }

    async downloadFile(request: DownloadFileRequest): Promise<boolean> {
        this.require('downloadFile');
        const reference = await this.operations.chooseSavePath({
            title: request.title,
            suggestedName: request.fileName,
            filters: request.filters,
        });
        if (!reference) return false;

        await this.operations.writeFileContents(reference, request.contents);
        return true;
    }

    async openExternalUrl(url: string): Promise<void> {
        this.require('openExternalUrl');
        await this.operations.openUrl(url);
    }

    async notify(notification: PlatformNotification): Promise<NotificationOutcome> {
        this.require('notify');
        let permissionGranted = await this.operations.isNotificationPermissionGranted();
        if (!permissionGranted) {
            permissionGranted =
                (await this.operations.requestNotificationPermission()) === 'granted';
        }
        if (!permissionGranted) return 'permission-denied';

        this.operations.sendNotification(notification);
        return 'shown';
    }

    async openRoute(request: OpenRouteRequest): Promise<void> {
        this.require('openRoute');
        await this.operations.openRoute(request);
    }

    async openConnectionRoute(request: OpenConnectionRouteRequest): Promise<void> {
        this.require('openRoute');
        await this.operations.openConnectionRoute(request);
    }

    async publishRouteEvent<T>(event: string, payload: T): Promise<void> {
        this.require('openRoute');
        await this.operations.publishRouteEvent(event, payload);
    }

    async subscribeRouteEvent<T>(
        event: string,
        handler: RouteEventHandler<T>,
    ): Promise<UnsubscribeRouteEvent> {
        this.require('openRoute');
        return this.operations.subscribeRouteEvent(event, handler);
    }

    async closeRoute(): Promise<void> {
        this.require('closeRoute');
        await this.operations.closeRoute();
    }

    async requestAttention(level: AttentionLevel = 'informational'): Promise<void> {
        this.require('requestAttention');
        await this.operations.requestAttention(level);
    }

    async restartApplication(): Promise<void> {
        this.require('restartApplication');
        await this.operations.restartApplication();
    }

    async openStorageLocation(): Promise<void> {
        this.require('openStorageLocation');
        await this.operations.openStorageLocation();
    }

    setNativeWindowTheme(theme: NativeWindowTheme | null): Promise<void> {
        return this.operations.setNativeWindowTheme(theme);
    }

    setInterfaceScale(factor: number): Promise<void> {
        return this.operations.setInterfaceScale(factor);
    }

    setAppMenu(sections: readonly AppMenuSectionSpec[]): Promise<void> {
        return this.operations.setAppMenu(sections);
    }

    focusCurrentWindow(): Promise<void> {
        return this.operations.focusCurrentWindow();
    }

    focusWindowOnActiveSpace(): Promise<void> {
        return this.operations.focusWindowOnActiveSpace();
    }

    getSystemIsDark(): Promise<boolean> {
        return this.operations.getSystemIsDark();
    }

    listenForSystemThemeChanges(onChange: SystemThemeListener): Promise<() => void> {
        return this.operations.listenForSystemThemeChanges(onChange);
    }

    currentWindowLabel(): string {
        return this.operations.currentWindowLabel();
    }

    private require(capability: keyof PlatformCapabilityNegotiation['capabilities']): void {
        requirePlatformCapability(this.negotiation, capability);
    }
}
