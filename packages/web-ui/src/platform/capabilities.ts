export const PLATFORM_CAPABILITY_NAMES = [
    'chooseInputFile',
    'chooseSaveTarget',
    'chooseServerPath',
    'confirm',
    'showMessage',
    'readClipboard',
    'writeClipboard',
    'downloadFile',
    'openExternalUrl',
    'notify',
    'openRoute',
    'closeRoute',
    'requestAttention',
    'restartApplication',
    'openStorageLocation',
    'linkLocalFolders',
] as const;

export type PlatformCapabilityName = (typeof PLATFORM_CAPABILITY_NAMES)[number];
export type PlatformEnvironment = 'tauri' | 'browser';
export type CapabilityAdaptation = 'native' | 'adapted';

export type PlatformCapabilityAvailability =
    | {
          readonly supported: true;
          readonly adaptation: CapabilityAdaptation;
      }
    | {
          readonly supported: false;
          readonly adaptation: 'unsupported';
          readonly reason: string;
      };

export interface PlatformCapabilityNegotiation {
    readonly environment: PlatformEnvironment;
    readonly capabilities: Readonly<Record<PlatformCapabilityName, PlatformCapabilityAvailability>>;
}

export interface PlatformFileFilter {
    readonly name: string;
    readonly extensions: readonly string[];
}

export interface ChooseInputFileOptions {
    readonly title?: string;
    readonly filters?: readonly PlatformFileFilter[];
}

export interface ChosenInputFile {
    readonly name: string;
    /**
     * An opaque reference understood by the active platform adapter. Shared UI
     * code must not interpret this value as a server-side filesystem path.
     */
    readonly reference: string;
}

export interface ChooseSaveTargetOptions {
    readonly title?: string;
    readonly suggestedName?: string;
    readonly filters?: readonly PlatformFileFilter[];
}

export interface ChosenSaveTarget {
    /**
     * An opaque reference understood by the active platform adapter. Shared UI
     * code must not interpret this value as a server-side filesystem path.
     */
    readonly reference: string;
}

export interface ChooseServerPathOptions {
    readonly kind: 'file' | 'directory';
    readonly title?: string;
    readonly filters?: readonly PlatformFileFilter[];
}

export type PlatformDialogKind = 'info' | 'warning' | 'error';

export interface PlatformDialogRequest {
    readonly message: string;
    readonly title?: string;
    readonly kind?: PlatformDialogKind;
}

export interface DownloadFileRequest {
    readonly fileName: string;
    readonly contents: Uint8Array;
    readonly mimeType?: string;
    readonly title?: string;
    readonly filters?: readonly PlatformFileFilter[];
}

export interface BlobRecordRequest {
    readonly connectionId: string;
    readonly table: string;
    readonly colName: string;
    readonly pkMap: Record<string, unknown>;
    readonly schema?: string;
    readonly database?: string;
}

export interface FetchedBlob {
    readonly contents: Uint8Array;
    readonly mimeType: string;
}

export interface PlatformNotification {
    readonly title: string;
    readonly body?: string;
    readonly sound?: string;
}

export type NotificationOutcome = 'shown' | 'permission-denied';

export interface RouteWindowOptions {
    readonly width?: number;
    readonly height?: number;
    readonly minWidth?: number;
    readonly minHeight?: number;
}

export type OpenRouteRequest =
    | {
          readonly route: string;
          readonly target: 'current';
      }
    | {
          readonly route: string;
          readonly target: 'new';
          readonly label: string;
          readonly title?: string;
          readonly window?: RouteWindowOptions;
      };

export interface OpenConnectionRouteRequest {
    readonly connectionId: string;
    readonly title?: string | null;
}

export type RouteEventHandler<T> = (payload: T) => void;
export type UnsubscribeRouteEvent = () => void;

export type AttentionLevel = 'informational' | 'critical';

/** Native window chrome theme; null follows the operating system. */
export type NativeWindowTheme = 'light' | 'dark';

export type SystemThemeListener = (isDark: boolean) => void;

export interface AppMenuItemSpec {
    readonly id: string;
    readonly label: string;
    readonly run: () => void;
}

export interface AppMenuSectionSpec {
    /** Title of an existing submenu in the default menu; null for the application submenu. */
    readonly submenu: string | null;
    /** Index in that submenu where the entries go; null appends them at the end. */
    readonly position: number | null;
    readonly entries: readonly (AppMenuItemSpec | 'separator')[];
}

export interface PlatformCapabilities {
    readonly negotiation: PlatformCapabilityNegotiation;

