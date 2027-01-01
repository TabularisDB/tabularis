import * as React from 'react';
import * as ReactJSXRuntime from 'react/jsx-runtime';
import {createRoot} from 'react-dom/client';
import * as explainApi from '@tabularis/explain';
import {pluginGuestThemeVariables} from '../../web-ui/src/utils/pluginGuestTheme';
import {RpcPort} from '../../web-ui/src/plugins/sandbox/rpc';
import {hydratePluginSlotContext} from '../../web-ui/src/plugins/sandbox/slotContext';
import {createProviderGuestApi} from '../../web-ui/src/plugins/sandbox/providerGuest';
import {createGuestSettingsApi} from '../../web-ui/src/plugins/sandbox/guestHooks';
import {API_VERSION} from '../../plugin-api/src/version';

type PluginComponent = React.ComponentType<{context: Record<string, unknown>; pluginId: string}>;
type GuestGlobal = Window & Record<string, unknown>;

const guestWindow = window as unknown as GuestGlobal;
const params = new URLSearchParams(location.search);
const modulePath = params.get('module') ?? '';
const mode = params.get('mode') ?? 'ui';
const pluginId = decodeURIComponent(
    location.pathname.match(/([^/]+)\/__guest__\.html$/)?.[1] ?? '',
);
// Resolved against the guest page so it works under any transport base path.
function pluginModuleUrl(): string {
    return new URL(modulePath.replace(/^\.\//, '').replace(/^\//, ''), location.href).href;
}
const QUERY_RPC_TIMEOUT_MS = 5 * 60_000;
// The host answers when the user closes the save dialog.
const SAVE_FILE_RPC_TIMEOUT_MS = 60 * 60_000;
let currentContext: Record<string, unknown> = {};
let renderPlugin: (() => void) | undefined;
let explainModulePromise: Promise<Record<string, unknown>[]> | undefined;
let decorationModulePromise: Promise<Record<string, unknown>[]> | undefined;
let rpcPort: RpcPort | undefined;

interface GuestModalOptions {
    title: string;
    content: React.ReactNode;
    size?: 'sm' | 'md' | 'lg' | 'xl';
}

interface GuestModalApi {
    openModal: (options: GuestModalOptions) => void;
    closeModal: () => void;
}

const GuestModalContext = React.createContext<GuestModalApi | null>(null);
const providerBridge = createProviderGuestApi(pluginId, () => currentContext, callHostResult);
const settingsApi = createGuestSettingsApi(
    pluginId,
    () => currentContext,
    (value) => {
        currentContext = value;
        renderPlugin?.();
    },
    callHostResult,
);

function defineSlot(slot: string, component: unknown) {
    return {__slot: slot, component} as const;
}

function defineDecoration(slot: string, resolve: unknown) {
    return {__decorationSlot: slot, resolve} as const;
}

/** The UI extension API deliberately contains no Tauri or generic invoke access. */
const guestApi = Object.freeze({
    ...providerBridge.api,
    ...settingsApi,
    // Compatibility for bundles built against older plugin-api versions that
    // called getHost() for host APIs. Return only this restricted guest facade.
    getHost: () => guestApi,
    defineSlot,
    defineDecoration,
    usePluginConnection: () => ({
        connectionId: currentContext.connectionId ?? null,
        driver: currentContext.driver ?? null,
        schema: currentContext.schema ?? null,
    }),
    usePluginQuery: () => {
        const [loading, setLoading] = React.useState(false);
        const [error, setError] = React.useState<string | null>(null);
        const executeQuery = React.useCallback(async (query: string) => {
            if (!rpcPort) throw new Error('Plugin host connection is unavailable');
            setLoading(true);
            setError(null);
            try {
                return (await rpcPort.call('api.query', [query], QUERY_RPC_TIMEOUT_MS)) as {
                    columns: string[];
                    rows: unknown[][];
                };
            } catch (failure) {
                const message = failure instanceof Error ? failure.message : String(failure);
                setError(message);
                throw new Error(message);
            } finally {
                setLoading(false);
            }
        }, []);
        return {executeQuery, loading, error};
    },
    usePluginToast: () => ({
        showInfo: (text: string) => callHost('api.toast', 'info', text),
        showError: (text: string) => callHost('api.toast', 'error', text),
        showWarning: (text: string) => callHost('api.toast', 'warning', text),
    }),
    usePluginModal: () => {
        const api = React.useContext(GuestModalContext);
        if (!api) throw new Error('Plugin modal API must be used inside a plugin component');
        return api;
    },
    usePluginTheme: () => {
        const theme = asRecord(currentContext.theme);
        return {
            themeId: typeof theme.themeId === 'string' ? theme.themeId : null,
            themeName: typeof theme.themeName === 'string' ? theme.themeName : null,
            isDark: theme.isDark === true,
            colors: Object.keys(asRecord(theme.colors)).length > 0 ? asRecord(theme.colors) : null,
        };
    },
    openUrl: (url: string) => callHost('api.openUrl', url),
    saveFile: async (options: unknown) => {
        if (!rpcPort) throw new Error('Plugin host connection is unavailable');
        return (await rpcPort.call('api.saveFile', [options], SAVE_FILE_RPC_TIMEOUT_MS)) === true;
    },
    exchangeGoogleOAuthToken: (request: unknown) =>
        callHostResult('api.oauth.googleToken', request),
});

function asRecord(value: unknown): Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
}

function callHost(method: string, ...args: unknown[]): Promise<void> {
    if (!rpcPort) return Promise.reject(new Error('Plugin host connection is unavailable'));
    return rpcPort.call(method, args).then(() => undefined);
}

function callHostResult<T>(method: string, ...args: unknown[]): Promise<T> {
    if (!rpcPort) return Promise.reject(new Error('Plugin host connection is unavailable'));
    return rpcPort.call(method, args) as Promise<T>;
}

window.addEventListener('securitypolicyviolation', (event) => {
    if (pluginId !== 'google-sheets' || event.effectiveDirective !== 'connect-src') return;
    try {
        if (new URL(event.blockedURI).origin !== 'https://oauth2.googleapis.com') return;
    } catch {
        return;
    }
    void callHost('api.compatibility.legacyGoogleOAuth').catch(() => undefined);
});

function GuestRoot({component: Component}: {component: PluginComponent}) {
    const dialogId = React.useId();
    const [modal, setModal] = React.useState<GuestModalOptions | null>(null);
    const modalApi = React.useMemo(
        () => ({
            openModal: (options: GuestModalOptions) => setModal(options),
            closeModal: () => setModal(null),
        }),
        [],
    );
    React.useEffect(() => {
        const close = () => setModal(null);
        window.addEventListener('tabularis:close-modal', close);
        return () => window.removeEventListener('tabularis:close-modal', close);
    }, []);
    React.useEffect(() => {
        void callHost('ui.modal', modal !== null).catch(() => undefined);
        if (!modal) return;
        const previousFocus = document.activeElement;
        const dialog = document.getElementById(dialogId);
        dialog?.focus();
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') modalApi.closeModal();
            if (event.key !== 'Tab') return;
            const controls = dialog?.querySelectorAll<HTMLElement>(
                'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex="0"]',
            );
            const first = controls?.[0];
            const last = controls?.[controls.length - 1];
            if (!first || !last) {
                event.preventDefault();
                return;
            }
            if (
                event.shiftKey &&
                (document.activeElement === first || document.activeElement === dialog)
            ) {
                event.preventDefault();
                last.focus();
            } else if (
                !event.shiftKey &&
                (document.activeElement === last || document.activeElement === dialog)
            ) {
                event.preventDefault();
                first.focus();
            }
        };
        window.addEventListener('keydown', onKeyDown);
        return () => {
            window.removeEventListener('keydown', onKeyDown);
            if (previousFocus instanceof HTMLElement) previousFocus.focus();
        };
    }, [modal, modalApi, dialogId]);
    const modalStyle: React.CSSProperties = {
        position: 'fixed',
        inset: 0,
        zIndex: 2147483647,
        display: 'grid',
        placeItems: 'center',
        padding: 16,
        background: 'var(--bg-overlay)',
    };
    const dialogStyle: React.CSSProperties = {
        width:
            modal?.size === 'sm'
                ? 'min(100%, 500px)'
                : modal?.size === 'md'
                  ? 'min(100%, 700px)'
                  : modal?.size === 'xl'
                    ? 'min(100%, 1100px)'
                    : 'min(100%, 900px)',
        maxHeight: '90%',
        overflow: 'auto',
        background: 'var(--bg-elevated)',
        color: 'var(--text-primary)',
        border: '1px solid var(--border-default)',
        borderRadius: 'var(--radius-lg)',
        padding: 16,
    };
    return React.createElement(
        GuestModalContext.Provider,
        {value: modalApi},
        React.createElement(Component, {context: currentContext, pluginId}),
        modal &&
            React.createElement(
                'div',
                {
                    style: modalStyle,
                    onMouseDown: (event: React.MouseEvent<HTMLDivElement>) => {
                        if (event.target === event.currentTarget) modalApi.closeModal();
                    },
                },
                React.createElement(
                    'section',
                    {
                        id: dialogId,
                        role: 'dialog',
                        'data-tabularis-guest-modal': true,
                        'aria-modal': true,
                        'aria-labelledby': `${dialogId}-title`,
                        style: dialogStyle,
                        onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => {
                            if (event.key === 'Escape') modalApi.closeModal();
                        },
                        tabIndex: -1,
                    },
                    React.createElement(
                        'header',
                        {
                            style: {
                                display: 'flex',
                                justifyContent: 'space-between',
                                alignItems: 'center',
                                marginBottom: 12,
                            },
                        },
                        React.createElement('h2', {id: `${dialogId}-title`}, modal.title),
                        React.createElement(
                            'button',
                            {
                                type: 'button',
                                style: {
                                    color: 'var(--text-primary)',
                                    background: 'var(--surface-secondary)',
                                    border: '1px solid var(--border-strong)',
                                    borderRadius: 'var(--radius-sm)',
                                    outlineColor: 'var(--border-focus)',
                                },
                                onClick: modalApi.closeModal,
                                'aria-label': 'Close dialog',
                            },
                            '×',
                        ),
                    ),
                    modal.content,
                ),
            ),
    );
}

