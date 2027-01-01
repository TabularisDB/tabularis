import type {DriverCapabilities, SslModesDeclaration} from '@/types/plugins';

/** Hosts that never leave the machine. Compared case-insensitively after trim. */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/**
 * True when `host` is unset, a loopback address, a Unix socket path, or a
 * local named pipe. Anything else is treated as a remote host.
 */
export function isLocalDatabaseHost(host: string | null | undefined): boolean {
    const trimmed = (host ?? '').trim();
    if (trimmed.length === 0) return true;
    if (LOOPBACK_HOSTS.has(trimmed.toLowerCase())) return true;
    // Unix socket directory or path, including Linux abstract-namespace sockets.
    if (trimmed.startsWith('/') || trimmed.startsWith('@')) return true;
    // Windows named pipe (`\\.\pipe\...` or `\\?\pipe\...`).
    if (/^\\\\[.?]\\pipe\\/i.test(trimmed)) return true;
    return false;
}

export interface SslModes {
    /** From the weakest to the strongest. */
    modes: readonly string[];
    default: string;
    verifyingModes: readonly string[];
    urlParams: ReadonlyArray<{
        names: readonly string[];
        values: Readonly<Record<string, string>> | null;
    }>;
    urlExport: {name: string; values: Readonly<Record<string, string>>} | null;
}

/** Same limits as `src-tauri/src/drivers/ssl_modes.rs`. */
const MAX_MODES = 16;
const MAX_TOKEN_BYTES = 64;

const utf8 = new TextEncoder();

function isToken(value: unknown): value is string {
    if (typeof value !== 'string') return false;
    const trimmed = value.trim();
    return trimmed.length > 0 && utf8.encode(trimmed).length <= MAX_TOKEN_BYTES;
}

function isStringRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readUrlValue(sslModes: SslModes, name: string, value: string): string | undefined {
    const key = name.trim().toLowerCase();
    const wanted = value.trim().toLowerCase();
    const param = sslModes.urlParams.find((entry) => entry.names.includes(key));
    if (!param) return undefined;
    if (param.values === null) {
        return sslModes.modes.find((mode) => mode.toLowerCase() === wanted);
    }
    return Object.hasOwn(param.values, wanted) ? param.values[wanted] : undefined;
}

/** Null when invalid, like the backend's check when it loads a manifest. */
export function resolveSslModes(declaration?: SslModesDeclaration | null): SslModes | null {
    if (!isStringRecord(declaration)) return null;
    const rawModes: unknown = declaration.modes;
    if (!Array.isArray(rawModes) || rawModes.length === 0 || rawModes.length > MAX_MODES) {
        return null;
    }
    if (!rawModes.every(isToken)) return null;
    const modes = rawModes.map((mode) => mode.trim());
    if (new Set(modes.map((mode) => mode.toLowerCase())).size !== modes.length) return null;

    const isMode = (value: unknown): value is string =>
        typeof value === 'string' && modes.includes(value.trim());

    if (!isMode(declaration.default)) return null;
    const rawVerifying: unknown = declaration.verifying_modes ?? [];
    if (!Array.isArray(rawVerifying) || !rawVerifying.every(isMode)) return null;

    const rawParams: unknown = declaration.url_params ?? [];
    if (!Array.isArray(rawParams)) return null;
    const urlParams: SslModes['urlParams'][number][] = [];
    for (const param of rawParams) {
        if (!isStringRecord(param)) return null;
        const names: unknown = param.names;
        if (!Array.isArray(names) || names.length === 0 || !names.every(isToken)) return null;
        const rawValues: unknown = param.values ?? {};
        if (!isStringRecord(rawValues)) return null;
        const entries = Object.entries(rawValues);
        const values: Record<string, string> = {};
        for (const [value, mode] of entries) {
            if (!isToken(value) || !isMode(mode)) return null;
            values[value.trim().toLowerCase()] = mode.trim();
        }
        urlParams.push({
            names: names.map((name) => name.trim().toLowerCase()),
            values: entries.length > 0 ? values : null,
        });
    }

    const resolved: SslModes = {
        modes,
        default: declaration.default.trim(),
        verifyingModes: rawVerifying.map((mode) => mode.trim()),
        urlParams,
        urlExport: null,
    };

    const rawExport: unknown = declaration.url_export;
    if (rawExport === undefined || rawExport === null) return resolved;
    if (!isStringRecord(rawExport) || !isToken(rawExport.name)) return null;
    const rawExportValues: unknown = rawExport.values ?? {};
    if (!isStringRecord(rawExportValues)) return null;
    const exportValues: Record<string, string> = {};
    for (const [mode, value] of Object.entries(rawExportValues)) {
        if (!isMode(mode) || !isToken(value)) return null;
        exportValues[mode.trim()] = value.trim();
    }
    const exportName = rawExport.name.trim();
    // Every mode a copied URL writes must import back to the same mode.
    for (const mode of modes) {
        const written = exportValues[mode] ?? mode;
        if (readUrlValue(resolved, exportName, written) !== mode) return null;
    }
    return {...resolved, urlExport: {name: exportName, values: exportValues}};
}