    supports(capability: PlatformCapabilityName): boolean;
    chooseInputFile(options?: ChooseInputFileOptions): Promise<ChosenInputFile | null>;
    chooseSaveTarget(options?: ChooseSaveTargetOptions): Promise<ChosenSaveTarget | null>;
    chooseServerPath(options: ChooseServerPathOptions): Promise<ChosenSaveTarget | null>;
    confirm(request: PlatformDialogRequest): Promise<boolean>;
    showMessage(request: PlatformDialogRequest): Promise<void>;
    readInputFile(reference: string): Promise<Uint8Array>;
    readInputBlob(reference: string): Promise<Blob>;
    chooseConnectionIcon(connectionId: string): Promise<string | null>;
    chooseBlob(): Promise<string | null>;
    previewBlobReference(value: unknown): Promise<string | null>;
    fetchBlobReference(value: unknown): Promise<FetchedBlob>;
    fetchDatabaseBlob(request: BlobRecordRequest): Promise<FetchedBlob>;
    resolveAppAsset(relativePath: string): Promise<string>;
    /** Base URL (ending in `/`) under which sandboxed plugin frames are served. */
    pluginFrameBaseUrl(): string;
    readClipboard(): Promise<string>;
    writeClipboard(text: string): Promise<void>;
    /** Writes an HTML flavor with `altText` as the plain-text flavor (same capability as writeClipboard). */
    writeClipboardHtml(html: string, altText: string): Promise<void>;
    downloadFile(request: DownloadFileRequest): Promise<boolean>;
    openExternalUrl(url: string): Promise<void>;
    notify(notification: PlatformNotification): Promise<NotificationOutcome>;
    openRoute(request: OpenRouteRequest): Promise<void>;
    openConnectionRoute(request: OpenConnectionRouteRequest): Promise<void>;
    publishRouteEvent<T>(event: string, payload: T): Promise<void>;
    subscribeRouteEvent<T>(
        event: string,
        handler: RouteEventHandler<T>,
    ): Promise<UnsubscribeRouteEvent>;
    closeRoute(): Promise<void>;
    requestAttention(level?: AttentionLevel): Promise<void>;
    restartApplication(): Promise<void>;
    /** Open the app storage folder in the host file manager (desktop only). */
    openStorageLocation(): Promise<void>;
    /** Apply the theme to native window chrome; a no-op where there is none. */
    setNativeWindowTheme(theme: NativeWindowTheme | null): Promise<void>;
    /** Native engine zoom; browsers retain their own page zoom controls. */
    setInterfaceScale?(factor: number): Promise<void>;
    /**
     * Adds entries to the platform's default menu and installs it for the whole
     * application. The caller decides on which platforms and windows to call it.
     */
    setAppMenu?(sections: readonly AppMenuSectionSpec[]): Promise<void>;
    /** Shows, restores and focuses the hosting window. */
    focusCurrentWindow?(): Promise<void>;
    /**
     * Focuses the window on the Space the user is on. On macOS a plain focus
     * leaves it out of sight while another app is full screen.
     */
    focusWindowOnActiveSpace?(): Promise<void>;
    getSystemIsDark(): Promise<boolean>;
    /**
     * Subscribe to operating-system light/dark changes. The listener is also
     * called once with the current mode after subscribing.
     */
    listenForSystemThemeChanges(onChange: SystemThemeListener): Promise<() => void>;
    /** Label of the hosting window; the browser always reports "main". */
    currentWindowLabel(): string;
}

export class PlatformCapabilityPermissionError extends Error {
    readonly code = 'PLATFORM_CAPABILITY_PERMISSION_DENIED';
    readonly capability: PlatformCapabilityName;
    readonly environment: PlatformEnvironment;

    constructor(
        capability: PlatformCapabilityName,
        environment: PlatformEnvironment,
        cause?: unknown,
    ) {
        super(`${capability} permission was denied in ${environment}`, {cause});
        this.name = 'PlatformCapabilityPermissionError';
        this.capability = capability;
        this.environment = environment;
    }
}

export class UnsupportedPlatformCapabilityError extends Error {
    readonly code = 'PLATFORM_CAPABILITY_UNSUPPORTED';
    readonly capability: PlatformCapabilityName;
    readonly environment: PlatformEnvironment;

    constructor(
        capability: PlatformCapabilityName,
        environment: PlatformEnvironment,
        reason?: string,
    ) {
        super(
            reason
                ? `${capability} is not supported in ${environment}: ${reason}`
                : `${capability} is not supported in ${environment}`,
        );
        this.name = 'UnsupportedPlatformCapabilityError';
        this.capability = capability;
        this.environment = environment;
    }
}

export function createPlatformCapabilityNegotiation(
    environment: PlatformEnvironment,
    capabilities: Partial<Record<PlatformCapabilityName, PlatformCapabilityAvailability>>,
): PlatformCapabilityNegotiation {
    return {
        environment,
        capabilities: Object.fromEntries(
            PLATFORM_CAPABILITY_NAMES.map((capability) => [
                capability,
                capabilities[capability] ?? {
                    supported: false,
                    adaptation: 'unsupported',
                    reason: 'The active platform did not advertise this capability',
                },
            ]),
        ) as Record<PlatformCapabilityName, PlatformCapabilityAvailability>,
    };
}

export function requirePlatformCapability(
    negotiation: PlatformCapabilityNegotiation,
    capability: PlatformCapabilityName,
): void {
    const availability = negotiation.capabilities[capability];
    if (!availability.supported) {
        throw new UnsupportedPlatformCapabilityError(
            capability,
            negotiation.environment,
            availability.reason,
        );
    }
}
