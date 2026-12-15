/**
 * Builds a connection URL from a saved connection: the inverse of
 * `parseConnectionString`. The password is never written.
 */

import {getConnectionStringProtocol, type ConnectionStringDriver} from './connectionStringParser';
import {sanitizeLocalFilePath} from './fsPath';

/** The saved connection fields a URL is built from. */
export interface ConnectionUrlSource {
    driver: string;
    host?: string;
    port?: number;
    username?: string;
    /** One database, or the databases selected on a multi-database connection. */
    database: string | string[];
    /** The database sent while none is selected (multi-database plugins). */
    default_database?: string;
    ssl_mode?: string;
    unix_socket_path?: string;
    ssh_enabled?: boolean;
    k8s_enabled?: boolean;
    ssm_enabled?: boolean;
}

/** The tunnel a connection goes through; it cannot be expressed in the URL. */
export type ConnectionUrlTunnel = 'ssh' | 'k8s' | 'ssm';

/** Product names shown in the note that the tunnel is not part of the URL. */
export const CONNECTION_URL_TUNNEL_NAMES: Readonly<Record<ConnectionUrlTunnel, string>> = {
    ssh: 'SSH',
    k8s: 'Kubernetes',
    ssm: 'AWS SSM',
};

export type ConnectionUrlResult =
    | {success: true; url: string; tunnel?: ConnectionUrlTunnel}
    | {success: false; reason: 'unsupported_driver' | 'missing_path'};

/**
 * MySQL/MariaDB spell TLS modes in upper case (`ssl-mode=VERIFY_IDENTITY`).
 * Connections keep both the form's spellings and the libpq ones that the
 * connection importers store on MySQL connections too (`require`,
 * `verify-full`); the backend accepts every one of them.
 */
const MYSQL_SSL_MODES: Readonly<Record<string, string>> = {
    disabled: 'DISABLED',
    disable: 'DISABLED',
    preferred: 'PREFERRED',
    prefer: 'PREFERRED',
    required: 'REQUIRED',
    require: 'REQUIRED',
    verify_ca: 'VERIFY_CA',
    'verify-ca': 'VERIFY_CA',
    verify_identity: 'VERIFY_IDENTITY',
    'verify-identity': 'VERIFY_IDENTITY',
    'verify-full': 'VERIFY_IDENTITY',
};

const POSTGRES_SSL_MODES: ReadonlySet<string> = new Set([
    'disable',
    'allow',
    'prefer',
    'require',
    'verify-ca',
    'verify-full',
]);

/**
 * The TLS query parameter for the protocol, in the spelling the importer reads
 * back. Protocols whose TLS parameter the importer does not know get none.
 */
function getSslParam(protocol: string, sslMode?: string): [string, string] | null {
    const mode = sslMode?.trim().toLowerCase();
    if (!mode) return null;
    if (protocol === 'postgres' || protocol === 'postgresql') {
        return POSTGRES_SSL_MODES.has(mode) ? ['sslmode', mode] : null;
    }
    if (protocol === 'mysql' || protocol === 'mariadb') {
        const value = MYSQL_SSL_MODES[mode];
        return value ? ['ssl-mode', value] : null;
    }
    return null;
}

/**
 * IPv6 literals are bracketed in a URL authority, and the `%` before a zone id
 * is written `%25` (RFC 6874): `fe80::1%eth0` becomes `[fe80::1%25eth0]`.
 */
function formatHost(host: string): string {
    if (!host.includes(':')) return host;
    const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
    return `[${bare.replace(/%(?!25)/g, '%25')}]`;
}

/** Percent-encodes each segment of a file path, keeping the separators. */
function encodePath(path: string): string {
    return path.split('/').map(encodeURIComponent).join('/');
}

/** The saved value as it is, or undefined when it is missing or only spaces. */
function nonBlank(value: string | undefined): string | undefined {
    return value?.trim() ? value : undefined;
}

/**
 * A URL names one database: the saved one, else the first selected one, else the
 * default database. Empty when the connection lists all databases. Names keep
 * their spaces: ` sales ` and `sales` are different databases.
 */
function getDatabase(params: ConnectionUrlSource): string {
    const selected = Array.isArray(params.database) ? params.database[0] : params.database;
    return nonBlank(selected) ?? nonBlank(params.default_database) ?? '';
}

function getTunnel(params: ConnectionUrlSource): ConnectionUrlTunnel | undefined {
    if (params.ssh_enabled) return 'ssh';
    if (params.k8s_enabled) return 'k8s';
    if (params.ssm_enabled) return 'ssm';
    return undefined;
}

/**
 * Build a connection URL such as `postgres://user@host:5432/db?sslmode=require`
 * for a saved connection.
 *
 * The scheme is one the connection-string import maps back to the same driver,
 * so built-in and plugin drivers are handled alike. Drivers without a known
 * scheme, and drivers that take their own URI verbatim (the saved URI may hold
 * options the form fields do not), are not supported.
 *
 * For a tunnelled connection the URL names the database as the tunnel reaches it
 * (the saved host and port); `tunnel` says which tunnel was left out.
 */
export function buildConnectionUrl(
    params: ConnectionUrlSource,
    drivers?: ReadonlyArray<ConnectionStringDriver>,
): ConnectionUrlResult {
    const resolved = getConnectionStringProtocol(params.driver, drivers);
    if (!resolved || resolved.passthrough) {
        return {success: false, reason: 'unsupported_driver'};
    }
    const {protocol} = resolved;

    if (resolved.local) {
        // The file the app opens: the backend cleans a local path the same way
        // (outer spaces and quotes, `file:` URIs) before it opens it, so the URL
        // names that file for other tools too, and imports back to it.
        const path = sanitizeLocalFilePath(getDatabase(params));
        if (!path) return {success: false, reason: 'missing_path'};
        // `sqlite:///relative.db` and `sqlite:////absolute.db`: the importer drops
        // the one slash that follows the empty authority.
        return {success: true, url: `${protocol}:///${encodePath(path)}`};
    }

    const username = nonBlank(params.username);
    const userInfo = username ? `${encodeURIComponent(username)}@` : '';
    const host = formatHost(params.host?.trim() || 'localhost');
    const port = params.port ? `:${params.port}` : '';
    const database = getDatabase(params);
    const path = database ? `/${encodeURIComponent(database)}` : '';

    const query: string[] = [];
    const ssl = getSslParam(protocol, params.ssl_mode);
    if (ssl) query.push(`${ssl[0]}=${encodeURIComponent(ssl[1])}`);
    const socket = params.unix_socket_path?.trim();
    if (socket && resolved.unixSocket) {
        query.push(`socket=${encodeURIComponent(socket)}`);
    }
    const search = query.length > 0 ? `?${query.join('&')}` : '';

    const tunnel = getTunnel(params);
    return {
        success: true,
        url: `${protocol}://${userInfo}${host}${port}${path}${search}`,
        ...(tunnel ? {tunnel} : {}),
    };
}