function presetOf(declaration: SslModesDeclaration): SslModes {
    const resolved = resolveSslModes(declaration);
    if (!resolved) throw new Error('Invalid built-in SSL mode preset');
    return resolved;
}

export const POSTGRES_SSL_MODES: SslModes = presetOf({
    modes: ['disable', 'allow', 'prefer', 'require', 'verify-ca', 'verify-full'],
    default: 'prefer',
    verifying_modes: ['verify-ca', 'verify-full'],
    url_params: [{names: ['sslmode', 'ssl-mode', 'ssl_mode']}],
    url_export: {name: 'sslmode'},
});

/** Also reads the libpq spellings the connection importers store on MySQL connections. */
export const MYSQL_SSL_MODES: SslModes = presetOf({
    modes: ['disabled', 'preferred', 'required', 'verify_ca', 'verify_identity'],
    default: 'required',
    verifying_modes: ['verify_ca', 'verify_identity'],
    url_params: [
        {
            names: ['sslmode', 'ssl-mode', 'ssl_mode'],
            values: {
                disable: 'disabled',
                disabled: 'disabled',
                prefer: 'preferred',
                preferred: 'preferred',
                require: 'required',
                required: 'required',
                'verify-ca': 'verify_ca',
                verify_ca: 'verify_ca',
                'verify-full': 'verify_identity',
                'verify-identity': 'verify_identity',
                verify_identity: 'verify_identity',
            },
        },
    ],
    url_export: {
        name: 'ssl-mode',
        values: {
            disabled: 'DISABLED',
            preferred: 'PREFERRED',
            required: 'REQUIRED',
            verify_ca: 'VERIFY_CA',
            verify_identity: 'VERIFY_IDENTITY',
        },
    },
});

const PROTOCOL_SSL_MODES: Readonly<Record<string, SslModes>> = {
    postgres: POSTGRES_SSL_MODES,
    postgresql: POSTGRES_SSL_MODES,
    mysql: MYSQL_SSL_MODES,
    mariadb: MYSQL_SSL_MODES,
};

export function getDeclaredSslModes(capabilities?: DriverCapabilities | null): SslModes | null {
    if (capabilities?.supports_ssl !== true) return null;
    return resolveSslModes(capabilities.ssl_modes);
}

/**
 * Only an explicit `postgres` dialect gets libpq's modes (issue #614): most
 * plugins omit `sql_dialect`, and the schema's default must not change theirs.
 */
export function getFormSslModes(capabilities?: DriverCapabilities | null): SslModes {
    const declared = getDeclaredSslModes(capabilities);
    if (declared) return declared;
    return capabilities?.sql_dialect === 'postgres' ? POSTGRES_SSL_MODES : MYSQL_SSL_MODES;
}