function applyGuestTheme(): void {
    const theme = asRecord(currentContext.theme);
    const root = document.documentElement;
    root.style.colorScheme = theme.isDark === true ? 'dark' : 'light';
    for (const [variable, value] of Object.entries(pluginGuestThemeVariables(theme))) {
        root.style.setProperty(variable, value);
    }
    document.body.style.color = 'var(--text-primary)';
    document.body.style.fontFamily = 'var(--font-sans)';
}

Object.assign(guestWindow, {
    React,
    ReactJSXRuntime,
    __TABULARIS_EXPLAIN__: explainApi,
    __TABULARIS_API__: guestApi,
    __TABULARIS_API_VERSION__: API_VERSION,
});

function loadExplainModule(): Promise<Record<string, unknown>[]> {
    if (explainModulePromise) return explainModulePromise;
    explainModulePromise = new Promise((resolve, reject) => {
        const pluginScript = document.createElement('script');
        pluginScript.src = pluginModuleUrl();
        pluginScript.onload = () => {
            const raw = guestWindow.__tabularis_explain_parser__;
            const exported =
                raw &&
                typeof raw === 'object' &&
                Object.prototype.hasOwnProperty.call(raw, 'default')
                    ? (raw as {default: unknown}).default
                    : raw;
            const candidates =
                exported == null ? [] : Array.isArray(exported) ? exported : [exported];
            const parsers = candidates.filter(
                (value): value is Record<string, unknown> =>
                    !!value &&
                    typeof value === 'object' &&
                    typeof (value as Record<string, unknown>).engine === 'string' &&
                    typeof (value as Record<string, unknown>).format === 'string' &&
                    typeof (value as Record<string, unknown>).parse === 'function',
            );
            resolve(parsers);
        };
        pluginScript.onerror = () => reject(new Error('Plugin parser bundle failed to load'));
        document.head.append(pluginScript);
    });
    return explainModulePromise;
}