export function getUrlSslModes(
    capabilities: DriverCapabilities | null | undefined,
    protocol: string,
): SslModes | null {
    return getDeclaredSslModes(capabilities) ?? PROTOCOL_SSL_MODES[protocol] ?? null;
}

export type SslModeFromUrl = {mode?: string} | {unsupported: string};

/**
 * The strongest mode wins, so contradicting aliases never turn TLS down. An
 * unknown value is reported: dropping it would leave a possibly weaker default.
 */
export function readSslModeFromUrl(
    searchParams: URLSearchParams,
    sslModes: SslModes | null,
): SslModeFromUrl {
    if (!sslModes) return {};
    let strongest = -1;
    for (const [name, value] of searchParams) {
        const key = name.toLowerCase();
        if (!sslModes.urlParams.some((param) => param.names.includes(key))) continue;
        if (!value.trim()) continue;
        const mode = readUrlValue(sslModes, key, value);
        if (mode === undefined) return {unsupported: `${name}=${value}`};
        strongest = Math.max(strongest, sslModes.modes.indexOf(mode));
    }
    return strongest < 0 ? {} : {mode: sslModes.modes[strongest]};
}

export function toDeclaredSslMode(
    saved: string | null | undefined,
    sslModes: SslModes,
): string | null {
    const value = saved?.trim();
    if (!value) return null;
    if (sslModes.modes.includes(value)) return value;
    const lower = value.toLowerCase();
    const caseVariant = sslModes.modes.find((mode) => mode.toLowerCase() === lower);
    if (caseVariant) return caseVariant;
    for (const param of sslModes.urlParams) {
        if (param.values && Object.hasOwn(param.values, lower)) return param.values[lower];
    }
    return null;
}

export function getSslModeUrlParam(
    saved: string | null | undefined,
    sslModes: SslModes | null,
): [string, string] | null {
    if (!sslModes?.urlExport) return null;
    const mode = toDeclaredSslMode(saved, sslModes);
    if (!mode) return null;
    return [sslModes.urlExport.name, sslModes.urlExport.values[mode] ?? mode];
}

/** Keeps a saved mode the driver does not declare, so an edit never changes it silently. */
export function getSslModeOptions(sslModes: SslModes, saved?: string | null): string[] {
    const value = saved?.trim();
    if (!value || sslModes.modes.includes(value)) return [...sslModes.modes];
    return [...sslModes.modes, value];
}

/** Only for a manifest declaration: with the built-in lists a blank mode stays the driver's default. */
export function withDeclaredSslModeDefault<T extends {ssl_mode?: string | null}>(
    params: T,
    declared: SslModes | null,
): T {
    if (!declared || params.ssl_mode?.trim()) return params;
    return {...params, ssl_mode: declared.default};
}

/** True when the mode checks the server certificate (chain, hostname, or both). */
export function sslModeVerifiesCertificate(mode: string, sslModes: SslModes): boolean {
    const declared = toDeclaredSslMode(mode, sslModes);
    return declared !== null && sslModes.verifyingModes.includes(declared);
}

export function suggestedVerifyingSslMode(sslModes: SslModes): string | null {
    for (let index = sslModes.modes.length - 1; index >= 0; index--) {
        if (sslModes.verifyingModes.includes(sslModes.modes[index])) return sslModes.modes[index];
    }
    return null;
}

/**
 * Whether the SSL mode select should hint that a remote connection will not
 * verify the server certificate.
 */
export function shouldShowUnverifiedSslHint(
    host: string | null | undefined,
    mode: string,
    sslModes: SslModes,
): boolean {
    return (
        suggestedVerifyingSslMode(sslModes) !== null &&
        !isLocalDatabaseHost(host) &&
        !sslModeVerifiesCertificate(mode, sslModes)
    );
}