function loadDecorationModule(): Promise<Record<string, unknown>[]> {
    if (decorationModulePromise) return decorationModulePromise;
    decorationModulePromise = new Promise((resolve, reject) => {
        const pluginScript = document.createElement('script');
        pluginScript.src = pluginModuleUrl();
        pluginScript.onload = () => {
            const raw = guestWindow.__tabularis_decoration__ ?? guestWindow.__tabularis_plugin__;
            const exported =
                raw &&
                typeof raw === 'object' &&
                Object.prototype.hasOwnProperty.call(raw, 'default')
                    ? (raw as {default: unknown}).default
                    : raw;
            const candidates =
                exported == null ? [] : Array.isArray(exported) ? exported : [exported];
            const providers = candidates.filter(
                (value): value is Record<string, unknown> =>
                    !!value &&
                    typeof value === 'object' &&
                    typeof (value as Record<string, unknown>).__decorationSlot === 'string' &&
                    typeof (value as Record<string, unknown>).resolve === 'function',
            );
            resolve(providers);
        };
        pluginScript.onerror = () => reject(new Error('Plugin decoration bundle failed to load'));
        document.head.append(pluginScript);
    });
    return decorationModulePromise;
}

function start(port: MessagePort): void {
    const rpc = new RpcPort(port, async (method, args) => {
        if (mode === 'explain') {
            const values = Array.isArray(args) ? args : [args];
            if (method === 'explain.load') {
                if (values[0] !== modulePath) throw new Error('module_mismatch');
                const parsers = await loadExplainModule();
                return parsers.map((parser) => ({
                    engine: parser.engine,
                    format: parser.format,
                    ...(typeof parser.label === 'string' ? {label: parser.label} : {}),
                    hasSniff: typeof parser.sniff === 'function',
                }));
            }
            if (method === 'explain.parse' || method === 'explain.sniff') {
                const [format, payload] = values;
                if (typeof format !== 'string' || typeof payload !== 'string') {
                    throw new Error('invalid_parser_arguments');
                }
                const parser = (await loadExplainModule()).find(
                    (candidate) => candidate.format === format,
                );
                if (!parser) throw new Error('parser_not_found');
                if (method === 'explain.parse') {
                    return (parser.parse as (raw: string) => unknown)(payload);
                }
                if (typeof parser.sniff !== 'function') return false;
                return (parser.sniff as (raw: string) => unknown)(payload);
            }
            throw new Error('method_not_allowed');
        }
        if (mode === 'decoration') {
            const values = Array.isArray(args) ? args : [args];
            if (method === 'decoration.load') {
                if (values[0] !== modulePath) throw new Error('module_mismatch');
                const providers = await loadDecorationModule();
                return providers.map((provider) => ({
                    slot: provider.__decorationSlot,
                }));
            }
            if (method === 'decoration.resolve') {
                const [slot, contexts] = values;
                if (typeof slot !== 'string' || !Array.isArray(contexts)) {
                    throw new Error('invalid_decoration_arguments');
                }
                const provider = (await loadDecorationModule()).find(
                    (candidate) => candidate.__decorationSlot === slot,
                );
                if (!provider) throw new Error('decoration_not_found');
                const resolver = provider.resolve as (context: unknown) => unknown;
                return Promise.all(
                    contexts.map((context) =>
                        Promise.resolve()
                            .then(() => resolver(context))
                            .then((value) => ({ok: true, value: value ?? null}))
                            .catch(() => ({ok: false})),
                    ),
                );
            }
            throw new Error('method_not_allowed');
        }
        if (method === 'ui.closeModal') {
            window.dispatchEvent(new Event('tabularis:close-modal'));
            return null;
        }
        if (method === 'ui.closePopovers') {
            window.dispatchEvent(new Event('tabularis:close-popovers'));
            return null;
        }
        if (method === 'ui.viewport') {
            const value: unknown = Array.isArray(args) ? args[0] : args;
            if (!value || typeof value !== 'object') throw new Error('Invalid guest viewport');
            const viewport = value as Record<string, unknown>;
            for (const key of ['top', 'bottom', 'left', 'right']) {
                if (
                    typeof viewport[key] !== 'number' ||
                    !Number.isFinite(viewport[key]) ||
                    (viewport[key] as number) < 0 ||
                    (viewport[key] as number) > 100_000
                )
                    throw new Error('Invalid guest viewport bounds');
            }
            if (
                (viewport.bottom as number) <= (viewport.top as number) ||
                (viewport.right as number) <= (viewport.left as number)
            )
                return null;
            for (const key of ['top', 'bottom', 'left', 'right'])
                document.documentElement.style.setProperty(
                    `--tabularis-plugin-visible-${key}`,
                    `${viewport[key]}px`,
                );
            window.dispatchEvent(new Event('resize'));
            return null;
        }
        if (method === 'ui.native.event') {
            const values = Array.isArray(args) ? args : [];
            if (typeof values[0] !== 'string' || typeof values[1] !== 'string')
                throw new Error('Invalid native component event');
            providerBridge.nativeEvent(values[0], values[1], values[2]);
            return null;
        }
        if (method === 'api.event') {
            const values = Array.isArray(args) ? args : [];
            if (typeof values[0] !== 'string') throw new Error('Invalid plugin event');
            providerBridge.pluginEvent(values[0], values[1]);
            return null;
        }
        if (method === 'slot.context') {
            const next = Array.isArray(args) ? args[0] : args;
            if (next && typeof next === 'object' && !Array.isArray(next)) {
                currentContext = hydratePluginSlotContext(
                    next as Record<string, unknown>,
                    (callback, ...values) => rpc.call(callback, values),
                );
                document.documentElement.dataset.tabularisLayout =
                    currentContext.__tabularisSlot === 'editor.workspace.content'
                        ? 'workspace'
                        : 'inline';
                if (currentContext.workspaceActive === false)
                    window.dispatchEvent(new Event('tabularis:close-popovers'));
                providerBridge.updateContext(currentContext);
                applyGuestTheme();
                renderPlugin?.();
            }
            return null;
        }
        throw new Error('method_not_allowed');
    });
    rpcPort = rpc;

    if (mode === 'explain' || mode === 'decoration') return;

    const pluginScript = document.createElement('script');
    pluginScript.src = pluginModuleUrl();
    pluginScript.onload = () => {
        const raw = guestWindow.__tabularis_plugin__;
        const component =
            typeof raw === 'function'
                ? raw
                : raw && typeof raw === 'object'
                  ? (raw as {default?: unknown}).default
                  : null;
        if (typeof component !== 'function') {
            void rpc
                .call('host.loadFailed', ['Plugin bundle has no default component export'])
                .catch(() => undefined);
            return;
        }

        const rootElement = document.getElementById('root');
        if (!rootElement) return;
        const root = createRoot(rootElement);
        renderPlugin = () =>
            root.render(React.createElement(GuestRoot, {component: component as PluginComponent}));
        renderPlugin();
        const resizeObserver = new ResizeObserver(() => {
            let width: number | undefined;
            if (
                [
                    'connections.actions',
                    'sidebar.footer.actions',
                    'explorer.connection.actions',
                    'data-grid.toolbar.actions',
                ].includes(String(currentContext.__tabularisSlot))
            ) {
                const previous = rootElement.style.width;
                rootElement.style.width = 'max-content';
                width = Math.ceil(rootElement.scrollWidth);
                rootElement.style.width = previous;
            }
            void rpc
                .call('ui.resize', [Math.ceil(rootElement.getBoundingClientRect().height), width])
                .catch(() => undefined);
        });
        resizeObserver.observe(rootElement);
    };
    pluginScript.onerror = () => {
        void rpc.call('host.loadFailed', ['Plugin bundle failed to load']).catch(() => undefined);
    };
    document.head.append(pluginScript);
}

const announceReady = () => window.parent.postMessage({type: 'tabularis:ready'}, '*');
const readyTimer = window.setInterval(announceReady, 100);
announceReady();

window.addEventListener('message', function onInit(event: MessageEvent) {
    if (event.source !== window.parent || event.data?.type !== 'tabularis:init') return;
    const port = event.ports[0];
    if (!port) return;
    window.clearInterval(readyTimer);
    window.removeEventListener('message', onInit);
    start(port);
});
